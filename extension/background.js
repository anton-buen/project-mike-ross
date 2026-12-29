/**
 * Project Mike Ross — MV3 Background Service Worker (Phase 4: Badge Radar + Atomic Crop)
 *
 * Responsibilities:
 * - Non-destructively merge `DEFAULT_SETTINGS` with existing `chrome.storage.local`
 *   settings on install/reload and initialize `MikeRossDB` v1.
 * - Maintain per-tab Silk Navy (`#1E3A5F`) toolbar badge counts (`settings.auto_badge`).
 * - Safeguard #1 & #3: Atomically capture & crop user-selected tab regions on
 *   `OffscreenCanvas` (DPR-scaled, JPEG-compressed into RAM-only `chrome.storage.session`),
 *   attempt `chrome.action.openPopup()`, and never persist raw image bytes to disk.
 */

import {
  DEFAULT_SETTINGS,
  getOpenItemsForContext,
  getSettings,
  normalizePageMatchKey,
  openDB
} from './utils/db.js';

const BADGE_BG_COLOR = '#1E3A5F';
const BADGE_TEXT_COLOR = '#FFFFFF';
const CLIP_CROP_SESSION_KEY = 'clip_crop_session';
const MAX_CROPPED_DIMENSION_PX = 1440;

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
  const tabId = sender?.tab?.id;
  const windowId = sender?.tab?.windowId;
  const rect = message?.rect;

  if (typeof tabId !== 'number' || typeof windowId !== 'number' || !rect) {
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

    // Encode as compact JPEG (~0.88 quality) so chrome.storage.session stays tiny
    const croppedBlob = await canvas.convertToBlob({
      type: 'image/jpeg',
      quality: 0.88
    });
    const croppedDataUrl = await blobToDataUrl(croppedBlob);

    await chrome.storage.session.set({
      [CLIP_CROP_SESSION_KEY]: {
        status: 'pending',
        croppedDataUrl,
        mimeType: 'image/jpeg',
        intersectingText: String(message.intersectingText || '').slice(0, 1500),
        verbatimQuote: message.verbatimQuote ? String(message.verbatimQuote).slice(0, 120) : null,
        pageUrl: message.pageUrl || sender.tab?.url || null,
        domain: message.domain || null,
        pageTitle: message.pageTitle || sender.tab?.title || '',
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
    console.error('[Mike Ross] Screenshot crop failed:', error);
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
    console.error('[Mike Ross] Badge refresh error:', error);
  }
}

async function initializeExtension() {
  try {
    const stored = await chrome.storage.local.get('settings');
    const existing =
      stored?.settings && typeof stored.settings === 'object' ? stored.settings : {};

    const mergedSettings = { ...DEFAULT_SETTINGS, ...existing };
    await chrome.storage.local.set({ settings: mergedSettings });

    await openDB();
    await refreshAllActiveTabBadges();
  } catch (error) {
    console.error('[Mike Ross] Service worker initialization error:', error);
  }
}

// MV3 requirement: register all chrome.* event listeners synchronously at top level.
chrome.runtime.onInstalled.addListener(() => {
  initializeExtension();
});

chrome.runtime.onStartup.addListener(() => {
  refreshAllActiveTabBadges();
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

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || typeof message.type !== 'string') {
    return false;
  }

  if (message.type === 'REFRESH_BADGES' || message.type === 'ITEMS_CHANGED') {
    refreshAllActiveTabBadges()
      .then(() => sendResponse({ ok: true }))
      .catch(() => sendResponse({ ok: false }));
    return true;
  }

  if (message.type === 'REMOVE_CROP_CSS') {
    const tabId = sender?.tab?.id;
    if (typeof tabId === 'number') {
      chrome.scripting
        .removeCSS({ target: { tabId }, files: ['crop_tool.css'] })
        .then(() => sendResponse({ ok: true }))
        .catch(() => sendResponse({ ok: false }));
      return true;
    }
    sendResponse({ ok: false });
    return false;
  }

  if (message.type === 'CAPTURE_CROPPED_REGION') {
    handleCaptureCroppedRegion(message, sender)
      .then((res) => sendResponse(res))
      .catch((err) =>
        sendResponse({ ok: false, popupOpened: false, error: err?.message || 'Crop error' })
      );
    return true;
  }

  return false;
});
