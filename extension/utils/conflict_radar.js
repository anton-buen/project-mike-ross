/**
 * Project Mike Ross — Conflict Radar & Schedule Analyzer (Section 6.2)
 *
 * Detects:
 * 1. Hard Schedule Conflicts (`hasScheduleConflict`): overlapping timed intervals on the
 *    same `due_date` when at least one item has `item_type === 'event'`.
 * 2. Shared Deadline Hints (`hasSharedDeadline`): two non-event `task` items sharing an
 *    overlapping due time (e.g., two assignments due at 5:00 PM) — surfaced gently in
 *    Clip / Scan Page without alarming crimson conflict flags in Briefing.
 * 3. Duplicate Commitments (`hasDuplicate`): open items with matching normalized title
 *    and `due_date` within 7 calendar days (or both undated).
 * 4. Busy-Day Density (`densityNote`): `>= 3` other open items on the same `due_date`.
 *
 * All calendar dates and clock comparisons strictly use browser local wall-clock time.
 */

import { getOpenItemsByDueDate } from './db.js';
import { formatLocalDate } from './deterministic_parser.js';

const DEFAULT_EVENT_DURATION_MINUTES = 60;
const DEFAULT_TASK_WINDOW_MINUTES = 30;

/**
 * Returns local wall-clock date (`YYYY-MM-DD`) and minutes since midnight (`0..1439`).
 * Never uses UTC `toISOString()`.
 *
 * @param {Date} [now]
 * @returns {{ todayDate: string, currentMinutes: number }}
 */
export function getLocalWallClock(now = new Date()) {
  const todayDate = formatLocalDate(now);
  const currentMinutes = now.getHours() * 60 + now.getMinutes();
  return { todayDate, currentMinutes };
}

/**
 * Converts a 24-hour `"HH:MM"` string into minutes since local midnight, or `null`.
 *
 * @param {string | null | undefined} dueTime
 * @returns {number | null}
 */
export function parseTimeToMinutes(dueTime) {
  if (typeof dueTime !== 'string' || !/^([01]\d|2[0-3]):([0-5]\d)$/.test(dueTime.trim())) {
    return null;
  }
  const [h, m] = dueTime.trim().split(':').map(Number);
  return h * 60 + m;
}

/**
 * Formats a 24-hour `"HH:MM"` string into natural 12-hour clock text (`"5:00 PM"`).
 *
 * @param {string | null | undefined} time24
 * @returns {string | null}
 */
export function formatClock12h(time24) {
  const totalMinutes = parseTimeToMinutes(time24);
  if (totalMinutes === null) {
    return null;
  }
  const hours24 = Math.floor(totalMinutes / 60);
  const mins = String(totalMinutes % 60).padStart(2, '0');
  const meridiem = hours24 >= 12 ? 'PM' : 'AM';
  const hours12 = hours24 % 12 || 12;
  return `${hours12}:${mins} ${meridiem}`;
}

/**
 * Parses a `"YYYY-MM-DD"` date string into a local midnight Date object.
 *
 * @param {string | null | undefined} isoDate
 * @returns {Date | null}
 */
function parseLocalMidnight(isoDate) {
  if (typeof isoDate !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(isoDate.trim())) {
    return null;
  }
  const [y, m, d] = isoDate.trim().split('-').map(Number);
  return new Date(y, m - 1, d);
}

/**
 * Determines whether an open item is overdue relative to local wall-clock time.
 *
 * @param {Record<string, any>} item
 * @param {Date} [now]
 * @returns {boolean}
 */
export function isItemOverdueLocal(item, now = new Date()) {
  if (!item || item.status === 'done' || !item.due_date) {
    return false;
  }
  const { todayDate, currentMinutes } = getLocalWallClock(now);
  if (item.due_date < todayDate) {
    return true;
  }
  if (item.due_date > todayDate) {
    return false;
  }
  // Same local date: overdue only if an explicit due_time has already passed
  const itemMinutes = parseTimeToMinutes(item.due_time);
  return itemMinutes !== null && itemMinutes < currentMinutes;
}

/**
 * Normalizes a title for duplicate comparison.
 *
 * @param {string | null | undefined} title
 * @returns {string}
 */
function normalizeTitleKey(title) {
  return String(title || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

/**
 * Computes effective interval duration in minutes for overlap checking:
 * - Explicit `duration_minutes > 0` if set
 * - `60` minutes default for `'event'`
 * - `30` minutes default window for timed `'task'` / `'unknown'`
 *
 * @param {Record<string, any>} item
 * @returns {number}
 */
function getEffectiveDurationMinutes(item) {
  if (typeof item?.duration_minutes === 'number' && Number.isFinite(item.duration_minutes) && item.duration_minutes > 0) {
    return Math.round(item.duration_minutes);
  }
  return item?.item_type === 'event'
    ? DEFAULT_EVENT_DURATION_MINUTES
    : DEFAULT_TASK_WINDOW_MINUTES;
}

/**
 * Checks whether two item references represent the exact same persisted or draft item
 * so an item never conflicts with itself during editing or Briefing analysis.
 *
 * @param {Record<string, any>} a
 * @param {Record<string, any>} b
 * @returns {boolean}
 */
function isSameIdentity(a, b) {
  if (!a || !b) {
    return false;
  }
  if (a.id && b.id && a.id === b.id) {
    return true;
  }
  if (a.draft_id && b.draft_id && a.draft_id === b.draft_id) {
    return true;
  }
  return false;
}

/**
 * Evaluates a candidate item against an array of open items (and optional sibling drafts).
 * Never flags date-only (`due_time: null`) items as time overlaps.
 *
 * @param {Partial<Record<string, any>>} candidate
 * @param {Array<Record<string, any>>} openItems
 * @returns {{
 *   hasScheduleConflict: boolean,
 *   conflictWarning: string | null,
 *   conflictingItem: Record<string, any> | null,
 *   hasSharedDeadline: boolean,
 *   sharedDeadlineNote: string | null,
 *   hasDuplicate: boolean,
 *   duplicateWarning: string | null,
 *   densityNote: string | null
 * }}
 */
export function evaluateCandidateConflicts(candidate, openItems = []) {
  const emptyResult = {
    hasScheduleConflict: false,
    conflictWarning: null,
    conflictingItem: null,
    hasSharedDeadline: false,
    sharedDeadlineNote: null,
    hasDuplicate: false,
    duplicateWarning: null,
    densityNote: null
  };

  if (!candidate || !Array.isArray(openItems) || openItems.length === 0) {
    return emptyResult;
  }

  const candidateTitleKey = normalizeTitleKey(candidate.title);
  const candidateDate =
    typeof candidate.due_date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(candidate.due_date.trim())
      ? candidate.due_date.trim()
      : null;
  const candidateStart = parseTimeToMinutes(candidate.due_time);
  const candidateEnd =
    candidateStart !== null
      ? candidateStart + getEffectiveDurationMinutes(candidate)
      : null;
  const candidateMidnight = parseLocalMidnight(candidateDate);

  let conflictingItem = null;
  let sharedDeadlineItem = null;
  let duplicateItem = null;
  let sameDayCount = 0;

  for (const existing of openItems) {
    if (!existing || existing.status !== 'open' || isSameIdentity(candidate, existing)) {
      continue;
    }

    // 1. Duplicate check (matching normalized title + both undated OR due_date within 7 days)
    if (!duplicateItem && candidateTitleKey.length >= 3) {
      const existingTitleKey = normalizeTitleKey(existing.title);
      if (existingTitleKey === candidateTitleKey) {
        if (!candidateDate && !existing.due_date) {
          duplicateItem = existing;
        } else if (candidateMidnight && existing.due_date) {
          const existingMidnight = parseLocalMidnight(existing.due_date);
          if (existingMidnight && Math.abs(Math.round((candidateMidnight - existingMidnight) / 86400000)) <= 7) {
            duplicateItem = existing;
          }
        }
      }
    }

    // 2. Same-date checks (only when candidate has a due_date)
    if (!candidateDate || existing.due_date !== candidateDate) {
      continue;
    }

    sameDayCount += 1;

    // 3. Timed interval overlap check (strictly requires due_time on BOTH items)
    if (candidateStart === null || candidateEnd === null) {
      continue;
    }
    const existingStart = parseTimeToMinutes(existing.due_time);
    if (existingStart === null) {
      continue;
    }
    const existingEnd = existingStart + getEffectiveDurationMinutes(existing);

    // Interval overlap: startA < endB && startB < endA
    if (candidateStart < existingEnd && existingStart < candidateEnd) {
      const involvesEvent =
        candidate.item_type === 'event' || existing.item_type === 'event';

      if (involvesEvent) {
        if (!conflictingItem) {
          conflictingItem = existing;
        }
      } else if (!sharedDeadlineItem) {
        sharedDeadlineItem = existing;
      }
    }
  }

  const conflictTimeLabel = conflictingItem ? formatClock12h(conflictingItem.due_time) : null;
  const conflictWarning = conflictingItem
    ? `Overlaps with "${conflictingItem.title}"${conflictTimeLabel ? ` (${conflictTimeLabel})` : ''}`
    : null;

  const sharedTimeLabel = sharedDeadlineItem ? formatClock12h(sharedDeadlineItem.due_time) : null;
  const sharedDeadlineNote =
    !conflictingItem && sharedDeadlineItem
      ? `Same deadline time as "${sharedDeadlineItem.title}"${sharedTimeLabel ? ` (${sharedTimeLabel})` : ''}`
      : null;

  const duplicateWarning = duplicateItem
    ? `Already open: "${duplicateItem.title}"`
    : null;

  const densityNote =
    candidateDate && !conflictingItem && sameDayCount >= 3
      ? `Busy day · ${sameDayCount} other open items`
      : null;

  return {
    hasScheduleConflict: Boolean(conflictingItem),
    conflictWarning,
    conflictingItem,
    hasSharedDeadline: Boolean(!conflictingItem && sharedDeadlineItem),
    sharedDeadlineNote,
    hasDuplicate: Boolean(duplicateItem),
    duplicateWarning,
    densityNote
  };
}

/**
 * Evaluates schedule conflicts across a full set of open items in one pass,
 * returning a `Map<itemId, conflictEvaluation>` for Briefing section partitioning.
 *
 * @param {Array<Record<string, any>>} openItems
 * @returns {Map<string, ReturnType<typeof evaluateCandidateConflicts>>}
 */
export function analyzeOpenSetConflicts(openItems = []) {
  const map = new Map();
  for (const item of openItems) {
    if (!item?.id || item.status !== 'open') {
      continue;
    }
    map.set(item.id, evaluateCandidateConflicts(item, openItems));
  }
  return map;
}

/**
 * Async IndexedDB convenience wrapper querying `MikeRossDB`'s `by_due_date` index directly.
 *
 * @param {Partial<Record<string, any>>} candidate
 * @returns {Promise<ReturnType<typeof evaluateCandidateConflicts>>}
 */
export async function checkConflictsInDB(candidate) {
  if (!candidate?.due_date) {
    return evaluateCandidateConflicts(candidate, []);
  }
  const sameDayOpenItems = await getOpenItemsByDueDate(candidate.due_date);
  return evaluateCandidateConflicts(candidate, sameDayOpenItems);
}
