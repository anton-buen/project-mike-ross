/**
 * Ross — Popup Controller (Quick Omnibox & Classic 4-Tab Modes)
 *
 * Implements:
 * - Single-DOM Dual-Layout State Machine (`ui_mode: "omnibox" | "classic"`, default `"omnibox"`)
 * - Quick Omnibox:
 *     1. 1-tap Voice dictation with Iris Violet pulse dot & tabular `0:00` timer
 *     2. 1-tap Webpage Region Crop with inline removable attachment thumbnail
 *     3. Instant local saves for short commands + bounded `3.5s` conversational/Taglish
 *        cleanup via `routeSingleCapture()` on `Enter`
 *     4. Contextual `"Scan this page"` / `"Scan selected text"` bar unfolding inline review
 *     5. Smart Feed (`On this page` when non-empty + unified `Upcoming` + header search)
 * - Progressive-Disclosure Saved Task Cards (single-row collapsed state + expandable drawer
 *   with inline edit, deep links, Google Calendar, `.ics`, Todoist API v1, and Delete)
 * - Classic 4-Tab View (`Scan`, `Add`, `Saved`, `Upcoming`) preserved via header toggle
 */

import {
  getAIRouterStatus,
  parseBYOKEndpoint,
  routeBatchExtraction,
  routeImageCapture,
  routeSingleCapture
} from './utils/ai_router.js';
import {
  analyzeOpenSetConflicts,
  evaluateCandidateConflicts,
  formatClock12h,
  getLocalWallClock,
  isItemOverdueLocal
} from './utils/conflict_radar.js';
import {
  addItem,
  addItemsBatch,
  buildSanitizedExportPayload,
  buildTextFragmentUrl,
  DEFAULT_SETTINGS,
  deleteItem,
  getAllItems,
  getAllSyncQueueEntries,
  getSettings,
  normalizeDomain,
  normalizePageMatchKey,
  partitionItemsForUrlContext,
  saveSettings,
  stripTextDirective,
  updateItem
} from './utils/db.js';
import {
  extractTags,
  formatLocalDate,
  isConversationalOrCodeSwitched,
  parseTextDeterministically
} from './utils/deterministic_parser.js';
import {
  buildGoogleCalendarTemplateUrl,
  buildICSFileContent,
  getGoogleAuthStatus,
  GOOGLE_CALENDAR_ORIGINS
} from './utils/google_calendar.js';
import { createIconSvg } from './utils/icons.js';
import {
  getTodoistAuthStatus,
  TODOIST_API_ORIGIN,
  TODOIST_AUTH_STORAGE_KEY,
  TODOIST_OAUTH_ORIGINS
} from './utils/todoist.js';

const SCAN_SESSION_KEY = 'scan_session';
const CLIP_CROP_SESSION_KEY = 'clip_crop_session';
const VOICE_MAX_DURATION_MS = 60000;
const VOICE_FLUSH_TIMEOUT_MS = 900;
const AI_CLEANUP_TIMEOUT_MS = 3500;
const MAX_QUICK_CAPTURE_CHARS = 500;
const MAX_SUBTASKS_CHARS = 1000;

const state = {
  uiMode: 'omnibox',
  activeTab: 'clip',
  clipMode: 'text',
  detailsOpen: false,
  detailsManuallyEdited: false,
  aiHydratedDraft: false,
  isSubmittingItem: false,
  isSavingBatch: false,
  items: [],
  syncQueue: [],
  settings: { ...DEFAULT_SETTINGS },

  // Progressive disclosure state for saved task cards
  expandedItemIds: new Set(),
  editingItemId: null,

  //Omnibox search & completed group state
  omniboxSearchOpen: false,
  omniboxQuery: '',
  omniboxCompletedOpen: false,

  // External Sync connection cache
  googleAuthStatus: {
    connected: false,
    expired: false,
    mode: null,
    hasHostPermission: false,
    hasClientId: false,
    manifestConfigured: false,
    redirectUrl: ''
  },
  todoistAuthStatus: {
    connected: false,
    mode: null,
    hasApiPermission: false,
    hasOAuthPermissions: false,
    hasClientId: false,
    redirectUrl: ''
  },
  syncingKeys: new Set(),

  // Composer draft state
  draftConfidence: 1.0,
  draftTags: [],
  draftSourceQuote: null,
  draftFromVoice: false,

  // Screenshot crop state (ephemeral RAM-only via chrome.storage.session)
  activeCropSession: null,
  cropContext: null,
  isAnalyzingCrop: false,

  // Voice capture state
  isRecordingVoice: false,
  isFlushingVoice: false,

  // Active browser tab context
  tabInfo: {
    tabId: null,
    url: null,
    domain: null,
    restricted: false,
    restrictionReason: '',
    hasSelection: false,
    selectionPreview: ''
  },

  // Scan Page state
  isScanning: false,
  scanDrafts: [],
  scanTierLabel: '',
  scanSourceDomain: null,
  interruptedPayload: null,

  // Classic Recall & Briefing state
  recallQuery: '',
  recallFilter: 'all',
  briefingCompletedOpen: false
};

/** Active AbortController for cancelling an in-flight Scan Page request. */
let activeScanAbort = null;

/** Active AbortController for cancelling an in-flight Screenshot Vision AI request. */
let activeCropAbort = null;

/** Active Web Speech API controller state. */
let activeRecognition = null;
let activeVoiceStopPromise = null;
let voiceAutoStopTimer = null;
let voiceTickerInterval = null;
let voiceStartedAt = 0;
let voiceBaseText = '';
let voiceFinalText = '';
let voiceInterimText = '';

/** Monotonic generation counter preventing stale async voice/crop writes after Clear/Save. */
let draftGeneration = 0;

const dom = {
  srAnnouncer: document.getElementById('sr-announcer'),

  // Header & Mode controls
  omniboxSearchToggle: document.getElementById('omnibox-search-toggle'),
  toggleUiMode: document.getElementById('toggle-ui-mode'),
  settingsToggle: document.getElementById('settings-toggle'),
  settingsPanel: document.getElementById('settings-panel'),
  settingUiMode: document.getElementById('setting-ui-mode'),
  shortcutsSummary: document.getElementById('shortcuts-summary'),
  openShortcutsBtn: document.getElementById('open-shortcuts-btn'),

  // Preferences controls
  settingDefaultPriority: document.getElementById('setting-default-priority'),
  settingAutoBadge: document.getElementById('setting-auto-badge'),
  aiStatusBadge: document.getElementById('ai-status-badge'),
  settingForceOffline: document.getElementById('setting-force-offline'),
  settingByokEnabled: document.getElementById('setting-byok-enabled'),
  byokConfigFields: document.getElementById('byok-config-fields'),
  settingByokEndpoint: document.getElementById('setting-byok-endpoint'),
  settingByokModel: document.getElementById('setting-byok-model'),
  settingByokKey: document.getElementById('setting-byok-key'),
  byokPermBadge: document.getElementById('byok-perm-badge'),
  grantByokBtn: document.getElementById('grant-byok-btn'),
  saveByokBtn: document.getElementById('save-byok-btn'),
  byokFeedback: document.getElementById('byok-feedback'),

  // Sync & Data Preferences
  googleStatusBadge: document.getElementById('google-status-badge'),
  toggleGoogleConfigBtn: document.getElementById('toggle-google-config-btn'),
  googleConfigFields: document.getElementById('google-config-fields'),
  googleConfigNote: document.getElementById('google-config-note'),
  googleClientIdGroup: document.getElementById('google-client-id-group'),
  settingGoogleClientId: document.getElementById('setting-google-client-id'),
  googleRedirectHint: document.getElementById('google-redirect-hint'),
  googlePermBadge: document.getElementById('google-perm-badge'),
  connectGoogleBtn: document.getElementById('connect-google-btn'),
  disconnectGoogleBtn: document.getElementById('disconnect-google-btn'),
  googleFeedback: document.getElementById('google-feedback'),

  todoistStatusBadge: document.getElementById('todoist-status-badge'),
  toggleTodoistConfigBtn: document.getElementById('toggle-todoist-config-btn'),
  todoistConfigFields: document.getElementById('todoist-config-fields'),
  settingTodoistToken: document.getElementById('setting-todoist-token'),
  saveTodoistTokenBtn: document.getElementById('save-todoist-token-btn'),
  settingTodoistClientId: document.getElementById('setting-todoist-client-id'),
  connectTodoistOAuthBtn: document.getElementById('connect-todoist-oauth-btn'),
  todoistRedirectHint: document.getElementById('todoist-redirect-hint'),
  todoistPermBadge: document.getElementById('todoist-perm-badge'),
  disconnectTodoistBtn: document.getElementById('disconnect-todoist-btn'),
  todoistFeedback: document.getElementById('todoist-feedback'),

  settingAutoDeleteArchived: document.getElementById('setting-auto-delete-archived'),
  exportJsonBtn: document.getElementById('export-json-btn'),
  wipeDataBtn: document.getElementById('wipe-data-btn'),
  wipeConfirmBox: document.getElementById('wipe-confirm-box'),
  cancelWipeBtn: document.getElementById('cancel-wipe-btn'),
  confirmWipeBtn: document.getElementById('confirm-wipe-btn'),
  settingsDataFeedback: document.getElementById('settings-data-feedback'),

  // Classic Tabs & Panels
  classicTopNav: document.getElementById('classic-top-nav'),
  tabButtons: Array.from(document.querySelectorAll('.capsule-tab[data-tab]')),
  panelScan: document.getElementById('panel-scan'),
  panelClip: document.getElementById('panel-clip'),
  panelRecall: document.getElementById('panel-recall'),
  panelBriefing: document.getElementById('panel-briefing'),
  scanDraftBadge: document.getElementById('scan-draft-badge'),
  recallCount: document.getElementById('recall-count'),
  briefingCount: document.getElementById('briefing-count'),

  // Omnibox Search, Scan Bar & Unified Feed
  omniboxSearchBar: document.getElementById('omnibox-search-bar'),
  omniboxSearchInput: document.getElementById('omnibox-search-input'),
  omniboxSearchClear: document.getElementById('omnibox-search-clear'),
  omniboxScanBar: document.getElementById('omnibox-scan-bar'),
  omniboxScanBtn: document.getElementById('omnibox-scan-btn'),
  omniboxScanLabel: document.getElementById('omnibox-scan-label'),
  omniboxScanMeta: document.getElementById('omnibox-scan-meta'),
  omniboxFeed: document.getElementById('omnibox-feed'),
  omniboxItemsList: document.getElementById('omnibox-items-list'),

  // Scan Page elements (shared Single-DOM)
  scanResumeBanner: document.getElementById('scan-resume-banner'),
  resumeSub: document.getElementById('resume-sub'),
  resumeScanBtn: document.getElementById('resume-scan-btn'),
  dismissResumeBtn: document.getElementById('dismiss-resume-btn'),
  scanLaunchCard: document.getElementById('scan-launch-card'),
  scanContextPill: document.getElementById('scan-context-pill'),
  scanHeading: document.getElementById('scan-heading'),
  scanCopy: document.getElementById('scan-copy'),
  scanPageBtn: document.getElementById('scan-page-btn'),
  jumpToClipBtn: document.getElementById('jump-to-clip-btn'),
  scanProgressCard: document.getElementById('scan-progress-card'),
  scanProgressTitle: document.getElementById('scan-progress-title'),
  scanProgressSub: document.getElementById('scan-progress-sub'),
  scanDownloadTrack: document.getElementById('scan-download-track'),
  scanDownloadFill: document.getElementById('scan-download-fill'),
  cancelScanBtn: document.getElementById('cancel-scan-btn'),
  scanFeedback: document.getElementById('scan-feedback'),
  scanReviewSection: document.getElementById('scan-review-section'),
  scanResultsMeta: document.getElementById('scan-results-meta'),
  scanSelectAllBtn: document.getElementById('scan-select-all-btn'),
  scanDiscardBtn: document.getElementById('scan-discard-btn'),
  scanDraftsList: document.getElementById('scan-drafts-list'),
  saveSelectedBtn: document.getElementById('save-selected-btn'),

  // Composer elements (shared Single-DOM #item-form)
  omniboxMicBtn: document.getElementById('omnibox-mic-btn'),
  omniboxVoicePill: document.getElementById('omnibox-voice-pill'),
  omniboxVoiceTimer: document.getElementById('omnibox-voice-timer'),
  omniboxCropBtn: document.getElementById('omnibox-crop-btn'),
  clipModeStrip: document.getElementById('clip-mode-strip'),
  clipModeButtons: Array.from(document.querySelectorAll('.mode-pill[data-clip-mode]')),
  screenshotModeBox: document.getElementById('screenshot-mode-box'),
  cropEmptyBar: document.getElementById('crop-empty-bar'),
  cropEmptyCopy: document.getElementById('crop-empty-copy'),
  startCropBtn: document.getElementById('start-crop-btn'),
  cropPreviewCard: document.getElementById('crop-preview-card'),
  cropSourcePill: document.getElementById('crop-source-pill'),
  cropStatusPill: document.getElementById('crop-status-pill'),
  analyzeCropBtn: document.getElementById('analyze-crop-btn'),
  recaptureCropBtn: document.getElementById('recapture-crop-btn'),
  discardCropBtn: document.getElementById('discard-crop-btn'),
  cropPreviewImg: document.getElementById('crop-preview-img'),
  cropDownloadTrack: document.getElementById('crop-download-track'),
  cropDownloadFill: document.getElementById('crop-download-fill'),
  voiceModeBox: document.getElementById('voice-mode-box'),
  voiceDot: document.getElementById('voice-dot'),
  voiceStatusText: document.getElementById('voice-status-text'),
  voiceRecordBtn: document.getElementById('voice-record-btn'),
  voiceTimerTrack: document.getElementById('voice-timer-track'),
  voiceTimerFill: document.getElementById('voice-timer-fill'),
  itemForm: document.getElementById('item-form'),
  quickCaptureInput: document.getElementById('quick-capture-input'),
  draftMetaBar: document.getElementById('draft-meta-bar'),
  previewChips: document.getElementById('preview-chips'),
  clipConflictBanner: document.getElementById('clip-conflict-banner'),
  toggleDetailsBtn: document.getElementById('toggle-details-btn'),
  toggleDetailsLabel: document.getElementById('toggle-details-label'),
  smartFillBtn: document.getElementById('smart-fill-btn'),
  clearDraftBtn: document.getElementById('clear-draft-btn'),
  saveItemBtn: document.getElementById('save-item-btn'),
  detailsDrawer: document.getElementById('details-drawer'),
  fieldTitle: document.getElementById('field-title'),
  fieldType: document.getElementById('field-type'),
  fieldPriority: document.getElementById('field-priority'),
  fieldDueDate: document.getElementById('field-due-date'),
  fieldDueTime: document.getElementById('field-due-time'),
  fieldSubtasks: document.getElementById('field-subtasks'),
  fieldNotes: document.getElementById('field-notes'),
  clipLinkPageRow: document.getElementById('clip-link-page-row'),
  fieldLinkPage: document.getElementById('field-link-page'),
  fieldLinkPageLabel: document.getElementById('field-link-page-label'),
  formFeedback: document.getElementById('form-feedback'),
  clipSavedSummary: document.getElementById('clip-saved-summary'),
  clipItemsList: document.getElementById('clip-items-list'),

  // Classic Recall & Briefing elements
  recallSearchInput: document.getElementById('recall-search-input'),
  recallFilterStrip: document.getElementById('recall-filter-strip'),
  recallFilterButtons: Array.from(document.querySelectorAll('.filter-pill[data-recall-filter]')),
  recallItemsList: document.getElementById('recall-items-list'),
  statOpen: document.getElementById('stat-open'),
  statToday: document.getElementById('stat-today'),
  statConflictsCell: document.getElementById('stat-conflicts-cell'),
  statConflicts: document.getElementById('stat-conflicts'),
  briefingItemsList: document.getElementById('briefing-items-list')
};

/* ==========================================================================
   SHARED HELPERS & FORMATTING
   ========================================================================== */

/**
 * Notifies `background.js` to refresh per-tab toolbar badges after item mutations.
 */
function notifyBadgesChanged() {
  try {
    if (typeof chrome !== 'undefined' && chrome.runtime?.sendMessage) {
      chrome.runtime.sendMessage({ type: 'REFRESH_BADGES' }).catch(() => {});
    }
  } catch {
    // Ignore if service worker is restarting
  }
}

/**
 * Focuses the primary textarea reliably after initial layout paint.
 */
function focusPrimaryComposerInput() {
  requestAnimationFrame(() => {
    if (!dom.quickCaptureInput.hidden) {
      dom.quickCaptureInput.focus();
    }
  });
}

/**
 * Announces non-visual async status changes politely to assistive technologies.
 *
 * @param {string} message
 */
function announcePolite(message) {
  if (!dom.srAnnouncer || !message) {
    return;
  }
  dom.srAnnouncer.textContent = '';
  requestAnimationFrame(() => {
    if (dom.srAnnouncer) {
      dom.srAnnouncer.textContent = message;
    }
  });
}

/**
 * Parses a `"YYYY-MM-DD"` string into a local midnight Date.
 *
 * @param {string} isoDate
 * @returns {Date | null}
 */
function parseLocalISODate(isoDate) {
  if (!isoDate || !/^\d{4}-\d{2}-\d{2}$/.test(isoDate)) {
    return null;
  }
  const [y, m, d] = isoDate.split('-').map(Number);
  return new Date(y, m - 1, d);
}

/**
 * Formats a `"YYYY-MM-DD"` date + optional `"HH:MM"` time into calm, human-centric
 * copy (`"Today, 10:00 PM"`, `"Tomorrow, 5:00 PM"`, `"Fri, Jan 2, 9:30 AM"`).
 *
 * @param {string | null} dueDate
 * @param {string | null} dueTime
 * @returns {{ label: string | null, isOverdue: boolean }}
 */
function formatNaturalSchedule(dueDate, dueTime) {
  const timeLabel = formatClock12h(dueTime);
  if (!dueDate && !timeLabel) {
    return { label: null, isOverdue: false };
  }

  const now = new Date();
  const todayMidnight = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  let dateLabel = null;
  const isOverdue = isItemOverdueLocal(
    { status: 'open', due_date: dueDate, due_time: dueTime },
    now
  );

  if (dueDate) {
    const targetDate = parseLocalISODate(dueDate);
    if (targetDate) {
      const dayDiff = Math.round((targetDate - todayMidnight) / 86400000);

      if (dayDiff === 0) {
        dateLabel = 'Today';
      } else if (dayDiff === 1) {
        dateLabel = 'Tomorrow';
      } else if (dayDiff === -1) {
        dateLabel = 'Yesterday';
      } else if (dayDiff > 1 && dayDiff <= 6) {
        dateLabel = new Intl.DateTimeFormat('en-US', {
          weekday: 'short',
          month: 'short',
          day: 'numeric'
        }).format(targetDate);
      } else {
        const sameYear = targetDate.getFullYear() === todayMidnight.getFullYear();
        dateLabel = new Intl.DateTimeFormat(
          'en-US',
          sameYear
            ? { month: 'short', day: 'numeric' }
            : { month: 'short', day: 'numeric', year: 'numeric' }
        ).format(targetDate);
      }
    }
  }

  const combined =
    dateLabel && timeLabel ? `${dateLabel}, ${timeLabel}` : dateLabel || timeLabel;

  return { label: combined, isOverdue };
}

/**
 * Strips standalone `#hashtag` tokens from user notes so tags render cleanly as chips.
 *
 * @param {string} rawNotes
 * @returns {string | null}
 */
function cleanUserNotes(rawNotes) {
  if (!rawNotes) {
    return null;
  }
  const withoutTags = rawNotes
    .replace(/(?:^|\s)#[a-z0-9_-]{1,24}\b/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return withoutTags ? withoutTags.slice(0, 200) : null;
}

/**
 * Splits a multi-line subtasks textarea into clean step strings.
 *
 * @param {string} rawText
 * @returns {string[]}
 */
function parseSubtasksText(rawText) {
  if (!rawText) {
    return [];
  }
  return rawText
    .split(/\r?\n/)
    .map((line) => line.replace(/^\s*(?:[-*•]|\d+[.)])\s+/, '').trim())
    .filter(Boolean)
    .slice(0, 10);
}

/**
 * Opens a verified `http:` / `https:` URL in a new foreground tab.
 *
 * @param {string | null | undefined} targetUrl
 */
function openVerifiedDeepLink(targetUrl) {
  if (typeof targetUrl !== 'string' || !targetUrl.trim()) {
    return;
  }
  try {
    const parsed = new URL(targetUrl.trim());
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return;
    }
    chrome.tabs.create({ url: parsed.toString(), active: true }).catch(() => {});
  } catch {
    // Ignore malformed URLs safely
  }
}

/**
 * Triggers a clean browser file download from a `Blob` and guarantees Object URL revocation.
 *
 * @param {Blob} blob
 * @param {string} filename
 */
function triggerBlobDownload(blob, filename) {
  const objectUrl = URL.createObjectURL(blob);
  try {
    const anchor = document.createElement('a');
    anchor.href = objectUrl;
    anchor.download = filename;
    anchor.style.display = 'none';
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
  } finally {
    setTimeout(() => {
      URL.revokeObjectURL(objectUrl);
    }, 1200);
  }
}

/**
 * Downloads a strict RFC 5545 `.ics` file for a saved item or scanned draft.
 *
 * @param {Partial<Record<string, any>>} item
 */
function downloadItemAsICS(item) {
  const icsString = buildICSFileContent(item);
  const slug =
    String(item?.title || 'event')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 36) || 'event';
  const blob = new Blob([icsString], { type: 'text/calendar;charset=utf-8' });
  triggerBlobDownload(blob, `ross-${slug}.ics`);
}

/**
 * Appends a text label and an inline monochrome `<svg>` icon to an action button or chip.
 *
 * @param {HTMLElement} container
 * @param {string} label
 * @param {Parameters<typeof createIconSvg>[0]} [iconName]
 * @param {'before' | 'after'} [iconPosition]
 */
function setLabelWithOptionalIcon(container, label, iconName, iconPosition = 'after') {
  container.replaceChildren();
  const span = document.createElement('span');
  span.textContent = label;
  if (!iconName) {
    container.appendChild(span);
    return;
  }
  const icon = createIconSvg(iconName, 16);
  if (iconPosition === 'before') {
    container.append(icon, span);
  } else {
    container.append(span, icon);
  }
}

/* ==========================================================================
   SINGLE-DOM DUAL-LAYOUT STATE MACHINE (`ui_mode: "omnibox" | "classic"`)
   ========================================================================== */

/**
 * Safeguard #2: Synchronizes Single-DOM panel visibility across Quick Omnibox and
 * Classic 4-Tab modes so `#scan-progress-card` and `#scan-review-section` are never
 * trapped inside a hidden Classic panel when running in Omnibox mode, and switching
 * modes mid-draft or mid-scan preserves live DOM state cleanly.
 */
function syncLayoutVisibility() {
  const isOmnibox = state.uiMode !== 'classic';
  document.body.dataset.uiMode = isOmnibox ? 'omnibox' : 'classic';
  dom.settingUiMode.value = isOmnibox ? 'omnibox' : 'classic';

  const modeToggleLabel = isOmnibox
    ? 'Switch to Classic 4-tab view'
    : 'Switch to Quick Omnibox view';
  dom.toggleUiMode.setAttribute('aria-label', modeToggleLabel);
  dom.toggleUiMode.title = modeToggleLabel;

  const hasCrop = Boolean(state.activeCropSession?.croppedDataUrl);

  if (isOmnibox) {
    dom.panelClip.hidden = false;

    const hasInlineScanContent = Boolean(
      state.isScanning ||
        state.scanDrafts.length > 0 ||
        state.interruptedPayload ||
        !dom.scanFeedback.hidden
    );
    dom.panelScan.hidden = !hasInlineScanContent;
    dom.panelRecall.hidden = true;
    dom.panelBriefing.hidden = true;
    dom.omniboxFeed.hidden = false;
    dom.omniboxSearchBar.hidden = !state.omniboxSearchOpen;
    dom.omniboxSearchToggle.setAttribute('aria-expanded', String(state.omniboxSearchOpen));

    dom.screenshotModeBox.hidden = !hasCrop;
    dom.cropPreviewCard.hidden = !hasCrop;
    dom.quickCaptureInput.hidden = false;
    dom.quickCaptureInput.placeholder = state.isRecordingVoice
      ? 'Listening — speak naturally...'
      : hasCrop
        ? 'Edit extracted task or press Enter to save...'
        : 'Write, paste, or dictate a task...';
  } else {
    for (const btn of dom.tabButtons) {
      const isTarget = btn.dataset.tab === state.activeTab;
      btn.classList.toggle('is-active', isTarget);
      btn.setAttribute('aria-selected', String(isTarget));
    }

    dom.panelScan.hidden = state.activeTab !== 'scan';
    dom.panelClip.hidden = state.activeTab !== 'clip';
    dom.panelRecall.hidden = state.activeTab !== 'recall';
    dom.panelBriefing.hidden = state.activeTab !== 'briefing';
    dom.omniboxFeed.hidden = true;
    dom.omniboxSearchBar.hidden = true;

    dom.screenshotModeBox.hidden = state.clipMode !== 'screenshot';
    dom.cropEmptyBar.hidden = hasCrop;
    dom.cropPreviewCard.hidden = !hasCrop;
    dom.voiceModeBox.hidden = state.clipMode !== 'voice';

    if (state.clipMode === 'screenshot') {
      dom.quickCaptureInput.hidden = !hasCrop;
      dom.quickCaptureInput.placeholder = hasCrop
        ? 'Edit extracted task or type a title...'
        : 'Add a task or deadline...';
    } else if (state.clipMode === 'voice') {
      dom.quickCaptureInput.hidden = false;
      dom.quickCaptureInput.placeholder = 'Live transcript appears here — edit anytime...';
    } else {
      dom.quickCaptureInput.hidden = false;
      dom.quickCaptureInput.placeholder = 'Add a task or deadline...';
    }
  }
}

/**
 * Switches between `"omnibox"` and `"classic"` modes without resetting `#item-form`,
 * active voice transcripts, cropped snippets, or scanned page drafts.
 *
 * @param {'omnibox' | 'classic'} nextMode
 * @param {{ persist?: boolean }} [options]
 */
async function setUiMode(nextMode, { persist = true } = {}) {
  const normalized = nextMode === 'classic' ? 'classic' : 'omnibox';
  const prevMode = state.uiMode;
  state.uiMode = normalized;

  if (normalized === 'classic' && prevMode !== 'classic') {
    // Preserve active scan or active multimodal capture cleanly when entering Classic view
    if (state.isScanning || state.scanDrafts.length > 0 || state.interruptedPayload) {
      state.activeTab = 'scan';
    } else if (state.activeCropSession?.croppedDataUrl) {
      state.activeTab = 'clip';
      state.clipMode = 'screenshot';
    } else if (state.isRecordingVoice) {
      state.activeTab = 'clip';
      state.clipMode = 'voice';
    } else {
      state.activeTab = 'clip';
    }
    syncClassicModePills();
  }

  syncLayoutVisibility();
  renderScanHeroState();
  renderVoiceModeUI();
  renderDraftPreviewChips();

  if (persist) {
    state.settings = await saveSettings({ ui_mode: normalized });
  }

  if (normalized === 'omnibox') {
    focusPrimaryComposerInput();
  }
}

/* ==========================================================================
   EPHEMERAL SESSION STORAGE (`chrome.storage.session`)
   ========================================================================== */

async function readScanSession() {
  if (!chrome.storage?.session) {
    return null;
  }
  try {
    const stored = await chrome.storage.session.get(SCAN_SESSION_KEY);
    return stored?.[SCAN_SESSION_KEY] || null;
  } catch {
    return null;
  }
}

async function writeScanSession(payload) {
  if (!chrome.storage?.session) {
    return;
  }
  try {
    if (!payload) {
      await chrome.storage.session.remove(SCAN_SESSION_KEY);
    } else {
      await chrome.storage.session.set({ [SCAN_SESSION_KEY]: payload });
    }
  } catch {
    // Ignore ephemeral session storage errors quietly
  }
}

function persistReviewDraftsToSession() {
  if (!state.scanDrafts.length) {
    writeScanSession(null);
    return;
  }
  writeScanSession({
    status: 'review',
    tierLabel: state.scanTierLabel,
    sourceDomain: state.scanSourceDomain,
    drafts: state.scanDrafts,
    updatedAt: Date.now()
  });
}

async function readCropSession() {
  if (!chrome.storage?.session) {
    return null;
  }
  try {
    const stored = await chrome.storage.session.get(CLIP_CROP_SESSION_KEY);
    return stored?.[CLIP_CROP_SESSION_KEY] || null;
  } catch {
    return null;
  }
}

async function writeCropSession(payload) {
  if (!chrome.storage?.session) {
    return;
  }
  try {
    if (!payload) {
      await chrome.storage.session.remove(CLIP_CROP_SESSION_KEY);
    } else {
      await chrome.storage.session.set({ [CLIP_CROP_SESSION_KEY]: payload });
    }
  } catch {
    // Ignore ephemeral session storage errors quietly
  }
}

/* ==========================================================================
   PREFERENCES, KEYBOARD SHORTCUTS & BYOK PERMISSIONS
   ========================================================================== */

/**
 * Reads active shortcut bindings from `chrome.commands.getAll()` for Preferences display.
 */
async function refreshShortcutsUI() {
  if (typeof chrome === 'undefined' || !chrome.commands?.getAll) {
    return;
  }
  try {
    const commands = await chrome.commands.getAll();
    const openCmd = commands.find((c) => c.name === '_execute_action');
    const cropCmd = commands.find((c) => c.name === 'quick-crop');
    const openKey = openCmd?.shortcut || 'Unassigned';
    const cropKey = cropCmd?.shortcut || 'Unassigned';
    dom.shortcutsSummary.textContent = `${openKey} open · ${cropKey} crop`;
  } catch {
    // Keep default fallback label if commands API is unavailable
  }
}

function handleOpenShortcutsPage() {
  try {
    chrome.tabs.create({ url: 'chrome://extensions/shortcuts', active: true }).catch(() => {});
  } catch {
    // Ignore if blocked by environment
  }
}

let byokFeedbackTimer = null;
function showByokFeedback(message, isError = false) {
  if (byokFeedbackTimer) {
    clearTimeout(byokFeedbackTimer);
  }
  dom.byokFeedback.textContent = message;
  dom.byokFeedback.classList.toggle('is-error', isError);
  dom.byokFeedback.hidden = false;

  if (!isError) {
    byokFeedbackTimer = setTimeout(() => {
      dom.byokFeedback.hidden = true;
    }, 2800);
  }
}

async function refreshRouterAndPermissionUI() {
  const status = await getAIRouterStatus(state.settings);
  dom.aiStatusBadge.textContent = status.badgeLabel;

  dom.byokConfigFields.hidden = !dom.settingByokEnabled.checked;

  const endpointCandidate = dom.settingByokEndpoint.value.trim() || state.settings.byok_endpoint;
  const parsedEndpoint = parseBYOKEndpoint(endpointCandidate);

  if (!dom.settingByokEnabled.checked) {
    dom.byokPermBadge.textContent = 'Disabled';
    dom.byokPermBadge.className = 'status-pill status-pill-muted';
    dom.grantByokBtn.hidden = true;
    return;
  }

  if (!parsedEndpoint) {
    dom.byokPermBadge.textContent = 'Enter https:// URL';
    dom.byokPermBadge.className = 'status-pill status-pill-muted';
    dom.grantByokBtn.hidden = true;
    return;
  }

  let hasPerm = false;
  try {
    hasPerm = await chrome.permissions.contains({ origins: [parsedEndpoint.originPattern] });
  } catch {
    hasPerm = false;
  }

  if (hasPerm) {
    dom.byokPermBadge.textContent = 'Host access active';
    dom.byokPermBadge.className = 'status-pill';
    dom.grantByokBtn.hidden = true;
  } else {
    dom.byokPermBadge.textContent = 'Host access needed';
    dom.byokPermBadge.className = 'status-pill status-pill-warn';
    dom.grantByokBtn.hidden = false;
  }
}

function handleSaveBYOKClick() {
  const enabled = dom.settingByokEnabled.checked;
  const endpoint = dom.settingByokEndpoint.value.trim();
  const model = dom.settingByokModel.value.trim();
  const apiKey = dom.settingByokKey.value.trim();

  const parsedEndpoint = endpoint ? parseBYOKEndpoint(endpoint) : null;
  if (enabled && (!parsedEndpoint || !apiKey)) {
    showByokFeedback('Enter a valid https:// endpoint URL and API key.', true);
    return;
  }

  const nextSettings = {
    ...DEFAULT_SETTINGS,
    ...(state.settings || {}),
    byok_enabled: enabled,
    byok_endpoint: endpoint,
    byok_model: model,
    byok_api_key: apiKey
  };
  state.settings = nextSettings;
  chrome.storage.local.set({ settings: nextSettings }).catch(() => {});

  if (enabled && parsedEndpoint && chrome.permissions?.request) {
    chrome.permissions
      .request({ origins: [parsedEndpoint.originPattern] })
      .then((granted) => {
        refreshRouterAndPermissionUI();
        showByokFeedback(
          granted
            ? 'Saved & host access granted.'
            : 'Saved. Click "Grant access" to allow cloud requests.',
          !granted
        );
      })
      .catch(() => {
        refreshRouterAndPermissionUI();
      });
  } else {
    refreshRouterAndPermissionUI();
    showByokFeedback('Preferences saved.');
  }
}

function handleGrantBYOKClick() {
  const endpoint = dom.settingByokEndpoint.value.trim() || state.settings?.byok_endpoint || '';
  const parsedEndpoint = parseBYOKEndpoint(endpoint);
  if (!parsedEndpoint || !chrome.permissions?.request) {
    showByokFeedback('Enter a valid https:// endpoint URL first.', true);
    return;
  }

  chrome.permissions
    .request({ origins: [parsedEndpoint.originPattern] })
    .then((granted) => {
      refreshRouterAndPermissionUI();
      showByokFeedback(
        granted ? 'Host access granted.' : 'Host permission was not granted.',
        !granted
      );
    })
    .catch(() => {
      refreshRouterAndPermissionUI();
    });
}

/* --------------------------------------------------------------------------
   CONNECTED ACCOUNTS, JSON EXPORT & TWO-STEP WIPE IN PREFERENCES
   -------------------------------------------------------------------------- */

function showTransientFeedback(el, message, isError = false) {
  if (!el) {
    return;
  }
  el.textContent = message;
  el.classList.toggle('is-error', isError);
  el.hidden = false;
  if (!isError) {
    setTimeout(() => {
      el.hidden = true;
    }, 3000);
  }
}

async function refreshSyncAccountsUI() {
  const [googleStatus, todoistStatus] = await Promise.all([
    getGoogleAuthStatus(state.settings),
    getTodoistAuthStatus(state.settings)
  ]);

  state.googleAuthStatus = googleStatus;
  state.todoistAuthStatus = todoistStatus;

  dom.googleClientIdGroup.hidden = googleStatus.manifestConfigured;
  if (googleStatus.redirectUrl && !googleStatus.manifestConfigured) {
    dom.googleRedirectHint.textContent = `Authorized redirect URI: ${googleStatus.redirectUrl}`;
  } else {
    dom.googleRedirectHint.textContent = '';
  }

  if (googleStatus.connected) {
    dom.googleStatusBadge.textContent = 'API connected';
    dom.googleStatusBadge.className = 'status-pill';
    dom.googlePermBadge.textContent =
      googleStatus.mode === 'chrome_identity' ? 'Chrome Identity active' : 'OAuth token active';
    dom.googlePermBadge.className = 'status-pill';
    dom.connectGoogleBtn.textContent = 'Reconnect';
    dom.disconnectGoogleBtn.hidden = false;
  } else if (googleStatus.expired) {
    dom.googleStatusBadge.textContent = 'Session expired';
    dom.googleStatusBadge.className = 'status-pill status-pill-warn';
    dom.googlePermBadge.textContent = 'Reconnect needed';
    dom.googlePermBadge.className = 'status-pill status-pill-warn';
    dom.connectGoogleBtn.textContent = 'Reconnect Google';
    dom.disconnectGoogleBtn.hidden = false;
  } else {
    dom.googleStatusBadge.textContent = 'Link & .ics';
    dom.googleStatusBadge.className = 'status-pill status-pill-muted';
    dom.googlePermBadge.textContent = googleStatus.hasHostPermission
      ? 'Host access active'
      : 'Zero-auth ready';
    dom.googlePermBadge.className = 'status-pill status-pill-muted';
    dom.connectGoogleBtn.textContent = 'Connect Google';
    dom.disconnectGoogleBtn.hidden = true;
  }

  if (todoistStatus.redirectUrl) {
    dom.todoistRedirectHint.textContent = `OAuth redirect URI: ${todoistStatus.redirectUrl}`;
  } else {
    dom.todoistRedirectHint.textContent = '';
  }

  if (todoistStatus.connected) {
    dom.todoistStatusBadge.textContent = 'Connected';
    dom.todoistStatusBadge.className = 'status-pill';
    dom.todoistPermBadge.textContent =
      todoistStatus.mode === 'oauth' ? 'OAuth PKCE active' : 'API token active';
    dom.todoistPermBadge.className = 'status-pill';
    dom.disconnectTodoistBtn.hidden = false;
  } else {
    dom.todoistStatusBadge.textContent = 'Not connected';
    dom.todoistStatusBadge.className = 'status-pill status-pill-muted';
    dom.todoistPermBadge.textContent = todoistStatus.hasApiPermission
      ? 'Host access active'
      : 'Not configured';
    dom.todoistPermBadge.className = 'status-pill status-pill-muted';
    dom.disconnectTodoistBtn.hidden = true;
  }
}

function handleConnectGoogleClick() {
  const clientId = dom.settingGoogleClientId.value.trim();
  const manifestConfigured = state.googleAuthStatus.manifestConfigured;

  if (!manifestConfigured && !clientId) {
    showTransientFeedback(
      dom.googleFeedback,
      'Enter a Google OAuth Client ID first (or use "Calendar" and ".ics" on any task with zero setup).',
      true
    );
    return;
  }

  const nextSettings = {
    ...DEFAULT_SETTINGS,
    ...(state.settings || {}),
    google_client_id: clientId
  };
  state.settings = nextSettings;
  chrome.storage.local.set({ settings: nextSettings }).catch(() => {});

  if (!chrome.permissions?.request) {
    return;
  }

  chrome.permissions
    .request({ origins: [...GOOGLE_CALENDAR_ORIGINS] })
    .then(async (granted) => {
      if (!granted) {
        await refreshSyncAccountsUI();
        showTransientFeedback(dom.googleFeedback, 'Google host access was not granted.', true);
        return;
      }
      showTransientFeedback(dom.googleFeedback, 'Opening Google sign-in...');
      const res = await chrome.runtime.sendMessage({ type: 'CONNECT_GOOGLE_CALENDAR' });
      await refreshSyncAccountsUI();
      renderAllViews();
      if (res?.ok) {
        showTransientFeedback(dom.googleFeedback, 'Google Calendar connected.');
      } else {
        showTransientFeedback(
          dom.googleFeedback,
          res?.error || 'Could not connect Google Calendar.',
          true
        );
      }
    })
    .catch((err) => {
      showTransientFeedback(dom.googleFeedback, err?.message || 'Google connect error.', true);
    });
}

async function handleDisconnectGoogleClick() {
  await chrome.runtime.sendMessage({ type: 'DISCONNECT_GOOGLE_CALENDAR' }).catch(() => {});
  await refreshSyncAccountsUI();
  renderAllViews();
  showTransientFeedback(dom.googleFeedback, 'Disconnected Google Calendar.');
}

function handleSaveTodoistTokenClick() {
  const token = dom.settingTodoistToken.value.trim();
  if (!token) {
    showTransientFeedback(dom.todoistFeedback, 'Paste a Todoist API token first.', true);
    return;
  }

  chrome.storage.local
    .set({
      [TODOIST_AUTH_STORAGE_KEY]: {
        mode: 'token',
        access_token: token,
        token_type: 'Bearer',
        connected_at: new Date().toISOString()
      }
    })
    .catch(() => {});

  if (!chrome.permissions?.request) {
    return;
  }

  chrome.permissions
    .request({ origins: [TODOIST_API_ORIGIN] })
    .then(async (granted) => {
      dom.settingTodoistToken.value = '';
      await refreshSyncAccountsUI();
      renderAllViews();
      if (granted) {
        chrome.runtime.sendMessage({ type: 'FLUSH_SYNC_QUEUE', forceImmediate: true }).catch(() => {});
        showTransientFeedback(dom.todoistFeedback, 'Todoist token saved & ready.');
      } else {
        showTransientFeedback(
          dom.todoistFeedback,
          'Token saved — click Save token again to grant api.todoist.com host access.',
          true
        );
      }
    })
    .catch(() => {
      refreshSyncAccountsUI();
    });
}

function handleConnectTodoistOAuthClick() {
  const clientId = dom.settingTodoistClientId.value.trim();
  if (!clientId) {
    showTransientFeedback(
      dom.todoistFeedback,
      'Enter a Todoist OAuth Client ID (or paste a Personal API Token above).',
      true
    );
    return;
  }

  const nextSettings = {
    ...DEFAULT_SETTINGS,
    ...(state.settings || {}),
    todoist_client_id: clientId
  };
  state.settings = nextSettings;
  chrome.storage.local.set({ settings: nextSettings }).catch(() => {});

  if (!chrome.permissions?.request) {
    return;
  }

  chrome.permissions
    .request({ origins: [...TODOIST_OAUTH_ORIGINS] })
    .then(async (granted) => {
      if (!granted) {
        await refreshSyncAccountsUI();
        showTransientFeedback(
          dom.todoistFeedback,
          'Todoist host permissions (api.todoist.com & todoist.com) are required for OAuth.',
          true
        );
        return;
      }
      showTransientFeedback(dom.todoistFeedback, 'Opening Todoist sign-in...');
      const res = await chrome.runtime.sendMessage({ type: 'CONNECT_TODOIST_OAUTH' });
      await refreshSyncAccountsUI();
      renderAllViews();
      if (res?.ok) {
        chrome.runtime.sendMessage({ type: 'FLUSH_SYNC_QUEUE', forceImmediate: true }).catch(() => {});
        showTransientFeedback(dom.todoistFeedback, 'Todoist connected via OAuth PKCE.');
      } else {
        showTransientFeedback(
          dom.todoistFeedback,
          res?.error || 'Could not complete Todoist OAuth.',
          true
        );
      }
    })
    .catch((err) => {
      showTransientFeedback(dom.todoistFeedback, err?.message || 'Todoist connect error.', true);
    });
}

async function handleDisconnectTodoistClick() {
  await chrome.runtime.sendMessage({ type: 'DISCONNECT_TODOIST' }).catch(() => {});
  await refreshSyncAccountsUI();
  renderAllViews();
  showTransientFeedback(dom.todoistFeedback, 'Disconnected Todoist.');
}

async function handleExportJsonClick() {
  try {
    const payload = await buildSanitizedExportPayload();
    const jsonBytes = JSON.stringify(payload, null, 2);
    const blob = new Blob([jsonBytes], { type: 'application/json;charset=utf-8' });
    const dateStamp = formatLocalDate(new Date());
    triggerBlobDownload(blob, `ross-backup-${dateStamp}.json`);
    showTransientFeedback(dom.settingsDataFeedback, 'Exported local JSON backup.');
  } catch (error) {
    showTransientFeedback(
      dom.settingsDataFeedback,
      error?.message || 'Unable to export local data.',
      true
    );
  }
}

async function handleConfirmWipeClick() {
  dom.confirmWipeBtn.disabled = true;
  dom.confirmWipeBtn.textContent = 'Wiping...';

  try {
    if (state.isRecordingVoice) {
      await stopVoiceRecording({ skipAIRefine: true });
    }
    const res = await chrome.runtime.sendMessage({ type: 'WIPE_ALL_LOCAL_DATA' });
    if (!res?.ok) {
      throw new Error(res?.error || 'Wipe failed.');
    }

    state.settings = res.settings || { ...DEFAULT_SETTINGS };
    state.scanDrafts = [];
    state.scanTierLabel = '';
    state.interruptedPayload = null;
    state.syncingKeys.clear();
    state.expandedItemIds.clear();
    state.editingItemId = null;

    await clearCropSessionState();
    resetCaptureForm();

    dom.settingUiMode.value = state.settings.ui_mode || 'omnibox';
    dom.settingDefaultPriority.value = state.settings.default_priority;
    dom.settingAutoBadge.checked = state.settings.auto_badge !== false;
    dom.settingForceOffline.checked = Boolean(state.settings.force_offline_parser);
    dom.settingByokEnabled.checked = false;
    dom.settingByokEndpoint.value = '';
    dom.settingByokModel.value = '';
    dom.settingByokKey.value = '';
    dom.byokConfigFields.hidden = true;
    dom.settingGoogleClientId.value = '';
    dom.settingTodoistToken.value = '';
    dom.settingTodoistClientId.value = '';
    dom.settingAutoDeleteArchived.checked = false;
    dom.wipeConfirmBox.hidden = true;
    dom.wipeDataBtn.setAttribute('aria-expanded', 'false');
    dom.scanFeedback.hidden = true;

    await setUiMode(state.settings.ui_mode || 'omnibox', { persist: false });
    await refreshItemsFromDB();
    renderScanHeroState();
    renderBatchReviewSection();
    await refreshRouterAndPermissionUI();
    await refreshSyncAccountsUI();

    showTransientFeedback(dom.settingsDataFeedback, 'All local data has been erased.');
  } catch (error) {
    showTransientFeedback(
      dom.settingsDataFeedback,
      error?.message || 'Unable to wipe data.',
      true
    );
  } finally {
    dom.confirmWipeBtn.disabled = false;
    dom.confirmWipeBtn.textContent = 'Confirm wipe';
  }
}

/* ==========================================================================
   ACTIVE TAB CONTEXT & RESTRICTED-PAGE DETECTION
   ========================================================================== */

function classifyTabUrlRestriction(rawUrl) {
  if (!rawUrl) {
    return {
      restricted: true,
      reason: 'Open a webpage first to scan it, or write a task above.'
    };
  }

  try {
    const parsed = new URL(rawUrl);
    if (
      parsed.protocol === 'chrome:' ||
      parsed.protocol === 'edge:' ||
      parsed.protocol === 'about:' ||
      parsed.protocol === 'chrome-extension:' ||
      parsed.protocol === 'view-source:'
    ) {
      return {
        restricted: true,
        reason: 'Chrome blocks extensions from reading internal browser pages.'
      };
    }

    if (
      parsed.hostname === 'chromewebstore.google.com' ||
      (parsed.hostname === 'chrome.google.com' && parsed.pathname.startsWith('/webstore'))
    ) {
      return {
        restricted: true,
        reason: 'Chrome protects the Chrome Web Store from page scanning.'
      };
    }

    if (/\.pdf(?:$|\?)/i.test(parsed.pathname)) {
      return {
        restricted: true,
        reason: 'Built-in PDF viewers cannot be scanned directly. Paste text into Ross instead.'
      };
    }

    if (
      parsed.protocol !== 'http:' &&
      parsed.protocol !== 'https:' &&
      parsed.protocol !== 'file:'
    ) {
      return {
        restricted: true,
        reason: 'This tab type cannot be scanned directly.'
      };
    }

    return { restricted: false, reason: '' };
  } catch {
    return {
      restricted: true,
      reason: 'Unable to read this tab address.'
    };
  }
}

async function queryActiveTabContentScript(tabId, message) {
  await chrome.scripting.executeScript({
    target: { tabId },
    files: ['content_script.js']
  });
  return chrome.tabs.sendMessage(tabId, message);
}

/**
 * Applies a queried `chrome.tabs.Tab` object to `state.tabInfo` and updates
 * contextual page-link, Scan, and Crop controls synchronously without waiting on IPC.
 *
 * @param {chrome.tabs.Tab | null | undefined} tab
 */
function applyBasicActiveTabInfo(tab) {
  if (!tab || typeof tab.id !== 'number') {
    state.tabInfo = {
      ...state.tabInfo,
      tabId: null,
      url: null,
      domain: null,
      restricted: true,
      restrictionReason: 'Open a webpage first.'
    };
    renderScanHeroState();
    renderScreenshotModeUI();
    return;
  }

  const check = classifyTabUrlRestriction(tab.url);
  const domain = normalizeDomain(tab.url);
  state.tabInfo = {
    ...state.tabInfo,
    tabId: tab.id,
    url: tab.url || null,
    domain,
    restricted: check.restricted,
    restrictionReason: check.reason || ''
  };

  const canLinkPage = Boolean(!check.restricted && normalizePageMatchKey(tab.url));
  if (!state.cropContext?.sourceUrl) {
    dom.clipLinkPageRow.hidden = !canLinkPage;
    if (canLinkPage && domain) {
      dom.fieldLinkPageLabel.textContent = `Link to this page (${domain})`;
    }
  }

  renderScanHeroState(check.reason);
  renderScreenshotModeUI();
}

/**
 * Lightweight active-tab URL read on popup open for contextual Recall, Smart Feed
 * `"On this page"`, and Omnibox Crop/Scan button states.
 */
async function syncBasicActiveTabContext() {
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    applyBasicActiveTabInfo(tab);
  } catch {
    // Ignore tab query errors quietly
  }
}

/**
 * Non-blocking selection check on eligible webpages so the Omnibox scan bar adapts
 * smoothly to `"Scan selected text"` when text is highlighted on the active page.
 */
async function probeActiveTabSelectionQuietly() {
  if (state.tabInfo.restricted || typeof state.tabInfo.tabId !== 'number') {
    return;
  }
  try {
    const preview = await queryActiveTabContentScript(state.tabInfo.tabId, {
      type: 'GET_SELECTION_PREVIEW'
    });
    state.tabInfo = {
      ...state.tabInfo,
      url: preview?.url || state.tabInfo.url,
      domain: normalizeDomain(preview?.domain || state.tabInfo.url),
      hasSelection: Boolean(preview?.hasSelection),
      selectionPreview: preview?.selectionPreview || ''
    };
    renderScanHeroState();
  } catch {
    // Tab prevented script injection (e.g., restricted file viewer); mute scan cleanly
    state.tabInfo.restricted = true;
    renderScanHeroState('Chrome prevented script access on this tab.');
    renderScreenshotModeUI();
  }
}

/**
 * Full active-tab inspection when opening the Classic `Scan` tab.
 */
async function inspectActiveTabForScanUI() {
  await syncBasicActiveTabContext();
  if (!state.tabInfo.restricted) {
    await probeActiveTabSelectionQuietly();
  }
}

/**
 * Synchronizes both the Omnibox contextual scan bar (`#omnibox-scan-btn`) AND
 * the Classic `Scan` hero card (`#scan-launch-card`).
 *
 * @param {string} [restrictionReason]
 */
function renderScanHeroState(restrictionReason = '') {
  dom.scanResumeBanner.hidden = !state.interruptedPayload || state.isScanning;
  if (state.interruptedPayload?.domain) {
    dom.resumeSub.textContent = `Saved snapshot from ${state.interruptedPayload.domain}`;
  }

  dom.scanProgressCard.hidden = !state.isScanning;
  dom.scanLaunchCard.hidden = state.isScanning;

  // 1. Update Omnibox contextual scan bar
  if (state.isScanning) {
    dom.omniboxScanBtn.disabled = true;
    dom.omniboxScanLabel.textContent = 'Scanning page...';
    dom.omniboxScanMeta.textContent = state.tabInfo.domain || '';
  } else if (state.tabInfo.restricted) {
    dom.omniboxScanBtn.disabled = true;
    dom.omniboxScanLabel.textContent = 'Page scan unavailable on this tab';
    dom.omniboxScanMeta.textContent = '';
  } else if (state.tabInfo.hasSelection) {
    dom.omniboxScanBtn.disabled = false;
    dom.omniboxScanLabel.textContent = 'Scan selected text';
    dom.omniboxScanMeta.textContent = state.tabInfo.domain || 'Highlighted text';
  } else {
    dom.omniboxScanBtn.disabled = false;
    dom.omniboxScanLabel.textContent =
      state.scanDrafts.length > 0 ? 'Scan this page again' : 'Scan this page';
    dom.omniboxScanMeta.textContent = state.tabInfo.domain || '';
  }

  // 2. Update Classic Scan launch hero card
  if (state.tabInfo.restricted) {
    dom.scanContextPill.textContent = 'Protected tab';
    dom.scanContextPill.className = 'status-pill status-pill-muted';
    dom.scanHeading.textContent = "Can't scan this tab";
    dom.scanCopy.textContent =
      restrictionReason ||
      state.tabInfo.restrictionReason ||
      'Chrome blocks scanning on internal browser pages. You can still add tasks manually.';
    dom.scanPageBtn.textContent = 'Unavailable on this tab';
    dom.scanPageBtn.disabled = true;
    dom.jumpToClipBtn.hidden = false;
    syncLayoutVisibility();
    return;
  }

  dom.jumpToClipBtn.hidden = true;
  dom.scanPageBtn.disabled = false;
  dom.scanContextPill.className = 'status-pill';

  if (state.tabInfo.hasSelection) {
    dom.scanContextPill.textContent = `${state.tabInfo.domain || 'Current page'} · Selected text`;
    dom.scanHeading.textContent = 'Scan selected text';
    dom.scanCopy.textContent = `Pull tasks and dates from your selection: "${state.tabInfo.selectionPreview}${state.tabInfo.selectionPreview.length >= 88 ? '...' : ''}"`;
    dom.scanPageBtn.textContent = 'Scan selected text';
  } else {
    dom.scanContextPill.textContent = state.tabInfo.domain || 'Current page';
    dom.scanHeading.textContent =
      state.scanDrafts.length > 0 ? 'Scan again or review below' : 'Scan this page';
    dom.scanCopy.textContent =
      'Pull tasks, dates, and meetings from this page with links back to the exact line.';
    dom.scanPageBtn.textContent = 'Scan this page';
  }

  syncLayoutVisibility();
}

/* ==========================================================================
   SCAN PAGE EXECUTION & BATCH REVIEW WITH LIVE CONFLICT RADAR
   ========================================================================== */

let scanFeedbackTimer = null;
function showScanFeedback(message, isError = false) {
  if (scanFeedbackTimer) {
    clearTimeout(scanFeedbackTimer);
  }
  dom.scanFeedback.textContent = message;
  dom.scanFeedback.classList.toggle('is-error', isError);
  dom.scanFeedback.hidden = false;
  syncLayoutVisibility();

  if (!isError) {
    scanFeedbackTimer = setTimeout(() => {
      dom.scanFeedback.hidden = true;
      syncLayoutVisibility();
    }, 3200);
  }
}

function evaluateBatchDraftConflicts(draft) {
  const openSaved = state.items.filter((item) => item.status === 'open');
  const selectedSiblings = state.scanDrafts
    .filter((other) => other.selected && other.draft_id !== draft.draft_id)
    .map((other) => ({ ...other, status: 'open' }));

  return evaluateCandidateConflicts(draft, [...openSaved, ...selectedSiblings]);
}

async function executeBatchScanWithPayload(extractedPayload) {
  if (activeScanAbort) {
    activeScanAbort.abort();
  }
  const abortController = new AbortController();
  activeScanAbort = abortController;

  state.isScanning = true;
  state.interruptedPayload = null;
  dom.scanFeedback.hidden = true;
  dom.scanProgressTitle.textContent =
    extractedPayload.mode === 'selection'
      ? 'Scanning selected text...'
      : 'Scanning page for tasks and dates...';
  dom.scanProgressSub.textContent = 'Processed privately on your device';
  dom.scanDownloadTrack.hidden = true;
  dom.scanDownloadFill.style.width = '0%';
  renderScanHeroState();

  await writeScanSession({
    status: 'scanning',
    extractedPayload,
    startedAt: Date.now()
  });

  try {
    const result = await routeBatchExtraction(extractedPayload, {
      settings: state.settings,
      signal: abortController.signal,
      allowDownloadGesture: true,
      onDownloadProgress(fraction) {
        const pct = Math.round(fraction * 100);
        dom.scanProgressTitle.textContent = `Preparing on-device AI... ${pct}%`;
        dom.scanDownloadTrack.hidden = false;
        dom.scanDownloadFill.style.width = `${pct}%`;
      }
    });

    const openSaved = state.items.filter((item) => item.status === 'open');
    const preparedDrafts = result.items.map((draft) => {
      const check = evaluateCandidateConflicts(draft, openSaved);
      return {
        ...draft,
        selected: !check.hasDuplicate,
        editOpen: false
      };
    });

    state.scanDrafts = preparedDrafts;
    state.scanTierLabel = result.tierLabel;
    state.scanSourceDomain = normalizeDomain(extractedPayload.domain || extractedPayload.url);

    if (preparedDrafts.length > 0) {
      persistReviewDraftsToSession();
    } else {
      await writeScanSession(null);
      showScanFeedback(
        extractedPayload.mode === 'selection'
          ? 'No clear tasks or deadlines were found in your highlighted selection.'
          : 'No clear tasks, deadlines, or meetings were found on this page.'
      );
    }
  } catch (error) {
    await writeScanSession(null);
    if (error?.name === 'AbortError' || abortController.signal.aborted) {
      showScanFeedback('Scan cancelled.');
    } else {
      console.error('[Ross] Scan error:', error);
      showScanFeedback('Unable to scan this page right now. Try selecting a section.', true);
    }
  } finally {
    if (activeScanAbort === abortController) {
      activeScanAbort = null;
    }
    state.isScanning = false;
    renderBatchReviewSection();
    renderScanHeroState();
  }
}

async function handleScanPageClick() {
  if (state.isScanning) {
    return;
  }

  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab || typeof tab.id !== 'number') {
      showScanFeedback('No active webpage found to scan.', true);
      return;
    }

    const restriction = classifyTabUrlRestriction(tab.url);
    if (restriction.restricted) {
      state.tabInfo.restricted = true;
      renderScanHeroState(restriction.reason);
      return;
    }

    let extracted;
    try {
      extracted = await queryActiveTabContentScript(tab.id, {
        type: 'EXTRACT_PAGE_TEXT'
      });
    } catch {
      state.tabInfo.restricted = true;
      renderScanHeroState('Chrome blocked reading this tab.');
      return;
    }

    if (!extracted?.text?.trim() && (!extracted?.blocks || extracted.blocks.length === 0)) {
      showScanFeedback('This page has no readable text to scan.', true);
      return;
    }

    await executeBatchScanWithPayload(extracted);
  } catch (error) {
    showScanFeedback(error?.message || 'Unable to read the current tab.', true);
  }
}

/**
 * Renders the summary chips & Conflict Radar notices inside a Batch Review draft card
 * using monochrome inline SVGs (`0` Unicode dingbats/arrows).
 *
 * @param {HTMLElement} summaryContainer
 * @param {Record<string, any>} draft
 */
function populateDraftSummaryDOM(summaryContainer, draft) {
  summaryContainer.replaceChildren();

  const conflictReport = evaluateBatchDraftConflicts(draft);
  const parentCard = summaryContainer.closest('.item-card');
  if (parentCard) {
    parentCard.classList.toggle(
      'has-conflict',
      conflictReport.hasScheduleConflict && draft.selected
    );
  }

  const titleEl = document.createElement('h3');
  titleEl.className = 'item-title';
  titleEl.textContent = draft.title || 'Untitled item';
  summaryContainer.appendChild(titleEl);

  const cleanNotes = cleanUserNotes(draft.description || '');
  if (
    cleanNotes &&
    cleanNotes.toLowerCase() !== String(draft.title || '').toLowerCase() &&
    cleanNotes.toLowerCase() !== String(draft.source_quote || '').toLowerCase()
  ) {
    const notesEl = document.createElement('p');
    notesEl.className = 'item-notes';
    notesEl.textContent = cleanNotes;
    summaryContainer.appendChild(notesEl);
  }

  if (Array.isArray(draft.subtasks) && draft.subtasks.length > 0) {
    const ul = document.createElement('ul');
    ul.className = 'subtask-list';
    for (const step of draft.subtasks) {
      const li = document.createElement('li');
      li.textContent = step;
      ul.appendChild(li);
    }
    summaryContainer.appendChild(ul);
  }

  const metaRow = document.createElement('div');
  metaRow.className = 'item-meta-row batch-summary-meta';

  const schedule = formatNaturalSchedule(draft.due_date, draft.due_time);
  if (schedule.label) {
    const dueChip = document.createElement('span');
    dueChip.className = schedule.isOverdue
      ? 'meta-chip meta-chip-overdue'
      : 'meta-chip meta-chip-schedule';
    dueChip.textContent = schedule.label;
    metaRow.appendChild(dueChip);
  }

  if (draft.item_type === 'event') {
    const eventChip = document.createElement('span');
    eventChip.className = 'meta-chip';
    eventChip.textContent = 'Event';
    metaRow.appendChild(eventChip);
  }

  if (draft.priority === 'high') {
    const highChip = document.createElement('span');
    highChip.className = 'meta-chip meta-chip-high';
    highChip.textContent = 'High';
    metaRow.appendChild(highChip);
  } else if (draft.priority === 'low') {
    const lowChip = document.createElement('span');
    lowChip.className = 'meta-chip';
    lowChip.textContent = 'Low';
    metaRow.appendChild(lowChip);
  }

  if (Array.isArray(draft.tags)) {
    for (const tag of draft.tags) {
      const tagChip = document.createElement('span');
      tagChip.className = 'meta-chip';
      tagChip.textContent = `#${tag}`;
      metaRow.appendChild(tagChip);
    }
  }

  if (conflictReport.hasScheduleConflict && conflictReport.conflictWarning) {
    const conflictChip = document.createElement('span');
    conflictChip.className = 'meta-chip meta-chip-conflict';
    conflictChip.textContent = conflictReport.conflictWarning;
    metaRow.appendChild(conflictChip);
  } else if (conflictReport.hasDuplicate) {
    const dupChip = document.createElement('span');
    dupChip.className = 'meta-chip meta-chip-review';
    dupChip.textContent = 'Already saved';
    metaRow.appendChild(dupChip);
  } else if (conflictReport.hasSharedDeadline) {
    const sharedChip = document.createElement('span');
    sharedChip.className = 'meta-chip';
    sharedChip.textContent = 'Same deadline time';
    metaRow.appendChild(sharedChip);
  } else if (conflictReport.densityNote) {
    const densityChip = document.createElement('span');
    densityChip.className = 'meta-chip';
    densityChip.textContent = conflictReport.densityNote;
    metaRow.appendChild(densityChip);
  }

  if (
    typeof draft.confidence === 'number' &&
    draft.confidence < 0.5 &&
    !conflictReport.hasDuplicate
  ) {
    const hintChip = document.createElement('span');
    hintChip.className = 'meta-chip meta-chip-review';
    hintChip.textContent = 'Double-check details';
    metaRow.appendChild(hintChip);
  }

  if (draft.deep_link) {
    const viewBtn = document.createElement('button');
    viewBtn.type = 'button';
    viewBtn.className = 'link-pill';
    viewBtn.dataset.scanAction = 'open-deeplink';
    viewBtn.dataset.draftId = draft.draft_id;
    setLabelWithOptionalIcon(viewBtn, 'View on page', 'externalArrow');
    metaRow.appendChild(viewBtn);
  }

  if (draft.due_date || draft.item_type === 'event') {
    const icsBtn = document.createElement('button');
    icsBtn.type = 'button';
    icsBtn.className = 'link-pill link-pill-subtle';
    icsBtn.dataset.scanAction = 'download-draft-ics';
    icsBtn.dataset.draftId = draft.draft_id;
    icsBtn.title = 'Download .ics calendar file';
    icsBtn.textContent = '.ics';
    metaRow.appendChild(icsBtn);
  }

  const editToggle = document.createElement('button');
  editToggle.type = 'button';
  editToggle.className = 'inline-edit-btn';
  editToggle.dataset.scanAction = 'toggle-edit';
  editToggle.dataset.draftId = draft.draft_id;
  editToggle.setAttribute('aria-expanded', String(Boolean(draft.editOpen)));
  setLabelWithOptionalIcon(
    editToggle,
    draft.editOpen ? 'Hide details' : 'Edit',
    'edit',
    'before'
  );
  metaRow.appendChild(editToggle);

  summaryContainer.appendChild(metaRow);
}

function refreshAllDraftSummariesInPlace() {
  for (const draft of state.scanDrafts) {
    const card = dom.scanDraftsList.querySelector(`.item-card[data-draft-id="${draft.draft_id}"]`);
    const summaryContainer = card?.querySelector('.draft-summary-box');
    if (summaryContainer instanceof HTMLElement) {
      populateDraftSummaryDOM(summaryContainer, draft);
    }
  }
}

function createDraftEditDrawer(draft) {
  const idPrefix = `draft-${draft.draft_id}`;
  const drawer = document.createElement('div');
  drawer.className = 'draft-edit-drawer';
  drawer.hidden = !draft.editOpen;

  const titleGroup = document.createElement('div');
  titleGroup.className = 'field-group';
  const titleLabel = document.createElement('label');
  titleLabel.className = 'field-label';
  titleLabel.htmlFor = `${idPrefix}-title`;
  titleLabel.textContent = 'Title';
  const titleInput = document.createElement('input');
  titleInput.id = `${idPrefix}-title`;
  titleInput.type = 'text';
  titleInput.className = 'input-control';
  titleInput.maxLength = 60;
  titleInput.value = draft.title || '';
  titleGroup.append(titleLabel, titleInput);

  const row1 = document.createElement('div');
  row1.className = 'field-grid-2';

  const typeGroup = document.createElement('div');
  typeGroup.className = 'field-group';
  const typeLabel = document.createElement('label');
  typeLabel.className = 'field-label';
  typeLabel.htmlFor = `${idPrefix}-type`;
  typeLabel.textContent = 'Type';
  const typeSelect = document.createElement('select');
  typeSelect.id = `${idPrefix}-type`;
  typeSelect.className = 'input-control input-select';
  for (const [val, label] of [
    ['task', 'Task'],
    ['event', 'Event'],
    ['unknown', 'Other']
  ]) {
    const opt = document.createElement('option');
    opt.value = val;
    opt.textContent = label;
    opt.selected = draft.item_type === val;
    typeSelect.appendChild(opt);
  }
  typeGroup.append(typeLabel, typeSelect);

  const prioGroup = document.createElement('div');
  prioGroup.className = 'field-group';
  const prioLabel = document.createElement('label');
  prioLabel.className = 'field-label';
  prioLabel.htmlFor = `${idPrefix}-prio`;
  prioLabel.textContent = 'Priority';
  const prioSelect = document.createElement('select');
  prioSelect.id = `${idPrefix}-prio`;
  prioSelect.className = 'input-control input-select';
  for (const [val, label] of [
    ['low', 'Low'],
    ['medium', 'Medium'],
    ['high', 'High']
  ]) {
    const opt = document.createElement('option');
    opt.value = val;
    opt.textContent = label;
    opt.selected = draft.priority === val;
    prioSelect.appendChild(opt);
  }
  prioGroup.append(prioLabel, prioSelect);
  row1.append(typeGroup, prioGroup);

  const row2 = document.createElement('div');
  row2.className = 'field-grid-2';

  const dateGroup = document.createElement('div');
  dateGroup.className = 'field-group';
  const dateLabel = document.createElement('label');
  dateLabel.className = 'field-label';
  dateLabel.htmlFor = `${idPrefix}-date`;
  dateLabel.textContent = 'Date';
  const dateInput = document.createElement('input');
  dateInput.id = `${idPrefix}-date`;
  dateInput.type = 'date';
  dateInput.className = 'input-control';
  dateInput.value = draft.due_date || '';
  dateGroup.append(dateLabel, dateInput);

  const timeGroup = document.createElement('div');
  timeGroup.className = 'field-group';
  const timeLabel = document.createElement('label');
  timeLabel.className = 'field-label';
  timeLabel.htmlFor = `${idPrefix}-time`;
  timeLabel.textContent = 'Time';
  const timeInput = document.createElement('input');
  timeInput.id = `${idPrefix}-time`;
  timeInput.type = 'time';
  timeInput.className = 'input-control';
  timeInput.value = draft.due_time || '';
  timeGroup.append(timeLabel, timeInput);
  row2.append(dateGroup, timeGroup);

  const subtasksGroup = document.createElement('div');
  subtasksGroup.className = 'field-group';
  const subtasksLabel = document.createElement('label');
  subtasksLabel.className = 'field-label';
  subtasksLabel.htmlFor = `${idPrefix}-subtasks`;
  subtasksLabel.textContent = 'Subtasks';
  const subtasksInput = document.createElement('textarea');
  subtasksInput.id = `${idPrefix}-subtasks`;
  subtasksInput.rows = 2;
  subtasksInput.maxLength = MAX_SUBTASKS_CHARS;
  subtasksInput.className = 'input-control input-subtasks';
  subtasksInput.placeholder = 'One step per line';
  subtasksInput.value = Array.isArray(draft.subtasks) ? draft.subtasks.join('\n') : '';
  subtasksGroup.append(subtasksLabel, subtasksInput);

  const notesGroup = document.createElement('div');
  notesGroup.className = 'field-group';
  const notesLabel = document.createElement('label');
  notesLabel.className = 'field-label';
  notesLabel.htmlFor = `${idPrefix}-notes`;
  notesLabel.textContent = 'Notes & tags';
  const notesInput = document.createElement('input');
  notesInput.id = `${idPrefix}-notes`;
  notesInput.type = 'text';
  notesInput.className = 'input-control';
  notesInput.maxLength = 200;
  notesInput.placeholder = 'Optional context or #tags';
  const existingTagsText = Array.isArray(draft.tags)
    ? draft.tags.map((t) => `#${t}`).join(' ')
    : '';
  notesInput.value = [draft.description, existingTagsText].filter(Boolean).join(' ');
  notesGroup.append(notesLabel, notesInput);

  const syncDraftEdits = () => {
    draft.title = titleInput.value.trim().slice(0, 60) || draft.title;
    draft.item_type = typeSelect.value;
    draft.priority = prioSelect.value;
    draft.due_date = dateInput.value || null;
    draft.due_time = timeInput.value || null;
    draft.duration_minutes =
      typeSelect.value === 'event' ? draft.duration_minutes || 60 : null;
    draft.subtasks = parseSubtasksText(subtasksInput.value);
    draft.tags = extractTags(notesInput.value, []);
    draft.description = cleanUserNotes(notesInput.value);
    draft.confidence = 1.0;

    if (draft.source_url && draft.source_quote) {
      draft.deep_link = buildTextFragmentUrl(draft.source_url, draft.source_quote);
    }

    refreshAllDraftSummariesInPlace();
    updateBatchToolbarCounters();
    persistReviewDraftsToSession();
  };

  for (const el of [
    titleInput,
    typeSelect,
    prioSelect,
    dateInput,
    timeInput,
    subtasksInput,
    notesInput
  ]) {
    el.addEventListener('input', syncDraftEdits);
    el.addEventListener('change', syncDraftEdits);
  }

  drawer.append(titleGroup, row1, row2, subtasksGroup, notesGroup);
  return drawer;
}

function updateBatchToolbarCounters() {
  const total = state.scanDrafts.length;
  const selectedCount = state.scanDrafts.filter((d) => d.selected).length;

  dom.scanDraftBadge.textContent = String(total);
  dom.scanDraftBadge.hidden = total === 0;

  if (total === 0) {
    return;
  }

  const metaParts = [`${total} ${total === 1 ? 'item' : 'items'}`];
  if (state.scanTierLabel) {
    metaParts.push(state.scanTierLabel);
  }
  dom.scanResultsMeta.textContent = metaParts.join(' · ');

  const allSelected = selectedCount === total;
  dom.scanSelectAllBtn.textContent = allSelected ? 'Deselect all' : 'Select all';

  dom.saveSelectedBtn.disabled = selectedCount === 0;
  dom.saveSelectedBtn.textContent =
    selectedCount > 0 ? `Save selected (${selectedCount})` : 'Select items to save';
}

function renderBatchReviewSection() {
  const drafts = state.scanDrafts;
  updateBatchToolbarCounters();

  if (!drafts.length) {
    dom.scanReviewSection.hidden = true;
    dom.scanDraftsList.replaceChildren();
    syncLayoutVisibility();
    return;
  }

  dom.scanReviewSection.hidden = false;
  dom.scanDraftsList.replaceChildren();

  const fragment = document.createDocumentFragment();
  for (const draft of drafts) {
    const card = document.createElement('article');
    card.className = `item-card${draft.selected ? '' : ' is-unselected'}`;
    card.dataset.draftId = draft.draft_id;

    const checkbox = document.createElement('input');
    checkbox.type = 'checkbox';
    checkbox.className = 'item-checkbox';
    checkbox.checked = Boolean(draft.selected);
    checkbox.dataset.scanAction = 'toggle-select';
    checkbox.dataset.draftId = draft.draft_id;
    checkbox.setAttribute('aria-label', `Select "${draft.title}"`);

    const body = document.createElement('div');
    body.className = 'item-body';

    const summaryContainer = document.createElement('div');
    summaryContainer.className = 'draft-summary-box';

    const editDrawer = createDraftEditDrawer(draft);
    body.append(summaryContainer, editDrawer);
    card.append(checkbox, body);

    populateDraftSummaryDOM(summaryContainer, draft);
    fragment.appendChild(card);
  }

  dom.scanDraftsList.appendChild(fragment);
  syncLayoutVisibility();
}

function handleScanDraftListEvent(event) {
  const target = event.target instanceof Element ? event.target : null;
  if (!target) {
    return;
  }

  const selectCheckbox = target.closest('input[data-scan-action="toggle-select"]');
  if (selectCheckbox && event.type === 'change') {
    const draft = state.scanDrafts.find((d) => d.draft_id === selectCheckbox.dataset.draftId);
    if (draft) {
      draft.selected = selectCheckbox.checked;
      const card = selectCheckbox.closest('.item-card');
      if (card) {
        card.classList.toggle('is-unselected', !draft.selected);
      }
      refreshAllDraftSummariesInPlace();
      updateBatchToolbarCounters();
      persistReviewDraftsToSession();
    }
    return;
  }

  if (event.type !== 'click') {
    return;
  }

  const deepLinkBtn = target.closest('button[data-scan-action="open-deeplink"]');
  if (deepLinkBtn) {
    const draft = state.scanDrafts.find((d) => d.draft_id === deepLinkBtn.dataset.draftId);
    if (draft?.deep_link) {
      openVerifiedDeepLink(draft.deep_link);
    }
    return;
  }

  const draftIcsBtn = target.closest('button[data-scan-action="download-draft-ics"]');
  if (draftIcsBtn) {
    const draft = state.scanDrafts.find((d) => d.draft_id === draftIcsBtn.dataset.draftId);
    if (draft) {
      downloadItemAsICS(draft);
    }
    return;
  }

  const editBtn = target.closest('button[data-scan-action="toggle-edit"]');
  if (editBtn) {
    const draft = state.scanDrafts.find((d) => d.draft_id === editBtn.dataset.draftId);
    if (draft) {
      draft.editOpen = !draft.editOpen;
      const card = editBtn.closest('.item-card');
      const drawer = card?.querySelector('.draft-edit-drawer');
      if (drawer) {
        drawer.hidden = !draft.editOpen;
      }
      editBtn.setAttribute('aria-expanded', String(draft.editOpen));
      setLabelWithOptionalIcon(
        editBtn,
        draft.editOpen ? 'Hide details' : 'Edit',
        'edit',
        'before'
      );
      persistReviewDraftsToSession();
    }
  }
}

async function handleSaveSelectedClick() {
  if (state.isSavingBatch) {
    return;
  }
  const chosen = state.scanDrafts.filter((d) => d.selected && d.title?.trim());
  if (!chosen.length) {
    return;
  }

  state.isSavingBatch = true;
  dom.saveSelectedBtn.disabled = true;

  try {
    const recordsToSave = chosen.map((draft) => ({
      capture_type: 'page_scan',
      item_type: draft.item_type,
      title: draft.title,
      description: draft.description,
      priority: draft.priority,
      due_date: draft.due_date,
      due_time: draft.due_time,
      duration_minutes: draft.duration_minutes,
      tags: draft.tags,
      subtasks: draft.subtasks,
      source_url: draft.source_url,
      source_domain: draft.source_domain,
      source_quote: draft.source_quote,
      deep_link: draft.deep_link,
      confidence: draft.confidence,
      status: 'open'
    }));

    await addItemsBatch(recordsToSave);
    notifyBadgesChanged();

    state.scanDrafts = [];
    state.scanTierLabel = '';
    await writeScanSession(null);
    await refreshItemsFromDB();
    renderBatchReviewSection();
    renderScanHeroState();

    const savedMsg =
      recordsToSave.length === 1
        ? 'Saved 1 task.'
        : `Saved ${recordsToSave.length} tasks.`;
    if (state.uiMode === 'omnibox') {
      showFormFeedback(savedMsg);
    } else {
      showScanFeedback(savedMsg);
    }
  } catch (error) {
    showScanFeedback(error?.message || 'Unable to save selected items.', true);
  } finally {
    state.isSavingBatch = false;
    updateBatchToolbarCounters();
  }
}

/* ==========================================================================
   CLASSIC TABS & MULTIMODAL COMPOSER (VOICE + CROP + CLEANUP)
   ========================================================================== */

function syncClassicModePills() {
  for (const btn of dom.clipModeButtons) {
    const active = btn.dataset.clipMode === state.clipMode;
    btn.classList.toggle('is-active', active);
    btn.setAttribute('aria-pressed', String(active));
  }
}

async function setActiveTab(tabName) {
  if (state.isRecordingVoice && tabName !== 'clip') {
    await stopVoiceRecording({ skipAIRefine: false });
  }

  state.activeTab = tabName;
  syncLayoutVisibility();

  if (tabName === 'scan') {
    await inspectActiveTabForScanUI();
  } else if (tabName === 'recall') {
    await syncBasicActiveTabContext();
    renderRecallView();
  } else if (tabName === 'clip') {
    await syncBasicActiveTabContext();
    if (state.clipMode === 'screenshot') {
      renderScreenshotModeUI();
    } else if (state.clipMode === 'voice') {
      renderVoiceModeUI();
    }
  }
}

async function setClipMode(mode) {
  const validMode = ['text', 'screenshot', 'voice'].includes(mode) ? mode : 'text';
  if (state.isRecordingVoice && validMode !== 'voice') {
    await stopVoiceRecording({ skipAIRefine: false });
  }

  state.clipMode = validMode;
  syncClassicModePills();
  syncLayoutVisibility();

  if (validMode === 'screenshot') {
    await syncBasicActiveTabContext();
    renderScreenshotModeUI();
  } else if (validMode === 'voice') {
    renderVoiceModeUI();
  }
}

/* --------------------------------------------------------------------------
   1-TAP SCREENSHOT REGION CAPTURE & INLINE THUMBNAIL ATTACHMENT
   -------------------------------------------------------------------------- */

function renderScreenshotModeUI() {
  const hasCrop = Boolean(state.activeCropSession?.croppedDataUrl);

  if (state.tabInfo.restricted) {
    dom.omniboxCropBtn.disabled = true;
    dom.omniboxCropBtn.title = 'Area capture unavailable on protected browser tabs';
    dom.cropEmptyCopy.textContent =
      'Region capture is blocked on protected browser tabs. Switch to a normal webpage or use Text.';
    dom.startCropBtn.disabled = true;
  } else {
    dom.omniboxCropBtn.disabled = false;
    dom.omniboxCropBtn.title = 'Capture area on page (Alt+Shift+C)';
    dom.cropEmptyCopy.textContent =
      'Select any area on this page to pull a task or date.';
    dom.startCropBtn.disabled = false;
  }

  if (hasCrop) {
    dom.cropPreviewCard.hidden = false;
  }

  syncLayoutVisibility();
}

/**
 * Launches `crop_tool.css` + `crop_tool.js` idempotently on the active webpage via
 * `background.js` and closes the popup so the user can drag-select immediately.
 */
async function handleStartCropClick() {
  try {
    const res = await chrome.runtime.sendMessage({ type: 'LAUNCH_OR_TOGGLE_CROP' });
    if (res?.ok && res.action === 'started') {
      window.close();
      return;
    }
    state.tabInfo.restricted = true;
    renderScreenshotModeUI();
    showFormFeedback(
      state.tabInfo.restrictionReason ||
        'Area capture is unavailable on this tab. Write your task above instead.',
      true
    );
  } catch {
    state.tabInfo.restricted = true;
    renderScreenshotModeUI();
    showFormFeedback('Area capture is unavailable on this tab.', true);
  }
}

async function clearCropSessionState() {
  draftGeneration += 1;
  if (activeCropAbort) {
    activeCropAbort.abort();
    activeCropAbort = null;
  }
  state.activeCropSession = null;
  state.cropContext = null;
  state.isAnalyzingCrop = false;

  dom.cropPreviewImg.removeAttribute('src');
  dom.cropDownloadTrack.hidden = true;
  dom.cropDownloadFill.style.width = '0%';
  dom.analyzeCropBtn.hidden = true;

  await writeCropSession(null);
  await syncBasicActiveTabContext();
  renderScreenshotModeUI();
}

function applyStructuredItemToClipForm(item, opts = {}) {
  if (!item) {
    return;
  }
  if (opts.syncQuickInput) {
    dom.quickCaptureInput.value = item.title || '';
  }

  dom.fieldTitle.value = item.title || '';
  dom.fieldType.value = item.item_type || 'task';
  dom.fieldPriority.value = item.priority || state.settings?.default_priority || 'medium';
  dom.fieldDueDate.value = item.due_date || '';
  dom.fieldDueTime.value = item.due_time || '';
  dom.fieldSubtasks.value = Array.isArray(item.subtasks) ? item.subtasks.join('\n') : '';

  const tagText = (item.tags || []).map((t) => `#${t}`).join(' ');
  dom.fieldNotes.value = [item.description, tagText].filter(Boolean).join(' ');

  state.draftConfidence = typeof item.confidence === 'number' ? item.confidence : 0.85;
  state.draftTags = Array.isArray(item.tags) ? item.tags : [];
  if (item.source_quote) {
    state.draftSourceQuote = item.source_quote;
  }
  state.aiHydratedDraft = true;
  state.detailsManuallyEdited = false;

  if (
    state.uiMode === 'classic' &&
    ((Array.isArray(item.subtasks) && item.subtasks.length > 0) || state.draftConfidence < 0.5)
  ) {
    setDetailsDrawerOpen(true);
  }

  renderDraftPreviewChips();
}

async function analyzeActiveCropSession({ allowDownloadGesture = false } = {}) {
  if (!state.activeCropSession?.croppedDataUrl || state.isAnalyzingCrop) {
    return;
  }

  const genAtStart = draftGeneration;
  if (activeCropAbort) {
    activeCropAbort.abort();
  }
  const abortController = new AbortController();
  activeCropAbort = abortController;

  state.isAnalyzingCrop = true;
  dom.cropStatusPill.textContent = 'Analyzing...';
  dom.cropStatusPill.className = 'status-pill';
  dom.analyzeCropBtn.disabled = true;
  dom.cropDownloadTrack.hidden = true;
  dom.cropDownloadFill.style.width = '0%';

  try {
    const result = await routeImageCapture(state.activeCropSession, {
      settings: state.settings,
      signal: abortController.signal,
      allowDownloadGesture,
      onDownloadProgress(fraction) {
        if (genAtStart !== draftGeneration) {
          return;
        }
        const pct = Math.round(fraction * 100);
        dom.cropStatusPill.textContent = `Downloading AI ${pct}%`;
        dom.cropDownloadTrack.hidden = false;
        dom.cropDownloadFill.style.width = `${pct}%`;
      }
    });

    if (genAtStart !== draftGeneration || !state.activeCropSession) {
      return;
    }

    dom.cropStatusPill.textContent = result.tierLabel;
    dom.cropStatusPill.className =
      result.tierUsed === 1 || result.tierUsed === 2
        ? 'status-pill'
        : 'status-pill status-pill-muted';
    dom.analyzeCropBtn.hidden = !result.multimodalNeedsGesture;

    if (result.item) {
      state.cropContext = {
        sourceUrl: result.item.source_url || state.cropContext?.sourceUrl || null,
        sourceDomain: result.item.source_domain || state.cropContext?.sourceDomain || null,
        sourceQuote: result.item.source_quote || state.cropContext?.sourceQuote || null,
        deepLink: result.item.deep_link || state.cropContext?.deepLink || null
      };
      applyStructuredItemToClipForm(result.item, { syncQuickInput: true });
    } else {
      renderDraftPreviewChips();
      focusPrimaryComposerInput();
    }

    if (result.fallbackNote) {
      showFormFeedback(result.fallbackNote, false);
    }

    if (state.activeCropSession) {
      const updatedSession = {
        ...state.activeCropSession,
        status: 'parsed',
        parsedItem: result.item || null,
        tierLabel: result.tierLabel,
        tierUsed: result.tierUsed,
        fallbackNote: result.fallbackNote || null,
        multimodalNeedsGesture: Boolean(result.multimodalNeedsGesture)
      };
      state.activeCropSession = updatedSession;
      await writeCropSession(updatedSession);
    }
  } catch (error) {
    if (error?.name !== 'AbortError' && !abortController.signal.aborted) {
      dom.cropStatusPill.textContent = 'Manual entry';
      dom.cropStatusPill.className = 'status-pill status-pill-muted';
      showFormFeedback('Could not analyze snippet — type a title above.', true);
    }
  } finally {
    if (activeCropAbort === abortController) {
      activeCropAbort = null;
    }
    state.isAnalyzingCrop = false;
    dom.analyzeCropBtn.disabled = false;
    dom.cropDownloadTrack.hidden = true;
    focusPrimaryComposerInput();
  }
}

/**
 * Restores a pending or parsed `clip_crop_session` cleanly inside the Omnibox card
 * (or inside `Add -> Crop` if the user prefers Classic mode).
 *
 * @param {Record<string, any>} cropSession
 */
async function hydrateCropSession(cropSession) {
  state.activeCropSession = cropSession;

  const canonicalUrl = stripTextDirective(cropSession.pageUrl || null);
  const normalizedDomain =
    normalizeDomain(cropSession.domain) || normalizeDomain(canonicalUrl);
  const verbatimQuote =
    typeof cropSession.verbatimQuote === 'string' && cropSession.verbatimQuote.trim()
      ? cropSession.verbatimQuote.trim().slice(0, 120)
      : null;
  const deepLink =
    canonicalUrl && verbatimQuote
      ? buildTextFragmentUrl(canonicalUrl, verbatimQuote)
      : null;

  state.cropContext = {
    sourceUrl: canonicalUrl,
    sourceDomain: normalizedDomain,
    sourceQuote: verbatimQuote,
    deepLink
  };

  dom.cropPreviewImg.src = cropSession.croppedDataUrl;
  dom.cropSourcePill.textContent = normalizedDomain || 'Snippet';

  if (canonicalUrl) {
    dom.clipLinkPageRow.hidden = false;
    dom.fieldLinkPage.checked = true;
    dom.fieldLinkPageLabel.textContent = normalizedDomain
      ? `Link to ${normalizedDomain}`
      : 'Link to source page';
  }

  if (state.uiMode === 'classic') {
    await setActiveTab('clip');
    await setClipMode('screenshot');
  } else {
    renderScreenshotModeUI();
  }

  if (cropSession.status === 'parsed') {
    dom.cropStatusPill.textContent = cropSession.tierLabel || 'Ready';
    dom.cropStatusPill.className =
      cropSession.tierUsed === 1 || cropSession.tierUsed === 2
        ? 'status-pill'
        : 'status-pill status-pill-muted';
    dom.analyzeCropBtn.hidden = !cropSession.multimodalNeedsGesture;

    if (cropSession.parsedItem) {
      applyStructuredItemToClipForm(cropSession.parsedItem, { syncQuickInput: true });
    } else {
      renderDraftPreviewChips();
      if (cropSession.fallbackNote) {
        showFormFeedback(cropSession.fallbackNote, false);
      }
    }
    focusPrimaryComposerInput();
  } else {
    await analyzeActiveCropSession({ allowDownloadGesture: false });
  }
}

/* --------------------------------------------------------------------------
   1-TAP OMNIBOX & CLASSIC VOICE CAPTURE (`SpeechRecognition` + 60s Cap)
   -------------------------------------------------------------------------- */

function getSpeechRecognitionCtor() {
  return globalThis.SpeechRecognition || globalThis.webkitSpeechRecognition || null;
}

function formatSecondsMMSS(ms) {
  const totalSec = Math.min(60, Math.max(0, Math.floor(ms / 1000)));
  const mins = Math.floor(totalSec / 60);
  const secs = String(totalSec % 60).padStart(2, '0');
  return `${mins}:${secs}`;
}

function renderVoiceModeUI() {
  const SpeechCtor = getSpeechRecognitionCtor();

  if (!SpeechCtor) {
    dom.omniboxMicBtn.disabled = true;
    dom.omniboxMicBtn.setAttribute('aria-pressed', 'false');
    dom.omniboxMicBtn.title = 'Voice dictation unsupported in this browser';
    dom.omniboxVoicePill.hidden = true;

    dom.voiceRecordBtn.disabled = true;
    dom.voiceRecordBtn.textContent = 'Unavailable';
    dom.voiceRecordBtn.classList.remove('btn-recording');
    dom.voiceDot.classList.remove('is-recording');
    dom.voiceStatusText.textContent = 'Voice input unsupported in this browser — type below';
    dom.voiceTimerTrack.hidden = true;
    return;
  }

  dom.omniboxMicBtn.disabled = state.isFlushingVoice;
  dom.voiceRecordBtn.disabled = state.isFlushingVoice;

  if (state.isRecordingVoice) {
    dom.omniboxMicBtn.setAttribute('aria-pressed', 'true');
    dom.omniboxMicBtn.setAttribute('aria-label', 'Stop dictation');
    dom.omniboxMicBtn.title = 'Stop dictation';
    dom.omniboxVoicePill.hidden = false;

    dom.voiceRecordBtn.textContent = 'Stop';
    dom.voiceRecordBtn.classList.remove('btn-primary');
    dom.voiceRecordBtn.classList.add('btn-recording');
    dom.voiceDot.classList.add('is-recording');
    dom.voiceTimerTrack.hidden = false;
  } else {
    dom.omniboxMicBtn.setAttribute('aria-pressed', 'false');
    dom.omniboxMicBtn.setAttribute('aria-label', 'Dictate task');
    dom.omniboxMicBtn.title = 'Dictate with microphone';
    dom.omniboxVoicePill.hidden = !state.isFlushingVoice;
    if (state.isFlushingVoice) {
      dom.omniboxVoiceTimer.textContent = 'Finishing...';
    }

    dom.voiceRecordBtn.textContent = 'Record';
    dom.voiceRecordBtn.classList.remove('btn-recording');
    dom.voiceRecordBtn.classList.add('btn-primary');
    dom.voiceDot.classList.remove('is-recording');
    dom.voiceTimerTrack.hidden = true;
    dom.voiceTimerFill.style.width = '0%';
    if (!state.isFlushingVoice) {
      dom.voiceStatusText.textContent = dom.quickCaptureInput.value.trim()
        ? 'Click Record to add more, or review below'
        : 'Click Record and speak naturally';
    }
  }

  syncLayoutVisibility();
}

function openMicPermissionHelperTab() {
  try {
    chrome.tabs
      .create({
        url: chrome.runtime.getURL('mic_permission.html'),
        active: true
      })
      .catch(() => {});
  } catch {
    // Ignore tab open errors safely
  }
}

/**
 * Runs `routeSingleCapture()` with a hard `timeoutMs` ceiling (`3.5s`) so conversational
 * or Taglish cleanup never stalls saving if AI is slow or offline.
 *
 * @param {string} rawText
 * @param {number} [timeoutMs]
 * @returns {Promise<{ item: Record<string, any> | null, tierLabel: string, timedOut: boolean }>}
 */
async function routeSingleCaptureWithTimeout(rawText, timeoutMs = AI_CLEANUP_TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort();
  }, timeoutMs);

  try {
    const result = await routeSingleCapture(rawText, {
      settings: state.settings,
      signal: controller.signal,
      allowDownloadGesture: false
    });
    return {
      item: result.item || null,
      tierLabel: result.tierLabel || 'Local parser',
      timedOut: false
    };
  } catch {
    const fallback = parseTextDeterministically(rawText, {
      defaultPriority: state.settings?.default_priority || 'medium',
      defaultTags: state.settings?.default_tags || []
    });
    return {
      item: fallback,
      tierLabel: 'Local parser',
      timedOut: true
    };
  } finally {
    clearTimeout(timer);
  }
}

async function startVoiceRecording() {
  if (state.isRecordingVoice || state.isFlushingVoice) {
    return;
  }

  const SpeechCtor = getSpeechRecognitionCtor();
  if (!SpeechCtor) {
    renderVoiceModeUI();
    return;
  }

  if (navigator.permissions?.query) {
    try {
      const permStatus = await navigator.permissions.query({
        name: /** @type {PermissionName} */ ('microphone')
      });
      if (permStatus.state === 'prompt' || permStatus.state === 'denied') {
        openMicPermissionHelperTab();
        showFormFeedback(
          'Allow microphone access in the opened tab, then tap the microphone again.',
          false
        );
        return;
      }
    } catch {
      // Proceed to SpeechRecognition if Permissions API does not expose 'microphone'
    }
  }

  const recognition = new SpeechCtor();
  recognition.continuous = true;
  recognition.interimResults = true;
  recognition.lang = navigator.language || 'en-US';

  voiceBaseText = dom.quickCaptureInput.value.trim();
  voiceFinalText = '';
  voiceInterimText = '';
  voiceStartedAt = Date.now();
  activeRecognition = recognition;
  state.isRecordingVoice = true;
  state.draftFromVoice = true;
  dom.formFeedback.hidden = true;

    dom.omniboxVoiceTimer.textContent = '0:00';
    dom.voiceStatusText.textContent = 'Listening · 0:00 / 1:00';
    announcePolite('Listening for voice dictation.');
    renderVoiceModeUI();
  focusPrimaryComposerInput();

  recognition.onresult = (event) => {
    let newlyFinalized = '';
    let latestInterim = '';

    for (let i = event.resultIndex; i < event.results.length; i += 1) {
      const res = event.results[i];
      const phrase = res?.[0]?.transcript || '';
      if (res.isFinal) {
        newlyFinalized += ` ${phrase}`;
      } else {
        latestInterim += ` ${phrase}`;
      }
    }

    if (newlyFinalized.trim()) {
      voiceFinalText = `${voiceFinalText} ${newlyFinalized}`.replace(/\s+/g, ' ').trim();
    }
    voiceInterimText = latestInterim.replace(/\s+/g, ' ').trim();

    const combined = [voiceBaseText, voiceFinalText, voiceInterimText]
      .filter(Boolean)
      .join(' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 500);

    dom.quickCaptureInput.value = combined;
    state.detailsManuallyEdited = false;
    state.aiHydratedDraft = false;
    syncQuickCaptureDraft();
  };

  recognition.onerror = (event) => {
    const code = event?.error || '';
    if (code === 'aborted') {
      return;
    }

    if (code === 'not-allowed' || code === 'service-not-allowed') {
      openMicPermissionHelperTab();
      showFormFeedback(
        'Allow microphone access in the opened tab, then tap the microphone again.',
        true
      );
    } else if (code === 'no-speech') {
      showFormFeedback('No speech detected — tap the microphone when ready, or type above.', false);
    } else if (code === 'audio-capture') {
      showFormFeedback('No microphone detected. Check your audio input device.', true);
    } else if (code === 'network') {
      showFormFeedback(
        'Speech service is offline — captured words are kept above for editing.',
        true
      );
    } else {
      showFormFeedback('Voice dictation paused — you can edit your note above.', true);
    }

    stopVoiceRecording({ skipAIRefine: false });
  };

  recognition.onend = () => {
    if (activeRecognition === recognition && state.isRecordingVoice) {
      stopVoiceRecording({ skipAIRefine: false });
    }
  };

  voiceTickerInterval = setInterval(() => {
    const elapsed = Date.now() - voiceStartedAt;
    const formatted = formatSecondsMMSS(elapsed);
    const pct = Math.min(100, (elapsed / VOICE_MAX_DURATION_MS) * 100);
    dom.omniboxVoiceTimer.textContent = formatted;
    dom.voiceStatusText.textContent = `Listening · ${formatted} / 1:00`;
    dom.voiceTimerFill.style.width = `${pct.toFixed(1)}%`;
  }, 250);

  voiceAutoStopTimer = setTimeout(() => {
    stopVoiceRecording({ hitTimeCap: true });
  }, VOICE_MAX_DURATION_MS);

  try {
    recognition.start();
  } catch {
    clearInterval(voiceTickerInterval);
    clearTimeout(voiceAutoStopTimer);
    activeRecognition = null;
    state.isRecordingVoice = false;
    renderVoiceModeUI();
    showFormFeedback('Unable to start microphone. Try again or type above.', true);
  }
}

/**
 * Safeguard #3: Cleanly stops `SpeechRecognition`, flushes trailing interim transcript
 * (up to `900ms`), and optionally polishes the transcript via `routeSingleCaptureWithTimeout`.
 *
 * @param {{ hitTimeCap?: boolean, skipAIRefine?: boolean }} [opts]
 */
async function stopVoiceRecording({ hitTimeCap = false, skipAIRefine = false } = {}) {
  if (activeVoiceStopPromise) {
    return activeVoiceStopPromise;
  }

  const genAtStart = draftGeneration;
  const runStop = async () => {
    if (voiceAutoStopTimer) {
      clearTimeout(voiceAutoStopTimer);
      voiceAutoStopTimer = null;
    }
    if (voiceTickerInterval) {
      clearInterval(voiceTickerInterval);
      voiceTickerInterval = null;
    }

    const rec = activeRecognition;
    activeRecognition = null;
    state.isRecordingVoice = false;

    if (rec) {
      state.isFlushingVoice = true;
      dom.voiceStatusText.textContent = 'Finishing transcript...';
      renderVoiceModeUI();

      await new Promise((resolve) => {
        let settled = false;
        const done = () => {
          if (!settled) {
            settled = true;
            resolve();
          }
        };
        const timer = setTimeout(done, VOICE_FLUSH_TIMEOUT_MS);
        rec.addEventListener(
          'end',
          () => {
            clearTimeout(timer);
            done();
          },
          { once: true }
        );
        try {
          rec.stop();
        } catch {
          clearTimeout(timer);
          done();
        }
      });
    }

    if (genAtStart !== draftGeneration) {
      state.isFlushingVoice = false;
      renderVoiceModeUI();
      return;
    }

    const fallbackCombined = [voiceBaseText, voiceFinalText, voiceInterimText]
      .filter(Boolean)
      .join(' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 500);

    if (fallbackCombined.length > dom.quickCaptureInput.value.trim().length) {
      dom.quickCaptureInput.value = fallbackCombined;
      state.aiHydratedDraft = false;
      syncQuickCaptureDraft();
    }

    const finalTranscript = dom.quickCaptureInput.value.trim();
    if (!skipAIRefine && finalTranscript.length >= 4 && !state.settings?.force_offline_parser) {
      dom.voiceStatusText.textContent = 'Cleaning up phrasing...';
      dom.omniboxVoiceTimer.textContent = 'Polishing...';
      announcePolite('Cleaning up phrasing.');
      const { item, tierLabel } = await routeSingleCaptureWithTimeout(
        finalTranscript,
        AI_CLEANUP_TIMEOUT_MS
      );
      if (genAtStart !== draftGeneration) {
        state.isFlushingVoice = false;
        renderVoiceModeUI();
        return;
      }
      if (item) {
        applyStructuredItemToClipForm(item, { syncQuickInput: state.uiMode === 'omnibox' });
        showFormFeedback(
          hitTimeCap
            ? `Reached 1:00 limit · Cleaned with ${tierLabel}`
            : `Dictated · ${tierLabel}`
        );
      }
    } else if (hitTimeCap && genAtStart === draftGeneration) {
      showFormFeedback('Reached 1:00 voice limit.', false);
    }

    state.isFlushingVoice = false;
    renderVoiceModeUI();
    focusPrimaryComposerInput();
  };

  activeVoiceStopPromise = runStop().finally(() => {
    activeVoiceStopPromise = null;
  });
  return activeVoiceStopPromise;
}

function setDetailsDrawerOpen(open) {
  state.detailsOpen = open;
  dom.detailsDrawer.hidden = !open;
  dom.toggleDetailsBtn.setAttribute('aria-expanded', String(open));
  dom.toggleDetailsLabel.textContent = open ? 'Less' : 'Details';
}

let feedbackTimer = null;
function showFormFeedback(message, isError = false) {
  if (feedbackTimer) {
    clearTimeout(feedbackTimer);
  }
  dom.formFeedback.textContent = message;
  dom.formFeedback.classList.toggle('is-error', isError);
  dom.formFeedback.hidden = false;

  if (!isError) {
    feedbackTimer = setTimeout(() => {
      dom.formFeedback.hidden = true;
    }, 2200);
  }
}

function updateClipConflictBanner(hasAnyInput) {
  if (!hasAnyInput) {
    dom.clipConflictBanner.hidden = true;
    dom.clipConflictBanner.textContent = '';
    return;
  }

  const candidate = {
    title: dom.fieldTitle.value.trim(),
    item_type: dom.fieldType.value,
    due_date: dom.fieldDueDate.value || null,
    due_time: dom.fieldDueTime.value || null,
    duration_minutes: dom.fieldType.value === 'event' ? 60 : null
  };

  const openItems = state.items.filter((item) => item.status === 'open');
  const report = evaluateCandidateConflicts(candidate, openItems);

  if (report.hasScheduleConflict && report.conflictWarning) {
    dom.clipConflictBanner.textContent = report.conflictWarning;
    dom.clipConflictBanner.className = 'conflict-banner is-conflict';
    dom.clipConflictBanner.hidden = false;
  } else if (report.hasDuplicate && report.duplicateWarning) {
    dom.clipConflictBanner.textContent = report.duplicateWarning;
    dom.clipConflictBanner.className = 'conflict-banner is-warn';
    dom.clipConflictBanner.hidden = false;
  } else if (report.hasSharedDeadline && report.sharedDeadlineNote) {
    dom.clipConflictBanner.textContent = report.sharedDeadlineNote;
    dom.clipConflictBanner.className = 'conflict-banner';
    dom.clipConflictBanner.hidden = false;
  } else if (report.densityNote) {
    dom.clipConflictBanner.textContent = report.densityNote;
    dom.clipConflictBanner.className = 'conflict-banner';
    dom.clipConflictBanner.hidden = false;
  } else {
    dom.clipConflictBanner.hidden = true;
    dom.clipConflictBanner.textContent = '';
  }
}

function renderDraftPreviewChips() {
  dom.previewChips.replaceChildren();

  const rawQuick = dom.quickCaptureInput.value.trim();
  const subtasksCount = parseSubtasksText(dom.fieldSubtasks.value).length;
  const hasAnyInput = Boolean(
    rawQuick ||
      dom.fieldTitle.value.trim() ||
      dom.fieldDueDate.value ||
      dom.fieldDueTime.value ||
      subtasksCount > 0 ||
      dom.fieldNotes.value.trim() ||
      state.activeCropSession
  );

  dom.clearDraftBtn.hidden = !hasAnyInput;
  dom.smartFillBtn.hidden =
    state.uiMode !== 'classic' || rawQuick.length < 6 || state.isRecordingVoice;

  updateClipConflictBanner(
    Boolean(rawQuick || dom.fieldTitle.value.trim() || dom.fieldDueDate.value || dom.fieldDueTime.value)
  );

  if (!hasAnyInput) {
    dom.previewChips.hidden = true;
    dom.draftMetaBar.hidden = true;
    return;
  }

  const chips = [];
  const defaultPriority = state.settings?.default_priority || 'medium';
  const schedule = formatNaturalSchedule(
    dom.fieldDueDate.value || null,
    dom.fieldDueTime.value || null
  );

  if (schedule.label) {
    chips.push({ text: schedule.label, className: 'chip chip-schedule' });
  }

  if (dom.fieldType.value === 'event') {
    chips.push({ text: 'Event', className: 'chip' });
  }

  const priority = dom.fieldPriority.value;
  if (priority === 'high') {
    chips.push({ text: 'High', className: 'chip chip-high' });
  } else if (priority === 'low' && defaultPriority !== 'low') {
    chips.push({ text: 'Low', className: 'chip chip-low' });
  }

  if (subtasksCount > 0) {
    chips.push({
      text: `${subtasksCount} ${subtasksCount === 1 ? 'step' : 'steps'}`,
      className: 'chip'
    });
  }

  const linkedDomain = dom.fieldLinkPage.checked
    ? state.cropContext?.sourceDomain || state.tabInfo.domain
    : null;
  if (linkedDomain) {
    chips.push({ text: linkedDomain, className: 'chip' });
  }

  const allTags = extractTags(
    `${dom.quickCaptureInput.value} ${dom.fieldNotes.value}`,
    state.draftTags
  );
  for (const tag of allTags) {
    chips.push({ text: `#${tag}`, className: 'chip chip-tag' });
  }

  if (!chips.length) {
    dom.previewChips.hidden = true;
    dom.draftMetaBar.hidden = dom.clearDraftBtn.hidden && dom.smartFillBtn.hidden;
    return;
  }

  const fragment = document.createDocumentFragment();
  for (const chipData of chips) {
    const span = document.createElement('span');
    span.className = chipData.className;
    span.textContent = chipData.text;
    fragment.appendChild(span);
  }
  dom.previewChips.appendChild(fragment);
  dom.previewChips.hidden = false;
  dom.draftMetaBar.hidden = false;
}

function syncQuickCaptureDraft() {
  const raw = dom.quickCaptureInput.value.trim();
  const defaultPriority = state.settings?.default_priority || 'medium';

  if (!raw) {
    // If Details is closed (or Details title is also empty), wipe all transient draft state
    // so stale priority, dates, or tags from a prior capture never bleed into the next note.
    if (!state.detailsOpen || !dom.fieldTitle.value.trim()) {
      dom.fieldTitle.value = '';
      dom.fieldType.value = 'task';
      dom.fieldPriority.value = defaultPriority;
      dom.fieldDueDate.value = '';
      dom.fieldDueTime.value = '';
      dom.fieldSubtasks.value = '';
      dom.fieldNotes.value = '';
      state.detailsManuallyEdited = false;
      state.aiHydratedDraft = false;
      state.draftTags = [];
      state.draftSourceQuote = null;
      state.draftConfidence = 1.0;
      if (!state.isRecordingVoice) {
        state.draftFromVoice = false;
        voiceBaseText = '';
        voiceFinalText = '';
        voiceInterimText = '';
      }
    }
    renderDraftPreviewChips();
    return;
  }

  const parsed = parseTextDeterministically(raw, {
    defaultPriority,
    defaultTags: state.settings?.default_tags || []
  });

  if (!parsed) {
    return;
  }

  if (!state.detailsManuallyEdited) {
    dom.fieldTitle.value = parsed.title;
    if (!state.aiHydratedDraft) {
      dom.fieldType.value = parsed.item_type;
      dom.fieldPriority.value = parsed.priority;
      dom.fieldDueDate.value = parsed.due_date || '';
      dom.fieldDueTime.value = parsed.due_time || '';

      const tagText = (parsed.tags || []).map((t) => `#${t}`).join(' ');
      dom.fieldNotes.value = [parsed.description, tagText].filter(Boolean).join(' ');
      state.draftConfidence = parsed.confidence;
    } else {
      dom.fieldPriority.value = parsed.priority;
      if (parsed.due_date) {
        dom.fieldDueDate.value = parsed.due_date;
      }
      if (parsed.due_time) {
        dom.fieldDueTime.value = parsed.due_time;
      }
    }
  }

  state.draftTags = Array.isArray(parsed.tags) ? parsed.tags : [];
  if (!state.cropContext?.sourceQuote) {
    state.draftSourceQuote = parsed.source_quote || null;
  }
  dom.formFeedback.hidden = true;
  renderDraftPreviewChips();
}

async function handleSmartFillClick() {
  const raw = dom.quickCaptureInput.value.trim();
  if (!raw) {
    return;
  }

  dom.smartFillBtn.disabled = true;
  dom.smartFillBtn.textContent = 'Thinking...';

  try {
    const { item, tierLabel } = await routeSingleCapture(raw, {
      settings: state.settings,
      allowDownloadGesture: true
    });

    if (item) {
      applyStructuredItemToClipForm(item, { syncQuickInput: false });
      state.detailsManuallyEdited = true;
      if (item.subtasks?.length > 0) {
        setDetailsDrawerOpen(true);
      }
      showFormFeedback(`Refined with ${tierLabel}`);
    }
  } catch (error) {
    showFormFeedback(error?.message || 'Smart fill unavailable.', true);
  } finally {
    dom.smartFillBtn.disabled = false;
    dom.smartFillBtn.textContent = 'Smart fill';
  }
}

function resetCaptureForm() {
  draftGeneration += 1;
  const defaultPriority = state.settings?.default_priority || 'medium';

  dom.quickCaptureInput.value = '';
  dom.fieldTitle.value = '';
  dom.fieldType.value = 'task';
  dom.fieldPriority.value = defaultPriority;
  dom.fieldDueDate.value = '';
  dom.fieldDueTime.value = '';
  dom.fieldSubtasks.value = '';
  dom.fieldNotes.value = '';
  dom.fieldLinkPage.checked = false;

  state.detailsManuallyEdited = false;
  state.aiHydratedDraft = false;
  state.draftConfidence = 1.0;
  state.draftTags = [];
  state.draftSourceQuote = null;
  state.draftFromVoice = false;
  voiceBaseText = '';
  voiceFinalText = '';
  voiceInterimText = '';

  if (state.activeCropSession || state.cropContext) {
    clearCropSessionState();
  }

  dom.previewChips.replaceChildren();
  dom.previewChips.hidden = true;
  dom.draftMetaBar.hidden = true;
  dom.clipConflictBanner.hidden = true;
  dom.smartFillBtn.hidden = true;
  dom.clearDraftBtn.hidden = true;
  dom.formFeedback.hidden = true;
  setDetailsDrawerOpen(false);
  renderVoiceModeUI();
}

/* ==========================================================================
   PROGRESSIVE-DISCLOSURE SAVED TASK CARDS & INLINE EDITING
   ========================================================================== */

function findSyncJob(itemId, service) {
  return state.syncQueue.find((job) => job.item_id === itemId && job.service === service) || null;
}

/**
 * Builds the inline edit form shown inside an expanded saved task card when the
 * user clicks `Edit`. Calls `stopPropagation()` so editing inputs never collapses the card.
 *
 * @param {Record<string, any>} item
 * @returns {HTMLElement}
 */
function createSavedItemInlineEditForm(item) {
  const idPrefix = `edit-${item.id}`;
  const wrap = document.createElement('div');
  wrap.className = 'item-inline-edit';
  wrap.addEventListener('click', (e) => e.stopPropagation());
  wrap.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      return;
    }
    e.stopPropagation();
  });

  const titleGroup = document.createElement('div');
  titleGroup.className = 'field-group';
  const titleLabel = document.createElement('label');
  titleLabel.className = 'field-label';
  titleLabel.htmlFor = `${idPrefix}-title`;
  titleLabel.textContent = 'Title';
  const titleInput = document.createElement('input');
  titleInput.id = `${idPrefix}-title`;
  titleInput.type = 'text';
  titleInput.className = 'input-control';
  titleInput.maxLength = 60;
  titleInput.value = item.title || '';
  titleGroup.append(titleLabel, titleInput);

  const row1 = document.createElement('div');
  row1.className = 'field-grid-2';

  const dateGroup = document.createElement('div');
  dateGroup.className = 'field-group';
  const dateLabel = document.createElement('label');
  dateLabel.className = 'field-label';
  dateLabel.htmlFor = `${idPrefix}-date`;
  dateLabel.textContent = 'Date';
  const dateInput = document.createElement('input');
  dateInput.id = `${idPrefix}-date`;
  dateInput.type = 'date';
  dateInput.className = 'input-control';
  dateInput.value = item.due_date || '';
  dateGroup.append(dateLabel, dateInput);

  const timeGroup = document.createElement('div');
  timeGroup.className = 'field-group';
  const timeLabel = document.createElement('label');
  timeLabel.className = 'field-label';
  timeLabel.htmlFor = `${idPrefix}-time`;
  timeLabel.textContent = 'Time';
  const timeInput = document.createElement('input');
  timeInput.id = `${idPrefix}-time`;
  timeInput.type = 'time';
  timeInput.className = 'input-control';
  timeInput.value = item.due_time || '';
  timeGroup.append(timeLabel, timeInput);
  row1.append(dateGroup, timeGroup);

  const row2 = document.createElement('div');
  row2.className = 'field-grid-2';

  const typeGroup = document.createElement('div');
  typeGroup.className = 'field-group';
  const typeLabel = document.createElement('label');
  typeLabel.className = 'field-label';
  typeLabel.htmlFor = `${idPrefix}-type`;
  typeLabel.textContent = 'Type';
  const typeSelect = document.createElement('select');
  typeSelect.id = `${idPrefix}-type`;
  typeSelect.className = 'input-control input-select';
  for (const [val, label] of [
    ['task', 'Task'],
    ['event', 'Event'],
    ['unknown', 'Other']
  ]) {
    const opt = document.createElement('option');
    opt.value = val;
    opt.textContent = label;
    opt.selected = item.item_type === val;
    typeSelect.appendChild(opt);
  }
  typeGroup.append(typeLabel, typeSelect);

  const prioGroup = document.createElement('div');
  prioGroup.className = 'field-group';
  const prioLabel = document.createElement('label');
  prioLabel.className = 'field-label';
  prioLabel.htmlFor = `${idPrefix}-prio`;
  prioLabel.textContent = 'Priority';
  const prioSelect = document.createElement('select');
  prioSelect.id = `${idPrefix}-prio`;
  prioSelect.className = 'input-control input-select';
  for (const [val, label] of [
    ['low', 'Low'],
    ['medium', 'Medium'],
    ['high', 'High']
  ]) {
    const opt = document.createElement('option');
    opt.value = val;
    opt.textContent = label;
    opt.selected = item.priority === val;
    prioSelect.appendChild(opt);
  }
  prioGroup.append(prioLabel, prioSelect);
  row2.append(typeGroup, prioGroup);

  const subtasksGroup = document.createElement('div');
  subtasksGroup.className = 'field-group';
  const subtasksLabel = document.createElement('label');
  subtasksLabel.className = 'field-label';
  subtasksLabel.htmlFor = `${idPrefix}-subtasks`;
  subtasksLabel.textContent = 'Subtasks';
  const subtasksInput = document.createElement('textarea');
  subtasksInput.id = `${idPrefix}-subtasks`;
  subtasksInput.rows = 2;
  subtasksInput.maxLength = MAX_SUBTASKS_CHARS;
  subtasksInput.className = 'input-control input-subtasks';
  subtasksInput.placeholder = 'Optional steps (one per line)';
  subtasksInput.value = Array.isArray(item.subtasks) ? item.subtasks.join('\n') : '';
  subtasksGroup.append(subtasksLabel, subtasksInput);

  const notesGroup = document.createElement('div');
  notesGroup.className = 'field-group';
  const notesLabel = document.createElement('label');
  notesLabel.className = 'field-label';
  notesLabel.htmlFor = `${idPrefix}-notes`;
  notesLabel.textContent = 'Notes & tags';
  const notesInput = document.createElement('input');
  notesInput.id = `${idPrefix}-notes`;
  notesInput.type = 'text';
  notesInput.className = 'input-control';
  notesInput.maxLength = 200;
  notesInput.placeholder = 'Optional context or #tags';
  const tagText = Array.isArray(item.tags) ? item.tags.map((t) => `#${t}`).join(' ') : '';
  notesInput.value = [item.description, tagText].filter(Boolean).join(' ');
  notesGroup.append(notesLabel, notesInput);

  const actionsRow = document.createElement('div');
  actionsRow.className = 'inline-edit-actions';

  const cancelBtn = document.createElement('button');
  cancelBtn.type = 'button';
  cancelBtn.className = 'btn btn-secondary btn-xs';
  cancelBtn.textContent = 'Cancel';
  cancelBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    state.editingItemId = null;
    renderAllViews();
  });

  const saveBtn = document.createElement('button');
  saveBtn.type = 'button';
  saveBtn.className = 'btn btn-primary btn-xs';
  saveBtn.textContent = 'Save changes';

  const commitInlineSave = async () => {
    const nextTitle = titleInput.value.trim().slice(0, 60);
    if (!nextTitle) {
      titleInput.focus();
      return;
    }
    saveBtn.disabled = true;
    try {
      await updateItem(item.id, {
        title: nextTitle,
        due_date: dateInput.value || null,
        due_time: timeInput.value || null,
        item_type: typeSelect.value,
        priority: prioSelect.value,
        duration_minutes:
          typeSelect.value === 'event' ? item.duration_minutes || 60 : null,
        subtasks: parseSubtasksText(subtasksInput.value),
        tags: extractTags(`${nextTitle} ${notesInput.value}`, []),
        description: cleanUserNotes(notesInput.value),
        confidence: 1.0
      });
      state.editingItemId = null;
      notifyBadgesChanged();
      await refreshItemsFromDB();
    } catch (err) {
      console.error('[Ross] Inline item update failed:', err);
      saveBtn.disabled = false;
    }
  };

  saveBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    commitInlineSave();
  });

  titleInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.isComposing) {
      e.preventDefault();
      commitInlineSave();
    }
  });

  actionsRow.append(cancelBtn, saveBtn);
  wrap.append(titleGroup, row1, row2, subtasksGroup, notesGroup, actionsRow);
  return wrap;
}

/**
 * Builds a progressive-disclosure saved task card:
 * - Collapsed (default): completion checkbox, single-line title, at most one `6px`
 *   semantic dot (overlap/overdue or high priority), and right-aligned tabular date/time.
 * - Expanded (click or Enter/Space): description, subtasks, overlap details,
 *   `View on page`, `Calendar`, `.ics`, `Todoist`, inline `Edit`, and `Delete`.
 *
 * @param {Record<string, any>} item
 * @param {ReturnType<typeof evaluateCandidateConflicts> | null} [conflictInfo]
 * @returns {HTMLElement}
 */
function createItemCardElement(item, conflictInfo = null) {
  const isDone = item.status === 'done';
  const isArchived = item.status === 'archived';
  const isInactive = isDone || isArchived;
  const hasHardConflict = Boolean(!isInactive && conflictInfo?.hasScheduleConflict);
  const isExpanded = state.expandedItemIds.has(item.id);
  const isEditing = isExpanded && state.editingItemId === item.id;
  const schedule = formatNaturalSchedule(item.due_date, item.due_time);

  const card = document.createElement('article');
  card.className = [
    'item-card',
    'item-card-progressive',
    isInactive ? 'is-done' : '',
    hasHardConflict ? 'has-conflict' : '',
    isExpanded ? 'is-expanded' : ''
  ]
    .filter(Boolean)
    .join(' ');
  card.dataset.itemId = item.id;

  // 1. Collapsed / Header Summary Row
  const summaryRow = document.createElement('div');
  summaryRow.className = 'item-summary-row';
  summaryRow.dataset.action = 'toggle-expand';
  summaryRow.dataset.id = item.id;
  summaryRow.setAttribute('role', 'button');
  summaryRow.setAttribute('tabindex', '0');
  summaryRow.setAttribute('aria-expanded', String(isExpanded));
  summaryRow.setAttribute(
    'aria-label',
    `${item.title}${schedule.label ? `, ${schedule.label}` : ''} — ${
      isExpanded ? 'Collapse details' : 'Expand details'
    }`
  );

  const checkbox = document.createElement('input');
  checkbox.type = 'checkbox';
  checkbox.className = 'item-checkbox';
  checkbox.checked = isInactive;
  checkbox.dataset.action = 'toggle-status';
  checkbox.dataset.id = item.id;
  checkbox.title = isInactive ? 'Restore to open' : 'Complete';
  checkbox.setAttribute(
    'aria-label',
    `Mark "${item.title}" as ${isInactive ? 'open' : 'complete'}`
  );
  checkbox.addEventListener('click', (e) => e.stopPropagation());
  checkbox.addEventListener('keydown', (e) => {
    if (e.key === ' ' || e.key === 'Enter') {
      e.stopPropagation();
    }
  });

  const titleEl = document.createElement('h3');
  titleEl.className = 'item-title';
  titleEl.textContent = item.title;

  const rightCluster = document.createElement('div');
  rightCluster.className = 'item-row-right';

  // At most one subtle 6px semantic CSS dot for overlap/overdue or high priority
  if (!isInactive && (hasHardConflict || schedule.isOverdue)) {
    const dot = document.createElement('span');
    dot.className = 'item-signal-dot is-danger';
    dot.title = hasHardConflict
      ? conflictInfo?.conflictWarning || 'Time overlap'
      : 'Overdue';
    rightCluster.appendChild(dot);
  } else if (!isInactive && item.priority === 'high') {
    const dot = document.createElement('span');
    dot.className = 'item-signal-dot is-high';
    dot.title = 'High priority';
    rightCluster.appendChild(dot);
  }

  if (schedule.label) {
    const timeEl = document.createElement('span');
    timeEl.className = `item-row-time${
      schedule.isOverdue && !isInactive ? ' is-overdue' : ''
    }`;
    timeEl.textContent = schedule.label;
    rightCluster.appendChild(timeEl);
  }

  summaryRow.append(checkbox, titleEl);
  if (rightCluster.childElementCount > 0) {
    summaryRow.appendChild(rightCluster);
  }
  card.appendChild(summaryRow);

  // 2. Expanded Progressive-Disclosure Drawer
  const drawer = document.createElement('div');
  drawer.className = 'item-detail-drawer';
  drawer.hidden = !isExpanded;
  drawer.addEventListener('click', (e) => {
    // Prevent background clicks inside the open drawer from collapsing the card accidentally
    if (!(e.target instanceof Element && e.target.closest('button[data-action]'))) {
      e.stopPropagation();
    }
  });

  if (isExpanded) {
    const cleanNotes = cleanUserNotes(item.description || '');
    if (
      cleanNotes &&
      cleanNotes.toLowerCase() !== item.title.toLowerCase() &&
      cleanNotes.toLowerCase() !== String(item.source_quote || '').toLowerCase()
    ) {
      const notesEl = document.createElement('p');
      notesEl.className = 'item-notes';
      notesEl.textContent = cleanNotes;
      drawer.appendChild(notesEl);
    }

    if (Array.isArray(item.subtasks) && item.subtasks.length > 0) {
      const ul = document.createElement('ul');
      ul.className = 'subtask-list';
      for (const step of item.subtasks) {
        const li = document.createElement('li');
        li.textContent = step;
        ul.appendChild(li);
      }
      drawer.appendChild(ul);
    }

    // Contextual metadata & overlap details row
    const metaRow = document.createElement('div');
    metaRow.className = 'item-meta-row';

    if (hasHardConflict && conflictInfo?.conflictWarning) {
      const conflictChip = document.createElement('span');
      conflictChip.className = 'meta-chip meta-chip-conflict';
      conflictChip.textContent = conflictInfo.conflictWarning;
      metaRow.appendChild(conflictChip);
    }

    if (item.item_type === 'event') {
      const eventChip = document.createElement('span');
      eventChip.className = 'meta-chip';
      eventChip.textContent = 'Event';
      metaRow.appendChild(eventChip);
    }

    if (item.priority === 'high') {
      const highChip = document.createElement('span');
      highChip.className = 'meta-chip meta-chip-high';
      highChip.textContent = 'High priority';
      metaRow.appendChild(highChip);
    } else if (item.priority === 'low') {
      const lowChip = document.createElement('span');
      lowChip.className = 'meta-chip';
      lowChip.textContent = 'Low priority';
      metaRow.appendChild(lowChip);
    }

    if (isArchived) {
      const archChip = document.createElement('span');
      archChip.className = 'meta-chip';
      archChip.textContent = 'Archived';
      metaRow.appendChild(archChip);
    }

    if (Array.isArray(item.tags)) {
      for (const tag of item.tags) {
        const tagChip = document.createElement('span');
        tagChip.className = 'meta-chip';
        tagChip.textContent = `#${tag}`;
        metaRow.appendChild(tagChip);
      }
    }

    if (!isInactive && typeof item.confidence === 'number' && item.confidence < 0.5) {
      const hintChip = document.createElement('span');
      hintChip.className = 'meta-chip meta-chip-review';
      hintChip.textContent = 'Double-check details';
      metaRow.appendChild(hintChip);
    }

    if (metaRow.childElementCount > 0) {
      drawer.appendChild(metaRow);
    }

    // Action Bar (View on page, Calendar, .ics, Todoist, Edit, Restore, Delete)
    const actionsBar = document.createElement('div');
    actionsBar.className = 'item-actions-bar';

    if (item.deep_link || item.source_url) {
      const viewBtn = document.createElement('button');
      viewBtn.type = 'button';
      viewBtn.className = 'link-pill';
      viewBtn.dataset.action = 'open-deeplink';
      viewBtn.dataset.id = item.id;
      viewBtn.title = item.source_domain ? `Open on ${item.source_domain}` : 'Open linked page';
      setLabelWithOptionalIcon(
        viewBtn,
        item.deep_link ? 'View on page' : item.source_domain || 'Open page',
        'externalArrow'
      );
      actionsBar.appendChild(viewBtn);
    }

    const googleJob = findSyncJob(item.id, 'google');
    const todoistJob = findSyncJob(item.id, 'todoist');
    const isSyncingGoogle = state.syncingKeys.has(`${item.id}:google`);
    const isSyncingTodoist = state.syncingKeys.has(`${item.id}:todoist`);
    const showCalendarTools = Boolean(item.due_date || item.item_type === 'event');

    if (item.synced_to_calendar) {
      const calDone = document.createElement('span');
      calDone.className = 'meta-chip meta-chip-synced';
      setLabelWithOptionalIcon(calDone, 'Calendar', 'check', 'before');
      actionsBar.appendChild(calDone);
    } else if (isSyncingGoogle) {
      const calBusy = document.createElement('span');
      calBusy.className = 'meta-chip';
      calBusy.textContent = 'Syncing...';
      actionsBar.appendChild(calBusy);
    } else if (googleJob?.status === 'pending') {
      const calQueued = document.createElement('span');
      calQueued.className = 'meta-chip';
      calQueued.title = googleJob.last_error || 'Will retry automatically when online';
      calQueued.textContent = 'Calendar queued';
      actionsBar.appendChild(calQueued);
    } else if (googleJob?.status === 'failed' && !isInactive) {
      const calRetry = document.createElement('button');
      calRetry.type = 'button';
      calRetry.className = 'link-pill sync-pill-warn';
      calRetry.dataset.action = 'sync-google';
      calRetry.dataset.id = item.id;
      calRetry.title = googleJob.last_error || 'Calendar sync failed — click to retry';
      calRetry.textContent = 'Calendar retry';
      actionsBar.appendChild(calRetry);
    } else if (!isInactive && showCalendarTools) {
      const calBtn = document.createElement('button');
      calBtn.type = 'button';
      calBtn.className = 'link-pill link-pill-subtle';
      calBtn.dataset.action = 'calendar-action';
      calBtn.dataset.id = item.id;
      calBtn.title = state.googleAuthStatus.connected
        ? 'Push directly to Google Calendar'
        : 'Open pre-filled event in Google Calendar';
      if (state.googleAuthStatus.connected) {
        calBtn.textContent = 'Calendar';
      } else {
        setLabelWithOptionalIcon(calBtn, 'Calendar', 'externalArrow');
      }
      actionsBar.appendChild(calBtn);
    }

    if (!isInactive && showCalendarTools) {
      const icsBtn = document.createElement('button');
      icsBtn.type = 'button';
      icsBtn.className = 'link-pill link-pill-subtle';
      icsBtn.dataset.action = 'download-ics';
      icsBtn.dataset.id = item.id;
      icsBtn.title = 'Download RFC 5545 .ics calendar file';
      icsBtn.textContent = '.ics';
      actionsBar.appendChild(icsBtn);
    }

    if (item.synced_to_todoist) {
      const tdDone = document.createElement('span');
      tdDone.className = 'meta-chip meta-chip-synced';
      setLabelWithOptionalIcon(tdDone, 'Todoist', 'check', 'before');
      actionsBar.appendChild(tdDone);
    } else if (isSyncingTodoist) {
      const tdBusy = document.createElement('span');
      tdBusy.className = 'meta-chip';
      tdBusy.textContent = 'Syncing...';
      actionsBar.appendChild(tdBusy);
    } else if (todoistJob?.status === 'pending') {
      const tdQueued = document.createElement('span');
      tdQueued.className = 'meta-chip';
      tdQueued.title = todoistJob.last_error || 'Will retry automatically when online';
      tdQueued.textContent = 'Todoist queued';
      actionsBar.appendChild(tdQueued);
    } else if (todoistJob?.status === 'failed' && !isInactive) {
      const tdRetry = document.createElement('button');
      tdRetry.type = 'button';
      tdRetry.className = 'link-pill sync-pill-warn';
      tdRetry.dataset.action = 'sync-todoist';
      tdRetry.dataset.id = item.id;
      tdRetry.title = todoistJob.last_error || 'Todoist sync failed — click to retry';
      tdRetry.textContent = 'Todoist retry';
      actionsBar.appendChild(tdRetry);
    } else if (!isInactive && item.item_type !== 'event') {
      const tdBtn = document.createElement('button');
      tdBtn.type = 'button';
      tdBtn.className = 'link-pill link-pill-subtle';
      tdBtn.dataset.action = 'sync-todoist';
      tdBtn.dataset.id = item.id;
      tdBtn.title = state.todoistAuthStatus.connected
        ? 'Push task to Todoist (API v1)'
        : 'Configure Todoist in Preferences';
      tdBtn.textContent = 'Todoist';
      actionsBar.appendChild(tdBtn);
    }

    const editBtn = document.createElement('button');
    editBtn.type = 'button';
    editBtn.className = 'inline-edit-btn';
    editBtn.dataset.action = 'toggle-inline-edit';
    editBtn.dataset.id = item.id;
    editBtn.setAttribute('aria-expanded', String(isEditing));
    setLabelWithOptionalIcon(editBtn, isEditing ? 'Close edit' : 'Edit', 'edit', 'before');
    actionsBar.appendChild(editBtn);

    if (isArchived) {
      const restoreBtn = document.createElement('button');
      restoreBtn.type = 'button';
      restoreBtn.className = 'link-pill';
      restoreBtn.dataset.action = 'restore-item';
      restoreBtn.dataset.id = item.id;
      restoreBtn.textContent = 'Restore';
      actionsBar.appendChild(restoreBtn);
    }

    const deleteBtn = document.createElement('button');
    deleteBtn.type = 'button';
    deleteBtn.className = 'delete-btn';
    deleteBtn.dataset.action = 'delete-item';
    deleteBtn.dataset.id = item.id;
    deleteBtn.title = 'Delete task';
    deleteBtn.setAttribute('aria-label', `Delete "${item.title}"`);
    setLabelWithOptionalIcon(deleteBtn, 'Delete', 'trash', 'before');
    actionsBar.appendChild(deleteBtn);

    drawer.appendChild(actionsBar);

    if (isEditing) {
      drawer.appendChild(createSavedItemInlineEditForm(item));
    }
  }

  card.appendChild(drawer);
  return card;
}

function appendGroupSection(
  fragment,
  title,
  items,
  conflictMap = new Map(),
  labelModifierClass = ''
) {
  if (!items.length) {
    return;
  }

  const headerRow = document.createElement('div');
  headerRow.className = 'group-header-row';

  const labelEl = document.createElement('h3');
  labelEl.className = `group-label${labelModifierClass ? ` ${labelModifierClass}` : ''}`;
  labelEl.textContent = title;

  const countEl = document.createElement('span');
  countEl.className = 'group-count';
  countEl.textContent = String(items.length);

  headerRow.append(labelEl, countEl);
  fragment.appendChild(headerRow);

  for (const item of items) {
    fragment.appendChild(createItemCardElement(item, conflictMap.get(item.id) || null));
  }
}

/* ==========================================================================
   OMNIBOX SMART UNIFIED FEED & CLASSIC RECALL / BRIEFING VIEWS
   ========================================================================== */

/**
 * Checks whether an item matches a search query string across title, notes,
 * domain, quote, subtasks, and `#tags`.
 *
 * @param {Record<string, any>} item
 * @param {string} lowerQuery
 * @returns {boolean}
 */
function itemMatchesSearchQuery(item, lowerQuery) {
  if (!lowerQuery) {
    return true;
  }
  const haystack = [
    item.title,
    item.description || '',
    item.source_domain || '',
    item.source_quote || '',
    ...(item.subtasks || []),
    ...(item.tags || []).map((t) => `#${t}`)
  ]
    .join(' ')
    .toLowerCase();
  return haystack.includes(lowerQuery);
}

/**
 * Renders the Omnibox Smart Feed:
 * 1. Live search results when `#omnibox-search-bar` has an active query.
 * 2. Otherwise:
 *    - **`On this page`**: surfaced directly below the Omnibox *only* when the active
 *      tab has open linked items (completely hidden when empty).
 *    - Unified **`Upcoming`** schedule groups (`Time overlaps`, `Overdue`, `Today`,
 *      `Upcoming`, `No date`, and collapsible `Completed`).
 */
function renderOmniboxFeed(openItems, doneItems, conflictMap) {
  dom.omniboxItemsList.replaceChildren();

  const query = state.omniboxSearchOpen ? state.omniboxQuery.trim().toLowerCase() : '';
  if (query) {
    const matches = state.items.filter((item) => itemMatchesSearchQuery(item, query));
    if (!matches.length) {
      const emptySearch = document.createElement('div');
      emptySearch.className = 'empty-list';
      emptySearch.textContent = `No matches for "${state.omniboxQuery.trim()}".`;
      dom.omniboxItemsList.appendChild(emptySearch);
      return;
    }

    const searchFrag = document.createDocumentFragment();
    appendGroupSection(searchFrag, 'Search results', matches, conflictMap);
    dom.omniboxItemsList.appendChild(searchFrag);
    return;
  }

  const context = partitionItemsForUrlContext(openItems, state.tabInfo.url);
  const onThisPageItems = context.pageItems;
  const onThisPageIds = new Set(onThisPageItems.map((item) => item.id));

  if (!openItems.length && !doneItems.length) {
    const emptyEl = document.createElement('div');
    emptyEl.className = 'empty-list';
    emptyEl.textContent = 'No open tasks yet. Write, dictate, or scan a page above.';
    dom.omniboxItemsList.appendChild(emptyEl);
    return;
  }

  const now = new Date();
  const { todayDate } = getLocalWallClock(now);

  const timeOverlaps = [];
  const overdue = [];
  const today = [];
  const upcoming = [];
  const noDate = [];

  for (const item of openItems) {
    if (onThisPageIds.has(item.id)) {
      continue;
    }
    const conflict = conflictMap.get(item.id);
    if (conflict?.hasScheduleConflict) {
      timeOverlaps.push(item);
    } else if (isItemOverdueLocal(item, now)) {
      overdue.push(item);
    } else if (item.due_date === todayDate) {
      today.push(item);
    } else if (item.due_date && item.due_date > todayDate) {
      upcoming.push(item);
    } else {
      noDate.push(item);
    }
  }

  const fragment = document.createDocumentFragment();

  // Surface "On this page" strictly when open page-linked items exist
  if (onThisPageItems.length > 0) {
    appendGroupSection(
      fragment,
      'On this page',
      onThisPageItems,
      conflictMap,
      'group-label-navy'
    );
  }

  appendGroupSection(fragment, 'Time overlaps', timeOverlaps, conflictMap, 'group-label-danger');
  appendGroupSection(fragment, 'Overdue', overdue, conflictMap, 'group-label-danger');
  appendGroupSection(fragment, 'Today', today, conflictMap, 'group-label-navy');
  appendGroupSection(fragment, 'Upcoming', upcoming, conflictMap);
  appendGroupSection(fragment, 'No date', noDate, conflictMap);

  if (doneItems.length > 0) {
    const toggleBtn = document.createElement('button');
    toggleBtn.type = 'button';
    toggleBtn.className = 'group-toggle-btn';
    toggleBtn.dataset.action = 'toggle-omnibox-completed';
    toggleBtn.setAttribute('aria-expanded', String(state.omniboxCompletedOpen));

    const labelSpan = document.createElement('span');
    labelSpan.textContent = `Completed (${doneItems.length})`;

    const stateSpan = document.createElement('span');
    stateSpan.textContent = state.omniboxCompletedOpen ? 'Hide' : 'Show';

    toggleBtn.append(labelSpan, stateSpan);
    fragment.appendChild(toggleBtn);

    if (state.omniboxCompletedOpen) {
      for (const doneItem of doneItems) {
        fragment.appendChild(createItemCardElement(doneItem, null));
      }
    }
  }

  dom.omniboxItemsList.appendChild(fragment);
}

function renderRecallView(conflictMap = new Map()) {
  dom.recallItemsList.replaceChildren();

  const context = partitionItemsForUrlContext(state.items, state.tabInfo.url);
  dom.recallCount.textContent = String(context.badgeCount);
  dom.recallCount.hidden = context.badgeCount === 0;

  const query = state.recallQuery.trim().toLowerCase();
  const matchesFilter = (item) => {
    if (state.recallFilter === 'archived') {
      if (item.status !== 'archived') {
        return false;
      }
    } else if (item.status === 'archived' && !query) {
      return false;
    }

    if (state.recallFilter === 'open' && item.status !== 'open') {
      return false;
    }
    if (state.recallFilter === 'event' && item.item_type !== 'event') {
      return false;
    }
    if (state.recallFilter === 'high' && item.priority !== 'high') {
      return false;
    }
    return itemMatchesSearchQuery(item, query);
  };

  const filteredAll = state.items.filter(matchesFilter);
  if (!filteredAll.length) {
    const emptyEl = document.createElement('div');
    emptyEl.className = 'empty-list';
    emptyEl.textContent = query
      ? `No matches for "${state.recallQuery.trim()}".`
      : state.recallFilter === 'archived'
        ? 'No archived tasks yet.'
        : state.recallFilter !== 'all'
          ? 'No tasks match this filter.'
          : 'Saved tasks and page highlights will appear here.';
    dom.recallItemsList.appendChild(emptyEl);
    return;
  }

  const fragment = document.createDocumentFragment();
  const pageMatches = context.pageItems.filter(matchesFilter);
  const siteMatches = context.siteItems.filter(matchesFilter);
  const contextualIds = new Set([
    ...pageMatches.map((i) => i.id),
    ...siteMatches.map((i) => i.id)
  ]);
  const remainingMatches = filteredAll.filter((item) => !contextualIds.has(item.id));

  if (context.domain && !query && state.recallFilter !== 'archived') {
    if (pageMatches.length === 0 && siteMatches.length === 0) {
      const calmNote = document.createElement('div');
      calmNote.className = 'context-calm-note';
      calmNote.textContent = `No open tasks on ${context.domain}.`;
      fragment.appendChild(calmNote);
    } else {
      appendGroupSection(fragment, 'On this page', pageMatches, conflictMap, 'group-label-navy');
      appendGroupSection(fragment, `Also on ${context.domain}`, siteMatches, conflictMap);
    }

    if (remainingMatches.length > 0) {
      const otherTitle =
        pageMatches.length > 0 || siteMatches.length > 0 ? 'Other saved tasks' : 'All saved tasks';
      appendGroupSection(fragment, otherTitle, remainingMatches, conflictMap);
    }
  } else {
    appendGroupSection(fragment, 'On this page', pageMatches, conflictMap, 'group-label-navy');
    if (context.domain) {
      appendGroupSection(fragment, `Also on ${context.domain}`, siteMatches, conflictMap);
    }
    const resultsLabel =
      state.recallFilter === 'archived'
        ? 'Archived'
        : pageMatches.length > 0 || siteMatches.length > 0
          ? 'Other matches'
          : 'Matches';
    appendGroupSection(fragment, resultsLabel, remainingMatches, conflictMap);
  }

  dom.recallItemsList.appendChild(fragment);
}

function renderBriefingView(openItems, doneItems, conflictMap) {
  dom.briefingItemsList.replaceChildren();

  const now = new Date();
  const { todayDate } = getLocalWallClock(now);

  const todayOpenTotal = openItems.filter((item) => item.due_date === todayDate).length;
  const conflictOpenTotal = openItems.filter(
    (item) => conflictMap.get(item.id)?.hasScheduleConflict
  ).length;

  dom.statOpen.textContent = String(openItems.length);
  dom.statToday.textContent = String(todayOpenTotal);
  dom.statConflicts.textContent = String(conflictOpenTotal);
  dom.statConflictsCell.classList.toggle('has-conflicts', conflictOpenTotal > 0);

  if (!openItems.length && !doneItems.length) {
    const emptyEl = document.createElement('div');
    emptyEl.className = 'empty-list';
    emptyEl.textContent = 'No upcoming tasks or deadlines yet.';
    dom.briefingItemsList.appendChild(emptyEl);
    return;
  }

  const timeOverlaps = [];
  const overdue = [];
  const today = [];
  const upcoming = [];
  const noDate = [];

  for (const item of openItems) {
    const conflict = conflictMap.get(item.id);
    if (conflict?.hasScheduleConflict) {
      timeOverlaps.push(item);
    } else if (isItemOverdueLocal(item, now)) {
      overdue.push(item);
    } else if (item.due_date === todayDate) {
      today.push(item);
    } else if (item.due_date && item.due_date > todayDate) {
      upcoming.push(item);
    } else {
      noDate.push(item);
    }
  }

  const fragment = document.createDocumentFragment();
  appendGroupSection(fragment, 'Time overlaps', timeOverlaps, conflictMap, 'group-label-danger');
  appendGroupSection(fragment, 'Overdue', overdue, conflictMap, 'group-label-danger');
  appendGroupSection(fragment, 'Today', today, conflictMap, 'group-label-navy');
  appendGroupSection(fragment, 'Upcoming', upcoming, conflictMap);
  appendGroupSection(fragment, 'No date', noDate, conflictMap);

  if (doneItems.length > 0) {
    const toggleBtn = document.createElement('button');
    toggleBtn.type = 'button';
    toggleBtn.className = 'group-toggle-btn';
    toggleBtn.dataset.action = 'toggle-completed-group';
    toggleBtn.setAttribute('aria-expanded', String(state.briefingCompletedOpen));

    const labelSpan = document.createElement('span');
    labelSpan.textContent = `Completed (${doneItems.length})`;

    const stateSpan = document.createElement('span');
    stateSpan.textContent = state.briefingCompletedOpen ? 'Hide' : 'Show';

    toggleBtn.append(labelSpan, stateSpan);
    fragment.appendChild(toggleBtn);

    if (state.briefingCompletedOpen) {
      for (const doneItem of doneItems) {
        fragment.appendChild(createItemCardElement(doneItem, null));
      }
    }
  }

  dom.briefingItemsList.appendChild(fragment);
}

function renderAllViews() {
  const allItems = state.items;
  const activeItems = allItems.filter((item) => item.status !== 'archived');
  const openItems = activeItems.filter((item) => item.status === 'open');
  const doneItems = activeItems.filter((item) => item.status === 'done');
  const conflictMap = analyzeOpenSetConflicts(openItems);

  dom.briefingCount.textContent = String(openItems.length);
  dom.briefingCount.hidden = openItems.length === 0;

  // 1. Omnibox Smart Unified Feed
  renderOmniboxFeed(openItems, doneItems, conflictMap);

  // 2. Classic Add "Open tasks" list
  if (openItems.length > 0) {
    dom.clipSavedSummary.textContent =
      openItems.length === 1 ? '1 open' : `${openItems.length} open`;
  } else if (doneItems.length > 0) {
    dom.clipSavedSummary.textContent = 'All caught up';
  } else {
    dom.clipSavedSummary.textContent = '';
  }

  dom.clipItemsList.replaceChildren();
  if (!activeItems.length) {
    const emptyClip = document.createElement('div');
    emptyClip.className = 'empty-list';
    emptyClip.textContent = 'No open tasks yet. Add one above or scan a webpage.';
    dom.clipItemsList.appendChild(emptyClip);
  } else {
    const clipFrag = document.createDocumentFragment();
    for (const item of activeItems) {
      clipFrag.appendChild(createItemCardElement(item, conflictMap.get(item.id) || null));
    }
    dom.clipItemsList.appendChild(clipFrag);
  }

  const hasDraftInput = Boolean(
    dom.quickCaptureInput.value.trim() ||
      dom.fieldTitle.value.trim() ||
      dom.fieldDueDate.value ||
      dom.fieldDueTime.value
  );
  updateClipConflictBanner(hasDraftInput);

  // 3. Classic Recall & Briefing views
  renderRecallView(conflictMap);
  renderBriefingView(openItems, doneItems, conflictMap);
}

async function refreshItemsFromDB() {
  const [items, syncQueue] = await Promise.all([getAllItems(), getAllSyncQueueEntries()]);
  state.items = items;
  state.syncQueue = syncQueue;
  renderAllViews();
}

/* ==========================================================================
   EXTERNAL SYNC DISPATCH, FORM SUBMIT & PROGRESSIVE CARD ACTIONS
   ========================================================================== */

async function triggerBackgroundItemSync(itemId, service) {
  const syncKey = `${itemId}:${service}`;
  if (state.syncingKeys.has(syncKey)) {
    return;
  }

  state.syncingKeys.add(syncKey);
  announcePolite(`Syncing with ${service === 'google' ? 'Google Calendar' : 'Todoist'}.`);
  renderAllViews();

  try {
    const res = await chrome.runtime.sendMessage({
      type: 'SYNC_ITEM',
      itemId,
      service
    });

    await refreshItemsFromDB();

    if (res?.job?.status === 'failed' && res.job.last_error) {
      showFormFeedback(res.job.last_error, true);
    } else if (res?.job?.status === 'pending') {
      showFormFeedback('Offline — queued for automatic sync retry.');
    } else if (res?.job?.status === 'synced') {
      announcePolite(`Synced to ${service === 'google' ? 'Google Calendar' : 'Todoist'}.`);
    }
  } catch (error) {
    showFormFeedback(error?.message || 'Unable to trigger sync.', true);
  } finally {
    state.syncingKeys.delete(syncKey);
    renderAllViews();
  }
}

function openPreferencesSection(section) {
  dom.settingsPanel.hidden = false;
  dom.settingsToggle.setAttribute('aria-expanded', 'true');

  if (section === 'todoist') {
    dom.todoistConfigFields.hidden = false;
    dom.toggleTodoistConfigBtn.textContent = 'Hide';
    dom.toggleTodoistConfigBtn.setAttribute('aria-expanded', 'true');
    showTransientFeedback(
      dom.todoistFeedback,
      'Paste your Todoist API token (or connect OAuth) to push tasks in 1 tap.'
    );
    dom.settingTodoistToken.focus();
  } else if (section === 'google') {
    dom.googleConfigFields.hidden = false;
    dom.toggleGoogleConfigBtn.textContent = 'Hide';
    dom.toggleGoogleConfigBtn.setAttribute('aria-expanded', 'true');
    dom.settingGoogleClientId.focus();
  }
  refreshSyncAccountsUI();
}

/**
 * Safeguards #1 & #3:
 * - Flushes active voice dictation cleanly before saving.
 * - Saves clean short commands (e.g. `"Submit report Friday 5pm"`) instantaneously via
 *   `deterministic_parser.js`.
 * - Routes voice transcripts or conversational/multi-clause/Taglish phrasing through
 *   `routeSingleCaptureWithTimeout()` (`3.5s` ceiling) when `Offline parser only` is OFF.
 */
async function handleFormSubmit(event) {
  event.preventDefault();
  if (state.isSubmittingItem) {
    return;
  }

  state.isSubmittingItem = true;
  dom.saveItemBtn.disabled = true;

  try {
    const cameFromVoice = Boolean(
      state.isRecordingVoice ||
        state.isFlushingVoice ||
        state.draftFromVoice ||
        state.clipMode === 'voice'
    );

    if (state.isRecordingVoice || activeVoiceStopPromise) {
      await stopVoiceRecording({ skipAIRefine: true });
    }

    const rawQuick = dom.quickCaptureInput.value.trim();
    if (!dom.fieldTitle.value.trim() && rawQuick) {
      syncQuickCaptureDraft();
    }

    const shouldRunConversationalPolish = Boolean(
      rawQuick &&
        !state.settings?.force_offline_parser &&
        !state.detailsManuallyEdited &&
        !state.aiHydratedDraft &&
        !state.activeCropSession &&
        (cameFromVoice || isConversationalOrCodeSwitched(rawQuick))
    );

    if (shouldRunConversationalPolish) {
      announcePolite('Polishing task phrasing.');
      const { item } = await routeSingleCaptureWithTimeout(rawQuick, AI_CLEANUP_TIMEOUT_MS);
      if (item && item.title) {
        applyStructuredItemToClipForm(item, { syncQuickInput: false });
      }
    }

    const title = dom.fieldTitle.value.trim();
    if (!title) {
      showFormFeedback('Write or dictate a task first before saving.', true);
      if (state.detailsOpen) {
        dom.fieldTitle.focus();
      } else {
        dom.quickCaptureInput.focus();
      }
      return;
    }

    const rawNotes = dom.fieldNotes.value.trim();
    const subtasks = parseSubtasksText(dom.fieldSubtasks.value);
    const tags = extractTags(
      `${rawQuick} ${title} ${rawNotes}`,
      state.draftTags.length ? state.draftTags : state.settings?.default_tags || []
    );
    const cleanDescription = cleanUserNotes(rawNotes);

    const isScreenshotCapture = Boolean(
      state.activeCropSession ||
        (state.uiMode === 'classic' && state.clipMode === 'screenshot')
    );
    const captureType = isScreenshotCapture
      ? 'screenshot'
      : cameFromVoice
        ? 'voice'
        : 'text';

    let sourceUrl = null;
    let sourceDomain = null;
    let sourceQuote = state.draftSourceQuote;
    let deepLink = null;

    if (dom.fieldLinkPage.checked) {
      if (state.cropContext?.sourceUrl) {
        sourceUrl = state.cropContext.sourceUrl;
        sourceDomain = state.cropContext.sourceDomain || normalizeDomain(sourceUrl);
        sourceQuote = state.cropContext.sourceQuote || sourceQuote;
        deepLink =
          state.cropContext.deepLink ||
          (sourceUrl && sourceQuote ? buildTextFragmentUrl(sourceUrl, sourceQuote) : null);
      } else if (!state.tabInfo.restricted && state.tabInfo.url) {
        sourceUrl = stripTextDirective(state.tabInfo.url);
        sourceDomain = normalizeDomain(state.tabInfo.url);
      }
    }

    await addItem({
      capture_type: captureType,
      item_type: dom.fieldType.value,
      title,
      description: cleanDescription,
      priority: dom.fieldPriority.value,
      due_date: dom.fieldDueDate.value || null,
      due_time: dom.fieldDueTime.value || null,
      subtasks,
      tags,
      source_url: sourceUrl,
      source_domain: sourceDomain,
      source_quote: sourceQuote,
      deep_link: deepLink,
      confidence: state.detailsManuallyEdited ? 1.0 : state.draftConfidence,
      status: 'open'
    });

    await clearCropSessionState();
    notifyBadgesChanged();
    resetCaptureForm();
    await refreshItemsFromDB();
    showFormFeedback('Saved');
    focusPrimaryComposerInput();
  } catch (error) {
    showFormFeedback(error?.message || 'Unable to save task.', true);
  } finally {
    state.isSubmittingItem = false;
    dom.saveItemBtn.disabled = false;
  }
}

function toggleItemExpanded(itemId) {
  if (!itemId) {
    return;
  }
  if (state.expandedItemIds.has(itemId)) {
    state.expandedItemIds.delete(itemId);
    if (state.editingItemId === itemId) {
      state.editingItemId = null;
    }
  } else {
    state.expandedItemIds.add(itemId);
  }
  renderAllViews();
}

async function handleItemListAction(event) {
  const target = event.target instanceof Element ? event.target : null;
  if (!target) {
    return;
  }

  // Keyboard Enter / Space on collapsed/expanded task summary row
  if (event.type === 'keydown') {
    const summaryRow = target.closest('.item-summary-row[data-action="toggle-expand"]');
    if (
      summaryRow &&
      target === summaryRow &&
      (event.key === 'Enter' || event.key === ' ')
    ) {
      event.preventDefault();
      toggleItemExpanded(summaryRow.dataset.id);
    }
    return;
  }

  // Checkbox completion toggle (never toggles drawer)
  const checkbox = target.closest('input[data-action="toggle-status"]');
  if (checkbox && event.type === 'change') {
    event.stopPropagation();
    const id = checkbox.dataset.id;
    const nextStatus = checkbox.checked ? 'done' : 'open';
    try {
      await updateItem(id, { status: nextStatus });
      if (nextStatus === 'done') {
        state.expandedItemIds.delete(id);
        if (state.editingItemId === id) {
          state.editingItemId = null;
        }
      }
      notifyBadgesChanged();
      await refreshItemsFromDB();
      if (state.scanDrafts.length) {
        renderBatchReviewSection();
      }
    } catch (error) {
      console.error('[Ross] Failed to toggle item status:', error);
      await refreshItemsFromDB();
    }
    return;
  }

  if (event.type !== 'click') {
    return;
  }

  const toggleOmniboxDoneBtn = target.closest('button[data-action="toggle-omnibox-completed"]');
  if (toggleOmniboxDoneBtn) {
    state.omniboxCompletedOpen = !state.omniboxCompletedOpen;
    renderAllViews();
    return;
  }

  const toggleCompletedBtn = target.closest('button[data-action="toggle-completed-group"]');
  if (toggleCompletedBtn) {
    state.briefingCompletedOpen = !state.briefingCompletedOpen;
    renderAllViews();
    return;
  }

  const deepLinkBtn = target.closest('button[data-action="open-deeplink"]');
  if (deepLinkBtn) {
    event.stopPropagation();
    const item = state.items.find((entry) => entry.id === deepLinkBtn.dataset.id);
    const urlToOpen = item?.deep_link || item?.source_url;
    if (urlToOpen) {
      openVerifiedDeepLink(urlToOpen);
    }
    return;
  }

  const editBtn = target.closest('button[data-action="toggle-inline-edit"]');
  if (editBtn) {
    event.stopPropagation();
    const id = editBtn.dataset.id;
    state.editingItemId = state.editingItemId === id ? null : id;
    renderAllViews();
    return;
  }

  const restoreBtn = target.closest('button[data-action="restore-item"]');
  if (restoreBtn) {
    event.stopPropagation();
    const id = restoreBtn.dataset.id;
    try {
      await updateItem(id, { status: 'open' });
      notifyBadgesChanged();
      await refreshItemsFromDB();
    } catch (error) {
      console.error('[Ross] Failed to restore archived item:', error);
    }
    return;
  }

  const downloadIcsBtn = target.closest('button[data-action="download-ics"]');
  if (downloadIcsBtn) {
    event.stopPropagation();
    const item = state.items.find((entry) => entry.id === downloadIcsBtn.dataset.id);
    if (item) {
      downloadItemAsICS(item);
    }
    return;
  }

  const calendarActionBtn = target.closest('button[data-action="calendar-action"]');
  if (calendarActionBtn) {
    event.stopPropagation();
    const item = state.items.find((entry) => entry.id === calendarActionBtn.dataset.id);
    if (!item) {
      return;
    }
    if (state.googleAuthStatus.connected) {
      await triggerBackgroundItemSync(item.id, 'google');
    } else {
      openVerifiedDeepLink(buildGoogleCalendarTemplateUrl(item));
    }
    return;
  }

  const syncGoogleBtn = target.closest('button[data-action="sync-google"]');
  if (syncGoogleBtn) {
    event.stopPropagation();
    const item = state.items.find((entry) => entry.id === syncGoogleBtn.dataset.id);
    if (!item) {
      return;
    }
    if (!state.googleAuthStatus.connected) {
      openPreferencesSection('google');
      return;
    }
    await triggerBackgroundItemSync(item.id, 'google');
    return;
  }

  const syncTodoistBtn = target.closest('button[data-action="sync-todoist"]');
  if (syncTodoistBtn) {
    event.stopPropagation();
    const item = state.items.find((entry) => entry.id === syncTodoistBtn.dataset.id);
    if (!item) {
      return;
    }
    if (!state.todoistAuthStatus.connected) {
      openPreferencesSection('todoist');
      return;
    }
    await triggerBackgroundItemSync(item.id, 'todoist');
    return;
  }

  const deleteBtn = target.closest('button[data-action="delete-item"]');
  if (deleteBtn) {
    event.stopPropagation();
    const id = deleteBtn.dataset.id;
    try {
      state.expandedItemIds.delete(id);
      if (state.editingItemId === id) {
        state.editingItemId = null;
      }
      await deleteItem(id);
      notifyBadgesChanged();
      await refreshItemsFromDB();
      if (state.scanDrafts.length) {
        renderBatchReviewSection();
      }
    } catch (error) {
      console.error('[Ross] Failed to delete item:', error);
    }
    return;
  }

  // Row click toggles progressive-disclosure drawer
  const summaryRow = target.closest('.item-summary-row[data-action="toggle-expand"]');
  if (summaryRow) {
    toggleItemExpanded(summaryRow.dataset.id);
  }
}

/* ==========================================================================
   EVENT BINDING & BOOTSTRAP
   ========================================================================== */

function toggleOmniboxSearch(forceState) {
  const nextOpen =
    typeof forceState === 'boolean' ? forceState : !state.omniboxSearchOpen;
  state.omniboxSearchOpen = nextOpen;
  if (!nextOpen) {
    state.omniboxQuery = '';
    dom.omniboxSearchInput.value = '';
  }
  syncLayoutVisibility();
  renderAllViews();

  if (nextOpen) {
    requestAnimationFrame(() => {
      dom.omniboxSearchInput.focus();
    });
  } else {
    focusPrimaryComposerInput();
  }
}

function bindEvents() {
  // Header layout toggle & Preferences layout select
  dom.toggleUiMode.addEventListener('click', () => {
    const nextMode = state.uiMode === 'omnibox' ? 'classic' : 'omnibox';
    setUiMode(nextMode, { persist: true });
  });

  dom.settingUiMode.addEventListener('change', () => {
    const chosen = dom.settingUiMode.value === 'classic' ? 'classic' : 'omnibox';
    setUiMode(chosen, { persist: true });
  });

  dom.openShortcutsBtn.addEventListener('click', handleOpenShortcutsPage);

  // Header Omnibox search toggle & inline search controls
  dom.omniboxSearchToggle.addEventListener('click', () => {
    toggleOmniboxSearch();
  });

  dom.omniboxSearchInput.addEventListener('input', () => {
    state.omniboxQuery = dom.omniboxSearchInput.value;
    renderAllViews();
  });

  dom.omniboxSearchInput.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      toggleOmniboxSearch(false);
    }
  });

  dom.omniboxSearchClear.addEventListener('click', () => {
    toggleOmniboxSearch(false);
  });

  // Classic 4-tab navigation (click + WAI-ARIA Arrow/Home/End keyboard flow)
  for (const btn of dom.tabButtons) {
    btn.addEventListener('click', () => {
      setActiveTab(btn.dataset.tab);
    });
  }

  dom.classicTopNav.addEventListener('keydown', (event) => {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) {
      return;
    }
    const currentIndex = dom.tabButtons.findIndex((b) => b === document.activeElement);
    if (currentIndex === -1) {
      return;
    }
    event.preventDefault();
    let nextIndex = currentIndex;
    if (event.key === 'ArrowRight') {
      nextIndex = (currentIndex + 1) % dom.tabButtons.length;
    } else if (event.key === 'ArrowLeft') {
      nextIndex = (currentIndex - 1 + dom.tabButtons.length) % dom.tabButtons.length;
    } else if (event.key === 'Home') {
      nextIndex = 0;
    } else if (event.key === 'End') {
      nextIndex = dom.tabButtons.length - 1;
    }
    const targetTabBtn = dom.tabButtons[nextIndex];
    if (targetTabBtn) {
      targetTabBtn.focus();
      setActiveTab(targetTabBtn.dataset.tab);
    }
  });

  // Layered Escape key dismissal (closes inner disclosures/panels before popup)
  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape' || event.defaultPrevented) {
      return;
    }

    if (!dom.wipeConfirmBox.hidden) {
      event.preventDefault();
      dom.wipeConfirmBox.hidden = true;
      dom.wipeDataBtn.setAttribute('aria-expanded', 'false');
      dom.wipeDataBtn.focus();
      return;
    }

    if (state.editingItemId) {
      event.preventDefault();
      const closedId = state.editingItemId;
      state.editingItemId = null;
      renderAllViews();
      requestAnimationFrame(() => {
        const row = document.querySelector(
          `.item-card[data-item-id="${closedId}"] .item-summary-row`
        );
        if (row instanceof HTMLElement) {
          row.focus();
        }
      });
      return;
    }

    const editingDraft = state.scanDrafts.find((d) => d.editOpen);
    if (editingDraft && !dom.panelScan.hidden) {
      event.preventDefault();
      editingDraft.editOpen = false;
      renderBatchReviewSection();
      persistReviewDraftsToSession();
      requestAnimationFrame(() => {
        const btn = dom.scanDraftsList.querySelector(
          `button[data-scan-action="toggle-edit"][data-draft-id="${editingDraft.draft_id}"]`
        );
        if (btn instanceof HTMLElement) {
          btn.focus();
        }
      });
      return;
    }

    if (!dom.settingsPanel.hidden) {
      event.preventDefault();
      dom.settingsPanel.hidden = true;
      dom.settingsToggle.setAttribute('aria-expanded', 'false');
      dom.wipeConfirmBox.hidden = true;
      dom.wipeDataBtn.setAttribute('aria-expanded', 'false');
      dom.settingsToggle.focus();
      return;
    }

    if (state.uiMode === 'omnibox' && state.omniboxSearchOpen) {
      event.preventDefault();
      toggleOmniboxSearch(false);
      return;
    }

    if (state.detailsOpen) {
      event.preventDefault();
      setDetailsDrawerOpen(false);
      dom.toggleDetailsBtn.focus();
      return;
    }

    if (state.isRecordingVoice) {
      event.preventDefault();
      stopVoiceRecording({ skipAIRefine: false });
      return;
    }

    if (state.isScanning && activeScanAbort) {
      event.preventDefault();
      activeScanAbort.abort();
    }
  });

  dom.settingsToggle.addEventListener('click', () => {
    const willOpen = dom.settingsPanel.hidden;
    dom.settingsPanel.hidden = !willOpen;
    dom.settingsToggle.setAttribute('aria-expanded', String(willOpen));
    if (willOpen) {
      refreshShortcutsUI();
      refreshRouterAndPermissionUI();
      refreshSyncAccountsUI();
    } else {
      dom.wipeConfirmBox.hidden = true;
      dom.wipeDataBtn.setAttribute('aria-expanded', 'false');
    }
  });

  dom.settingDefaultPriority.addEventListener('change', async () => {
    const nextPriority = dom.settingDefaultPriority.value;
    state.settings = await saveSettings({ default_priority: nextPriority });
    if (!dom.quickCaptureInput.value.trim() && !state.detailsManuallyEdited) {
      dom.fieldPriority.value = nextPriority;
      renderDraftPreviewChips();
    }
  });

  dom.settingAutoBadge.addEventListener('change', async () => {
    state.settings = await saveSettings({
      auto_badge: dom.settingAutoBadge.checked
    });
    notifyBadgesChanged();
  });

  dom.settingForceOffline.addEventListener('change', async () => {
    state.settings = await saveSettings({
      force_offline_parser: dom.settingForceOffline.checked
    });
    await refreshRouterAndPermissionUI();
  });

  dom.settingByokEnabled.addEventListener('change', async () => {
    state.settings = await saveSettings({
      byok_enabled: dom.settingByokEnabled.checked
    });
    await refreshRouterAndPermissionUI();
  });

  dom.settingByokEndpoint.addEventListener('input', () => {
    refreshRouterAndPermissionUI();
  });

  dom.saveByokBtn.addEventListener('click', handleSaveBYOKClick);
  dom.grantByokBtn.addEventListener('click', handleGrantBYOKClick);

  dom.toggleGoogleConfigBtn.addEventListener('click', () => {
    const willShow = dom.googleConfigFields.hidden;
    dom.googleConfigFields.hidden = !willShow;
    dom.toggleGoogleConfigBtn.textContent = willShow ? 'Hide' : 'Setup';
    dom.toggleGoogleConfigBtn.setAttribute('aria-expanded', String(willShow));
  });
  dom.connectGoogleBtn.addEventListener('click', handleConnectGoogleClick);
  dom.disconnectGoogleBtn.addEventListener('click', handleDisconnectGoogleClick);

  dom.toggleTodoistConfigBtn.addEventListener('click', () => {
    const willShow = dom.todoistConfigFields.hidden;
    dom.todoistConfigFields.hidden = !willShow;
    dom.toggleTodoistConfigBtn.textContent = willShow ? 'Hide' : 'Setup';
    dom.toggleTodoistConfigBtn.setAttribute('aria-expanded', String(willShow));
  });
  dom.saveTodoistTokenBtn.addEventListener('click', handleSaveTodoistTokenClick);
  dom.connectTodoistOAuthBtn.addEventListener('click', handleConnectTodoistOAuthClick);
  dom.disconnectTodoistBtn.addEventListener('click', handleDisconnectTodoistClick);

  dom.settingAutoDeleteArchived.addEventListener('change', async () => {
    state.settings = await saveSettings({
      auto_delete_archived: dom.settingAutoDeleteArchived.checked
    });
  });

  dom.exportJsonBtn.addEventListener('click', handleExportJsonClick);
  dom.wipeDataBtn.addEventListener('click', () => {
    const willOpen = dom.wipeConfirmBox.hidden;
    dom.wipeConfirmBox.hidden = !willOpen;
    dom.wipeDataBtn.setAttribute('aria-expanded', String(willOpen));
  });
  dom.cancelWipeBtn.addEventListener('click', () => {
    dom.wipeConfirmBox.hidden = true;
    dom.wipeDataBtn.setAttribute('aria-expanded', 'false');
  });
  dom.confirmWipeBtn.addEventListener('click', handleConfirmWipeClick);

  if (typeof chrome !== 'undefined' && chrome.runtime?.onMessage) {
    chrome.runtime.onMessage.addListener((message, sender) => {
      if (sender?.id !== chrome.runtime.id || sender?.tab) {
        return false;
      }
      if (message?.type === 'SYNC_STATE_UPDATED') {
        refreshSyncAccountsUI().catch(() => {});
        refreshItemsFromDB().catch(() => {});
      }
      return false;
    });
  }

  // Release microphone immediately if popup closes while dictating
  window.addEventListener('pagehide', () => {
    if (voiceAutoStopTimer) {
      clearTimeout(voiceAutoStopTimer);
      voiceAutoStopTimer = null;
    }
    if (voiceTickerInterval) {
      clearInterval(voiceTickerInterval);
      voiceTickerInterval = null;
    }
    if (activeRecognition) {
      try {
        activeRecognition.abort();
      } catch {
        // Ignore teardown errors on unload
      }
      activeRecognition = null;
    }
  });

  // Scan Page controls (shared by Omnibox scan bar & Classic Scan tab)
  dom.omniboxScanBtn.addEventListener('click', handleScanPageClick);
  dom.scanPageBtn.addEventListener('click', handleScanPageClick);

  dom.cancelScanBtn.addEventListener('click', () => {
    if (activeScanAbort) {
      activeScanAbort.abort();
    }
  });

  dom.resumeScanBtn.addEventListener('click', () => {
    if (state.interruptedPayload) {
      executeBatchScanWithPayload(state.interruptedPayload);
    }
  });

  dom.dismissResumeBtn.addEventListener('click', () => {
    state.interruptedPayload = null;
    writeScanSession(null);
    renderScanHeroState();
  });

  dom.scanSelectAllBtn.addEventListener('click', () => {
    const allSelected = state.scanDrafts.every((d) => d.selected);
    const nextVal = !allSelected;
    for (const draft of state.scanDrafts) {
      draft.selected = nextVal;
    }
    renderBatchReviewSection();
    persistReviewDraftsToSession();
  });

  dom.scanDiscardBtn.addEventListener('click', () => {
    state.scanDrafts = [];
    state.scanTierLabel = '';
    dom.scanFeedback.hidden = true;
    writeScanSession(null);
    renderBatchReviewSection();
    renderScanHeroState();
  });

  dom.saveSelectedBtn.addEventListener('click', handleSaveSelectedClick);
  dom.scanDraftsList.addEventListener('change', handleScanDraftListEvent);
  dom.scanDraftsList.addEventListener('click', handleScanDraftListEvent);

  dom.jumpToClipBtn.addEventListener('click', () => {
    setActiveTab('clip');
    focusPrimaryComposerInput();
  });

  // 1-Tap Omnibox Voice & Crop + Classic mode pills
  dom.omniboxMicBtn.addEventListener('click', () => {
    if (state.isRecordingVoice) {
      stopVoiceRecording({ skipAIRefine: false });
    } else {
      startVoiceRecording();
    }
  });

  dom.omniboxCropBtn.addEventListener('click', handleStartCropClick);

  dom.clipModeStrip.addEventListener('click', (event) => {
    const pill =
      event.target instanceof Element
        ? event.target.closest('.mode-pill[data-clip-mode]')
        : null;
    if (pill && pill.dataset.clipMode) {
      setClipMode(/** @type {'text' | 'screenshot' | 'voice'} */ (pill.dataset.clipMode));
    }
  });

  dom.startCropBtn.addEventListener('click', handleStartCropClick);
  dom.recaptureCropBtn.addEventListener('click', handleStartCropClick);
  dom.discardCropBtn.addEventListener('click', async () => {
    await clearCropSessionState();
    resetCaptureForm();
    focusPrimaryComposerInput();
  });
  dom.analyzeCropBtn.addEventListener('click', () => {
    analyzeActiveCropSession({ allowDownloadGesture: true });
  });

  dom.voiceRecordBtn.addEventListener('click', () => {
    if (state.isRecordingVoice) {
      stopVoiceRecording({ skipAIRefine: false });
    } else {
      startVoiceRecording();
    }
  });

  // Safeguard #3: Guard Enter submit with !event.shiftKey && !event.isComposing
  dom.quickCaptureInput.addEventListener('input', () => {
    if (dom.quickCaptureInput.value.length > MAX_QUICK_CAPTURE_CHARS) {
      dom.quickCaptureInput.value = dom.quickCaptureInput.value.slice(0, MAX_QUICK_CAPTURE_CHARS);
    }
    state.aiHydratedDraft = false;
    if (!state.detailsOpen) {
      state.detailsManuallyEdited = false;
    }
    syncQuickCaptureDraft();
  });
  dom.quickCaptureInput.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
      event.preventDefault();
      dom.itemForm.requestSubmit();
    }
  });

  dom.smartFillBtn.addEventListener('click', handleSmartFillClick);

  dom.toggleDetailsBtn.addEventListener('click', () => {
    setDetailsDrawerOpen(!state.detailsOpen);
    if (state.detailsOpen && !dom.fieldTitle.value.trim()) {
      dom.fieldTitle.focus();
    }
  });

  dom.clearDraftBtn.addEventListener('click', async () => {
    if (state.isRecordingVoice || activeVoiceStopPromise) {
      await stopVoiceRecording({ skipAIRefine: true });
    }
    await clearCropSessionState();
    resetCaptureForm();
    focusPrimaryComposerInput();
  });

  const detailInputs = [
    dom.fieldTitle,
    dom.fieldType,
    dom.fieldPriority,
    dom.fieldDueDate,
    dom.fieldDueTime,
    dom.fieldSubtasks,
    dom.fieldNotes
  ];
  for (const control of detailInputs) {
    control.addEventListener('input', () => {
      state.detailsManuallyEdited = true;
      state.draftConfidence = 1.0;
      renderDraftPreviewChips();
    });
    control.addEventListener('change', () => {
      state.detailsManuallyEdited = true;
      state.draftConfidence = 1.0;
      renderDraftPreviewChips();
    });
  }

  dom.fieldLinkPage.addEventListener('change', () => {
    renderDraftPreviewChips();
  });

  dom.itemForm.addEventListener('submit', handleFormSubmit);

  // Classic Recall search & filter pills
  dom.recallSearchInput.addEventListener('input', () => {
    state.recallQuery = dom.recallSearchInput.value;
    renderAllViews();
  });

  dom.recallFilterStrip.addEventListener('click', (event) => {
    const btn =
      event.target instanceof Element
        ? event.target.closest('.filter-pill[data-recall-filter]')
        : null;
    if (!btn) {
      return;
    }
    state.recallFilter = btn.dataset.recallFilter || 'all';
    for (const pill of dom.recallFilterButtons) {
      const isSelected = pill === btn;
      pill.classList.toggle('is-active', isSelected);
      pill.setAttribute('aria-pressed', String(isSelected));
    }
    renderAllViews();
  });

  // Delegated listeners across Omnibox Smart Feed and all Classic lists
  for (const listEl of [
    dom.omniboxItemsList,
    dom.clipItemsList,
    dom.recallItemsList,
    dom.briefingItemsList
  ]) {
    listEl.addEventListener('change', handleItemListAction);
    listEl.addEventListener('click', handleItemListAction);
    listEl.addEventListener('keydown', handleItemListAction);
  }
}

async function initPopup() {
  bindEvents();

  try {
    // Single parallel local storage + IndexedDB + active-tab read for <500ms interactive startup
    const [settings, items, syncQueue, cropSession, savedSession, queriedTabs] =
      await Promise.all([
        getSettings(),
        getAllItems(),
        getAllSyncQueueEntries(),
        readCropSession(),
        readScanSession(),
        chrome.tabs?.query
          ? chrome.tabs.query({ active: true, currentWindow: true }).catch(() => [])
          : Promise.resolve([])
      ]);

    state.settings = settings;
    state.items = items;
    state.syncQueue = syncQueue;
    state.uiMode = settings.ui_mode === 'classic' ? 'classic' : 'omnibox';

    dom.settingUiMode.value = state.uiMode;
    dom.settingDefaultPriority.value = settings.default_priority;
    dom.fieldPriority.value = settings.default_priority;
    dom.settingAutoBadge.checked = settings.auto_badge !== false;
    dom.settingForceOffline.checked = Boolean(settings.force_offline_parser);
    dom.settingByokEnabled.checked = Boolean(settings.byok_enabled);
    dom.settingByokEndpoint.value = settings.byok_endpoint || '';
    dom.settingByokModel.value = settings.byok_model || '';
    dom.settingByokKey.value = settings.byok_api_key || '';
    dom.byokConfigFields.hidden = !settings.byok_enabled;
    dom.settingGoogleClientId.value = settings.google_client_id || '';
    dom.settingTodoistClientId.value = settings.todoist_client_id || '';
    dom.settingAutoDeleteArchived.checked = Boolean(settings.auto_delete_archived);

    applyBasicActiveTabInfo(queriedTabs?.[0] || null);
    syncLayoutVisibility();
    renderAllViews();

    if (cropSession?.croppedDataUrl) {
      if (
        savedSession?.status === 'review' &&
        Array.isArray(savedSession.drafts) &&
        savedSession.drafts.length > 0
      ) {
        state.scanDrafts = savedSession.drafts;
        state.scanTierLabel = savedSession.tierLabel || '';
        state.scanSourceDomain = savedSession.sourceDomain || null;
        renderBatchReviewSection();
      }
      await hydrateCropSession(cropSession);
    } else if (
      savedSession?.status === 'review' &&
      Array.isArray(savedSession.drafts) &&
      savedSession.drafts.length > 0
    ) {
      state.scanDrafts = savedSession.drafts;
      state.scanTierLabel = savedSession.tierLabel || '';
      state.scanSourceDomain = savedSession.sourceDomain || null;
      renderBatchReviewSection();
      if (state.uiMode === 'classic') {
        state.activeTab = 'scan';
        syncLayoutVisibility();
        renderScanHeroState();
      } else {
        focusPrimaryComposerInput();
      }
    } else if (savedSession?.status === 'scanning' && savedSession.extractedPayload) {
      state.interruptedPayload = savedSession.extractedPayload;
      renderScanHeroState();
      if (state.uiMode === 'classic') {
        state.activeTab = 'scan';
        syncLayoutVisibility();
        renderScanHeroState();
      } else {
        focusPrimaryComposerInput();
      }
    } else {
      focusPrimaryComposerInput();
    }

    // Non-blocking post-paint probes (OAuth badges, AI availability, shortcuts, and tab selection)
    refreshShortcutsUI().catch(() => {});
    refreshSyncAccountsUI()
      .then(() => {
        if (state.expandedItemIds.size > 0) {
          renderAllViews();
        }
      })
      .catch(() => {});
    refreshRouterAndPermissionUI().catch(() => {});

    if (!state.tabInfo.restricted && (state.uiMode === 'omnibox' || state.activeTab === 'scan')) {
      probeActiveTabSelectionQuietly().catch(() => {});
    }
  } catch (error) {
    console.error('[Ross] Popup initialization failed:', error);
    showFormFeedback('Unable to open local storage.', true);
  }
}

initPopup();
