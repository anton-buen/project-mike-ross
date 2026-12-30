/**
 * Project Mike Ross — Offline-Resilient Sync Queue & Backoff Engine (Section 4.1 & 8.2)
 *
 * Safeguard #2 Guarantees:
 * - Imported and executed exclusively inside `background.js` so a single-context
 *   `isProcessingQueue` mutex serializes all external `POST` calls and queue flushes.
 * - Re-reads each item from `MikeRossDB` immediately before dispatching a `POST` and
 *   skips if `synced_to_calendar` / `synced_to_todoist` is already `true`.
 * - Exponential backoff (`5s` -> `30s` -> `5m` -> `30m`, max 4 retries -> `failed`).
 * - Clamps `chrome.alarms.create` to `delayInMinutes: Math.max(0.5, delayMs / 60000)`
 *   (respecting Chrome's 30-second alarm floor) while pairing a fast in-memory
 *   `setTimeout` for the initial `5s` retry while the service worker is awake.
 * - Strictly never auto-retries `4xx` auth/validation errors.
 */

import { getAllSyncQueueEntries, getItem, openTransaction, STORES, updateItem } from './db.js';
import { syncItemToGoogleCalendar } from './google_calendar.js';
import { syncItemToTodoist } from './todoist.js';

export const SYNC_RETRY_ALARM = 'mike-ross-sync-retry';
export const DAILY_MAINTENANCE_ALARM = 'mike-ross-daily-maintenance';

/** Backoff schedule in milliseconds: 5s, 30s, 5m, 30m (Section 8.2). */
export const SYNC_BACKOFF_MS = Object.freeze([5000, 30000, 300000, 1800000]);
export const MAX_SYNC_RETRIES = 4;

/** Single-context mutex lock & coalesced rerun flag (Safeguard #2). */
let isProcessingQueue = false;
let rerunRequested = false;

/** Fast in-memory timer for sub-30s retries while the service worker stays awake. */
let fastRetryTimer = null;

/**
 * Determines whether a sync failure is transient/retryable (network offline, `408`,
 * `429`, `5xx`) vs permanent/non-retryable (`4xx` auth/validation).
 *
 * @param {any} err
 * @returns {boolean}
 */
export function isRetryableSyncError(err) {
  if (!err) {
    return false;
  }
  if (typeof err.status === 'number') {
    if (err.status === 408 || err.status === 429 || (err.status >= 500 && err.status <= 599)) {
      return true;
    }
    if (err.status >= 400 && err.status < 500) {
      return false;
    }
  }
  if (typeof err.retryable === 'boolean') {
    return err.retryable;
  }
  if (err.name === 'TypeError') {
    return true;
  }
  return false;
}

/**
 * Returns the backoff delay in milliseconds for a 0-based `retryCount` (`0..3`),
 * or `null` once `retryCount >= MAX_SYNC_RETRIES`.
 *
 * @param {number} retryCount
 * @returns {number | null}
 */
export function getNextBackoffDelayMs(retryCount) {
  if (typeof retryCount !== 'number' || retryCount < 0 || retryCount >= MAX_SYNC_RETRIES) {
    return null;
  }
  return SYNC_BACKOFF_MS[retryCount];
}

/**
 * Computes the effective retry delay in milliseconds, honoring any server-supplied
 * HTTP `429` / `503` `Retry-After` floor while still capping at 1 hour.
 *
 * @param {number} retryCount
 * @param {number | null | undefined} [retryAfterMs]
 * @returns {number | null}
 */
export function resolveRetryDelayMs(retryCount, retryAfterMs = null) {
  const baseDelayMs = getNextBackoffDelayMs(retryCount);
  if (baseDelayMs === null) {
    return null;
  }
  if (typeof retryAfterMs === 'number' && Number.isFinite(retryAfterMs) && retryAfterMs > 0) {
    return Math.min(3600000, Math.max(baseDelayMs, Math.ceil(retryAfterMs)));
  }
  return baseDelayMs;
}

/**
 * Computes the clamped `delayInMinutes` passed to `chrome.alarms.create` (Safeguard #2: >= 0.5).
 *
 * @param {number} delayMs
 * @returns {number}
 */
export function computeClampedAlarmDelayMinutes(delayMs) {
  const safeMs = typeof delayMs === 'number' && Number.isFinite(delayMs) ? Math.max(0, delayMs) : 0;
  return Math.max(0.5, safeMs / 60000);
}

/**
 * Writes or updates a single `sync_queue` entry in `MikeRossDB`.
 *
 * @param {Record<string, any>} entry
 * @returns {Promise<Record<string, any>>}
 */
async function putSyncQueueEntry(entry) {
  const tx = await openTransaction(STORES.SYNC_QUEUE, 'readwrite');
  return new Promise((resolve, reject) => {
    tx.objectStore(STORES.SYNC_QUEUE).put(entry);

    tx.oncomplete = () => resolve(entry);
    tx.onerror = () => reject(tx.error || new Error('Failed to write sync_queue entry.'));
  });
}

/**
 * Deletes a single `sync_queue` entry by `id`.
 *
 * @param {string} id
 * @returns {Promise<void>}
 */
async function deleteSyncQueueEntry(id) {
  const tx = await openTransaction(STORES.SYNC_QUEUE, 'readwrite');
  return new Promise((resolve, reject) => {
    tx.objectStore(STORES.SYNC_QUEUE).delete(id);

    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error || new Error('Failed to delete sync_queue entry.'));
  });
}

/**
 * Upserts a queue job for `(itemId, service)` (deduplicating any prior entry for
 * the same item & service) and resets it to `status: 'pending'`, `retry_count: 0`.
 *
 * @param {string} itemId
 * @param {'google' | 'todoist'} service
 * @returns {Promise<Record<string, any>>}
 */
export async function upsertPendingSyncJob(itemId, service) {
  if (!itemId || (service !== 'google' && service !== 'todoist')) {
    throw new Error('Valid itemId and service ("google" | "todoist") are required.');
  }

  const allEntries = await getAllSyncQueueEntries();
  const existing = allEntries.find(
    (entry) => entry.item_id === itemId && entry.service === service
  );

  const job = {
    id: existing?.id || crypto.randomUUID(),
    item_id: itemId,
    service,
    status: 'pending',
    retry_count: 0,
    last_error: null,
    next_retry_at: Date.now()
  };

  return putSyncQueueEntry(job);
}

/**
 * Cancels any active fast in-memory retry timer and clears `SYNC_RETRY_ALARM`.
 *
 * @returns {Promise<void>}
 */
export async function clearAllSyncRetryTimers() {
  if (fastRetryTimer) {
    clearTimeout(fastRetryTimer);
    fastRetryTimer = null;
  }
  if (typeof chrome !== 'undefined' && chrome.alarms?.clear) {
    await chrome.alarms.clear(SYNC_RETRY_ALARM).catch(() => {});
  }
}

/**
 * Safeguard #2: Schedules the next wakeup across all `pending` jobs in `sync_queue`:
 * - Clamps `chrome.alarms.create` to `delayInMinutes >= 0.5` (30s Chrome alarm floor).
 * - Uses a fast in-memory `setTimeout` when `delayMs < 30_000` (e.g. `5s` first retry)
 *   while the service worker remains awake.
 *
 * @param {() => void} onWakeCallback
 * @returns {Promise<void>}
 */
async function scheduleNextSyncWakeup(onWakeCallback) {
  if (fastRetryTimer) {
    clearTimeout(fastRetryTimer);
    fastRetryTimer = null;
  }

  const allEntries = await getAllSyncQueueEntries();
  const pending = allEntries.filter((entry) => entry.status === 'pending');

  if (pending.length === 0) {
    if (typeof chrome !== 'undefined' && chrome.alarms?.clear) {
      await chrome.alarms.clear(SYNC_RETRY_ALARM).catch(() => {});
    }
    return;
  }

  const now = Date.now();
  let earliestAt = Infinity;
  for (const job of pending) {
    const targetAt = typeof job.next_retry_at === 'number' ? job.next_retry_at : now;
    if (targetAt < earliestAt) {
      earliestAt = targetAt;
    }
  }

  const delayMs = Math.max(0, earliestAt - now);

  if (typeof chrome !== 'undefined' && chrome.alarms?.create) {
    chrome.alarms.create(SYNC_RETRY_ALARM, {
      delayInMinutes: computeClampedAlarmDelayMinutes(delayMs)
    });
  }

  if (delayMs < 30000 && typeof onWakeCallback === 'function') {
    fastRetryTimer = setTimeout(() => {
      fastRetryTimer = null;
      onWakeCallback();
    }, Math.max(250, delayMs));
  }
}

/**
 * Executes a single queued sync job, re-checking `MikeRossDB` right before `POST`
 * to guarantee idempotency across retries and rapid clicks.
 *
 * @param {Record<string, any>} job
 * @returns {Promise<void>}
 */
async function executeSingleSyncJob(job) {
  const freshItem = await getItem(job.item_id);
  if (!freshItem) {
    await deleteSyncQueueEntry(job.id);
    return;
  }

  // Safeguard #2: Skip network POST if already marked synced in MikeRossDB
  if (job.service === 'google' && freshItem.synced_to_calendar) {
    await putSyncQueueEntry({
      ...job,
      status: 'synced',
      last_error: null,
      next_retry_at: null
    });
    return;
  }

  if (job.service === 'todoist' && freshItem.synced_to_todoist) {
    await putSyncQueueEntry({
      ...job,
      status: 'synced',
      last_error: null,
      next_retry_at: null
    });
    return;
  }

  try {
    if (job.service === 'google') {
      const { calendarEventId } = await syncItemToGoogleCalendar(freshItem);
      await updateItem(freshItem.id, {
        synced_to_calendar: true,
        calendar_event_id: calendarEventId
      });
    } else {
      const { todoistTaskId } = await syncItemToTodoist(freshItem, {
        requestId: job.id
      });
      await updateItem(freshItem.id, {
        synced_to_todoist: true,
        todoist_task_id: todoistTaskId
      });
    }

    await putSyncQueueEntry({
      ...job,
      status: 'synced',
      last_error: null,
      next_retry_at: null
    });
  } catch (err) {
    const message = err?.message || 'Sync failed.';
    const retryable = isRetryableSyncError(err);
    const delayMs = retryable
      ? resolveRetryDelayMs(job.retry_count, err?.retryAfterMs)
      : null;

    if (retryable && delayMs !== null) {
      await putSyncQueueEntry({
        ...job,
        status: 'pending',
        retry_count: job.retry_count + 1,
        last_error: message,
        next_retry_at: Date.now() + delayMs
      });
    } else {
      await putSyncQueueEntry({
        ...job,
        status: 'failed',
        last_error: message,
        next_retry_at: null
      });
    }
  }
}

/**
 * Safeguard #2: Flushes all due `pending` jobs in `MikeRossDB.sync_queue` under a
 * single-context mutex lock (`isProcessingQueue`).
 *
 * @param {{
 *   forceImmediate?: boolean,
 *   onStateChanged?: () => void
 * }} [options]
 * @returns {Promise<void>}
 */
export async function flushSyncQueue(options = {}) {
  if (isProcessingQueue) {
    rerunRequested = true;
    return;
  }

  isProcessingQueue = true;
  let didMutate = false;

  try {
    do {
      rerunRequested = false;
      const now = Date.now();
      const allEntries = await getAllSyncQueueEntries();
      const dueJobs = allEntries.filter(
        (entry) =>
          entry.status === 'pending' &&
          (options.forceImmediate ||
            typeof entry.next_retry_at !== 'number' ||
            entry.next_retry_at <= now + 250)
      );

      for (const job of dueJobs) {
        await executeSingleSyncJob(job);
        didMutate = true;
      }
    } while (rerunRequested);
  } finally {
    isProcessingQueue = false;
    await scheduleNextSyncWakeup(() => {
      flushSyncQueue({ onStateChanged: options.onStateChanged }).catch(() => {});
    });
    if (didMutate && typeof options.onStateChanged === 'function') {
      options.onStateChanged();
    }
  }
}

/**
 * Enqueues `(itemId, service)` and immediately runs `flushSyncQueue`, returning
 * the resulting job state and updated item record for instant UI feedback.
 *
 * @param {string} itemId
 * @param {'google' | 'todoist'} service
 * @param {{ onStateChanged?: () => void }} [options]
 * @returns {Promise<{
 *   job: Record<string, any> | null,
 *   item: Record<string, any> | null
 * }>}
 */
export async function enqueueAndSyncItem(itemId, service, options = {}) {
  const createdJob = await upsertPendingSyncJob(itemId, service);
  await flushSyncQueue({ onStateChanged: options.onStateChanged });

  const [allJobs, updatedItem] = await Promise.all([
    getAllSyncQueueEntries(),
    getItem(itemId)
  ]);
  const finalJob = allJobs.find((j) => j.id === createdJob.id) || null;
  return { job: finalJob, item: updatedItem };
}
