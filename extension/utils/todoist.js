/**
 * Project Mike Ross — Todoist Unified API v1 & PKCE Sync Client (Section 8.2)
 *
 * Safeguards Implemented:
 * - Targets unified Todoist API v1 (`POST https://api.todoist.com/api/v1/tasks`)
 *   with `X-Request-Id` idempotency so retries never duplicate tasks.
 * - Safeguard #1: Stores transient PKCE `{ code_verifier, state, created_at }` in
 *   `chrome.storage.session` before `chrome.identity.launchWebAuthFlow` (and deletes
 *   it in `finally`) so MV3 service worker restarts during slow 2FA never lose state.
 * - Supports both zero-secret OAuth 2.0 PKCE (`S256`) AND a masked Personal API Token
 *   for instant setup/testing.
 * - Safeguard #3: Never sends `due_date` and `due_datetime` together in the same payload.
 */

import { DEFAULT_SETTINGS } from './db.js';
import {
  fetchWithTimeout,
  formatDateAsLocalRFC3339,
  parseRetryAfterMs,
  SYNC_FETCH_TIMEOUT_MS
} from './google_calendar.js';

export const TODOIST_API_ORIGIN = 'https://api.todoist.com/*';
export const TODOIST_WEB_ORIGIN = 'https://todoist.com/*';
export const TODOIST_OAUTH_ORIGINS = Object.freeze([
  TODOIST_API_ORIGIN,
  TODOIST_WEB_ORIGIN
]);

export const TODOIST_TASKS_ENDPOINT = 'https://api.todoist.com/api/v1/tasks';
export const TODOIST_AUTHORIZE_URL = 'https://todoist.com/oauth/authorize';
export const TODOIST_TOKEN_URL = 'https://todoist.com/oauth/access_token';

export const TODOIST_AUTH_STORAGE_KEY = 'todoist_auth';
export const TODOIST_PKCE_SESSION_KEY = 'todoist_pkce_session';

/**
 * Creates a typed sync error carrying `.status`, `.retryAfterMs`, and `.retryable` classification.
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
 * Encodes a `Uint8Array` as RFC 7636 base64url without padding.
 *
 * @param {Uint8Array} bytes
 * @returns {string}
 */
function base64UrlEncode(bytes) {
  let binary = '';
  for (const b of bytes) {
    binary += String.fromCharCode(b);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

/**
 * Generates an RFC 7636 S256 PKCE `{ codeVerifier, codeChallenge, state }` tuple
 * using Web Crypto (`crypto.getRandomValues` + `crypto.subtle.digest('SHA-256')`).
 *
 * @returns {Promise<{ codeVerifier: string, codeChallenge: string, state: string }>}
 */
export async function generatePKCEChallenge() {
  const verifierBytes = new Uint8Array(48);
  crypto.getRandomValues(verifierBytes);
  const codeVerifier = base64UrlEncode(verifierBytes);

  const stateBytes = new Uint8Array(24);
  crypto.getRandomValues(stateBytes);
  const state = base64UrlEncode(stateBytes);

  const digestBuffer = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(codeVerifier)
  );
  const codeChallenge = base64UrlEncode(new Uint8Array(digestBuffer));

  return { codeVerifier, codeChallenge, state };
}

/**
 * Returns the Chromium OAuth redirect URI for Todoist OAuth PKCE.
 *
 * @returns {string}
 */
export function getTodoistRedirectUrl() {
  try {
    if (typeof chrome !== 'undefined' && chrome.identity?.getRedirectURL) {
      return chrome.identity.getRedirectURL('todoist');
    }
  } catch {
    // Ignore outside extension runtime
  }
  return '';
}

/**
 * Checks whether Chrome has granted runtime host permissions for the requested Todoist origins.
 *
 * @param {readonly string[]} [origins]
 * @returns {Promise<boolean>}
 */
export async function hasTodoistHostPermissions(origins = [TODOIST_API_ORIGIN]) {
  if (typeof chrome === 'undefined' || !chrome.permissions?.contains) {
    return false;
  }
  try {
    return await chrome.permissions.contains({ origins: [...origins] });
  } catch {
    return false;
  }
}

/**
 * Reads stored `todoist_auth` state from `chrome.storage.local`.
 *
 * @returns {Promise<Record<string, any> | null>}
 */
export async function getStoredTodoistAuth() {
  if (typeof chrome === 'undefined' || !chrome.storage?.local) {
    return null;
  }
  try {
    const stored = await chrome.storage.local.get(TODOIST_AUTH_STORAGE_KEY);
    return stored?.[TODOIST_AUTH_STORAGE_KEY] || null;
  } catch {
    return null;
  }
}

/**
 * Returns Todoist connection status for Preferences UI.
 *
 * @param {Partial<typeof DEFAULT_SETTINGS>} [rawSettings]
 * @returns {Promise<{
 *   connected: boolean,
 *   mode: 'oauth' | 'token' | null,
 *   hasApiPermission: boolean,
 *   hasOAuthPermissions: boolean,
 *   hasClientId: boolean,
 *   redirectUrl: string
 * }>}
 */
export async function getTodoistAuthStatus(rawSettings = {}) {
  const settings = { ...DEFAULT_SETTINGS, ...rawSettings };
  const hasClientId = Boolean(String(settings.todoist_client_id || '').trim());
  const [auth, hasApiPermission, hasOAuthPermissions] = await Promise.all([
    getStoredTodoistAuth(),
    hasTodoistHostPermissions([TODOIST_API_ORIGIN]),
    hasTodoistHostPermissions(TODOIST_OAUTH_ORIGINS)
  ]);

  const hasToken = Boolean(typeof auth?.access_token === 'string' && auth.access_token.trim());
  return {
    connected: Boolean(hasToken && hasApiPermission),
    mode: hasToken ? auth.mode || 'token' : null,
    hasApiPermission,
    hasOAuthPermissions,
    hasClientId,
    redirectUrl: getTodoistRedirectUrl()
  };
}

/**
 * Wraps `chrome.identity.launchWebAuthFlow` in a Promise.
 *
 * @param {{ url: string, interactive: boolean }} details
 * @returns {Promise<string>}
 */
function launchWebAuthFlowPromise(details) {
  return new Promise((resolve, reject) => {
    try {
      chrome.identity.launchWebAuthFlow(details, (redirectUrl) => {
        if (chrome.runtime.lastError) {
          reject(new Error(chrome.runtime.lastError.message));
          return;
        }
        if (!redirectUrl) {
          reject(new Error('Todoist authorization was cancelled.'));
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
 * Safeguard #1: Executes OAuth 2.0 Authorization Code + PKCE (`S256`) flow for Todoist
 * inside `background.js`, storing `{ code_verifier, state, created_at }` in
 * `chrome.storage.session` before launching the auth window and cleaning up in `finally`.
 *
 * @param {Partial<typeof DEFAULT_SETTINGS>} [rawSettings]
 * @returns {Promise<{ ok: true, mode: 'oauth' }>}
 */
export async function connectTodoistOAuthInteractive(rawSettings = {}) {
  const settings = { ...DEFAULT_SETTINGS, ...rawSettings };
  const clientId = String(settings.todoist_client_id || '').trim();
  if (!clientId) {
    throw createSyncError(
      'Enter a Todoist OAuth Client ID first (or paste a Personal API Token).',
      { retryable: false }
    );
  }

  const hasPerms = await hasTodoistHostPermissions(TODOIST_OAUTH_ORIGINS);
  if (!hasPerms) {
    throw createSyncError(
      'Grant Todoist host permissions (api.todoist.com and todoist.com) first.',
      { retryable: false }
    );
  }

  const redirectUri = getTodoistRedirectUrl();
  const { codeVerifier, codeChallenge, state } = await generatePKCEChallenge();

  // Persist PKCE verifier in RAM-only session storage BEFORE opening auth window
  await chrome.storage.session.set({
    [TODOIST_PKCE_SESSION_KEY]: {
      code_verifier: codeVerifier,
      state,
      client_id: clientId,
      redirect_uri: redirectUri,
      created_at: Date.now()
    }
  });

  try {
    const authUrl = new URL(TODOIST_AUTHORIZE_URL);
    authUrl.searchParams.set('client_id', clientId);
    authUrl.searchParams.set('scope', 'data:read_write');
    authUrl.searchParams.set('state', state);
    authUrl.searchParams.set('redirect_uri', redirectUri);
    authUrl.searchParams.set('code_challenge', codeChallenge);
    authUrl.searchParams.set('code_challenge_method', 'S256');

    const callbackUrl = await launchWebAuthFlowPromise({
      url: authUrl.toString(),
      interactive: true
    });

    const sessionData = await chrome.storage.session.get(TODOIST_PKCE_SESSION_KEY);
    const pkceSession = sessionData?.[TODOIST_PKCE_SESSION_KEY];
    if (!pkceSession?.code_verifier || !pkceSession?.state) {
      throw createSyncError('Todoist PKCE session expired — please try connecting again.', {
        retryable: false
      });
    }

    const parsedCallback = new URL(callbackUrl);
    const errorParam = parsedCallback.searchParams.get('error');
    if (errorParam) {
      throw createSyncError(`Todoist authorization declined: ${errorParam}`, { retryable: false });
    }

    const returnedState = parsedCallback.searchParams.get('state');
    if (returnedState !== pkceSession.state) {
      throw createSyncError('Todoist OAuth state mismatch.', { retryable: false });
    }

    const code = parsedCallback.searchParams.get('code');
    if (!code) {
      throw createSyncError('Todoist callback did not include an authorization code.', {
        retryable: false
      });
    }

    const tokenParams = new URLSearchParams({
      client_id: pkceSession.client_id,
      code,
      code_verifier: pkceSession.code_verifier,
      redirect_uri: pkceSession.redirect_uri,
      grant_type: 'authorization_code'
    });

    const tokenResp = await fetchWithTimeout(
      TODOIST_TOKEN_URL,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Accept: 'application/json'
        },
        body: tokenParams.toString()
      },
      SYNC_FETCH_TIMEOUT_MS
    );

    if (!tokenResp.ok) {
      throw createSyncError(
        `Todoist token exchange returned HTTP ${tokenResp.status}. Verify PKCE Client ID or use a Personal API Token.`,
        { status: tokenResp.status, retryable: false }
      );
    }

    const tokenData = await tokenResp.json();
    if (!tokenData?.access_token) {
      throw createSyncError('Todoist token response omitted access_token.', { retryable: false });
    }

    await chrome.storage.local.set({
      [TODOIST_AUTH_STORAGE_KEY]: {
        mode: 'oauth',
        access_token: String(tokenData.access_token).trim(),
        token_type: tokenData.token_type || 'Bearer',
        refresh_token: tokenData.refresh_token || null,
        expires_at: null,
        connected_at: new Date().toISOString()
      }
    });

    return { ok: true, mode: 'oauth' };
  } finally {
    if (chrome.storage?.session) {
      await chrome.storage.session.remove(TODOIST_PKCE_SESSION_KEY).catch(() => {});
    }
  }
}

/**
 * Disconnects Todoist and clears stored tokens and any transient PKCE state.
 *
 * @returns {Promise<void>}
 */
export async function disconnectTodoist() {
  if (typeof chrome !== 'undefined') {
    if (chrome.storage?.local) {
      await chrome.storage.local.remove(TODOIST_AUTH_STORAGE_KEY).catch(() => {});
    }
    if (chrome.storage?.session) {
      await chrome.storage.session.remove(TODOIST_PKCE_SESSION_KEY).catch(() => {});
    }
  }
}

/* ==========================================================================
   TODOIST UNIFIED API v1 PAYLOAD MAPPING & SYNC (`POST /api/v1/tasks`)
   ========================================================================== */

/**
 * Maps Mike Ross priority (`low` | `medium` | `high`) onto Todoist's inverted `1..4` scale:
 * - `high` -> `4` (Urgent / P1 in Todoist UI)
 * - `medium` -> `2` (Medium / P3 in Todoist UI)
 * - `low` -> `1` (Normal / P4 in Todoist UI)
 *
 * @param {string | null | undefined} priority
 * @returns {1 | 2 | 4}
 */
export function mapPriorityToTodoist(priority) {
  if (priority === 'high') {
    return 4;
  }
  if (priority === 'low') {
    return 1;
  }
  return 2;
}

/**
 * Validates that a candidate URL uses strictly `http:` or `https:` protocol.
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
    return parsed.protocol === 'http:' || parsed.protocol === 'https:'
      ? parsed.toString()
      : null;
  } catch {
    return null;
  }
}

/**
 * Safeguard #3: Builds the JSON request body for `POST https://api.todoist.com/api/v1/tasks`,
 * strictly enforcing mutual exclusivity between `due_datetime` and `due_date`.
 *
 * @param {Partial<Record<string, any>>} item
 * @returns {Record<string, any>}
 */
export function buildTodoistTaskPayload(item = {}) {
  const descParts = [];
  if (typeof item.description === 'string' && item.description.trim()) {
    descParts.push(item.description.trim());
  }
  if (Array.isArray(item.subtasks) && item.subtasks.length > 0) {
    const steps = item.subtasks.map((s) => `- [ ] ${String(s).trim()}`).join('\n');
    descParts.push(steps);
  }
  const safeSourceLink =
    normalizeSafeHttpUrl(item.deep_link) || normalizeSafeHttpUrl(item.source_url);
  if (safeSourceLink) {
    descParts.push(`[View source page](${safeSourceLink})`);
  }

  /** @type {Record<string, any>} */
  const payload = {
    content: String(item.title || 'Reminder').trim().slice(0, 500),
    priority: mapPriorityToTodoist(item.priority)
  };

  if (descParts.length > 0) {
    payload.description = descParts.join('\n\n');
  }

  if (Array.isArray(item.tags) && item.tags.length > 0) {
    payload.labels = item.tags.map((t) => String(t).trim()).filter(Boolean);
  }

  const hasValidDate =
    typeof item.due_date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(item.due_date.trim());
  const hasValidTime =
    hasValidDate &&
    typeof item.due_time === 'string' &&
    /^([01]\d|2[0-3]):([0-5]\d)$/.test(item.due_time.trim());

  if (hasValidTime) {
    const [y, m, d] = item.due_date.trim().split('-').map(Number);
    const [hh, mm] = item.due_time.trim().split(':').map(Number);
    const localDateObj = new Date(y, m - 1, d, hh, mm, 0, 0);
    payload.due_datetime = formatDateAsLocalRFC3339(localDateObj);

    if (
      typeof item.duration_minutes === 'number' &&
      Number.isFinite(item.duration_minutes) &&
      item.duration_minutes > 0
    ) {
      payload.duration = Math.round(item.duration_minutes);
      payload.duration_unit = 'minute';
    }
  } else if (hasValidDate) {
    payload.due_date = item.due_date.trim();
  }

  return payload;
}

/**
 * Pushes a single item to Todoist Unified API v1 (`https://api.todoist.com/api/v1/tasks`).
 * Never calls retired `/rest/v2/` endpoints.
 *
 * @param {Record<string, any>} item
 * @param {{ requestId?: string }} [options]
 * @returns {Promise<{ todoistTaskId: string }>}
 */
export async function syncItemToTodoist(item, options = {}) {
  const hasPerm = await hasTodoistHostPermissions([TODOIST_API_ORIGIN]);
  if (!hasPerm) {
    throw createSyncError('Grant Todoist host access in Preferences.', { retryable: false });
  }

  const auth = await getStoredTodoistAuth();
  const token = typeof auth?.access_token === 'string' ? auth.access_token.trim() : '';
  if (!token) {
    throw createSyncError('Connect Todoist in Preferences first.', { retryable: false });
  }

  const body = JSON.stringify(buildTodoistTaskPayload(item));
  const idempotencyKey = String(options.requestId || item.id || crypto.randomUUID());

  let response;
  try {
    response = await fetchWithTimeout(
      TODOIST_TASKS_ENDPOINT,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
          'X-Request-Id': idempotencyKey
        },
        body
      },
      SYNC_FETCH_TIMEOUT_MS
    );
  } catch (networkErr) {
    throw createSyncError(networkErr?.message || 'Network error reaching Todoist.', {
      retryable: true
    });
  }

  if (!response.ok) {
    if (response.status === 401 || response.status === 403) {
      throw createSyncError('Todoist token rejected — update or reconnect in Preferences.', {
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

    throw createSyncError(`Todoist API v1 returned HTTP ${response.status}.`, {
      status: response.status,
      retryable: isRetryable,
      retryAfterMs
    });
  }

  const data = await response.json();
  if (!data?.id) {
    throw createSyncError('Todoist API v1 response did not include a task ID.', {
      retryable: false
    });
  }

  return {
    todoistTaskId: String(data.id)
  };
}
