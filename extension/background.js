/**
 * Project Mike Ross — MV3 Background Service Worker (Phase 1 Lifecycle Shell)
 *
 * Responsibilities in Phase 1:
 * - Merge `DEFAULT_SETTINGS` with any existing `chrome.storage.local` settings on
 *   install/update/reload so saved user preferences are never wiped.
 * - Initialize `MikeRossDB` v1 (`items` and `sync_queue` object stores).
 *
 * Note: Tab URL listeners and Silk Navy toolbar badge updates arrive in Phase 3 (Section 6.2).
 */

import { DEFAULT_SETTINGS, openDB } from './utils/db.js';

/**
 * Seeds default settings non-destructively and warms up IndexedDB.
 */
async function initializeExtension() {
  try {
    const stored = await chrome.storage.local.get('settings');
    const existing =
      stored?.settings && typeof stored.settings === 'object' ? stored.settings : {};

    // Preserve any existing user settings while filling in missing defaults.
    const mergedSettings = { ...DEFAULT_SETTINGS, ...existing };
    await chrome.storage.local.set({ settings: mergedSettings });

    await openDB();
  } catch (error) {
    console.error('[Mike Ross] Service worker initialization error:', error);
  }
}

// MV3 requirement: register event listeners synchronously at module top level.
chrome.runtime.onInstalled.addListener(() => {
  initializeExtension();
});
