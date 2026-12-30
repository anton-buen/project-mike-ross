/**
 * Ross — Popup Controller (Scan · Add · Saved · Upcoming)
 *
 * Implements:
 * - Scan: Batch page extraction + 3-Tier AI Router + session draft persistence
 * - Add: Persistent unified composer (`Text`, `Crop`, `Voice`) + instant preview chips + Open tasks
 * - Saved: Contextual `"On this page"` & `"Also on {domain}"` + search & Archived filter
 * - Upcoming: Grouped schedule (`Time overlaps`, `Overdue`, `Today`, `Upcoming`, `No date`, `Completed`)
 * - Sync & Privacy: Google Calendar (link & UTF-8 `.ics` + OAuth API), Todoist API v1,
 *   JSON backup export, and two-step non-blocking Delete all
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
  parseTextDeterministically
} from './utils/deterministic_parser.js';
import {
  buildGoogleCalendarTemplateUrl,
  buildICSFileContent,
  getGoogleAuthStatus,
  GOOGLE_CALENDAR_ORIGINS
} from './utils/google_calendar.js';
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

const state = {
  activeTab: 'clip',
  clipMode: 'text',
  detailsOpen: false,
  detailsManuallyEdited: false,
  aiHydratedDraft: false,
  items: [],
  syncQueue: [],
  settings: { ...DEFAULT_SETTINGS },

  // Phase 5 External Sync connection cache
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

  // Clip draft state
  draftConfidence: 1.0,
  draftTags: [],
  draftSourceQuote: null,
  draftFromVoice: false,

  // Phase 4 Screenshot crop state (ephemeral RAM-only via chrome.storage.session)
  activeCropSession: null,
  cropContext: null,
  isAnalyzingCrop: false,

  // Phase 4 Voice capture state
  isRecordingVoice: false,
  isFlushingVoice: false,

  // Active browser tab context (shared by Scan Page, Clip link-to-page, and Recall)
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

  // Recall & Briefing state
  recallQuery: '',
  recallFilter: 'all',
  briefingCompletedOpen: true
};

/** Active AbortController for cancelling an in-flight Scan Page request. */
let activeScanAbort = null;

/** Active AbortController for cancelling an in-flight Screenshot Vision AI request. */
let activeCropAbort = null;

/** Active Web Speech API controller state (Safeguard #4). */
let activeRecognition = null;
let voiceAutoStopTimer = null;
let voiceTickerInterval = null;
let voiceStartedAt = 0;
let voiceBaseText = '';
let voiceFinalText = '';
let voiceInterimText = '';

const dom = {
  settingsToggle: document.getElementById('settings-toggle'),
  settingsPanel: document.getElementById('settings-panel'),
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

  // Phase 5 Preferences: Google Calendar, Todoist, Lifecycle, Export & Wipe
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

  tabButtons: Array.from(document.querySelectorAll('.capsule-tab[data-tab]')),
  tabPanels: Array.from(document.querySelectorAll('.tab-panel[data-panel]')),
  scanDraftBadge: document.getElementById('scan-draft-badge'),
  recallCount: document.getElementById('recall-count'),
  briefingCount: document.getElementById('briefing-count'),

  // Scan Page elements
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

  // Clip elements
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

  // Recall & Briefing elements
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
   CROSS-CONTEXT BADGE SYNC & HELPERS
   ========================================================================== */

/**
 * Notifies `background.js` to re-evaluate toolbar badges immediately after any
 * IndexedDB item mutation or `auto_badge` preference change.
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
 * Formats a `"YYYY-MM-DD"` date + optional `"HH:MM"` time into human-centric copy
 * (`"Tomorrow · 5:00 PM"`, `"Today"`, `"Fri, Jan 2 · 9:30 AM"`), strictly in local time.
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
  const isOverdue = isItemOverdueLocal({ status: 'open', due_date: dueDate, due_time: dueTime }, now);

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
    dateLabel && timeLabel
      ? `${dateLabel} · ${timeLabel}`
      : dateLabel || timeLabel;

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
 * Safely opens a verified `http:` / `https:` deep link in a new foreground tab so
 * Chrome always triggers native WICG Text-Fragment scroll and highlight.
 *
 * @param {string | null | undefined} deepLink
 */
function openVerifiedDeepLink(deepLink) {
  if (typeof deepLink !== 'string' || !deepLink.trim()) {
    return;
  }
  try {
    const parsed = new URL(deepLink.trim());
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return;
    }
    chrome.tabs.create({ url: parsed.toString(), active: true });
  } catch {
    // Ignore invalid URLs safely
  }
}

/**
 * Triggers a clean browser file download from a `Blob` and revokes the Object URL
 * shortly afterward so zero memory is leaked.
 *
 * @param {Blob} blob
 * @param {string} filename
 */
function triggerBlobDownload(blob, filename) {
  const objectUrl = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = objectUrl;
  anchor.download = filename;
  anchor.style.display = 'none';
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();

  setTimeout(() => {
    URL.revokeObjectURL(objectUrl);
  }, 1200);
}

/**
 * Downloads a strict RFC 5545 `.ics` file for a saved item or scanned draft.
 *
 * @param {Partial<Record<string, any>>} item
 */
function downloadItemAsICS(item) {
  const icsString = buildICSFileContent(item);
  const slug = String(item?.title || 'event')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 36) || 'event';
  const blob = new Blob([icsString], { type: 'text/calendar;charset=utf-8' });
  triggerBlobDownload(blob, `ross-${slug}.ics`);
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
   PREFERENCES & SAFEGUARD #2 BYOK PERMISSION FLOW
   ========================================================================== */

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
  chrome.storage.local.set({ settings: nextSettings });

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
   PHASE 5: CONNECTED ACCOUNTS, JSON EXPORT & TWO-STEP WIPE IN PREFERENCES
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

  // Google Calendar UI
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

  // Todoist UI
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

/**
 * Safeguard #1: Synchronously persists `google_client_id` and requests Google host
 * permissions in the exact click tick (zero prior `await`), then delegates interactive
 * OAuth to `background.js` so popup closure never interrupts sign-in.
 */
function handleConnectGoogleClick() {
  const clientId = dom.settingGoogleClientId.value.trim();
  const manifestConfigured = state.googleAuthStatus.manifestConfigured;

  if (!manifestConfigured && !clientId) {
    showTransientFeedback(
      dom.googleFeedback,
      'Enter a Google OAuth Client ID first (or use "Calendar ↗" & ".ics" on any card with zero setup).',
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
  chrome.storage.local.set({ settings: nextSettings });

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

/**
 * Safeguard #1: Synchronously saves the masked Todoist Personal API Token and requests
 * `https://api.todoist.com/*` in the same user-gesture tick.
 */
function handleSaveTodoistTokenClick() {
  const token = dom.settingTodoistToken.value.trim();
  if (!token) {
    showTransientFeedback(dom.todoistFeedback, 'Paste a Todoist API token first.', true);
    return;
  }

  chrome.storage.local.set({
    [TODOIST_AUTH_STORAGE_KEY]: {
      mode: 'token',
      access_token: token,
      token_type: 'Bearer',
      connected_at: new Date().toISOString()
    }
  });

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

/**
 * Safeguard #1: Synchronously persists `todoist_client_id` and requests BOTH
 * `https://api.todoist.com/*` and `https://todoist.com/*` together before delegating
 * PKCE `launchWebAuthFlow` to `background.js`.
 */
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
  chrome.storage.local.set({ settings: nextSettings });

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

/**
 * Safeguard #4: Executes full wipe via `background.js` (`objectStore.clear()` +
 * storage clear + immediate `DEFAULT_SETTINGS` re-seed) and resets popup UI state.
 */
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

    await clearCropSessionState();
    resetCaptureForm();

    // Sync Preferences controls back to clean DEFAULT_SETTINGS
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
      reason: 'Open a webpage first to scan it, or add a task manually in Add.'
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
        reason: 'Chrome blocks extensions from reading internal browser pages. You can still add tasks in Add.'
      };
    }

    if (
      parsed.hostname === 'chromewebstore.google.com' ||
      (parsed.hostname === 'chrome.google.com' && parsed.pathname.startsWith('/webstore'))
    ) {
      return {
        restricted: true,
        reason: 'Chrome protects the Chrome Web Store from page scanning. Switch to any normal webpage or add a task in Add.'
      };
    }

    if (/\.pdf(?:$|\?)/i.test(parsed.pathname)) {
      return {
        restricted: true,
        reason: 'Built-in PDF viewers cannot be scanned directly. Copy and paste text into Add instead.'
      };
    }

    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:' && parsed.protocol !== 'file:') {
      return {
        restricted: true,
        reason: 'This tab type cannot be scanned directly. Add a task manually in Add.'
      };
    }

    return { restricted: false, reason: '' };
  } catch {
    return {
      restricted: true,
      reason: 'Unable to read this tab address. Add a task manually in Add.'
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
 * Lightweight active-tab URL read (used on popup open for Recall & Clip page-linking
 * without injecting `content_script.js` until Scan Page is opened).
 */
async function syncBasicActiveTabContext() {
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab || typeof tab.id !== 'number') {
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
  } catch {
    // Ignore tab query errors quietly
  }
}

/**
 * Full active-tab inspection when viewing `Scan Page` (also checks text selection).
 */
async function inspectActiveTabForScanUI() {
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab || typeof tab.id !== 'number') {
      state.tabInfo = {
        tabId: null,
        url: null,
        domain: null,
        restricted: true,
        hasSelection: false,
        selectionPreview: ''
      };
      renderScanHeroState('Open any webpage to extract tasks and deadlines.');
      return;
    }

    const check = classifyTabUrlRestriction(tab.url);
    const domain = normalizeDomain(tab.url);

    if (check.restricted) {
      state.tabInfo = {
        tabId: tab.id,
        url: tab.url || null,
        domain,
        restricted: true,
        hasSelection: false,
        selectionPreview: ''
      };
      renderScanHeroState(check.reason);
      return;
    }

    try {
      const preview = await queryActiveTabContentScript(tab.id, {
        type: 'GET_SELECTION_PREVIEW'
      });
      state.tabInfo = {
        tabId: tab.id,
        url: preview?.url || tab.url || null,
        domain: normalizeDomain(preview?.domain || tab.url),
        restricted: false,
        hasSelection: Boolean(preview?.hasSelection),
        selectionPreview: preview?.selectionPreview || ''
      };
      renderScanHeroState('');
    } catch {
      state.tabInfo = {
        tabId: tab.id,
        url: tab.url || null,
        domain,
        restricted: true,
        hasSelection: false,
        selectionPreview: ''
      };
      renderScanHeroState(
        'Chrome prevented script access on this tab (such as a local file or protected viewer). Add a task in Add instead.'
      );
    }
  } catch {
    renderScanHeroState('Unable to inspect the current tab.');
  }
}

function renderScanHeroState(restrictionReason = '') {
  dom.scanResumeBanner.hidden = !state.interruptedPayload || state.isScanning;
  if (state.interruptedPayload?.domain) {
    dom.resumeSub.textContent = `Saved snapshot from ${state.interruptedPayload.domain}`;
  }

  dom.scanProgressCard.hidden = !state.isScanning;
  dom.scanLaunchCard.hidden = state.isScanning;

  if (state.tabInfo.restricted) {
    dom.scanContextPill.textContent = 'Protected tab';
    dom.scanContextPill.className = 'status-pill status-pill-muted';
    dom.scanHeading.textContent = "Can't scan this tab";
    dom.scanCopy.textContent =
      restrictionReason ||
      'Chrome blocks scanning on internal browser pages. You can still add tasks manually.';
    dom.scanPageBtn.textContent = 'Unavailable on this tab';
    dom.scanPageBtn.disabled = true;
    dom.jumpToClipBtn.hidden = false;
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

  if (!isError) {
    scanFeedbackTimer = setTimeout(() => {
      dom.scanFeedback.hidden = true;
    }, 3200);
  }
}

/**
 * Evaluates Conflict Radar for a single scanned draft against all saved open items
 * in `MikeRossDB` PLUS other currently selected drafts in the batch.
 *
 * @param {Record<string, any>} draft
 * @returns {ReturnType<typeof evaluateCandidateConflicts>}
 */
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
    renderScanHeroState();
    renderBatchReviewSection();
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
      renderScanHeroState(
        'Chrome blocked reading this tab (for example, an internal viewer or restricted page). Add a task in Add instead.'
      );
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
 * Renders the summary chips & Conflict Radar badges inside a Batch Review draft card
 * without touching its open inline edit drawer (preserving cursor focus while typing).
 *
 * @param {HTMLElement} summaryContainer
 * @param {Record<string, any>} draft
 */
function populateDraftSummaryDOM(summaryContainer, draft) {
  summaryContainer.replaceChildren();

  const conflictReport = evaluateBatchDraftConflicts(draft);
  const parentCard = summaryContainer.closest('.item-card');
  if (parentCard) {
    parentCard.classList.toggle('has-conflict', conflictReport.hasScheduleConflict && draft.selected);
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
  metaRow.className = 'item-meta-row';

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

  // Live Conflict Radar chips on Batch Review cards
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

  if (typeof draft.confidence === 'number' && draft.confidence < 0.5 && !conflictReport.hasDuplicate) {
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
    viewBtn.textContent = 'View on page ↗';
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
  editToggle.textContent = draft.editOpen ? 'Hide details' : 'Edit details';
  metaRow.appendChild(editToggle);

  summaryContainer.appendChild(metaRow);
}

/**
 * Re-renders summary chips on all sibling draft cards so intra-batch conflicts
 * update live when one draft's time, type, or selection checkbox changes.
 */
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
  const drawer = document.createElement('div');
  drawer.className = 'draft-edit-drawer';
  drawer.hidden = !draft.editOpen;

  const titleGroup = document.createElement('div');
  titleGroup.className = 'field-group';
  const titleLabel = document.createElement('label');
  titleLabel.className = 'field-label';
  titleLabel.textContent = 'Title';
  const titleInput = document.createElement('input');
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
  typeLabel.textContent = 'Type';
  const typeSelect = document.createElement('select');
  typeSelect.className = 'input-control input-select';
  for (const [val, label] of [['task', 'Task'], ['event', 'Event'], ['unknown', 'Other']]) {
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
  prioLabel.textContent = 'Priority';
  const prioSelect = document.createElement('select');
  prioSelect.className = 'input-control input-select';
  for (const [val, label] of [['low', 'Low'], ['medium', 'Medium'], ['high', 'High']]) {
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
  dateLabel.textContent = 'Date';
  const dateInput = document.createElement('input');
  dateInput.type = 'date';
  dateInput.className = 'input-control';
  dateInput.value = draft.due_date || '';
  dateGroup.append(dateLabel, dateInput);

  const timeGroup = document.createElement('div');
  timeGroup.className = 'field-group';
  const timeLabel = document.createElement('label');
  timeLabel.className = 'field-label';
  timeLabel.textContent = 'Time';
  const timeInput = document.createElement('input');
  timeInput.type = 'time';
  timeInput.className = 'input-control';
  timeInput.value = draft.due_time || '';
  timeGroup.append(timeLabel, timeInput);
  row2.append(dateGroup, timeGroup);

  const subtasksGroup = document.createElement('div');
  subtasksGroup.className = 'field-group';
  const subtasksLabel = document.createElement('label');
  subtasksLabel.className = 'field-label';
  subtasksLabel.textContent = 'Subtasks';
  const subtasksInput = document.createElement('textarea');
  subtasksInput.rows = 2;
  subtasksInput.className = 'input-control input-subtasks';
  subtasksInput.placeholder = 'One step per line';
  subtasksInput.value = Array.isArray(draft.subtasks) ? draft.subtasks.join('\n') : '';
  subtasksGroup.append(subtasksLabel, subtasksInput);

  const notesGroup = document.createElement('div');
  notesGroup.className = 'field-group';
  const notesLabel = document.createElement('label');
  notesLabel.className = 'field-label';
  notesLabel.textContent = 'Notes & tags';
  const notesInput = document.createElement('input');
  notesInput.type = 'text';
  notesInput.className = 'input-control';
  notesInput.maxLength = 200;
  notesInput.placeholder = 'Optional context or #tags';
  const existingTagsText = Array.isArray(draft.tags) ? draft.tags.map((t) => `#${t}`).join(' ') : '';
  notesInput.value = [draft.description, existingTagsText].filter(Boolean).join(' ');
  notesGroup.append(notesLabel, notesInput);

  const syncDraftEdits = () => {
    draft.title = titleInput.value.trim().slice(0, 60) || draft.title;
    draft.item_type = typeSelect.value;
    draft.priority = prioSelect.value;
    draft.due_date = dateInput.value || null;
    draft.due_time = timeInput.value || null;
    draft.duration_minutes = typeSelect.value === 'event' ? (draft.duration_minutes || 60) : null;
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

  for (const el of [titleInput, typeSelect, prioSelect, dateInput, timeInput, subtasksInput, notesInput]) {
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
      editBtn.textContent = draft.editOpen ? 'Hide details' : 'Edit details';
      persistReviewDraftsToSession();
    }
  }
}

async function handleSaveSelectedClick() {
  const chosen = state.scanDrafts.filter((d) => d.selected && d.title?.trim());
  if (!chosen.length) {
    return;
  }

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
    renderScanHeroState();
    renderBatchReviewSection();
    showScanFeedback(
      recordsToSave.length === 1
        ? 'Saved 1 task.'
        : `Saved ${recordsToSave.length} tasks.`
    );
  } catch (error) {
    showScanFeedback(error?.message || 'Unable to save selected items.', true);
  }
}

/* ==========================================================================
   CLIP TAB (MODES: TEXT / SCREENSHOT / VOICE + LIVE CONFLICT RADAR)
   ========================================================================== */

async function setActiveTab(tabName) {
  if (state.isRecordingVoice && tabName !== 'clip') {
    await stopVoiceRecording({ skipAIRefine: false });
  }

  state.activeTab = tabName;

  for (const btn of dom.tabButtons) {
    const isTarget = btn.dataset.tab === tabName;
    btn.classList.toggle('is-active', isTarget);
    btn.setAttribute('aria-selected', String(isTarget));
  }

  for (const panel of dom.tabPanels) {
    panel.hidden = panel.dataset.panel !== tabName;
  }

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

/**
 * Safeguard #1: Switches between `Text`, `Crop` (`screenshot`), and `Voice` inside the
 * persistent unified composer card without ever hiding the composer shell or bottom mode bar.
 *
 * @param {'text' | 'screenshot' | 'voice'} mode
 */
async function setClipMode(mode) {
  const validMode = ['text', 'screenshot', 'voice'].includes(mode) ? mode : 'text';
  if (state.isRecordingVoice && validMode !== 'voice') {
    await stopVoiceRecording({ skipAIRefine: false });
  }

  state.clipMode = validMode;

  for (const btn of dom.clipModeButtons) {
    const active = btn.dataset.clipMode === validMode;
    btn.classList.toggle('is-active', active);
    btn.setAttribute('aria-pressed', String(active));
  }

  dom.screenshotModeBox.hidden = validMode !== 'screenshot';
  dom.voiceModeBox.hidden = validMode !== 'voice';

  if (validMode === 'screenshot') {
    await syncBasicActiveTabContext();
    renderScreenshotModeUI();
  } else if (validMode === 'voice') {
    dom.quickCaptureInput.hidden = false;
    dom.quickCaptureInput.placeholder = 'Live transcript appears here — edit anytime...';
    renderVoiceModeUI();
  } else {
    dom.quickCaptureInput.hidden = false;
    dom.quickCaptureInput.placeholder = 'Add a task or deadline...';
  }
}

/* --------------------------------------------------------------------------
   SCREENSHOT REGION CAPTURE (Safeguards #1, #2, #3)
   -------------------------------------------------------------------------- */

function renderScreenshotModeUI() {
  const hasCrop = Boolean(state.activeCropSession?.croppedDataUrl);
  dom.cropEmptyBar.hidden = hasCrop;
  dom.cropPreviewCard.hidden = !hasCrop;

  if (state.clipMode === 'screenshot') {
    dom.quickCaptureInput.hidden = !hasCrop;
    dom.quickCaptureInput.placeholder = hasCrop
      ? 'Edit extracted task or type a title...'
      : 'Add a task or deadline...';
  }

  if (!hasCrop) {
    if (state.tabInfo.restricted) {
      dom.cropEmptyCopy.textContent =
        'Region capture is blocked on protected browser tabs. Switch to a normal webpage or use Text.';
      dom.startCropBtn.disabled = true;
    } else {
      dom.cropEmptyCopy.textContent =
        'Select any area on this page to pull a task or date.';
      dom.startCropBtn.disabled = false;
    }
  }
}

/**
 * Launches `crop_tool.css` + `crop_tool.js` on the active webpage and closes the popup
 * so the user can drag-select a region cleanly.
 */
async function handleStartCropClick() {
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab || typeof tab.id !== 'number') {
      showFormFeedback('Open a webpage first to capture a region.', true);
      return;
    }

    const check = classifyTabUrlRestriction(tab.url);
    if (check.restricted) {
      state.tabInfo.restricted = true;
      renderScreenshotModeUI();
      showFormFeedback(check.reason, true);
      return;
    }

    await chrome.scripting.insertCSS({
      target: { tabId: tab.id },
      files: ['crop_tool.css']
    });
    await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      files: ['crop_tool.js']
    });

    window.close();
  } catch {
    state.tabInfo.restricted = true;
    renderScreenshotModeUI();
    showFormFeedback(
      'Chrome prevented region capture on this tab. Type your reminder below instead.',
      true
    );
  }
}

/**
 * Wipes ephemeral screenshot bytes from both DOM memory and `chrome.storage.session`
 * (Constraint C5: zero raw image bytes persisted).
 */
async function clearCropSessionState() {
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

/**
 * Applies structured fields returned by `routeImageCapture` or `routeSingleCapture`
 * into the Clip form and triggers live preview chips + Conflict Radar.
 *
 * @param {Record<string, any>} item
 * @param {{ syncQuickInput?: boolean }} [opts]
 */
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

  if ((Array.isArray(item.subtasks) && item.subtasks.length > 0) || state.draftConfidence < 0.5) {
    setDetailsDrawerOpen(true);
  }

  renderDraftPreviewChips();
}

/**
 * Runs 3-Tier Multimodal Vision routing on `state.activeCropSession` and caches the
 * structured draft metadata in `chrome.storage.session` until the user saves or discards.
 *
 * @param {{ allowDownloadGesture: boolean }} options
 */
async function analyzeActiveCropSession({ allowDownloadGesture = false } = {}) {
  if (!state.activeCropSession?.croppedDataUrl || state.isAnalyzingCrop) {
    return;
  }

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
        const pct = Math.round(fraction * 100);
        dom.cropStatusPill.textContent = `Downloading AI ${pct}%`;
        dom.cropDownloadTrack.hidden = false;
        dom.cropDownloadFill.style.width = `${pct}%`;
      }
    });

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
      dom.quickCaptureInput.focus();
    }

    if (result.fallbackNote) {
      showFormFeedback(result.fallbackNote, false);
    }

    // Cache parsed state in session so reopening popup before Save restores instantly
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
      showFormFeedback('Could not analyze image — type the details below.', true);
    }
  } finally {
    if (activeCropAbort === abortController) {
      activeCropAbort = null;
    }
    state.isAnalyzingCrop = false;
    dom.analyzeCropBtn.disabled = false;
    dom.cropDownloadTrack.hidden = true;
  }
}

/**
 * Safeguard #3: Hydrates a pending or parsed `clip_crop_session` into `Clip -> Screenshot`.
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
  dom.cropSourcePill.textContent = normalizedDomain || 'Captured region';

  if (canonicalUrl) {
    dom.clipLinkPageRow.hidden = false;
    dom.fieldLinkPage.checked = true;
    dom.fieldLinkPageLabel.textContent = normalizedDomain
      ? `Link to ${normalizedDomain}`
      : 'Link to source page';
  }

  await setActiveTab('clip');
  await setClipMode('screenshot');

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
  } else {
    await analyzeActiveCropSession({ allowDownloadGesture: false });
  }
}

/* --------------------------------------------------------------------------
   VOICE CAPTURE (Safeguard #4: Pause-Tolerant + 60s Cap + Mic Helper)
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
    dom.voiceRecordBtn.disabled = true;
    dom.voiceRecordBtn.textContent = 'Unavailable';
    dom.voiceRecordBtn.classList.remove('btn-recording');
    dom.voiceDot.classList.remove('is-recording');
    dom.voiceStatusText.textContent = 'Voice input unsupported in this browser — type below';
    dom.voiceTimerTrack.hidden = true;
    return;
  }

  dom.voiceRecordBtn.disabled = state.isFlushingVoice;

  if (state.isRecordingVoice) {
    dom.voiceRecordBtn.textContent = 'Stop';
    dom.voiceRecordBtn.classList.remove('btn-primary');
    dom.voiceRecordBtn.classList.add('btn-recording');
    dom.voiceDot.classList.add('is-recording');
    dom.voiceTimerTrack.hidden = false;
  } else {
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
}

function openMicPermissionHelperTab() {
  try {
    chrome.tabs.create({
      url: chrome.runtime.getURL('mic_permission.html'),
      active: true
    });
  } catch {
    // Ignore tab open errors safely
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

  // Pre-check microphone permission: Chrome extension popups cannot render native mic prompts.
  if (navigator.permissions?.query) {
    try {
      const permStatus = await navigator.permissions.query({
        name: /** @type {PermissionName} */ ('microphone')
      });
      if (permStatus.state === 'prompt' || permStatus.state === 'denied') {
        openMicPermissionHelperTab();
        showFormFeedback('Allow microphone access in the opened tab, then tap Record.', false);
        return;
      }
    } catch {
      // Proceed to SpeechRecognition if Permissions API does not support 'microphone'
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

  dom.voiceStatusText.textContent = 'Listening · 0:00 / 1:00';
  renderVoiceModeUI();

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
      .slice(0, 300);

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
      showFormFeedback('Allow microphone access in the opened tab, then tap Record.', true);
    } else if (code === 'no-speech') {
      showFormFeedback('No speech detected — tap Record when ready, or type below.', false);
    } else if (code === 'audio-capture') {
      showFormFeedback('No microphone detected. Check your input device.', true);
    } else if (code === 'network') {
      showFormFeedback(
        'Live speech service is offline — any captured words are kept below for editing.',
        true
      );
    } else {
      showFormFeedback('Voice capture paused — you can edit your note below.', true);
    }

    stopVoiceRecording({ skipAIRefine: false });
  };

  recognition.onend = () => {
    // Handled cleanly if Chrome ends recognition unexpectedly while recording
    if (activeRecognition === recognition && state.isRecordingVoice) {
      stopVoiceRecording({ skipAIRefine: false });
    }
  };

  voiceTickerInterval = setInterval(() => {
    const elapsed = Date.now() - voiceStartedAt;
    const pct = Math.min(100, (elapsed / VOICE_MAX_DURATION_MS) * 100);
    dom.voiceStatusText.textContent = `Listening · ${formatSecondsMMSS(elapsed)} / 1:00`;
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
    showFormFeedback('Unable to start microphone. Try again or type below.', true);
  }
}

/**
 * Safeguard #4: Stops active `SpeechRecognition`, waits for `onend` (with a 900ms
 * safety timeout) to flush trailing interim speech, and structures the transcript
 * through `routeSingleCapture()`.
 *
 * @param {{ hitTimeCap?: boolean, skipAIRefine?: boolean }} [opts]
 */
async function stopVoiceRecording({ hitTimeCap = false, skipAIRefine = false } = {}) {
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

  // Ensure any trailing interim words are preserved if onend fired without finalization
  const fallbackCombined = [voiceBaseText, voiceFinalText, voiceInterimText]
    .filter(Boolean)
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 300);

  if (fallbackCombined.length > dom.quickCaptureInput.value.trim().length) {
    dom.quickCaptureInput.value = fallbackCombined;
    syncQuickCaptureDraft();
  }

  const finalTranscript = dom.quickCaptureInput.value.trim();
  if (!skipAIRefine && finalTranscript.length >= 4) {
    dom.voiceStatusText.textContent = 'Structuring reminder...';
    try {
      const { item, tierLabel } = await routeSingleCapture(finalTranscript, {
        settings: state.settings,
        allowDownloadGesture: false
      });
      if (item) {
        applyStructuredItemToClipForm(item, { syncQuickInput: false });
        showFormFeedback(
          hitTimeCap
            ? `Reached 1:00 limit · Refined with ${tierLabel}`
            : `Transcribed · ${tierLabel}`
        );
      }
    } catch {
      // Keep deterministic parse already populated by syncQuickCaptureDraft()
    }
  } else if (hitTimeCap) {
    showFormFeedback('Reached 1:00 voice limit.', false);
  }

  state.isFlushingVoice = false;
  renderVoiceModeUI();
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

/**
 * Updates the non-blocking inline Conflict Radar banner inside the Clip capture card.
 *
 * @param {boolean} hasAnyInput
 */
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
  dom.smartFillBtn.hidden = rawQuick.length < 6 || state.isRecordingVoice;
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

  if (!raw) {
    if (!state.detailsManuallyEdited) {
      dom.fieldTitle.value = '';
      dom.fieldType.value = 'task';
      dom.fieldPriority.value = state.settings?.default_priority || 'medium';
      dom.fieldDueDate.value = '';
      dom.fieldDueTime.value = '';
      dom.fieldSubtasks.value = '';
      dom.fieldNotes.value = '';
      state.draftTags = [];
      state.draftSourceQuote = null;
      state.draftConfidence = 1.0;
    }
    renderDraftPreviewChips();
    return;
  }

  const parsed = parseTextDeterministically(raw, {
    defaultPriority: state.settings?.default_priority || 'medium',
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
      // Preserve AI-extracted schedule/subtasks when user tweaks title in quick input,
      // updating date/time/priority only if explicitly typed in the edited phrase.
      if (parsed.due_date) {
        dom.fieldDueDate.value = parsed.due_date;
      }
      if (parsed.due_time) {
        dom.fieldDueTime.value = parsed.due_time;
      }
      if (parsed.priority === 'high') {
        dom.fieldPriority.value = 'high';
      }
    }
  }

  state.draftTags = parsed.tags?.length ? parsed.tags : state.draftTags;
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
      dom.fieldTitle.value = item.title;
      dom.fieldType.value = item.item_type;
      dom.fieldPriority.value = item.priority;
      dom.fieldDueDate.value = item.due_date || '';
      dom.fieldDueTime.value = item.due_time || '';
      dom.fieldSubtasks.value = Array.isArray(item.subtasks) ? item.subtasks.join('\n') : '';

      const tagText = (item.tags || []).map((t) => `#${t}`).join(' ');
      dom.fieldNotes.value = [item.description, tagText].filter(Boolean).join(' ');

      state.draftConfidence = item.confidence;
      state.draftTags = item.tags || [];
      state.detailsManuallyEdited = true;

      if (item.subtasks?.length > 0) {
        setDetailsDrawerOpen(true);
      }
      renderDraftPreviewChips();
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

  if (state.clipMode === 'voice') {
    renderVoiceModeUI();
  }
}

/* ==========================================================================
   SAVED CARDS, RECALL CONTEXTUAL VIEW & SINGLE-CARD BRIEFING SECTIONS
   ========================================================================== */

/**
 * Creates a crisp SVG trash icon using pure DOM nodes (`0` `innerHTML`).
 *
 * @returns {SVGSVGElement}
 */
function createTrashIconSvg() {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('width', '14');
  svg.setAttribute('height', '14');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.9');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');

  const poly = document.createElementNS(ns, 'polyline');
  poly.setAttribute('points', '3 6 5 6 21 6');
  svg.appendChild(poly);

  for (const d of [
    'M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6',
    'M10 11v6',
    'M14 11v6',
    'M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2'
  ]) {
    const path = document.createElementNS(ns, 'path');
    path.setAttribute('d', d);
    svg.appendChild(path);
  }
  return svg;
}
/**
 * Finds the active `sync_queue` entry for `(itemId, service)` if present.
 *
 * @param {string} itemId
 * @param {'google' | 'todoist'} service
 * @returns {Record<string, any> | null}
 */
function findSyncJob(itemId, service) {
  return (
    state.syncQueue.find((job) => job.item_id === itemId && job.service === service) || null
  );
}

function createItemCardElement(item, conflictInfo = null) {
  const isDone = item.status === 'done';
  const isArchived = item.status === 'archived';
  const isInactive = isDone || isArchived;
  const hasHardConflict = Boolean(!isInactive && conflictInfo?.hasScheduleConflict);

  const card = document.createElement('article');
  card.className = `item-card${isInactive ? ' is-done' : ''}${hasHardConflict ? ' has-conflict' : ''}`;
  card.dataset.itemId = item.id;

  const checkbox = document.createElement('input');
  checkbox.type = 'checkbox';
  checkbox.className = 'item-checkbox';
  checkbox.checked = isInactive;
  checkbox.dataset.action = 'toggle-status';
  checkbox.dataset.id = item.id;
  checkbox.title = isInactive ? 'Restore to open' : 'Complete';
  checkbox.setAttribute('aria-label', `Mark "${item.title}" as ${isInactive ? 'open' : 'complete'}`);

  const body = document.createElement('div');
  body.className = 'item-body';

  const titleEl = document.createElement('h3');
  titleEl.className = 'item-title';
  titleEl.textContent = item.title;
  body.appendChild(titleEl);

  const cleanNotes = cleanUserNotes(item.description || '');
  if (
    cleanNotes &&
    cleanNotes.toLowerCase() !== item.title.toLowerCase() &&
    cleanNotes.toLowerCase() !== String(item.source_quote || '').toLowerCase()
  ) {
    const notesEl = document.createElement('p');
    notesEl.className = 'item-notes';
    notesEl.textContent = cleanNotes;
    body.appendChild(notesEl);
  }

  if (Array.isArray(item.subtasks) && item.subtasks.length > 0) {
    const ul = document.createElement('ul');
    ul.className = 'subtask-list';
    for (const step of item.subtasks) {
      const li = document.createElement('li');
      li.textContent = step;
      ul.appendChild(li);
    }
    body.appendChild(ul);
  }

  const metaRow = document.createElement('div');
  metaRow.className = 'item-meta-row';

  const schedule = formatNaturalSchedule(item.due_date, item.due_time);
  if (schedule.label) {
    const dueChip = document.createElement('span');
    dueChip.className =
      schedule.isOverdue && !isInactive
        ? 'meta-chip meta-chip-overdue'
        : 'meta-chip meta-chip-schedule';
    dueChip.textContent = schedule.label;
    metaRow.appendChild(dueChip);
  }

  if (isArchived) {
    const archChip = document.createElement('span');
    archChip.className = 'meta-chip';
    archChip.textContent = 'Archived';
    metaRow.appendChild(archChip);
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
    highChip.textContent = 'High';
    metaRow.appendChild(highChip);
  } else if (item.priority === 'low') {
    const lowChip = document.createElement('span');
    lowChip.className = 'meta-chip';
    lowChip.textContent = 'Low';
    metaRow.appendChild(lowChip);
  }

  if (hasHardConflict && conflictInfo?.conflictWarning) {
    const conflictChip = document.createElement('span');
    conflictChip.className = 'meta-chip meta-chip-conflict';
    conflictChip.textContent = conflictInfo.conflictWarning;
    metaRow.appendChild(conflictChip);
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

  if (item.deep_link || item.source_url) {
    const targetUrl = item.deep_link || item.source_url;
    const viewBtn = document.createElement('button');
    viewBtn.type = 'button';
    viewBtn.className = 'link-pill';
    viewBtn.dataset.action = 'open-deeplink';
    viewBtn.dataset.id = item.id;
    viewBtn.title = item.source_domain ? `Open on ${item.source_domain}` : 'Open linked page';
    viewBtn.textContent = item.deep_link ? 'View on page ↗' : `${item.source_domain || 'Open page'} ↗`;
    if (targetUrl) {
      metaRow.appendChild(viewBtn);
    }
  }

  // Phase 5: Calendar, `.ics`, and Todoist Sync Status & Action Pills
  const googleJob = findSyncJob(item.id, 'google');
  const todoistJob = findSyncJob(item.id, 'todoist');
  const isSyncingGoogle = state.syncingKeys.has(`${item.id}:google`);
  const isSyncingTodoist = state.syncingKeys.has(`${item.id}:todoist`);
  const showCalendarTools = Boolean(item.due_date || item.item_type === 'event');

  if (item.synced_to_calendar) {
    const calDone = document.createElement('span');
    calDone.className = 'meta-chip meta-chip-synced';
    calDone.textContent = 'Calendar ✓';
    metaRow.appendChild(calDone);
  } else if (isSyncingGoogle) {
    const calBusy = document.createElement('span');
    calBusy.className = 'meta-chip';
    calBusy.textContent = 'Syncing...';
    metaRow.appendChild(calBusy);
  } else if (googleJob?.status === 'pending') {
    const calQueued = document.createElement('span');
    calQueued.className = 'meta-chip';
    calQueued.title = googleJob.last_error || 'Will retry automatically when online';
    calQueued.textContent = 'Calendar queued';
    metaRow.appendChild(calQueued);
  } else if (googleJob?.status === 'failed' && !isInactive) {
    const calRetry = document.createElement('button');
    calRetry.type = 'button';
    calRetry.className = 'link-pill sync-pill-warn';
    calRetry.dataset.action = 'sync-google';
    calRetry.dataset.id = item.id;
    calRetry.title = googleJob.last_error || 'Calendar sync failed — click to retry';
    calRetry.textContent = 'Calendar retry';
    metaRow.appendChild(calRetry);
  } else if (!isInactive && showCalendarTools) {
    const calBtn = document.createElement('button');
    calBtn.type = 'button';
    calBtn.className = 'link-pill link-pill-subtle';
    calBtn.dataset.action = 'calendar-action';
    calBtn.dataset.id = item.id;
    calBtn.title = state.googleAuthStatus.connected
      ? 'Push directly to Google Calendar'
      : 'Open pre-filled event in Google Calendar';
    calBtn.textContent = state.googleAuthStatus.connected ? 'Calendar +' : 'Calendar ↗';
    metaRow.appendChild(calBtn);
  }

  if (!isInactive && showCalendarTools) {
    const icsBtn = document.createElement('button');
    icsBtn.type = 'button';
    icsBtn.className = 'link-pill link-pill-subtle';
    icsBtn.dataset.action = 'download-ics';
    icsBtn.dataset.id = item.id;
    icsBtn.title = 'Download RFC 5545 .ics calendar file';
    icsBtn.textContent = '.ics';
    metaRow.appendChild(icsBtn);
  }

  if (item.synced_to_todoist) {
    const tdDone = document.createElement('span');
    tdDone.className = 'meta-chip meta-chip-synced';
    tdDone.textContent = 'Todoist ✓';
    metaRow.appendChild(tdDone);
  } else if (isSyncingTodoist) {
    const tdBusy = document.createElement('span');
    tdBusy.className = 'meta-chip';
    tdBusy.textContent = 'Syncing...';
    metaRow.appendChild(tdBusy);
  } else if (todoistJob?.status === 'pending') {
    const tdQueued = document.createElement('span');
    tdQueued.className = 'meta-chip';
    tdQueued.title = todoistJob.last_error || 'Will retry automatically when online';
    tdQueued.textContent = 'Todoist queued';
    metaRow.appendChild(tdQueued);
  } else if (todoistJob?.status === 'failed' && !isInactive) {
    const tdRetry = document.createElement('button');
    tdRetry.type = 'button';
    tdRetry.className = 'link-pill sync-pill-warn';
    tdRetry.dataset.action = 'sync-todoist';
    tdRetry.dataset.id = item.id;
    tdRetry.title = todoistJob.last_error || 'Todoist sync failed — click to retry';
    tdRetry.textContent = 'Todoist retry';
    metaRow.appendChild(tdRetry);
  } else if (!isInactive && item.item_type !== 'event') {
    const tdBtn = document.createElement('button');
    tdBtn.type = 'button';
    tdBtn.className = 'link-pill link-pill-subtle';
    tdBtn.dataset.action = 'sync-todoist';
    tdBtn.dataset.id = item.id;
    tdBtn.title = state.todoistAuthStatus.connected
      ? 'Push task to Todoist (API v1)'
      : 'Configure Todoist in Preferences';
    tdBtn.textContent = 'Todoist +';
    metaRow.appendChild(tdBtn);
  }

  if (isArchived) {
    const restoreBtn = document.createElement('button');
    restoreBtn.type = 'button';
    restoreBtn.className = 'link-pill';
    restoreBtn.dataset.action = 'restore-item';
    restoreBtn.dataset.id = item.id;
    restoreBtn.textContent = 'Restore';
    metaRow.appendChild(restoreBtn);
  }

  if (metaRow.childElementCount > 0) {
    body.appendChild(metaRow);
  }

  const deleteBtn = document.createElement('button');
  deleteBtn.type = 'button';
  deleteBtn.className = 'delete-btn';
  deleteBtn.dataset.action = 'delete-item';
  deleteBtn.dataset.id = item.id;
  deleteBtn.title = 'Delete';
  deleteBtn.setAttribute('aria-label', `Delete "${item.title}"`);
  deleteBtn.appendChild(createTrashIconSvg());

  card.append(checkbox, body, deleteBtn);
  return card;
}

/**
 * Appends a labeled section header + item cards to a DocumentFragment.
 *
 * @param {DocumentFragment} fragment
 * @param {string} title
 * @param {Array<Record<string, any>>} items
 * @param {Map<string, any>} [conflictMap]
 * @param {string} [labelModifierClass]
 */
function appendGroupSection(fragment, title, items, conflictMap = new Map(), labelModifierClass = '') {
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

/**
 * Renders the `Recall` tab:
 * - Surfaces `"On This Page"` and `"Also on {domain}"` open items at top (deduplicated by `id`)
 * - Supports instant keyword/#tag/domain search and quick filter pills
 */
function renderRecallView(conflictMap = new Map()) {
  dom.recallItemsList.replaceChildren();

  const context = partitionItemsForUrlContext(state.items, state.tabInfo.url);
  dom.recallCount.textContent = String(context.badgeCount);
  dom.recallCount.hidden = context.badgeCount === 0;

  // Apply search + quick filter pills (including Phase 5 Archived filter)
  const query = state.recallQuery.trim().toLowerCase();
  const matchesFilter = (item) => {
    if (state.recallFilter === 'archived') {
      if (item.status !== 'archived') {
        return false;
      }
    } else if (item.status === 'archived' && !query) {
      // Hide archived items from default browsable Recall unless searching or filtering Archived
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
    if (!query) {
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
    return haystack.includes(query);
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
    // Active search query, Archived filter, or non-webpage tab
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

/**
 * Renders `Upcoming` with strict single-card partitioning across open items:
 * `Time overlaps` -> `Overdue` -> `Today` -> `Upcoming` -> `No date`, plus collapsible `Completed`.
 */
function renderBriefingView(openItems, doneItems, conflictMap) {
  dom.briefingItemsList.replaceChildren();

  const now = new Date();
  const { todayDate } = getLocalWallClock(now);

  // Top summary totals computed across the FULL open set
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

  // Partition each open item into AT MOST ONE section (no duplicate cards in DOM)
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

/**
 * Synchronizes counters, Conflict Radar maps, and lists across Clip, Recall, and Briefing.
 */
function renderAllViews() {
  const allItems = state.items;
  const activeItems = allItems.filter((item) => item.status !== 'archived');
  const openItems = activeItems.filter((item) => item.status === 'open');
  const doneItems = activeItems.filter((item) => item.status === 'done');
  const conflictMap = analyzeOpenSetConflicts(openItems);

  dom.briefingCount.textContent = String(openItems.length);
  dom.briefingCount.hidden = openItems.length === 0;

  // 1. Clip "Up Next" list (open + recently done; archived items live cleanly in Recall -> Archived)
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

  // Re-evaluate live Clip banner in case open items changed beneath an active draft
  const hasDraftInput = Boolean(
    dom.quickCaptureInput.value.trim() ||
    dom.fieldTitle.value.trim() ||
    dom.fieldDueDate.value ||
    dom.fieldDueTime.value
  );
  updateClipConflictBanner(hasDraftInput);

  // 2. Recall contextual + search view
  renderRecallView(conflictMap);

  // 3. Briefing single-card partitioned agenda
  renderBriefingView(openItems, doneItems, conflictMap);
}

async function refreshItemsFromDB() {
  const [items, syncQueue] = await Promise.all([
    getAllItems(),
    getAllSyncQueueEntries()
  ]);
  state.items = items;
  state.syncQueue = syncQueue;
  renderAllViews();
}

/**
 * Safeguard #2: Dispatches an external sync job exclusively to `background.js`
 * (`SYNC_ITEM`) so the single-context mutex serializes all API requests.
 *
 * @param {string} itemId
 * @param {'google' | 'todoist'} service
 */
async function triggerBackgroundItemSync(itemId, service) {
  const syncKey = `${itemId}:${service}`;
  if (state.syncingKeys.has(syncKey)) {
    return;
  }

  state.syncingKeys.add(syncKey);
  renderAllViews();

  try {
    const res = await chrome.runtime.sendMessage({
      type: 'SYNC_ITEM',
      itemId,
      service
    });

    await refreshItemsFromDB();

    if (res?.job?.status === 'failed' && res.job.last_error) {
      if (state.activeTab === 'clip') {
        showFormFeedback(res.job.last_error, true);
      }
    } else if (res?.job?.status === 'pending') {
      if (state.activeTab === 'clip') {
        showFormFeedback('Offline — queued for automatic sync retry.');
      }
    }
  } catch (error) {
    if (state.activeTab === 'clip') {
      showFormFeedback(error?.message || 'Unable to trigger sync.', true);
    }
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
    showTransientFeedback(
      dom.todoistFeedback,
      'Paste your Todoist API token (or connect OAuth) to push tasks in 1 tap.'
    );
    dom.settingTodoistToken.focus();
  } else if (section === 'google') {
    dom.googleConfigFields.hidden = false;
    dom.toggleGoogleConfigBtn.textContent = 'Hide';
    dom.settingGoogleClientId.focus();
  }
  refreshSyncAccountsUI();
}

async function handleFormSubmit(event) {
  event.preventDefault();

  if (state.isRecordingVoice) {
    await stopVoiceRecording({ skipAIRefine: false });
  }

  if (!dom.fieldTitle.value.trim() && dom.quickCaptureInput.value.trim()) {
    syncQuickCaptureDraft();
  }

  const title = dom.fieldTitle.value.trim();
  if (!title) {
    showFormFeedback('Type or capture a reminder first before saving.', true);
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
    `${dom.quickCaptureInput.value} ${title} ${rawNotes}`,
    state.draftTags.length ? state.draftTags : state.settings?.default_tags || []
  );
  const cleanDescription = cleanUserNotes(rawNotes);

  const isScreenshotCapture = Boolean(state.activeCropSession || state.clipMode === 'screenshot');
  const captureType = isScreenshotCapture
    ? 'screenshot'
    : state.clipMode === 'voice' || state.draftFromVoice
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

  try {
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
  } catch (error) {
    showFormFeedback(error?.message || 'Unable to save reminder.', true);
  }
}

async function handleItemListAction(event) {
  const target = event.target instanceof Element ? event.target : null;
  if (!target) {
    return;
  }

  const checkbox = target.closest('input[data-action="toggle-status"]');
  if (checkbox && event.type === 'change') {
    const id = checkbox.dataset.id;
    const nextStatus = checkbox.checked ? 'done' : 'open';
    try {
      await updateItem(id, { status: nextStatus });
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

  const toggleCompletedBtn = target.closest('button[data-action="toggle-completed-group"]');
  if (toggleCompletedBtn) {
    state.briefingCompletedOpen = !state.briefingCompletedOpen;
    renderAllViews();
    return;
  }

  const deepLinkBtn = target.closest('button[data-action="open-deeplink"]');
  if (deepLinkBtn) {
    const item = state.items.find((entry) => entry.id === deepLinkBtn.dataset.id);
    const urlToOpen = item?.deep_link || item?.source_url;
    if (urlToOpen) {
      openVerifiedDeepLink(urlToOpen);
    }
    return;
  }

  const restoreBtn = target.closest('button[data-action="restore-item"]');
  if (restoreBtn) {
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
    const item = state.items.find((entry) => entry.id === downloadIcsBtn.dataset.id);
    if (item) {
      downloadItemAsICS(item);
    }
    return;
  }

  const calendarActionBtn = target.closest('button[data-action="calendar-action"]');
  if (calendarActionBtn) {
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
    const id = deleteBtn.dataset.id;
    try {
      await deleteItem(id);
      notifyBadgesChanged();
      await refreshItemsFromDB();
      if (state.scanDrafts.length) {
        renderBatchReviewSection();
      }
    } catch (error) {
      console.error('[Ross] Failed to delete item:', error);
    }
  }
}

/* ==========================================================================
   EVENT BINDING & BOOTSTRAP
   ========================================================================== */

function bindEvents() {
  for (const btn of dom.tabButtons) {
    btn.addEventListener('click', () => {
      setActiveTab(btn.dataset.tab);
    });
  }

  dom.settingsToggle.addEventListener('click', () => {
    const willOpen = dom.settingsPanel.hidden;
    dom.settingsPanel.hidden = !willOpen;
    dom.settingsToggle.setAttribute('aria-expanded', String(willOpen));
    if (willOpen) {
      refreshRouterAndPermissionUI();
      refreshSyncAccountsUI();
    } else {
      dom.wipeConfirmBox.hidden = true;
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

  // Phase 5 Preferences bindings: Google Calendar, Todoist, Lifecycle, Export & Wipe
  dom.toggleGoogleConfigBtn.addEventListener('click', () => {
    const willShow = dom.googleConfigFields.hidden;
    dom.googleConfigFields.hidden = !willShow;
    dom.toggleGoogleConfigBtn.textContent = willShow ? 'Hide' : 'Setup';
  });
  dom.connectGoogleBtn.addEventListener('click', handleConnectGoogleClick);
  dom.disconnectGoogleBtn.addEventListener('click', handleDisconnectGoogleClick);

  dom.toggleTodoistConfigBtn.addEventListener('click', () => {
    const willShow = dom.todoistConfigFields.hidden;
    dom.todoistConfigFields.hidden = !willShow;
    dom.toggleTodoistConfigBtn.textContent = willShow ? 'Hide' : 'Setup';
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
    dom.wipeConfirmBox.hidden = !dom.wipeConfirmBox.hidden;
  });
  dom.cancelWipeBtn.addEventListener('click', () => {
    dom.wipeConfirmBox.hidden = true;
  });
  dom.confirmWipeBtn.addEventListener('click', handleConfirmWipeClick);

  if (typeof chrome !== 'undefined' && chrome.runtime?.onMessage) {
    chrome.runtime.onMessage.addListener((message) => {
      if (message?.type === 'SYNC_STATE_UPDATED') {
        refreshSyncAccountsUI().catch(() => {});
        refreshItemsFromDB().catch(() => {});
      }
      return false;
    });
  }

  // Scan Page controls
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
    writeScanSession(null);
    renderScanHeroState();
    renderBatchReviewSection();
  });

  dom.saveSelectedBtn.addEventListener('click', handleSaveSelectedClick);
  dom.scanDraftsList.addEventListener('change', handleScanDraftListEvent);
  dom.scanDraftsList.addEventListener('click', handleScanDraftListEvent);

  dom.jumpToClipBtn.addEventListener('click', () => {
    setActiveTab('clip');
    dom.quickCaptureInput.focus();
  });

  // Clip mode pills + Screenshot & Voice controls
  dom.clipModeStrip.addEventListener('click', (event) => {
    const pill =
      event.target instanceof Element ? event.target.closest('.mode-pill[data-clip-mode]') : null;
    if (pill && pill.dataset.clipMode) {
      setClipMode(/** @type {'text' | 'screenshot' | 'voice'} */ (pill.dataset.clipMode));
    }
  });

  dom.startCropBtn.addEventListener('click', handleStartCropClick);
  dom.recaptureCropBtn.addEventListener('click', handleStartCropClick);
  dom.discardCropBtn.addEventListener('click', async () => {
    await clearCropSessionState();
    resetCaptureForm();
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

  // Clip quick capture, Smart Fill & details
  dom.quickCaptureInput.addEventListener('input', syncQuickCaptureDraft);
  dom.quickCaptureInput.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && !event.shiftKey) {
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
    if (state.isRecordingVoice) {
      await stopVoiceRecording({ skipAIRefine: true });
    }
    await clearCropSessionState();
    resetCaptureForm();
    dom.quickCaptureInput.focus();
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

  // Recall search & filter pills
  dom.recallSearchInput.addEventListener('input', () => {
    state.recallQuery = dom.recallSearchInput.value;
    renderAllViews();
  });

  dom.recallFilterStrip.addEventListener('click', (event) => {
    const btn = event.target instanceof Element ? event.target.closest('.filter-pill[data-recall-filter]') : null;
    if (!btn) {
      return;
    }
    state.recallFilter = btn.dataset.recallFilter || 'all';
    for (const pill of dom.recallFilterButtons) {
      pill.classList.toggle('is-active', pill === btn);
    }
    renderAllViews();
  });

  for (const listEl of [dom.clipItemsList, dom.recallItemsList, dom.briefingItemsList]) {
    listEl.addEventListener('change', handleItemListAction);
    listEl.addEventListener('click', handleItemListAction);
  }
}

async function initPopup() {
  bindEvents();

  try {
    state.settings = await getSettings();
    dom.settingDefaultPriority.value = state.settings.default_priority;
    dom.fieldPriority.value = state.settings.default_priority;
    dom.settingAutoBadge.checked = state.settings.auto_badge !== false;
    dom.settingForceOffline.checked = Boolean(state.settings.force_offline_parser);
    dom.settingByokEnabled.checked = Boolean(state.settings.byok_enabled);
    dom.settingByokEndpoint.value = state.settings.byok_endpoint || '';
    dom.settingByokModel.value = state.settings.byok_model || '';
    dom.settingByokKey.value = state.settings.byok_api_key || '';
    dom.byokConfigFields.hidden = !state.settings.byok_enabled;
    dom.settingGoogleClientId.value = state.settings.google_client_id || '';
    dom.settingTodoistClientId.value = state.settings.todoist_client_id || '';
    dom.settingAutoDeleteArchived.checked = Boolean(state.settings.auto_delete_archived);

    await refreshSyncAccountsUI();
    await syncBasicActiveTabContext();
    await refreshItemsFromDB();

    const [cropSession, savedSession] = await Promise.all([
      readCropSession(),
      readScanSession()
    ]);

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
      await setActiveTab('scan');
    } else if (savedSession?.status === 'scanning' && savedSession.extractedPayload) {
      state.interruptedPayload = savedSession.extractedPayload;
      await setActiveTab('scan');
    }
  } catch (error) {
    console.error('[Ross] Popup initialization failed:', error);
    showFormFeedback('Unable to open local storage.', true);
  }

  await refreshRouterAndPermissionUI();
}

initPopup();
