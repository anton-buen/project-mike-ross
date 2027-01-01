/**
 * Project Mike Ross — Google Calendar Sync & RFC 5545 `.ics` Exporter (Section 8.1)
 *
 * Capabilities:
 * 1. Day-1 Zero-Setup Export:
 *    - 1-tap `https://calendar.google.com/calendar/render?action=TEMPLATE...` URL builder
 *    - Strict RFC 5545 `.ics` file builder with `\r\n` CRLF line endings and UTF-8-safe
 *      `<= 75` octet line folding (`TextEncoder` over Unicode code points — Safeguard #3).
 * 2. Direct Google Calendar API v3 Sync (`calendar.events` scope):
 *    - Safeguard #1: Uses `chrome.identity.getAuthToken()` when `manifest.json` defines
 *      `oauth2.client_id`, or `chrome.identity.launchWebAuthFlow` (`response_type=token`)
 *      when an optional Client ID is configured in Preferences.
 *    - Silent 401 token invalidation (`removeCachedAuthToken`) + single retry.
 */

import { DEFAULT_SETTINGS } from './db.js';
import { formatLocalDate } from './deterministic_parser.js';

export const GOOGLE_CALENDAR_API_ORIGIN = 'https://www.googleapis.com/*';
export const GOOGLE_OAUTH_REVOKE_ORIGIN = 'https://oauth2.googleapis.com/*';
export const GOOGLE_CALENDAR_ORIGINS = Object.freeze([
  GOOGLE_CALENDAR_API_ORIGIN,
  GOOGLE_OAUTH_REVOKE_ORIGIN
]);

export const GOOGLE_CALENDAR_SCOPE = 'https://www.googleapis.com/auth/calendar.events';
export const GOOGLE_EVENTS_ENDPOINT =
  'https://www.googleapis.com/calendar/v3/calendars/primary/events';

export const GOOGLE_AUTH_STORAGE_KEY = 'google_auth';
export const GOOGLE_OAUTH_SESSION_KEY = 'google_oauth_session';

export const SYNC_FETCH_TIMEOUT_MS = 18000;
const REVOKE_FETCH_TIMEOUT_MS = 15000;
const MAX_RETRY_AFTER_MS = 3600000;

const utf8Encoder = new TextEncoder();

/**
 * Executes an external `fetch()` call bounded by `timeoutMs` (`15s`–`20s`), merging
 * any caller `AbortSignal` so a hung socket can never deadlock the sync queue mutex.
 *
 * @param {string} url
 * @param {RequestInit} [init]
 * @param {number} [timeoutMs]
 * @returns {Promise<Response>}
 */
export async function fetchWithTimeout(url, init = {}, timeoutMs = SYNC_FETCH_TIMEOUT_MS) {
  const callerSignal = init.signal;
  if (callerSignal?.aborted) {
    throw callerSignal.reason || new DOMException('Aborted', 'AbortError');
  }

  const controller = new AbortController();
  let timedOut = false;

  const onCallerAbort = () => {
    controller.abort(callerSignal.reason);
  };

  if (callerSignal) {
    callerSignal.addEventListener('abort', onCallerAbort, { once: true });
  }

  const timerId = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);

  try {
    return await fetch(url, {
      ...init,
      signal: controller.signal
    });
  } catch (err) {
    if (timedOut && !callerSignal?.aborted) {
      const timeoutErr = /** @type {Error & { retryable?: boolean }} */ (
        new Error(`Network request timed out after ${Math.round(timeoutMs / 1000)}s.`)
      );
      timeoutErr.name = 'TimeoutError';
      timeoutErr.retryable = true;
      throw timeoutErr;
    }
    throw err;
  } finally {
    clearTimeout(timerId);
    if (callerSignal) {
      callerSignal.removeEventListener('abort', onCallerAbort);
    }
  }
}

/**
 * Parses an HTTP `Retry-After` header value (integer/decimal seconds or HTTP-date)
 * into a bounded millisecond backoff floor (`1s`..`1h`), or `null` if absent/invalid.
 *
 * @param {string | null | undefined} headerValue
 * @param {number} [nowMs]
 * @returns {number | null}
 */
export function parseRetryAfterMs(headerValue, nowMs = Date.now()) {
  if (typeof headerValue !== 'string' || !headerValue.trim()) {
    return null;
  }
  const raw = headerValue.trim();
  if (/^\d+(?:\.\d+)?$/.test(raw)) {
    const seconds = Number(raw);
    if (Number.isFinite(seconds) && seconds > 0) {
      return Math.min(MAX_RETRY_AFTER_MS, Math.max(1000, Math.ceil(seconds * 1000)));
    }
    return null;
  }
  const parsedDateMs = Date.parse(raw);
  if (Number.isFinite(parsedDateMs)) {
    const deltaMs = parsedDateMs - nowMs;
    if (deltaMs > 0) {
      return Math.min(MAX_RETRY_AFTER_MS, Math.max(1000, Math.ceil(deltaMs)));
    }
  }
  return null;
}

/**
 * Creates a typed sync error carrying HTTP `.status`, `.retryAfterMs`, and `.retryable` classification.
 *
 * @param {string} message
 * @param {{ status?: number, retryable?: boolean, retryAfterMs?: number | null }} [meta]
 * @returns {Error & { status?: number, retryable: boolean, retryAfterMs?: number }}
 */
function createSyncError(message, meta = {}) {
  const err = /** @type {Error & { status?: number, retryable: boolean, retryAfterMs?: number }} */ (
    new Error(message)
  );
  if (typeof meta.status === 'number') {
    err.status = meta.status;
  }
  if (typeof meta.retryAfterMs === 'number' && Number.isFinite(meta.retryAfterMs) && meta.retryAfterMs > 0) {
    err.retryAfterMs = meta.retryAfterMs;
  }
  err.retryable = Boolean(meta.retryable);
  return err;
}

/**
 * Generates a cryptographically random URL-safe state token.
 *
 * @param {number} [byteLength]
 * @returns {string}
 */
function generateRandomState(byteLength = 24) {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  let binary = '';
  for (const b of bytes) {
    binary += String.fromCharCode(b);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

/**
 * Returns a configured `manifest.oauth2.client_id` if present and non-placeholder.
 *
 * @returns {string | null}
 */
export function getManifestGoogleClientId() {
  try {
    const clientId = chrome.runtime?.getManifest?.()?.oauth2?.client_id;
    if (
      typeof clientId === 'string' &&
      clientId.trim() &&
      !clientId.trim().startsWith('YOUR_')
    ) {
      return clientId.trim();
    }
  } catch {
    // Ignore outside extension runtime (e.g., Node unit tests)
  }
  return null;
}

/**
 * Returns the Chromium OAuth redirect URI for `launchWebAuthFlow` fallback mode.
 *
 * @returns {string}
 */
export function getGoogleRedirectUrl() {
  try {
    if (typeof chrome !== 'undefined' && chrome.identity?.getRedirectURL) {
      return chrome.identity.getRedirectURL('google');
    }
  } catch {
    // Ignore outside extension runtime
  }
  return '';
}

/**
 * Checks whether Chrome has granted runtime host permission for Google Calendar API calls.
 *
 * @returns {Promise<boolean>}
 */
export async function hasGoogleHostPermission() {
  if (typeof chrome === 'undefined' || !chrome.permissions?.contains) {
    return false;
  }
  try {
    return await chrome.permissions.contains({ origins: [GOOGLE_CALENDAR_API_ORIGIN] });
  } catch {
    return false;
  }
}

/**
 * Reads stored `google_auth` state from `chrome.storage.local`.
 *
 * @returns {Promise<Record<string, any> | null>}
 */
export async function getStoredGoogleAuth() {
  if (typeof chrome === 'undefined' || !chrome.storage?.local) {
    return null;
  }
  try {
    const stored = await chrome.storage.local.get(GOOGLE_AUTH_STORAGE_KEY);
    return stored?.[GOOGLE_AUTH_STORAGE_KEY] || null;
  } catch {
    return null;
  }
}

/**
 * Returns human-friendly Google Calendar connection status for Preferences UI.
 *
 * @param {Partial<typeof DEFAULT_SETTINGS>} [rawSettings]
 * @returns {Promise<{
 *   connected: boolean,
 *   expired: boolean,
 *   mode: 'chrome_identity' | 'web_auth_flow' | null,
 *   hasHostPermission: boolean,
 *   hasClientId: boolean,
 *   manifestConfigured: boolean,
 *   redirectUrl: string
 * }>}
 */
export async function getGoogleAuthStatus(rawSettings = {}) {
  const settings = { ...DEFAULT_SETTINGS, ...rawSettings };
  const manifestClientId = getManifestGoogleClientId();
  const prefsClientId = String(settings.google_client_id || '').trim();
  const hasClientId = Boolean(manifestClientId || prefsClientId);
  const [auth, hasHostPermission] = await Promise.all([
    getStoredGoogleAuth(),
    hasGoogleHostPermission()
  ]);

  if (!auth) {
    return {
      connected: false,
      expired: false,
      mode: null,
      hasHostPermission,
      hasClientId,
      manifestConfigured: Boolean(manifestClientId),
      redirectUrl: getGoogleRedirectUrl()
    };
  }

  const isWebFlowExpired =
    auth.mode === 'web_auth_flow' &&
    typeof auth.expires_at === 'number' &&
    Date.now() >= auth.expires_at;

  return {
    connected: Boolean(
      hasHostPermission &&
        ((auth.mode === 'chrome_identity' && auth.connected) ||
          (auth.mode === 'web_auth_flow' && auth.access_token && !isWebFlowExpired))
    ),
    expired: Boolean(isWebFlowExpired),
    mode: auth.mode || null,
    hasHostPermission,
    hasClientId,
    manifestConfigured: Boolean(manifestClientId),
    redirectUrl: getGoogleRedirectUrl()
  };
}

/**
 * Wraps `chrome.identity.getAuthToken` consistently across callback and Promise Chrome builds.
 *
 * @param {{ interactive: boolean }} details
 * @returns {Promise<string>}
 */
function callChromeGetAuthToken(details) {
  if (typeof chrome === 'undefined' || typeof chrome.identity?.getAuthToken !== 'function') {
    return Promise.reject(
      new Error(
        'Direct Google sign-in requires Google Chrome (or a Web OAuth Client ID in Preferences). Use one-click "Calendar" links or ".ics" export on any task.'
      )
    );
  }
  return new Promise((resolve, reject) => {
    try {
      chrome.identity.getAuthToken(details, (result) => {
        if (chrome.runtime.lastError) {
          reject(new Error(chrome.runtime.lastError.message));
          return;
        }
        const token = typeof result === 'string' ? result : result?.token;
        if (!token) {
          reject(new Error('No Google access token returned.'));
          return;
        }
        resolve(token);
      });
    } catch (err) {
      reject(err);
    }
  });
}

/**
 * Wraps `chrome.identity.removeCachedAuthToken` in a Promise.
 *
 * @param {string} token
 * @returns {Promise<void>}
 */
function removeCachedChromeAuthToken(token) {
  if (!token || typeof chrome === 'undefined' || !chrome.identity?.removeCachedAuthToken) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    try {
      chrome.identity.removeCachedAuthToken({ token }, () => {
        void chrome.runtime?.lastError;
        resolve();
      });
    } catch {
      resolve();
    }
  });
}

/**
 * Wraps `chrome.identity.launchWebAuthFlow` in a Promise.
 *
 * @param {{ url: string, interactive: boolean }} details
 * @returns {Promise<string>}
 */
function launchWebAuthFlowPromise(details) {
  if (typeof chrome === 'undefined' || typeof chrome.identity?.launchWebAuthFlow !== 'function') {
    return Promise.reject(
      new Error(
        'Browser OAuth popup is unavailable — use one-click "Calendar" links or ".ics" export on any task.'
      )
    );
  }
  return new Promise((resolve, reject) => {
    try {
      chrome.identity.launchWebAuthFlow(details, (redirectUrl) => {
        if (chrome.runtime.lastError) {
          reject(new Error(chrome.runtime.lastError.message));
          return;
        }
        if (!redirectUrl) {
          reject(new Error('Authorization flow was cancelled.'));
          return;
        }
        resolve(redirectUrl);
      });
    } catch (err) {
      reject(err);
    }
  });
}

/**
 * Safeguard #1: Connects Google Calendar interactively inside `background.js`:
 * - Uses `chrome.identity.getAuthToken({ interactive: true })` when `manifest.oauth2.client_id`
 *   is configured.
 * - Falls back to `chrome.identity.launchWebAuthFlow` with `response_type=token` (zero
 *   `client_secret` embedded) when `settings.google_client_id` is configured in Preferences,
 *   storing transient CSRF `state` in `chrome.storage.session`.
 *
 * @param {Partial<typeof DEFAULT_SETTINGS>} [rawSettings]
 * @returns {Promise<{ ok: true, mode: 'chrome_identity' | 'web_auth_flow' }>}
 */
export async function connectGoogleCalendarInteractive(rawSettings = {}) {
  const settings = { ...DEFAULT_SETTINGS, ...rawSettings };
  const hasPerm = await hasGoogleHostPermission();
  if (!hasPerm) {
    throw createSyncError('Grant Google Calendar host permission first.', { retryable: false });
  }

  const manifestClientId = getManifestGoogleClientId();
  const prefsClientId = String(settings.google_client_id || '').trim();

  if (manifestClientId) {
    try {
      const token = await callChromeGetAuthToken({ interactive: true });
      if (!token) {
        throw createSyncError('Google sign-in did not return an access token.', {
          retryable: false
        });
      }
      await chrome.storage.local.set({
        [GOOGLE_AUTH_STORAGE_KEY]: {
          mode: 'chrome_identity',
          connected: true,
          connected_at: new Date().toISOString()
        }
      });
      return { ok: true, mode: 'chrome_identity' };
    } catch (err) {
      // On Microsoft Edge / Brave / Chromium forks where chrome.identity.getAuthToken is
      // unsupported, fall through to launchWebAuthFlow if a Web Client ID is configured,
      // or surface a friendly message pointing to 1-click Calendar links & .ics export.
      if (!prefsClientId) {
        const rawMsg = String(err?.message || '');
        const isUnsupportedBrowser =
          /not supported|microsoft edge|brave|function not|not available/i.test(rawMsg);
        throw createSyncError(
          isUnsupportedBrowser
            ? 'Direct Google sign-in is only supported in Google Chrome (or via a Web OAuth Client ID in Preferences). You can use one-click "Calendar" links and ".ics" export on any task with zero setup.'
            : rawMsg ||
                'Google sign-in could not complete. Use one-click "Calendar" links or ".ics" export on any task.',
          { retryable: false }
        );
      }
    }
  }

  if (!prefsClientId) {
    throw createSyncError(
      'Enter a Google OAuth Client ID in Preferences (or use one-click "Calendar" links and ".ics" export with zero setup).',
      { retryable: false }
    );
  }

  const redirectUri = getGoogleRedirectUrl();
  const state = generateRandomState(24);

  if (chrome.storage?.session) {
    await chrome.storage.session.set({
      [GOOGLE_OAUTH_SESSION_KEY]: {
        state,
        created_at: Date.now()
      }
    });
  }

  try {
    const authUrl = new URL('https://accounts.google.com/o/oauth2/v2/auth');
    authUrl.searchParams.set('client_id', prefsClientId);
    authUrl.searchParams.set('redirect_uri', redirectUri);
    authUrl.searchParams.set('response_type', 'token');
    authUrl.searchParams.set('scope', GOOGLE_CALENDAR_SCOPE);
    authUrl.searchParams.set('state', state);
    authUrl.searchParams.set('prompt', 'consent');

    const callbackUrl = await launchWebAuthFlowPromise({
      url: authUrl.toString(),
      interactive: true
    });

    const storedSession = chrome.storage?.session
      ? (await chrome.storage.session.get(GOOGLE_OAUTH_SESSION_KEY))?.[GOOGLE_OAUTH_SESSION_KEY]
      : { state };

    const parsedCallback = new URL(callbackUrl);
    const fragmentParams = new URLSearchParams(parsedCallback.hash.replace(/^#/, ''));
    const errorParam = fragmentParams.get('error') || parsedCallback.searchParams.get('error');
    if (errorParam) {
      throw createSyncError(`Google OAuth declined: ${errorParam}`, { retryable: false });
    }

    const returnedState = fragmentParams.get('state');
    if (!storedSession?.state || returnedState !== storedSession.state) {
      throw createSyncError('Google OAuth state verification failed.', { retryable: false });
    }

    const accessToken = fragmentParams.get('access_token');
    const expiresInSec = Number(fragmentParams.get('expires_in') || 3600);
    if (!accessToken) {
      throw createSyncError('Google OAuth response did not include an access token.', {
        retryable: false
      });
    }

    const safeTtlMs = Math.max(60, (Number.isFinite(expiresInSec) ? expiresInSec : 3600) - 45) * 1000;
    await chrome.storage.local.set({
      [GOOGLE_AUTH_STORAGE_KEY]: {
        mode: 'web_auth_flow',
        access_token: accessToken,
        expires_at: Date.now() + safeTtlMs,
        connected_at: new Date().toISOString()
      }
    });

    return { ok: true, mode: 'web_auth_flow' };
  } finally {
    if (chrome.storage?.session) {
      await chrome.storage.session.remove(GOOGLE_OAUTH_SESSION_KEY).catch(() => {});
    }
  }
}

/**
 * Disconnects Google Calendar, best-effort revokes any active OAuth token, and clears local auth state.
 *
 * @returns {Promise<void>}
 */
export async function disconnectGoogleCalendar() {
  const auth = await getStoredGoogleAuth();
  let tokenToRevoke = null;

  if (auth?.mode === 'chrome_identity' && typeof chrome !== 'undefined' && chrome.identity?.getAuthToken) {
    try {
      tokenToRevoke = await callChromeGetAuthToken({ interactive: false });
    } catch {
      tokenToRevoke = null;
    }
    if (tokenToRevoke) {
      await removeCachedChromeAuthToken(tokenToRevoke);
    }
  } else if (auth?.mode === 'web_auth_flow' && auth.access_token) {
    tokenToRevoke = auth.access_token;
  }

  if (tokenToRevoke) {
    try {
      const canRevoke =
        typeof chrome !== 'undefined' &&
        chrome.permissions?.contains &&
        (await chrome.permissions.contains({ origins: [GOOGLE_OAUTH_REVOKE_ORIGIN] }));
      if (canRevoke) {
        await fetchWithTimeout(
          'https://oauth2.googleapis.com/revoke',
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/x-www-form-urlencoded'
            },
            body: new URLSearchParams({ token: tokenToRevoke }).toString()
          },
          REVOKE_FETCH_TIMEOUT_MS
        );
      }
    } catch {
      // Best-effort token revocation only
    }
  }

  if (typeof chrome !== 'undefined') {
    if (chrome.storage?.local) {
      await chrome.storage.local.remove(GOOGLE_AUTH_STORAGE_KEY).catch(() => {});
    }
    if (chrome.storage?.session) {
      await chrome.storage.session.remove(GOOGLE_OAUTH_SESSION_KEY).catch(() => {});
    }
  }
}

/* ==========================================================================
   DATE/TIME FORMATTING, TEMPLATE DEEP-LINK & UTF-8 RFC 5545 `.ics` BUILDER
   ========================================================================== */

/**
 * Formats a `Date` as compact UTC `YYYYMMDDTHHmmssZ` for Google Calendar URLs & RFC 5545 `.ics`.
 *
 * @param {Date} date
 * @returns {string}
 */
export function formatCompactUTC(date) {
  const y = date.getUTCFullYear();
  const m = String(date.getUTCMonth() + 1).padStart(2, '0');
  const d = String(date.getUTCDate()).padStart(2, '0');
  const hh = String(date.getUTCHours()).padStart(2, '0');
  const mm = String(date.getUTCMinutes()).padStart(2, '0');
  const ss = String(date.getUTCSeconds()).padStart(2, '0');
  return `${y}${m}${d}T${hh}${mm}${ss}Z`;
}

/**
 * Formats a local `Date` as RFC 3339 with explicit local timezone offset (`±HH:MM` or `Z`).
 *
 * @param {Date} date
 * @returns {string}
 */
export function formatDateAsLocalRFC3339(date) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  const hh = String(date.getHours()).padStart(2, '0');
  const mm = String(date.getMinutes()).padStart(2, '0');
  const ss = String(date.getSeconds()).padStart(2, '0');

  const offsetMin = -date.getTimezoneOffset();
  if (offsetMin === 0) {
    return `${y}-${m}-${d}T${hh}:${mm}:${ss}Z`;
  }
  const sign = offsetMin >= 0 ? '+' : '-';
  const absMin = Math.abs(offsetMin);
  const offH = String(Math.floor(absMin / 60)).padStart(2, '0');
  const offM = String(absMin % 60).padStart(2, '0');
  return `${y}-${m}-${d}T${hh}:${mm}:${ss}${sign}${offH}:${offM}`;
}

/**
 * Safeguard #3: Resolves an item's calendar window cleanly in local wall-clock time.
 * If `due_date` is `null` (undated), defaults gracefully to an all-day `VALUE=DATE`
 * entry on `fallbackNow` (local today) with exclusive next-day `DTEND`.
 *
 * @param {Partial<Record<string, any>>} item
 * @param {Date} [fallbackNow]
 */
export function resolveCalendarWindow(item = {}, fallbackNow = new Date()) {
  const hasValidDate =
    typeof item.due_date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(item.due_date.trim());
  const baseDateISO = hasValidDate ? item.due_date.trim() : formatLocalDate(fallbackNow);
  const [year, month, day] = baseDateISO.split('-').map(Number);

  const hasValidTime =
    hasValidDate &&
    typeof item.due_time === 'string' &&
    /^([01]\d|2[0-3]):([0-5]\d)$/.test(item.due_time.trim());

  if (hasValidTime) {
    const [hours, minutes] = item.due_time.trim().split(':').map(Number);
    const durationMins =
      typeof item.duration_minutes === 'number' &&
      Number.isFinite(item.duration_minutes) &&
      item.duration_minutes > 0
        ? Math.round(item.duration_minutes)
        : item.item_type === 'event'
          ? 60
          : 30;

    const startDateObj = new Date(year, month - 1, day, hours, minutes, 0, 0);
    const endDateObj = new Date(startDateObj.getTime() + durationMins * 60000);
    const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';

    return {
      isAllDay: false,
      startDateObj,
      endDateObj,
      startUTCCompact: formatCompactUTC(startDateObj),
      endUTCCompact: formatCompactUTC(endDateObj),
      startLocalRFC3339: formatDateAsLocalRFC3339(startDateObj),
      endLocalRFC3339: formatDateAsLocalRFC3339(endDateObj),
      timeZone
    };
  }

  // All-day event (date-only or undated fallback): exclusive next-day DTEND per RFC 5545
  const startDay = new Date(year, month - 1, day);
  const nextDay = new Date(year, month - 1, day + 1);
  const startDateISO = formatLocalDate(startDay);
  const endDateISO = formatLocalDate(nextDay);

  return {
    isAllDay: true,
    startDateISO,
    endDateISO,
    startDateCompact: startDateISO.replace(/-/g, ''),
    endDateCompact: endDateISO.replace(/-/g, '')
  };
}

/**
 * Validates that a candidate URL string uses strictly `http:` or `https:` protocol.
 *
 * @param {string | null | undefined} rawUrl
 * @returns {string | null}
 */
function normalizeSafeHttpUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
    return null;
  }
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return parsed.toString();
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Formats notes, subtasks, and source link into a clean human-readable description block.
 *
 * @param {Partial<Record<string, any>>} item
 * @returns {string}
 */
export function buildCalendarDescriptionText(item = {}) {
  const parts = [];
  if (typeof item.description === 'string' && item.description.trim()) {
    parts.push(item.description.trim());
  }
  if (Array.isArray(item.subtasks) && item.subtasks.length > 0) {
    const checklist = item.subtasks
      .map((step) => `- [ ] ${String(step).trim()}`)
      .join('\n');
    parts.push(`Checklist:\n${checklist}`);
  }
  const safeLink =
    normalizeSafeHttpUrl(item.deep_link) || normalizeSafeHttpUrl(item.source_url);
  if (safeLink) {
    parts.push(`Source: ${safeLink}`);
  }
  return parts.join('\n\n');
}

/**
 * Builds a zero-auth Day-1 Google Calendar template URL (`action=TEMPLATE`).
 *
 * @param {Partial<Record<string, any>>} item
 * @param {Date} [fallbackNow]
 * @returns {string}
 */
export function buildGoogleCalendarTemplateUrl(item = {}, fallbackNow = new Date()) {
  const win = resolveCalendarWindow(item, fallbackNow);
  const datesParam = win.isAllDay
    ? `${win.startDateCompact}/${win.endDateCompact}`
    : `${win.startUTCCompact}/${win.endUTCCompact}`;

  const url = new URL('https://calendar.google.com/calendar/render');
  url.searchParams.set('action', 'TEMPLATE');
  url.searchParams.set('text', String(item.title || 'Reminder').trim() || 'Reminder');
  url.searchParams.set('dates', datesParam);

  const details = buildCalendarDescriptionText(item);
  if (details) {
    url.searchParams.set('details', details);
  }
  return url.toString();
}

/**
 * Escapes RFC 5545 `TEXT` property characters (`\`, `;`, `,`, and newlines).
 *
 * @param {string} raw
 * @returns {string}
 */
export function escapeICSText(raw) {
  return String(raw || '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .replace(/\\/g, '\\\\')
    .replace(/;/g, '\\;')
    .replace(/,/g, '\\,')
    .replace(/\n/g, '\\n');
}

/**
 * Safeguard #3: Folds a single RFC 5545 content line at `<= 75` UTF-8 octets
 * iterating over full Unicode code points (`for (const ch of line)`) so multi-byte
 * characters and emojis are never split mid-sequence.
 *
 * @param {string} line
 * @returns {string}
 */
export function foldICSLine(line) {
  const cleanLine = String(line || '');
  if (utf8Encoder.encode(cleanLine).length <= 75) {
    return cleanLine;
  }

  const foldedSegments = [];
  let currentSegment = '';
  let currentBytes = 0;
  let maxBytesForCurrentLine = 75;

  for (const ch of cleanLine) {
    const charBytes = utf8Encoder.encode(ch).length;
    if (currentBytes + charBytes > maxBytesForCurrentLine && currentSegment.length > 0) {
      foldedSegments.push(currentSegment);
      // Continuation lines are prefixed with 1 ASCII space (' '), leaving 74 UTF-8 octets
      currentSegment = ` ${ch}`;
      currentBytes = 1 + charBytes;
      maxBytesForCurrentLine = 75;
    } else {
      currentSegment += ch;
      currentBytes += charBytes;
    }
  }

  if (currentSegment.length > 0) {
    foldedSegments.push(currentSegment);
  }

  return foldedSegments.join('\r\n');
}

/**
 * Builds a strict RFC 5545 `.ics` calendar file string (`\r\n` CRLF line endings)
 * for one item or an array of items.
 *
 * @param {Partial<Record<string, any>> | Array<Partial<Record<string, any>>>} itemsInput
 * @param {Date} [now]
 * @returns {string}
 */
export function buildICSFileContent(itemsInput, now = new Date()) {
  const list = Array.isArray(itemsInput) ? itemsInput : [itemsInput];
  const dtStamp = formatCompactUTC(now);

  const rawLines = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Ross//Page Tasks & Deadline Helper v3.0//EN',
    'CALSCALE:GREGORIAN',
    'METHOD:PUBLISH'
  ];

  for (const item of list) {
    if (!item) {
      continue;
    }
    const uidBase = String(item.id || crypto.randomUUID()).replace(/[^a-zA-Z0-9_-]/g, '');
    const win = resolveCalendarWindow(item, now);
    const summary = escapeICSText(item.title || 'Reminder');
    const description = escapeICSText(buildCalendarDescriptionText(item));

    rawLines.push('BEGIN:VEVENT');
    rawLines.push(`UID:${uidBase}@ross-extension.local`);
    rawLines.push(`DTSTAMP:${dtStamp}`);

    if (win.isAllDay) {
      rawLines.push(`DTSTART;VALUE=DATE:${win.startDateCompact}`);
      rawLines.push(`DTEND;VALUE=DATE:${win.endDateCompact}`);
    } else {
      rawLines.push(`DTSTART:${win.startUTCCompact}`);
      rawLines.push(`DTEND:${win.endUTCCompact}`);
    }

    rawLines.push(`SUMMARY:${summary}`);
    if (description) {
      rawLines.push(`DESCRIPTION:${description}`);
    }
    const safeSourceUrl = normalizeSafeHttpUrl(item.source_url);
    if (safeSourceUrl) {
      rawLines.push(`URL:${safeSourceUrl}`);
    }
    rawLines.push('END:VEVENT');
  }

  rawLines.push('END:VCALENDAR');

  return `${rawLines.map((line) => foldICSLine(line)).join('\r\n')}\r\n`;
}

/* ==========================================================================
   DIRECT GOOGLE CALENDAR API v3 SYNC (Executed Inside `background.js`)
   ========================================================================== */

/**
 * Obtains a valid non-interactive Google OAuth access token for background sync.
 *
 * @returns {Promise<{ token: string, mode: 'chrome_identity' | 'web_auth_flow' }>}
 */
async function getNonInteractiveGoogleToken() {
  const auth = await getStoredGoogleAuth();
  if (!auth) {
    throw createSyncError('Connect Google Calendar in Preferences first.', { retryable: false });
  }

  if (auth.mode === 'chrome_identity' && getManifestGoogleClientId()) {
    try {
      const token = await callChromeGetAuthToken({ interactive: false });
      return { token, mode: 'chrome_identity' };
    } catch {
      throw createSyncError('Google Calendar authorization expired — reconnect in Preferences.', {
        status: 401,
        retryable: false
      });
    }
  }

  if (auth.mode === 'web_auth_flow' && auth.access_token) {
    if (typeof auth.expires_at === 'number' && Date.now() >= auth.expires_at) {
      throw createSyncError('Google Calendar session expired — reconnect in Preferences.', {
        status: 401,
        retryable: false
      });
    }
    return { token: auth.access_token, mode: 'web_auth_flow' };
  }

  throw createSyncError('Google Calendar is not connected — connect in Preferences.', {
    retryable: false
  });
}

/**
 * Builds the JSON body for `POST /calendar/v3/calendars/primary/events`.
 *
 * @param {Record<string, any>} item
 * @param {Date} [fallbackNow]
 * @returns {Record<string, any>}
 */
export function buildGoogleCalendarEventPayload(item, fallbackNow = new Date()) {
  const win = resolveCalendarWindow(item, fallbackNow);
  const description = buildCalendarDescriptionText(item);

  /** @type {Record<string, any>} */
  const payload = {
    summary: String(item.title || 'Reminder').trim().slice(0, 120)
  };

  if (description) {
    payload.description = description;
  }

  if (win.isAllDay) {
    payload.start = { date: win.startDateISO };
    payload.end = { date: win.endDateISO };
  } else {
    payload.start = { dateTime: win.startLocalRFC3339, timeZone: win.timeZone };
    payload.end = { dateTime: win.endLocalRFC3339, timeZone: win.timeZone };
  }

  return payload;
}

/**
 * Pushes a single item to Google Calendar REST API v3, handling silent `401`
 * token cache invalidation and single retry.
 *
 * @param {Record<string, any>} item
 * @returns {Promise<{ calendarEventId: string, htmlLink: string | null }>}
 */
export async function syncItemToGoogleCalendar(item) {
  const hasPerm = await hasGoogleHostPermission();
  if (!hasPerm) {
    throw createSyncError('Grant Google Calendar host access in Preferences.', {
      retryable: false
    });
  }

  let { token, mode } = await getNonInteractiveGoogleToken();
  const eventBody = JSON.stringify(buildGoogleCalendarEventPayload(item));

  const postEvent = async (bearerToken) =>
    fetchWithTimeout(
      GOOGLE_EVENTS_ENDPOINT,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${bearerToken}`
        },
        body: eventBody
      },
      SYNC_FETCH_TIMEOUT_MS
    );

  let response;
  try {
    response = await postEvent(token);
  } catch (networkErr) {
    throw createSyncError(networkErr?.message || 'Network error reaching Google Calendar.', {
      retryable: true
    });
  }

  // Silent 401 refresh & retry once when managed by chrome.identity.getAuthToken
  if (response.status === 401 && mode === 'chrome_identity') {
    await removeCachedChromeAuthToken(token);
    try {
      token = await callChromeGetAuthToken({ interactive: false });
      response = await postEvent(token);
    } catch {
      throw createSyncError('Google Calendar token expired — reconnect in Preferences.', {
        status: 401,
        retryable: false
      });
    }
  }

  if (!response.ok) {
    if (response.status === 401 || response.status === 403) {
      if (mode === 'web_auth_flow' && chrome.storage?.local) {
        await chrome.storage.local.remove(GOOGLE_AUTH_STORAGE_KEY).catch(() => {});
      }
      throw createSyncError('Google Calendar authorization expired — reconnect in Preferences.', {
        status: response.status,
        retryable: false
      });
    }

    const isRetryable =
      response.status === 408 ||
      response.status === 429 ||
      (response.status >= 500 && response.status <= 599);
    const retryAfterMs = isRetryable
      ? parseRetryAfterMs(response.headers?.get?.('Retry-After'))
      : null;

    throw createSyncError(`Google Calendar returned HTTP ${response.status}.`, {
      status: response.status,
      retryable: isRetryable,
      retryAfterMs
    });
  }

  const data = await response.json();
  if (!data?.id) {
    throw createSyncError('Google Calendar response did not include an event ID.', {
      retryable: false
    });
  }

  return {
    calendarEventId: String(data.id),
    htmlLink: typeof data.htmlLink === 'string' ? data.htmlLink : null
  };
}
