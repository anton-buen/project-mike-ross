/**
 * Project Mike Ross — Tailored Minimalist Popup Controller (Phase 3)
 *
 * Implements:
 * - Angle A: Batch `Scan Page` + 3-Tier AI Router + session draft persistence
 * - Angle B: Contextual `Recall` ("On This Page" & "Also on {domain}" + search/filters),
 *   live non-blocking `Conflict Radar` across Clip, Scan Page, and Briefing,
 *   single-card Briefing agenda sections, and instant cross-context Toolbar Badge sync
 */

import {
  getAIRouterStatus,
  parseBYOKEndpoint,
  routeBatchExtraction,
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
  buildTextFragmentUrl,
  DEFAULT_SETTINGS,
  deleteItem,
  getAllItems,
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
  parseTextDeterministically
} from './utils/deterministic_parser.js';

const SCAN_SESSION_KEY = 'scan_session';

const state = {
  activeTab: 'clip',
  detailsOpen: false,
  detailsManuallyEdited: false,
  items: [],
  settings: { ...DEFAULT_SETTINGS },

  // Clip draft state
  draftConfidence: 1.0,
  draftTags: [],
  draftSourceQuote: null,

  // Active browser tab context (shared by Scan Page, Clip link-to-page, and Recall)
  tabInfo: {
    tabId: null,
    url: null,
    domain: null,
    restricted: false,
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
  itemForm: document.getElementById('item-form'),
  quickCaptureInput: document.getElementById('quick-capture-input'),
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

/* ==========================================================================
   ACTIVE TAB CONTEXT & RESTRICTED-PAGE DETECTION
   ========================================================================== */

function classifyTabUrlRestriction(rawUrl) {
  if (!rawUrl) {
    return {
      restricted: true,
      reason: 'Open a webpage first to scan it, or add a reminder manually in Clip.'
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
        reason: 'Chrome blocks extensions from reading internal browser pages. You can still add a reminder in Clip.'
      };
    }

    if (
      parsed.hostname === 'chromewebstore.google.com' ||
      (parsed.hostname === 'chrome.google.com' && parsed.pathname.startsWith('/webstore'))
    ) {
      return {
        restricted: true,
        reason: 'Chrome protects the Chrome Web Store from page scanning. Switch to any normal webpage or add a reminder in Clip.'
      };
    }

    if (/\.pdf(?:$|\?)/i.test(parsed.pathname)) {
      return {
        restricted: true,
        reason: 'Built-in PDF viewers cannot be scanned directly yet. Highlight & paste text into Clip instead.'
      };
    }

    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:' && parsed.protocol !== 'file:') {
      return {
        restricted: true,
        reason: 'This tab type cannot be scanned directly. Add a reminder manually in Clip.'
      };
    }

    return { restricted: false, reason: '' };
  } catch {
    return {
      restricted: true,
      reason: 'Unable to read this tab address. Add a reminder manually in Clip.'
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
      restricted: check.restricted
    };

    const canLinkPage = Boolean(!check.restricted && normalizePageMatchKey(tab.url));
    dom.clipLinkPageRow.hidden = !canLinkPage;
    if (canLinkPage && domain) {
      dom.fieldLinkPageLabel.textContent = `Link to this page (${domain})`;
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
        'Chrome prevented script access on this tab (such as a local file or protected viewer). Add a reminder in Clip instead.'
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
    dom.scanContextPill.textContent = 'Protected page';
    dom.scanContextPill.className = 'status-pill status-pill-muted';
    dom.scanHeading.textContent = 'Cannot Scan This Tab';
    dom.scanCopy.textContent =
      restrictionReason ||
      'Chrome blocks scanning on internal browser pages. You can still capture reminders manually.';
    dom.scanPageBtn.textContent = 'Scan Unavailable Here';
    dom.scanPageBtn.disabled = true;
    dom.jumpToClipBtn.hidden = false;
    return;
  }

  dom.jumpToClipBtn.hidden = true;
  dom.scanPageBtn.disabled = false;
  dom.scanContextPill.className = 'status-pill';

  if (state.tabInfo.hasSelection) {
    dom.scanContextPill.textContent = `${state.tabInfo.domain || 'Active page'} · Selection`;
    dom.scanHeading.textContent = 'Scan Highlighted Text';
    dom.scanCopy.textContent = `Extract commitments from your selected text: "${state.tabInfo.selectionPreview}${state.tabInfo.selectionPreview.length >= 88 ? '...' : ''}"`;
    dom.scanPageBtn.textContent = 'Scan Highlighted Text';
  } else {
    dom.scanContextPill.textContent = state.tabInfo.domain || 'Active page';
    dom.scanHeading.textContent =
      state.scanDrafts.length > 0 ? 'Scan Again or Review Below' : 'Turn This Page into an Action Plan';
    dom.scanCopy.textContent =
      'Extract tasks, deadlines, and meetings in one pass—with highlights back to the exact sentence.';
    dom.scanPageBtn.textContent = 'Scan This Page';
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
      ? 'Extracting from highlighted text...'
      : 'Reading page and finding commitments...';
  dom.scanProgressSub.textContent = 'Staying private on your device';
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
      console.error('[Mike Ross] Scan Page error:', error);
      showScanFeedback('Unable to scan this page right now. Try highlighting a section.', true);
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
        'Chrome blocked reading this tab (for example, an internal viewer or restricted page). Add a reminder in Clip instead.'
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
    selectedCount > 0 ? `Save Selected (${selectedCount})` : 'Select items to save';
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
        ? 'Saved 1 item to Up Next.'
        : `Saved ${recordsToSave.length} items to Up Next.`
    );
  } catch (error) {
    showScanFeedback(error?.message || 'Unable to save selected items.', true);
  }
}

/* ==========================================================================
   CLIP TAB (INSTANT PREVIEW CHIPS + LIVE CONFLICT RADAR + SMART FILL)
   ========================================================================== */

async function setActiveTab(tabName) {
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
  }
}

function setDetailsDrawerOpen(open) {
  state.detailsOpen = open;
  dom.detailsDrawer.hidden = !open;
  dom.toggleDetailsBtn.setAttribute('aria-expanded', String(open));
  dom.toggleDetailsLabel.textContent = open ? 'Hide details' : 'Edit details';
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
    dom.fieldNotes.value.trim()
  );

  dom.clearDraftBtn.hidden = !hasAnyInput;
  dom.smartFillBtn.hidden = rawQuick.length < 6;
  updateClipConflictBanner(hasAnyInput);

  if (!hasAnyInput) {
    dom.previewChips.hidden = true;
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

  if (dom.fieldLinkPage.checked && state.tabInfo.domain) {
    chips.push({ text: state.tabInfo.domain, className: 'chip' });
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
    dom.fieldType.value = parsed.item_type;
    dom.fieldPriority.value = parsed.priority;
    dom.fieldDueDate.value = parsed.due_date || '';
    dom.fieldDueTime.value = parsed.due_time || '';

    const tagText = (parsed.tags || []).map((t) => `#${t}`).join(' ');
    dom.fieldNotes.value = [parsed.description, tagText].filter(Boolean).join(' ');
    state.draftConfidence = parsed.confidence;
  }

  state.draftTags = parsed.tags || [];
  state.draftSourceQuote = parsed.source_quote || null;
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
  state.draftConfidence = 1.0;
  state.draftTags = [];
  state.draftSourceQuote = null;

  dom.previewChips.replaceChildren();
  dom.previewChips.hidden = true;
  dom.clipConflictBanner.hidden = true;
  dom.smartFillBtn.hidden = true;
  dom.clearDraftBtn.hidden = true;
  dom.formFeedback.hidden = true;
  setDetailsDrawerOpen(false);
}

/* ==========================================================================
   SAVED CARDS, RECALL CONTEXTUAL VIEW & SINGLE-CARD BRIEFING SECTIONS
   ========================================================================== */

/**
 * Builds a single XSS-safe squircle item card with optional Conflict Radar badge.
 *
 * @param {Record<string, any>} item
 * @param {ReturnType<typeof evaluateCandidateConflicts> | null} [conflictInfo]
 * @returns {HTMLElement}
 */
function createItemCardElement(item, conflictInfo = null) {
  const isDone = item.status === 'done';
  const hasHardConflict = Boolean(!isDone && conflictInfo?.hasScheduleConflict);

  const card = document.createElement('article');
  card.className = `item-card${isDone ? ' is-done' : ''}${hasHardConflict ? ' has-conflict' : ''}`;
  card.dataset.itemId = item.id;

  const checkbox = document.createElement('input');
  checkbox.type = 'checkbox';
  checkbox.className = 'item-checkbox';
  checkbox.checked = isDone;
  checkbox.dataset.action = 'toggle-status';
  checkbox.dataset.id = item.id;
  checkbox.title = isDone ? 'Mark as incomplete' : 'Complete';
  checkbox.setAttribute('aria-label', `Mark "${item.title}" as ${isDone ? 'incomplete' : 'complete'}`);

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
      schedule.isOverdue && !isDone
        ? 'meta-chip meta-chip-overdue'
        : 'meta-chip meta-chip-schedule';
    dueChip.textContent = schedule.label;
    metaRow.appendChild(dueChip);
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

  if (!isDone && typeof item.confidence === 'number' && item.confidence < 0.5) {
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
  deleteBtn.innerHTML = `
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      <polyline points="3 6 5 6 21 6"></polyline>
      <path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"></path>
      <path d="M10 11v6"></path>
      <path d="M14 11v6"></path>
      <path d="M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2"></path>
    </svg>
  `;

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

  // Apply search + quick filter pills
  const query = state.recallQuery.trim().toLowerCase();
  const matchesFilter = (item) => {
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
      : state.recallFilter !== 'all'
        ? 'No commitments match this filter.'
        : 'Your saved reminders will appear here for instant search and page recall.';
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

  if (context.domain && !query) {
    if (pageMatches.length === 0 && siteMatches.length === 0) {
      const calmNote = document.createElement('div');
      calmNote.className = 'context-calm-note';
      calmNote.textContent = `Nothing open on ${context.domain} right now.`;
      fragment.appendChild(calmNote);
    } else {
      appendGroupSection(fragment, 'On This Page', pageMatches, conflictMap, 'group-label-navy');
      appendGroupSection(fragment, `Also on ${context.domain}`, siteMatches, conflictMap);
    }

    if (remainingMatches.length > 0) {
      const otherTitle =
        pageMatches.length > 0 || siteMatches.length > 0 ? 'Other Saved Items' : 'All Saved Items';
      appendGroupSection(fragment, otherTitle, remainingMatches, conflictMap);
    }
  } else {
    // Active search query or non-webpage tab
    appendGroupSection(fragment, 'On This Page', pageMatches, conflictMap, 'group-label-navy');
    if (context.domain) {
      appendGroupSection(fragment, `Also on ${context.domain}`, siteMatches, conflictMap);
    }
    const resultsLabel =
      pageMatches.length > 0 || siteMatches.length > 0 ? 'Other Matches' : 'Matches';
    appendGroupSection(fragment, resultsLabel, remainingMatches, conflictMap);
  }

  dom.recallItemsList.appendChild(fragment);
}

/**
 * Safeguard #4: Renders `Briefing` with strict single-card partitioning across open items:
 * `Needs Attention` -> `Overdue` -> `Today` -> `Upcoming` -> `Anytime`, plus collapsible `Completed`.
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
    emptyEl.textContent = 'Nothing on your radar yet.';
    dom.briefingItemsList.appendChild(emptyEl);
    return;
  }

  // Partition each open item into AT MOST ONE section (no duplicate cards in DOM)
  const needsAttention = [];
  const overdue = [];
  const today = [];
  const upcoming = [];
  const anytime = [];

  for (const item of openItems) {
    const conflict = conflictMap.get(item.id);
    if (conflict?.hasScheduleConflict) {
      needsAttention.push(item);
    } else if (isItemOverdueLocal(item, now)) {
      overdue.push(item);
    } else if (item.due_date === todayDate) {
      today.push(item);
    } else if (item.due_date && item.due_date > todayDate) {
      upcoming.push(item);
    } else {
      anytime.push(item);
    }
  }

  const fragment = document.createDocumentFragment();
  appendGroupSection(fragment, 'Needs Attention', needsAttention, conflictMap, 'group-label-danger');
  appendGroupSection(fragment, 'Overdue', overdue, conflictMap, 'group-label-danger');
  appendGroupSection(fragment, 'Today', today, conflictMap, 'group-label-navy');
  appendGroupSection(fragment, 'Upcoming', upcoming, conflictMap);
  appendGroupSection(fragment, 'Anytime', anytime, conflictMap);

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
  const openItems = allItems.filter((item) => item.status === 'open');
  const doneItems = allItems.filter((item) => item.status === 'done');
  const conflictMap = analyzeOpenSetConflicts(openItems);

  dom.briefingCount.textContent = String(openItems.length);
  dom.briefingCount.hidden = openItems.length === 0;

  // 1. Clip "Up Next" list
  if (openItems.length > 0) {
    dom.clipSavedSummary.textContent =
      openItems.length === 1 ? '1 open' : `${openItems.length} open`;
  } else if (doneItems.length > 0) {
    dom.clipSavedSummary.textContent = 'All caught up';
  } else {
    dom.clipSavedSummary.textContent = '';
  }

  dom.clipItemsList.replaceChildren();
  if (!allItems.length) {
    const emptyClip = document.createElement('div');
    emptyClip.className = 'empty-list';
    emptyClip.textContent = 'Nothing up next. Type a quick reminder above or scan a page.';
    dom.clipItemsList.appendChild(emptyClip);
  } else {
    const clipFrag = document.createDocumentFragment();
    for (const item of allItems) {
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
  state.items = await getAllItems();
  renderAllViews();
}

async function handleFormSubmit(event) {
  event.preventDefault();

  if (!dom.fieldTitle.value.trim() && dom.quickCaptureInput.value.trim()) {
    syncQuickCaptureDraft();
  }

  const title = dom.fieldTitle.value.trim();
  if (!title) {
    showFormFeedback('Type a reminder first before saving.', true);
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

  const linkToActivePage = Boolean(
    dom.fieldLinkPage.checked && !state.tabInfo.restricted && state.tabInfo.url
  );
  const sourceUrl = linkToActivePage ? stripTextDirective(state.tabInfo.url) : null;
  const sourceDomain = linkToActivePage ? normalizeDomain(state.tabInfo.url) : null;

  try {
    await addItem({
      capture_type: 'text',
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
      source_quote: state.draftSourceQuote,
      deep_link: null,
      confidence: state.detailsManuallyEdited ? 1.0 : state.draftConfidence,
      status: 'open'
    });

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
      console.error('[Mike Ross] Failed to toggle item status:', error);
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
      console.error('[Mike Ross] Failed to delete item:', error);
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

  dom.clearDraftBtn.addEventListener('click', () => {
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

    await syncBasicActiveTabContext();
    await refreshItemsFromDB();

    const savedSession = await readScanSession();
    if (savedSession?.status === 'review' && Array.isArray(savedSession.drafts) && savedSession.drafts.length > 0) {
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
    console.error('[Mike Ross] Popup initialization failed:', error);
    showFormFeedback('Unable to open local storage.', true);
  }

  await refreshRouterAndPermissionUI();
}

initPopup();
