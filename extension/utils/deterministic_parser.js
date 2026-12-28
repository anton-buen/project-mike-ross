/**
 * Project Mike Ross — Deterministic JS Fallback Parser (Section 5.2, Tier 3)
 *
 * Pure, zero-dependency, offline natural-language parser.
 * Extracts:
 * - Relative & explicit dates (`today`, `tomorrow`, `next Friday`, `in N days`, `MM/DD`, `Month DD`, `YYYY-MM-DD`)
 * - 24-hour local times (`5pm`, `9:30am`, `17:00`, `EOD` -> `17:00`, `noon` -> `12:00`)
 * - Priority keywords (`urgent` / `asap` / `critical` -> `high`)
 * - Item classification (`task` vs `event`) and `#tags`
 *
 * Always returns an editable item draft with `confidence: 0.4` so the user is never blocked.
 */

const WEEKDAYS = Object.freeze({
  sunday: 0,
  sun: 0,
  monday: 1,
  mon: 1,
  tuesday: 2,
  tue: 2,
  tues: 2,
  wednesday: 3,
  wed: 3,
  thursday: 4,
  thu: 4,
  thur: 4,
  thurs: 4,
  friday: 5,
  fri: 5,
  saturday: 6,
  sat: 6
});

const MONTHS = Object.freeze({
  jan: 0, january: 0,
  feb: 1, february: 1,
  mar: 2, march: 2,
  apr: 3, april: 3,
  may: 4,
  jun: 5, june: 5,
  jul: 6, july: 6,
  aug: 7, august: 7,
  sep: 8, sept: 8, september: 8,
  oct: 9, october: 9,
  nov: 10, november: 10,
  dec: 11, december: 11
});

/**
 * Formats a JS Date object as a local `YYYY-MM-DD` ISO calendar string
 * without UTC timezone rollover bugs.
 *
 * @param {Date} date
 * @returns {string}
 */
export function formatLocalDate(date) {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

/**
 * Returns a new Date shifted by `days` local calendar days.
 *
 * @param {Date} baseDate
 * @param {number} days
 * @returns {Date}
 */
function addDays(baseDate, days) {
  const result = new Date(baseDate.getFullYear(), baseDate.getMonth(), baseDate.getDate());
  result.setDate(result.getDate() + days);
  return result;
}

/**
 * Checks whether `(year, monthIndex, day)` forms a real calendar date (e.g., rejects Feb 30).
 *
 * @param {number} year
 * @param {number} monthIndex 0-11
 * @param {number} day 1-31
 * @returns {Date | null}
 */
function buildValidatedDate(year, monthIndex, day) {
  if (monthIndex < 0 || monthIndex > 11 || day < 1 || day > 31) {
    return null;
  }
  const candidate = new Date(year, monthIndex, day);
  if (
    candidate.getFullYear() !== year ||
    candidate.getMonth() !== monthIndex ||
    candidate.getDate() !== day
  ) {
    return null;
  }
  return candidate;
}

/**
 * Extracts a due date (`YYYY-MM-DD`) and the matched substring from raw text.
 *
 * @param {string} text
 * @param {Date} [referenceDate]
 * @returns {{ due_date: string | null, matchedText: string | null }}
 */
export function extractDueDate(text, referenceDate = new Date()) {
  const today = new Date(referenceDate.getFullYear(), referenceDate.getMonth(), referenceDate.getDate());

  // 1. Explicit ISO date: YYYY-MM-DD
  const isoMatch = text.match(/\b(\d{4})-(\d{2})-(\d{2})\b/);
  if (isoMatch) {
    const valid = buildValidatedDate(Number(isoMatch[1]), Number(isoMatch[2]) - 1, Number(isoMatch[3]));
    if (valid) {
      return { due_date: formatLocalDate(valid), matchedText: isoMatch[0] };
    }
  }

  // 2. Relative: tomorrow / tmrw / today / tonight
  const tomorrowMatch = text.match(/\b(tomorrow|tmrw)\b/i);
  if (tomorrowMatch) {
    return { due_date: formatLocalDate(addDays(today, 1)), matchedText: tomorrowMatch[0] };
  }

  const todayMatch = text.match(/\b(today|tonight)\b/i);
  if (todayMatch) {
    return { due_date: formatLocalDate(today), matchedText: todayMatch[0] };
  }

  // 3. Relative offset: "in N days" / "in N weeks" / "next week"
  const inDaysMatch = text.match(/\bin\s+(\d{1,3})\s+days?\b/i);
  if (inDaysMatch) {
    const offset = Number(inDaysMatch[1]);
    return { due_date: formatLocalDate(addDays(today, offset)), matchedText: inDaysMatch[0] };
  }

  const inWeeksMatch = text.match(/\bin\s+(\d{1,2})\s+weeks?\b/i);
  if (inWeeksMatch) {
    const offset = Number(inWeeksMatch[1]) * 7;
    return { due_date: formatLocalDate(addDays(today, offset)), matchedText: inWeeksMatch[0] };
  }

  const nextWeekMatch = text.match(/\bnext\s+week\b/i);
  if (nextWeekMatch) {
    return { due_date: formatLocalDate(addDays(today, 7)), matchedText: nextWeekMatch[0] };
  }

  // 4. Named weekdays: "next Friday", "this Monday", "on Wednesday", or bare "Friday"
  const weekdayRegex = /\b(?:(next|this|on)\s+)?(sunday|monday|tuesday|wednesday|thursday|friday|saturday|sun|mon|tue|tues|wed|thu|thur|thurs|fri|sat)\b/i;
  const weekdayMatch = text.match(weekdayRegex);
  if (weekdayMatch) {
    const modifier = (weekdayMatch[1] || '').toLowerCase();
    const targetDay = WEEKDAYS[weekdayMatch[2].toLowerCase()];
    const currentDay = today.getDay();

    let diff = (targetDay - currentDay + 7) % 7;
    if (diff === 0 && modifier !== 'this') {
      // Bare weekday or "next Friday" spoken on a Friday resolves 7 days ahead.
      diff = 7;
    }
    return { due_date: formatLocalDate(addDays(today, diff)), matchedText: weekdayMatch[0] };
  }

  // 5. Month Name + Day: "Jan 15", "March 3rd, 2027"
  const monthDayRegex = /\b(?:on\s+)?(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\.?\s+(\d{1,2})(?:st|nd|rd|th)?(?:,?\s*(\d{4}))?\b/i;
  const monthDayMatch = text.match(monthDayRegex);
  if (monthDayMatch) {
    const monthIndex = MONTHS[monthDayMatch[1].toLowerCase()];
    const day = Number(monthDayMatch[2]);
    let year = monthDayMatch[3] ? Number(monthDayMatch[3]) : today.getFullYear();

    let candidate = buildValidatedDate(year, monthIndex, day);
    if (candidate && !monthDayMatch[3] && candidate < today) {
      // Roll forward to next year if no year was given and the date already passed.
      candidate = buildValidatedDate(year + 1, monthIndex, day);
    }
    if (candidate) {
      return { due_date: formatLocalDate(candidate), matchedText: monthDayMatch[0] };
    }
  }

  // 6. Numeric MM/DD or MM/DD/YYYY (excludes common ratios like 24/7 or 1/2)
  const numericDateRegex = /\b(?:on\s+|due\s+|by\s+)?(0?[1-9]|1[0-2])\/(0?[1-9]|[12]\d|3[01])(?:\/(\d{2,4}))?\b/i;
  const numericMatch = text.match(numericDateRegex);
  if (numericMatch) {
    const monthIndex = Number(numericMatch[1]) - 1;
    const day = Number(numericMatch[2]);
    let year = today.getFullYear();
    if (numericMatch[3]) {
      const rawYear = Number(numericMatch[3]);
      year = rawYear < 100 ? 2000 + rawYear : rawYear;
    }

    let candidate = buildValidatedDate(year, monthIndex, day);
    if (candidate && !numericMatch[3] && candidate < today) {
      candidate = buildValidatedDate(year + 1, monthIndex, day);
    }
    if (candidate) {
      return { due_date: formatLocalDate(candidate), matchedText: numericMatch[0] };
    }
  }

  // 7. Implicit same-day deadline shorthand ("EOD" / "COB" / "end of day" with no other date)
  if (/\b(eod|cob|end of day)\b/i.test(text)) {
    return { due_date: formatLocalDate(today), matchedText: null };
  }

  return { due_date: null, matchedText: null };
}

/**
 * Extracts a 24-hour local time (`HH:MM`) and matched substring from raw text.
 *
 * @param {string} text
 * @returns {{ due_time: string | null, matchedText: string | null }}
 */
export function extractDueTime(text) {
  // 1. Named business/clock anchors
  const eodMatch = text.match(/\b(?:by\s+|at\s+)?(eod|cob|end of day)\b/i);
  if (eodMatch) {
    return { due_time: '17:00', matchedText: eodMatch[0] };
  }

  const noonMatch = text.match(/\b(?:at\s+|by\s+)?noon\b/i);
  if (noonMatch) {
    return { due_time: '12:00', matchedText: noonMatch[0] };
  }

  const midnightMatch = text.match(/\b(?:at\s+|by\s+)?midnight\b/i);
  if (midnightMatch) {
    return { due_time: '00:00', matchedText: midnightMatch[0] };
  }

  // 2. 12-hour clock: "5pm", "5:30 pm", "at 9am", "12:15 p.m."
  const twelveHourRegex = /\b(?:at\s+|by\s+|@\s*)?(1[0-2]|0?[1-9])(?::([0-5]\d))?\s*(a\.?m\.?|p\.?m\.?)\b/i;
  const twelveMatch = text.match(twelveHourRegex);
  if (twelveMatch) {
    let hours = Number(twelveMatch[1]);
    const minutes = twelveMatch[2] || '00';
    const meridiem = twelveMatch[3].toLowerCase().replace(/\./g, '');

    if (meridiem === 'pm' && hours < 12) {
      hours += 12;
    } else if (meridiem === 'am' && hours === 12) {
      hours = 0;
    }

    return {
      due_time: `${String(hours).padStart(2, '0')}:${minutes}`,
      matchedText: twelveMatch[0]
    };
  }

  // 3. 24-hour clock: "17:00", "at 09:30", "@ 14:15"
  const twentyFourRegex = /(?:^|\s)(?:at\s+|by\s+|@\s*)?([01]?\d|2[0-3]):([0-5]\d)\b/i;
  const twentyFourMatch = text.match(twentyFourRegex);
  if (twentyFourMatch) {
    const hours = String(Number(twentyFourMatch[1])).padStart(2, '0');
    const minutes = twentyFourMatch[2];
    return {
      due_time: `${hours}:${minutes}`,
      matchedText: twentyFourMatch[0].trim()
    };
  }

  return { due_time: null, matchedText: null };
}

/**
 * Extracts priority (`low` | `medium` | `high`) from keywords.
 *
 * @param {string} text
 * @param {'low' | 'medium' | 'high'} [defaultPriority]
 * @returns {{ priority: 'low' | 'medium' | 'high', matchedText: string | null }}
 */
export function extractPriority(text, defaultPriority = 'medium') {
  const highMatch = text.match(/\b(urgent|asap|critical|immediately|high\s+priority|important|p0|p1)\b|!{2,}/i);
  if (highMatch) {
    return { priority: 'high', matchedText: highMatch[0] };
  }

  const lowMatch = text.match(/\b(low\s+priority|whenever|no\s+rush|optional|someday|minor|p3)\b/i);
  if (lowMatch) {
    return { priority: 'low', matchedText: lowMatch[0] };
  }

  return { priority: defaultPriority, matchedText: null };
}

/**
 * Classifies text into `'task'` or `'event'`.
 *
 * @param {string} text
 * @returns {'task' | 'event'}
 */
export function extractItemType(text) {
  const hasEventKeyword = /\b(meeting|call|sync|interview|appointment|lecture|class|exam|quiz|demo|standup|lunch|dinner|coffee|workshop|webinar|session)\b/i.test(text);
  const hasTaskKeyword = /\b(submit|send|review|finish|complete|write|read|draft|fix|pay|buy|email|prepare|upload|turn\s+in|due|assignment|homework|deliver)\b/i.test(text);

  if (hasEventKeyword && !hasTaskKeyword) {
    return 'event';
  }
  return 'task';
}

/**
 * Extracts `#hashtag` tokens as clean lowercase tag names.
 *
 * @param {string} text
 * @param {string[]} [defaultTags]
 * @returns {string[]}
 */
export function extractTags(text, defaultTags = []) {
  const matches = text.match(/#([a-z0-9_-]{1,24})/gi) || [];
  const parsed = matches.map((tag) => tag.slice(1).toLowerCase());
  return [...new Set([...defaultTags, ...parsed])];
}

/**
 * Produces a concise action title (<= 60 chars) by removing extracted date/time/priority
 * metadata tokens when doing so still leaves a meaningful subject phrase.
 *
 * @param {string} rawText
 * @param {Array<string | null>} removableTokens
 * @returns {string}
 */
function buildCleanTitle(rawText, removableTokens) {
  let working = rawText
    .replace(/^(?:remind\s+me\s+to|todo:|task:|note:)\s+/i, '')
    .replace(/#[a-z0-9_-]{1,24}/gi, '');

  for (const token of removableTokens) {
    if (token) {
      working = working.replace(token, ' ');
    }
  }

  // Clean dangling temporal prepositions left at the end ("Submit brief by" -> "Submit brief")
  working = working
    .replace(/\s+/g, ' ')
    .replace(/[\s,\-–—:;]+$/g, '')
    .replace(/\b(?:at|by|on|due|for)\s*$/i, '')
    .replace(/^[\s,\-–—:;]+|[\s,\-–—:;]+$/g, '')
    .trim();

  const fallback = rawText.replace(/\s+/g, ' ').trim();
  const chosen = working.length >= 3 ? working : fallback;
  return chosen.slice(0, 60);
}

/**
 * Parses a natural-language snippet into a single canonical item draft (`confidence: 0.4`).
 *
 * @param {string} rawText
 * @param {{
 *   referenceDate?: Date,
 *   defaultPriority?: 'low' | 'medium' | 'high',
 *   defaultTags?: string[]
 * }} [options]
 * @returns {Record<string, any> | null}
 */
export function parseTextDeterministically(rawText, options = {}) {
  const trimmed = typeof rawText === 'string' ? rawText.trim() : '';
  if (!trimmed) {
    return null;
  }

  const referenceDate = options.referenceDate instanceof Date ? options.referenceDate : new Date();
  const defaultPriority = options.defaultPriority || 'medium';
  const defaultTags = Array.isArray(options.defaultTags) ? options.defaultTags : [];

  const dateResult = extractDueDate(trimmed, referenceDate);
  const timeResult = extractDueTime(trimmed);
  const priorityResult = extractPriority(trimmed, defaultPriority);
  const itemType = extractItemType(trimmed);
  const tags = extractTags(trimmed, defaultTags);

  const title = buildCleanTitle(trimmed, [
    dateResult.matchedText,
    timeResult.matchedText,
    priorityResult.matchedText
  ]);

  // Only populate description if the cleaned text exceeded the 60-char title limit,
  // avoiding duplicate raw-input lines underneath short quick-captured titles.
  const collapsedRaw = trimmed.replace(/\s+/g, ' ');
  const description = collapsedRaw.length > 60 && title.length >= 60
    ? collapsedRaw.slice(0, 200)
    : null;

  return {
    item_type: itemType,
    title,
    description,
    priority: priorityResult.priority,
    due_date: dateResult.due_date,
    due_time: timeResult.due_time,
    duration_minutes: itemType === 'event' ? 60 : null,
    tags,
    subtasks: [],
    source_quote: collapsedRaw.slice(0, 120),
    confidence: 0.4
  };
}

/**
 * Batch wrapper matching Section 5.1's `{ items: [...] }` Canonical Extraction Schema.
 * Splits multi-line bullet lists (up to 10 items) so Tier 3 works seamlessly in Phase 2.
 *
 * @param {string} rawText
 * @param {Parameters<typeof parseTextDeterministically>[1]} [options]
 * @returns {{ items: Array<Record<string, any>> }}
 */
export function parseBatchDeterministically(rawText, options = {}) {
  const trimmed = typeof rawText === 'string' ? rawText.trim() : '';
  if (!trimmed) {
    return { items: [] };
  }

  const lines = trimmed
    .split(/\r?\n/)
    .map((line) => line.replace(/^\s*(?:[-*•]|\d+[.)])\s+/, '').trim())
    .filter(Boolean);

  const chunks = lines.length > 1 ? lines.slice(0, 10) : [trimmed];
  const items = chunks
    .map((chunk) => parseTextDeterministically(chunk, options))
    .filter(Boolean);

  return { items };
}
