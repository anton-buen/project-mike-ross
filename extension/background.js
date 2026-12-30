/**
 * Ross — MV3 Background Service Worker
 *
 * Responsibilities:
 * - Non-destructively merge `DEFAULT_SETTINGS` with existing `chrome.storage.local`
 *   settings on install/reload and initialize `MikeRossDB` v1.
 * - Maintain per-tab Iris Violet (`#5B46E5`) toolbar badge counts (`settings.auto_badge`).
 * - Atomically capture & crop user-selected tab regions on `OffscreenCanvas` into
 *   RAM-only `chrome.storage.session` (zero raw image bytes persisted to disk).
 * - Execute interactive Google Calendar / Todoist PKCE OAuth flows and serialize all
 *   external API syncs + `chrome.alarms` / `online` queue flushes.
 * - Run daily 30-day archival maintenance and non-blocking full wipe.
 */

import {
  DEFAULT_SETTINGS,
  getOpenItemsForContext,
  getSettings,
  normalizeDomain,
  normalizePageMatchKey,
  openDB,
  runStaleItemsMaintenance,
  stripTextDirective,
  wipeAllIndexedDBStores
} from './utils/db.js';
import {
  connectGoogleCalendarInteractive,
  disconnectGoogleCalendar
} from './utils/google_calendar.js';
import {
  clearAllSyncRetryTimers,
  DAILY_MAINTENANCE_ALARM,
  enqueueAndSyncItem,
  flushSyncQueue,
  SYNC_RETRY_ALARM
} from './utils/sync_queue.js';
import {
  connectTodoistOAuthInteractive,
  disconnectTodoist
} from './utils/todoist.js';

const BADGE_BG_COLOR = '#5B46E5';
const BADGE_TEXT_COLOR = '#FFFFFF';
const CLIP_CROP_SESSION_KEY = 'clip_crop_session';
const MAX_CROPPED_DIMENSION_PX = 1440;
const MAX_SESSION_DATA_URL_CHARS = 2000000;

/**
 * Verifies that a runtime message originated from our own extension UI page
 * (e.g. `popup.html`) and NOT from a content script running inside a web tab.
 *
 * @param {chrome.runtime.MessageSender | undefined} sender
 * @returns {boolean}
 */
function isPrivilegedExtensionSender(sender) {
  if (!sender || sender.id !== chrome.runtime.id || sender.tab) {
    return false;
  }
  if (typeof sender.url === 'string') {
    return sender.url.startsWith(chrome.runtime.getURL(''));
  }
  return true;
}

/**
 * Verifies that a runtime message originated from our injected script in the
 * top-level frame of an active browser tab (`frameId === 0`).
 *
 * @param {chrome.runtime.MessageSender | undefined} sender
 * @returns {boolean}
 */
function isTopFrameTabSender(sender) {
  return Boolean(
    sender &&
      sender.id === chrome.runtime.id &&
      typeof sender.tab?.id === 'number' &&
      (sender.frameId === 0 || sender.frameId === undefined)
  );
}

/**
 * Decodes a `data:image/...;base64,...` URL into a binary `Blob` using `atob`
 * (avoiding `fetch('data:...')` CSP edge cases).
 *
 * @param {string} dataUrl
 * @returns {Blob}
 */
function dataUrlToBlob(dataUrl) {
  const commaIdx = dataUrl.indexOf(',');
  if (commaIdx === -1) {
    throw new Error('Malformed data URL.');
  }
  const header = dataUrl.slice(5, commaIdx);
  const mimeMatch = header.match(/^([^;]+)/);
  const mimeType = mimeMatch ? mimeMatch[1] : 'image/png';
  const binary = atob(dataUrl.slice(commaIdx + 1));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new Blob([bytes], { type: mimeType });
}

/**
 * Encodes a compact binary `Blob` into a `data:` URL in chunks without call-stack overflow.
 *
 * @param {Blob} blob
 * @returns {Promise<string>}
 */
async function blobToDataUrl(blob) {
  const buffer = await blob.arrayBuffer();
  const bytes = new Uint8Array(buffer);
  const chunkSize = 0x8000;
  const parts = [];
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    const slice = bytes.subarray(offset, offset + chunkSize);
    parts.push(String.fromCharCode(...slice));
  }
  const base64 = btoa(parts.join(''));
  return `data:${blob.type || 'image/jpeg'};base64,${base64}`;
}

/**
 * Safeguard #1 & #3: Captures the clean untinted visible tab, crops the selected
 * region on `OffscreenCanvas` using DPR/viewport pixel scaling, writes the compact
 * JPEG snippet strictly to RAM-only `chrome.storage.session`, and attempts `openPopup()`.
 *
 * @param {Record<string, any>} message
 * @param {chrome.runtime.MessageSender} sender
 * @returns {Promise<{ ok: boolean, popupOpened: boolean, error?: string }>}
 */
async function handleCaptureCroppedRegion(message, sender) {
  if (!isTopFrameTabSender(sender)) {
    return { ok: false, popupOpened: false, error: 'Unauthorized crop sender.' };
  }

  const tabId = sender.tab.id;
  const windowId = sender.tab.windowId;
  const rect = message?.rect;

  if (
    typeof tabId !== 'number' ||
    typeof windowId !== 'number' ||
    !rect ||
    !Number.isFinite(Number(rect.x)) ||
    !Number.isFinite(Number(rect.y)) ||
    !Number.isFinite(Number(rect.width)) ||
    !Number.isFinite(Number(rect.height)) ||
    Number(rect.width) < 1 ||
    Number(rect.height) < 1
  ) {
    return { ok: false, popupOpened: false, error: 'Invalid crop target.' };
  }

  let bitmap = null;
  try {
    const fullFrameDataUrl = await chrome.tabs.captureVisibleTab(windowId, {
      format: 'png'
    });
    const fullBlob = dataUrlToBlob(fullFrameDataUrl);
    bitmap = await createImageBitmap(fullBlob);

    const viewportW = Number(message.viewportWidth) || bitmap.width;
    const viewportH = Number(message.viewportHeight) || bitmap.height;
    const fallbackDpr = Number(message.dpr) || 1;

    const scaleX = viewportW > 0 ? bitmap.width / viewportW : fallbackDpr;
    const scaleY = viewportH > 0 ? bitmap.height / viewportH : fallbackDpr;

    const srcX = Math.max(0, Math.min(bitmap.width - 1, Math.round(rect.x * scaleX)));
    const srcY = Math.max(0, Math.min(bitmap.height - 1, Math.round(rect.y * scaleY)));
    const srcW = Math.max(1, Math.min(bitmap.width - srcX, Math.round(rect.width * scaleX)));
    const srcH = Math.max(1, Math.min(bitmap.height - srcY, Math.round(rect.height * scaleY)));

    const downscale = Math.min(1, MAX_CROPPED_DIMENSION_PX / Math.max(srcW, srcH));
    const outW = Math.max(1, Math.round(srcW * downscale));
    const outH = Math.max(1, Math.round(srcH * downscale));

    const canvas = new OffscreenCanvas(outW, outH);
    const ctx = canvas.getContext('2d', { alpha: false });
    if (!ctx) {
      throw new Error('Unable to initialize OffscreenCanvas 2D context.');
    }

    ctx.fillStyle = '#FFFFFF';
    ctx.fillRect(0, 0, outW, outH);
    ctx.drawImage(bitmap, srcX, srcY, srcW, srcH, 0, 0, outW, outH);

    bitmap.close();
    bitmap = null;

    // Encode as compact JPEG (~0.88 quality) so chrome.storage.session stays well below quota
    let croppedBlob = await canvas.convertToBlob({
      type: 'image/jpeg',
      quality: 0.88
    });
    let croppedDataUrl = await blobToDataUrl(croppedBlob);
    if (croppedDataUrl.length > MAX_SESSION_DATA_URL_CHARS) {
      croppedBlob = await canvas.convertToBlob({
        type: 'image/jpeg',
        quality: 0.7
      });
      croppedDataUrl = await blobToDataUrl(croppedBlob);
    }

    // Derive page URL and domain strictly from sender.tab.url (never untrusted message fields)
    const verifiedPageUrl = stripTextDirective(sender.tab?.url || null);
    const verifiedDomain = normalizeDomain(verifiedPageUrl);

    await chrome.storage.session.set({
      [CLIP_CROP_SESSION_KEY]: {
        status: 'pending',
        croppedDataUrl,
        mimeType: 'image/jpeg',
        intersectingText: String(message.intersectingText || '').slice(0, 1500),
        verbatimQuote: message.verbatimQuote ? String(message.verbatimQuote).slice(0, 120) : null,
        pageUrl: verifiedPageUrl,
        domain: verifiedDomain,
        pageTitle: String(sender.tab?.title || message.pageTitle || '').slice(0, 200),
        createdAt: Date.now()
      }
    });

    let popupOpened = false;
    try {
      if (typeof chrome.action?.openPopup === 'function') {
        await chrome.action.openPopup({ windowId });
        popupOpened = true;
      }
    } catch {
      popupOpened = false;
    }

    return { ok: true, popupOpened };
  } catch (error) {
    console.error('[Ross] Screenshot crop failed:', error);
    return {
      ok: false,
      popupOpened: false,
      error: error?.message || 'Unable to capture selected region.'
    };
  } finally {
    if (bitmap && typeof bitmap.close === 'function') {
      try {
        bitmap.close();
      } catch {
        // Ignore cleanup errors
      }
    }
  }
}

/**
 * Checks whether a tab URL allows on-demand script/CSS injection for region cropping.
 * Explicitly blocks `chrome://`, `edge://`, `about:`, `chrome-extension://`,
 * `view-source:`, Chrome Web Store pages, and built-in `.pdf` viewers.
 *
 * @param {string | null | undefined} rawUrl
 * @returns {boolean}
 */
function isCropInjectableUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
    return false;
  }
  try {
    const parsed = new URL(rawUrl.trim());
    if (
      parsed.protocol !== 'http:' &&
      parsed.protocol !== 'https:' &&
      parsed.protocol !== 'file:'
    ) {
      return false;
    }
    if (
      parsed.hostname === 'chromewebstore.google.com' ||
      (parsed.hostname === 'chrome.google.com' && parsed.pathname.startsWith('/webstore'))
    ) {
      return false;
    }
    if (/\.pdf(?:$|\?)/i.test(parsed.pathname)) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Idempotently toggles or launches the region crop overlay on the active tab.
 * - If the crop overlay is already mounted on the tab, cancels and tears it down cleanly.
 * - If `crop_tool.js` was loaded previously on the tab and is idle, injects CSS and starts it.
 * - Otherwise injects `crop_tool.css` and `crop_tool.js` in one step.
 * - Catches protected `chrome://` / restricted tabs quietly with zero console errors.
 *
 * @param {chrome.tabs.Tab | null | undefined} [providedTab]
 * @returns {Promise<{ ok: boolean, action: 'started' | 'cancelled' | 'restricted' }>}
 */
async function launchOrToggleQuickCropOnTab(providedTab) {
  try {
    let targetTab = providedTab;
    if (!targetTab || typeof targetTab.id !== 'number') {
      const [queriedTab] = await chrome.tabs.query({
        active: true,
        lastFocusedWindow: true
      });
      targetTab = queriedTab;
    }

    if (
      !targetTab ||
      typeof targetTab.id !== 'number' ||
      !isCropInjectableUrl(targetTab.url)
    ) {
      return { ok: false, action: 'restricted' };
    }

    const tabId = targetTab.id;
    const probe = await chrome.tabs
      .sendMessage(tabId, { type: 'QUERY_CROP_STATE' })
      .catch(() => null);

    if (probe?.active) {
      await chrome.tabs
        .sendMessage(tabId, { type: 'CANCEL_CROP_OVERLAY' })
        .catch(() => {});
      await chrome.scripting
        .removeCSS({ target: { tabId }, files: ['crop_tool.css'] })
        .catch(() => {});
      return { ok: true, action: 'cancelled' };
    }

    await chrome.scripting.insertCSS({
      target: { tabId },
      files: ['crop_tool.css']
    });

    if (probe?.loaded) {
      await chrome.tabs.sendMessage(tabId, { type: 'START_CROP_OVERLAY' });
    } else {
      await chrome.scripting.executeScript({
        target: { tabId },
        files: ['crop_tool.js']
      });
    }

    return { ok: true, action: 'started' };
  } catch {
    // Gracefully swallow script-access errors on protected/unloaded tabs without console noise.
    return { ok: false, action: 'restricted' };
  }
}

/**
 * Checks if a URL is eligible for contextual Recall badge matching.
 *
 * @param {string | null | undefined} rawUrl
 * @returns {boolean}
 */
function isBadgeEligibleUrl(rawUrl) {
  if (!normalizePageMatchKey(rawUrl)) {
    return false;
  }
  try {
    const parsed = new URL(String(rawUrl));
    if (
      parsed.hostname === 'chromewebstore.google.com' ||
      (parsed.hostname === 'chrome.google.com' && parsed.pathname.startsWith('/webstore'))
    ) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Applies or clears the Silk Navy badge on a specific tab safely.
 *
 * @param {number} tabId
 * @param {number} count
 */
async function setTabBadgeSafe(tabId, count) {
  if (typeof tabId !== 'number') {
    return;
  }
  const text = count > 0 ? (count > 99 ? '99+' : String(count)) : '';
  try {
    await chrome.action.setBadgeText({ tabId, text });
    if (text) {
      await chrome.action.setBadgeBackgroundColor({ tabId, color: BADGE_BG_COLOR });
      if (typeof chrome.action.setBadgeTextColor === 'function') {
        await chrome.action.setBadgeTextColor({ tabId, color: BADGE_TEXT_COLOR });
      }
    }
  } catch {
    // Tab may have closed before badge update completed; ignore safely.
  }
}

async function updateBadgeForTab(tabId, tabUrl, autoBadgeEnabled) {
  if (typeof tabId !== 'number') {
    return;
  }
  if (!autoBadgeEnabled || !isBadgeEligibleUrl(tabUrl)) {
    await setTabBadgeSafe(tabId, 0);
    return;
  }

  try {
    const context = await getOpenItemsForContext(tabUrl);
    await setTabBadgeSafe(tabId, context.badgeCount);
  } catch {
    await setTabBadgeSafe(tabId, 0);
  }
}

async function refreshBadgeForTabId(tabId) {
  if (typeof tabId !== 'number') {
    return;
  }
  try {
    const [settings, tab] = await Promise.all([
      getSettings(),
      chrome.tabs.get(tabId)
    ]);
    await updateBadgeForTab(tabId, tab?.url, settings.auto_badge !== false);
  } catch {
    // Ignore closed/inaccessible tabs quietly.
  }
}

async function refreshAllActiveTabBadges() {
  try {
    const settings = await getSettings();
    const autoBadgeEnabled = settings.auto_badge !== false;

    if (!autoBadgeEnabled) {
      await chrome.action.setBadgeText({ text: '' }).catch(() => {});
      const allTabs = await chrome.tabs.query({});
      await Promise.all(
        allTabs.map((tab) =>
          typeof tab.id === 'number' ? setTabBadgeSafe(tab.id, 0) : Promise.resolve()
        )
      );
      return;
    }

    const activeTabs = await chrome.tabs.query({ active: true });
    await Promise.all(
      activeTabs.map((tab) =>
        typeof tab.id === 'number'
          ? updateBadgeForTab(tab.id, tab.url, true)
          : Promise.resolve()
      )
    );
  } catch (error) {
    console.error('[Ross] Badge refresh error:', error);
  }
}

/**
 * Broadcasts a lightweight state-update ping so an open popup refreshes sync chips live.
 */
function broadcastSyncStateUpdated() {
  try {
    if (typeof chrome !== 'undefined' && chrome.runtime?.sendMessage) {
      chrome.runtime.sendMessage({ type: 'SYNC_STATE_UPDATED' }).catch(() => {});
    }
  } catch {
    // Ignore when popup is closed
  }
}

/**
 * Registers the recurring 24-hour maintenance alarm for 30-day item archival.
 */
function ensureDailyMaintenanceAlarm() {
  if (typeof chrome !== 'undefined' && chrome.alarms?.create) {
    chrome.alarms.create(DAILY_MAINTENANCE_ALARM, {
      periodInMinutes: 1440
    });
  }
}

/**
 * Runs 30-day archival (or opt-in deletion) maintenance on completed items.
 */
async function runDailyMaintenanceCheck() {
  try {
    const settings = await getSettings();
    const { archivedCount, deletedCount } = await runStaleItemsMaintenance({
      maxAgeDays: Number(settings.auto_archive_days) || 30,
      deleteInstead: Boolean(settings.auto_delete_archived)
    });
    if (archivedCount > 0 || deletedCount > 0) {
      await refreshAllActiveTabBadges();
      broadcastSyncStateUpdated();
    }
  } catch (error) {
    console.warn('[Ross] Daily archival maintenance check skipped:', error?.message || error);
  }
}

/**
 * Safeguard #4: Non-blocking full local wipe:
 * - Clears `items` and `sync_queue` via `objectStore.clear()` (never `deleteDatabase()`)
 * - Clears `chrome.storage.session`, cached OAuth tokens, and sync retry alarms
 * - Clears `chrome.storage.local` and immediately re-seeds `DEFAULT_SETTINGS`
 * - Clears toolbar badges across all tabs
 *
 * @returns {Promise<typeof DEFAULT_SETTINGS>}
 */
async function handleWipeAllLocalData() {
  await clearAllSyncRetryTimers();
  await disconnectGoogleCalendar().catch(() => {});
  await disconnectTodoist().catch(() => {});
  await wipeAllIndexedDBStores();

  if (chrome.storage?.session) {
    await chrome.storage.session.clear().catch(() => {});
  }

  const freshSettings = { ...DEFAULT_SETTINGS };
  await chrome.storage.local.clear();
  await chrome.storage.local.set({ settings: freshSettings });

  ensureDailyMaintenanceAlarm();
  await refreshAllActiveTabBadges();
  broadcastSyncStateUpdated();
  return freshSettings;
}

async function initializeExtension() {
  try {
    const stored = await chrome.storage.local.get('settings');
    const existing =
      stored?.settings && typeof stored.settings === 'object' ? stored.settings : {};

    const mergedSettings = { ...DEFAULT_SETTINGS, ...existing };
    await chrome.storage.local.set({ settings: mergedSettings });

    await openDB();
    ensureDailyMaintenanceAlarm();
    await runDailyMaintenanceCheck();
    await refreshAllActiveTabBadges();
    await flushSyncQueue({ onStateChanged: broadcastSyncStateUpdated });
  } catch (error) {
    console.error('[Ross] Service worker initialization error:', error);
  }
}

// MV3 requirement: register all chrome.* and worker event listeners synchronously at top level.
chrome.runtime.onInstalled.addListener(() => {
  initializeExtension();
});

chrome.runtime.onStartup.addListener(() => {
  ensureDailyMaintenanceAlarm();
  runDailyMaintenanceCheck();
  refreshAllActiveTabBadges();
  flushSyncQueue({ onStateChanged: broadcastSyncStateUpdated }).catch(() => {});
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (!alarm?.name) {
    return;
  }
  if (alarm.name === SYNC_RETRY_ALARM) {
    flushSyncQueue({ onStateChanged: broadcastSyncStateUpdated }).catch(() => {});
  } else if (alarm.name === DAILY_MAINTENANCE_ALARM) {
    runDailyMaintenanceCheck();
  }
});

self.addEventListener('online', () => {
  flushSyncQueue({
    forceImmediate: true,
    onStateChanged: broadcastSyncStateUpdated
  }).catch(() => {});
});

chrome.tabs.onActivated.addListener(({ tabId }) => {
  refreshBadgeForTabId(tabId);
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (!changeInfo.url && changeInfo.status !== 'complete') {
    return;
  }
  getSettings()
    .then((settings) =>
      updateBadgeForTab(tabId, changeInfo.url || tab?.url, settings.auto_badge !== false)
    )
    .catch(() => {});
});

chrome.storage.onChanged.addListener((changes, areaName) => {
  if (areaName === 'local' && changes.settings) {
    refreshAllActiveTabBadges();
  }
});

if (typeof chrome !== 'undefined' && chrome.commands?.onCommand) {
  chrome.commands.onCommand.addListener((command, tab) => {
    if (command === 'quick-crop') {
      launchOrToggleQuickCropOnTab(tab);
    }
  });
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || typeof message.type !== 'string' || sender?.id !== chrome.runtime.id) {
    return false;
  }

  // Content-script messages (strictly top-level tab frame of this extension)
  if (message.type === 'REMOVE_CROP_CSS') {
    if (!isTopFrameTabSender(sender)) {
      sendResponse({ ok: false });
      return false;
    }
    const tabId = sender.tab.id;
    chrome.scripting
      .removeCSS({ target: { tabId }, files: ['crop_tool.css'] })
      .then(() => sendResponse({ ok: true }))
      .catch(() => sendResponse({ ok: false }));
    return true;
  }

  if (message.type === 'CAPTURE_CROPPED_REGION') {
    if (!isTopFrameTabSender(sender)) {
      sendResponse({ ok: false, popupOpened: false, error: 'Unauthorized sender.' });
      return false;
    }
    handleCaptureCroppedRegion(message, sender)
      .then((res) => sendResponse(res))
      .catch((err) =>
        sendResponse({ ok: false, popupOpened: false, error: err?.message || 'Crop error' })
      );
    return true;
  }

  // All remaining actions are privileged extension-UI commands (popup.html only)
  if (!isPrivilegedExtensionSender(sender)) {
    sendResponse({ ok: false, error: 'Unauthorized sender.' });
    return false;
  }

  if (message.type === 'REFRESH_BADGES' || message.type === 'ITEMS_CHANGED') {
    refreshAllActiveTabBadges()
      .then(() => sendResponse({ ok: true }))
      .catch(() => sendResponse({ ok: false }));
    return true;
  }

  if (message.type === 'LAUNCH_OR_TOGGLE_CROP') {
    launchOrToggleQuickCropOnTab(null)
      .then((res) => sendResponse(res))
      .catch(() => sendResponse({ ok: false, action: 'restricted' }));
    return true;
  }

  if (message.type === 'SYNC_ITEM') {
    enqueueAndSyncItem(message.itemId, message.service, {
      onStateChanged: broadcastSyncStateUpdated
    })
      .then((result) => sendResponse({ ok: true, ...result }))
      .catch((err) => sendResponse({ ok: false, error: err?.message || 'Sync error' }));
    return true;
  }

  if (message.type === 'FLUSH_SYNC_QUEUE') {
    flushSyncQueue({
      forceImmediate: Boolean(message.forceImmediate),
      onStateChanged: broadcastSyncStateUpdated
    })
      .then(() => sendResponse({ ok: true }))
      .catch((err) => sendResponse({ ok: false, error: err?.message || 'Queue flush error' }));
    return true;
  }

  if (message.type === 'CONNECT_GOOGLE_CALENDAR') {
    getSettings()
      .then((settings) => connectGoogleCalendarInteractive(settings))
      .then((res) => {
        broadcastSyncStateUpdated();
        sendResponse(res);
      })
      .catch((err) =>
        sendResponse({ ok: false, error: err?.message || 'Google Calendar connection failed.' })
      );
    return true;
  }

  if (message.type === 'DISCONNECT_GOOGLE_CALENDAR') {
    disconnectGoogleCalendar()
      .then(() => {
        broadcastSyncStateUpdated();
        sendResponse({ ok: true });
      })
      .catch((err) => sendResponse({ ok: false, error: err?.message || 'Disconnect failed.' }));
    return true;
  }

  if (message.type === 'CONNECT_TODOIST_OAUTH') {
    getSettings()
      .then((settings) => connectTodoistOAuthInteractive(settings))
      .then((res) => {
        broadcastSyncStateUpdated();
        sendResponse(res);
      })
      .catch((err) =>
        sendResponse({ ok: false, error: err?.message || 'Todoist OAuth connection failed.' })
      );
    return true;
  }

  if (message.type === 'DISCONNECT_TODOIST') {
    disconnectTodoist()
      .then(() => {
        broadcastSyncStateUpdated();
        sendResponse({ ok: true });
      })
      .catch((err) => sendResponse({ ok: false, error: err?.message || 'Disconnect failed.' }));
    return true;
  }

  if (message.type === 'WIPE_ALL_LOCAL_DATA') {
    handleWipeAllLocalData()
      .then((freshSettings) => sendResponse({ ok: true, settings: freshSettings }))
      .catch((err) =>
        sendResponse({ ok: false, error: err?.message || 'Unable to wipe local data.' })
      );
    return true;
  }

  return false;
});
