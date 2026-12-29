/**
 * Project Mike Ross — MV3 Background Service Worker (Phase 3: Toolbar Badge Radar)
 *
 * Responsibilities:
 * - Non-destructively merge `DEFAULT_SETTINGS` with existing `chrome.storage.local`
 *   settings on install/reload and initialize `MikeRossDB` v1.
 * - Maintain per-tab Silk Navy (`#1E3A5F`) toolbar badge counts when `settings.auto_badge`
 *   is enabled and the active webpage/domain has open commitments in `MikeRossDB`.
 * - Hydrate active-tab badges immediately on install, startup, settings changes,
 *   and cross-context `REFRESH_BADGES` messages from `popup.js`.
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

/**
 * Checks if a URL is eligible for contextual Recall badge matching.
 * Excludes internal browser pages and the Chrome Web Store.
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
 * Applies or clears the Silk Navy badge on a specific tab safely (ignoring tabs
 * that closed while an async IndexedDB read was in flight).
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
    // Tab may have been closed before badge update completed; ignore safely.
  }
}

/**
 * Computes and updates the badge count for `(tabId, tabUrl)`.
 *
 * @param {number} tabId
 * @param {string | null | undefined} tabUrl
 * @param {boolean} autoBadgeEnabled
 */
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

/**
 * Fetches a tab's current URL and refreshes its badge.
 *
 * @param {number} tabId
 */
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

/**
 * Safeguard #2: Immediately hydrates (or clears) badges across all currently active
 * tabs so extension reloads, browser startups, and popup mutations reflect right away.
 */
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

/**
 * Seeds default settings non-destructively, warms IndexedDB, and hydrates badges.
 */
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

// Filter onUpdated strictly to URL changes or load completion to avoid redundant DB reads.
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

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message?.type === 'REFRESH_BADGES' || message?.type === 'ITEMS_CHANGED') {
    refreshAllActiveTabBadges()
      .then(() => sendResponse({ ok: true }))
      .catch(() => sendResponse({ ok: false }));
    return true;
  }
  return false;
});
