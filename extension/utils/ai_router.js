/**
 * Project Mike Ross — 3-Tier Resilient AI Router (Section 5 & Section 6.1)
 *
 * Routing Priority:
 *   Tier 1: Chrome Built-in AI (`LanguageModel` Prompt API, 100% on-device)
 *   Tier 2: Optional User BYOK HTTPS REST (OpenAI-compatible or Gemini API)
 *   Tier 3: Deterministic Offline JS Parser (`deterministic_parser.js`)
 *
 * Post-Processing Guarantees:
 * - Enforces Section 5.1 Canonical Extraction JSON Schema (`maxItems: 10`).
 * - Runs deterministic date/time/priority safety-net backfill (Section 6.1 #4).
 * - Snaps `source_quote` verbatim against extracted DOM `blocks[]` and builds
 *   hash-aware WICG Text-Fragment deep links (`#:~:text=...` or `#hash:~:text=...`).
 */

import {
  buildTextFragmentUrl,
  DEFAULT_SETTINGS,
  normalizeDomain,
  stripTextDirective
} from './db.js';
import {
  extractDueDate,
  extractDueTime,
  extractPriority,
  extractTags,
  formatLocalDate,
  parseBatchDeterministically,
  parseTextDeterministically
} from './deterministic_parser.js';

/**
 * Explicit English input/output options required by Chrome's Prompt API
 * for both `LanguageModel.availability()` and `LanguageModel.create()`.
 */
export const AI_LANGUAGE_OPTIONS = Object.freeze({
  expectedInputs: [{ type: 'text', languages: ['en'] }],
  expectedOutputs: [{ type: 'text', languages: ['en'] }]
});

/**
 * Safeguard #2: Multimodal Prompt API options probed separately so devices
 * with text-only Built-in AI degrade gracefully without throwing.
 */
export const MULTIMODAL_LANGUAGE_OPTIONS = Object.freeze({
  expectedInputs: [
    { type: 'text', languages: ['en'] },
    { type: 'image' }
  ],
  expectedOutputs: [{ type: 'text', languages: ['en'] }]
});

/**
 * Canonical Extraction JSON Schema (Section 5.1).
 */
export const EXTRACTION_SCHEMA = Object.freeze({
  type: 'object',
  properties: {
    items: {
      type: 'array',
      maxItems: 10,
      items: {
        type: 'object',
        properties: {
          item_type: { type: 'string', enum: ['task', 'event', 'unknown'] },
          title: { type: 'string', maxLength: 60 },
          description: { type: ['string', 'null'], maxLength: 200 },
          priority: { type: 'string', enum: ['low', 'medium', 'high'] },
          due_date: { type: ['string', 'null'] },
          due_time: { type: ['string', 'null'] },
          duration_minutes: { type: ['integer', 'null'] },
          tags: { type: 'array', items: { type: 'string' } },
          subtasks: { type: 'array', items: { type: 'string' } },
          source_quote: { type: ['string', 'null'], maxLength: 120 },
          confidence: { type: 'number', minimum: 0, maximum: 1 }
        },
        required: ['item_type', 'title', 'priority', 'confidence']
      }
    }
  },
  required: ['items']
});

const OUTPUT_TOKEN_HEADROOM = 1400;
const DEFAULT_CONTEXT_WINDOW = 9000;
const BYOK_FETCH_TIMEOUT_MS = 18000;

/**
 * Executes a `fetch()` call bounded by `timeoutMs`, cleanly merging an optional
 * caller `AbortSignal` without leaking event listeners or hanging sockets.
 *
 * @param {string} url
 * @param {RequestInit} [init]
 * @param {number} [timeoutMs]
 * @returns {Promise<Response>}
 */
export async function fetchBYOKWithTimeout(url, init = {}, timeoutMs = BYOK_FETCH_TIMEOUT_MS) {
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
      const timeoutErr = new Error(
        `BYOK endpoint timed out after ${Math.round(timeoutMs / 1000)}s.`
      );
      timeoutErr.name = 'TimeoutError';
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
 * Checks whether an error represents an intentional user cancellation via `AbortController`.
 *
 * @param {unknown} err
 * @param {AbortSignal} [signal]
 * @returns {boolean}
 */
function isAbortError(err, signal) {
  if (signal?.aborted) {
    return true;
  }
  return Boolean(err && typeof err === 'object' && err.name === 'AbortError');
}

/**
 * Parses and validates an HTTPS BYOK endpoint origin (`https://host/*`).
 *
 * @param {string} endpoint
 * @returns {{ url: URL, originPattern: string } | null}
 */
export function parseBYOKEndpoint(endpoint) {
  if (typeof endpoint !== 'string' || !endpoint.trim()) {
    return null;
  }
  try {
    const url = new URL(endpoint.trim());
    if (url.protocol !== 'https:') {
      return null;
    }
    return {
      url,
      originPattern: `${url.origin}/*`
    };
  } catch {
    return null;
  }
}

/**
 * Checks whether Chrome has granted runtime host permission for a BYOK origin.
 *
 * @param {string} originPattern
 * @returns {Promise<boolean>}
 */
export async function hasBYOKHostPermission(originPattern) {
  if (!originPattern || typeof chrome === 'undefined' || !chrome.permissions?.contains) {
    return false;
  }
  try {
    return await chrome.permissions.contains({ origins: [originPattern] });
  } catch {
    return false;
  }
}

/**
 * Probes current 3-Tier AI routing status for human-centric Preferences display.
 *
 * @param {Partial<typeof DEFAULT_SETTINGS>} [rawSettings]
 * @returns {Promise<{
 *   activeTier: 1 | 2 | 3,
 *   badgeLabel: string,
 *   builtInState: string,
 *   byokConfigured: boolean,
 *   byokPermissionGranted: boolean,
 *   byokOriginPattern: string | null
 * }>}
 */
export async function getAIRouterStatus(rawSettings = {}) {
  const settings = { ...DEFAULT_SETTINGS, ...rawSettings };
  const parsedByok = parseBYOKEndpoint(settings.byok_endpoint);
  const byokConfigured = Boolean(
    settings.byok_enabled &&
    parsedByok &&
    typeof settings.byok_api_key === 'string' &&
    settings.byok_api_key.trim()
  );
  const byokPermissionGranted = parsedByok
    ? await hasBYOKHostPermission(parsedByok.originPattern)
    : false;

  let builtInState = 'unavailable';
  try {
    if (
      typeof globalThis.LanguageModel !== 'undefined' &&
      typeof globalThis.LanguageModel.availability === 'function'
    ) {
      builtInState = await globalThis.LanguageModel.availability(AI_LANGUAGE_OPTIONS);
    }
  } catch {
    builtInState = 'unavailable';
  }

  if (settings.force_offline_parser) {
    return {
      activeTier: 3,
      badgeLabel: 'Offline parser (forced)',
      builtInState,
      byokConfigured,
      byokPermissionGranted,
      byokOriginPattern: parsedByok?.originPattern || null
    };
  }

  if (builtInState === 'available' || builtInState === 'readily') {
    return {
      activeTier: 1,
      badgeLabel: 'On-device AI ready',
      builtInState,
      byokConfigured,
      byokPermissionGranted,
      byokOriginPattern: parsedByok?.originPattern || null
    };
  }

  if (
    builtInState === 'downloadable' ||
    builtInState === 'downloading' ||
    builtInState === 'after-download'
  ) {
    return {
      activeTier: 1,
      badgeLabel: 'On-device AI available',
      builtInState,
      byokConfigured,
      byokPermissionGranted,
      byokOriginPattern: parsedByok?.originPattern || null
    };
  }

  if (byokConfigured && byokPermissionGranted) {
    return {
      activeTier: 2,
      badgeLabel: 'Cloud AI active',
      builtInState,
      byokConfigured,
      byokPermissionGranted,
      byokOriginPattern: parsedByok?.originPattern || null
    };
  }

  return {
    activeTier: 3,
    badgeLabel: 'Instant local parser',
    builtInState,
    byokConfigured,
    byokPermissionGranted,
    byokOriginPattern: parsedByok?.originPattern || null
  };
}

/**
 * Parses a base64 `data:image/...` URL into `{ mimeType, base64Data }`.
 *
 * @param {string} dataUrl
 * @returns {{ mimeType: string, base64Data: string } | null}
 */
export function extractDataUrlParts(dataUrl) {
  if (typeof dataUrl !== 'string' || !dataUrl.startsWith('data:')) {
    return null;
  }
  const commaIdx = dataUrl.indexOf(',');
  if (commaIdx === -1) {
    return null;
  }
  const header = dataUrl.slice(5, commaIdx);
  if (!/;base64/i.test(header)) {
    return null;
  }
  const mimeMatch = header.match(/^([^;]+)/);
  const mimeType = mimeMatch && mimeMatch[1] ? mimeMatch[1].trim() : 'image/jpeg';
  const base64Data = dataUrl.slice(commaIdx + 1).trim();
  if (!base64Data) {
    return null;
  }
  return { mimeType, base64Data };
}

/**
 * Safeguard #2: Converts a transient `data:image/...;base64,...` URL into a
 * binary `Blob` via `atob` -> `Uint8Array` -> `Blob` (avoiding `fetch('data:...')`
 * CSP edge cases and never passing raw `data:` strings to `LanguageModel`).
 *
 * @param {string} dataUrl
 * @returns {Blob}
 */
export function dataUrlToBlob(dataUrl) {
  const parts = extractDataUrlParts(dataUrl);
  if (!parts) {
    throw new Error('Invalid base64 image data URL.');
  }
  const binary = atob(parts.base64Data);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new Blob([bytes], { type: parts.mimeType });
}

/**
 * Probes Chrome Built-in AI multimodal image support separately from text-only support.
 *
 * @returns {Promise<string>}
 */
export async function getMultimodalAvailability() {
  try {
    if (
      typeof globalThis.LanguageModel !== 'undefined' &&
      typeof globalThis.LanguageModel.availability === 'function'
    ) {
      return await globalThis.LanguageModel.availability(MULTIMODAL_LANGUAGE_OPTIONS);
    }
  } catch {
    // Hardware or browser build supports text-only or lacks multimodal Prompt API
  }
  return 'unavailable';
}

/**
 * Builds system instructions anchored to the user's current local date & timezone.
 *
 * @param {'batch' | 'single' | 'image'} mode
 * @param {Date} referenceDate
 * @returns {string}
 */
function buildSystemPrompt(mode, referenceDate) {
  const currentDate = formatLocalDate(referenceDate);
  const weekday = new Intl.DateTimeFormat('en-US', { weekday: 'long' }).format(referenceDate);
  const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'Local';

  let modeInstruction;
  if (mode === 'single') {
    modeInstruction = [
      'Convert the user note or voice transcript into 1 concise, plain-English structured task or event (extracting subtasks if multiple steps are mentioned).',
      'If the input contains conversational filler, first-person phrasing, speech disfluencies, or mixed-language/Taglish expressions (for example: "i have a meeting later . tapos yung tawag doon priority niya"), distill the core action into a short, natural plain-English title (<= 60 chars, sentence case, such as "Priority meeting" or "Client call") and place any remaining useful context in description (or null if none is needed).'
    ].join(' ');
  } else if (mode === 'image') {
    modeInstruction =
      'Examine the cropped webpage screenshot snippet and extract the actionable task, deadline, deliverable, or scheduled event into 1 structured item (including subtasks if multiple steps are shown).';
  } else {
    modeInstruction =
      'Extract ALL actionable tasks, deadlines, deliverables, exams, and scheduled meetings/events from the provided webpage text (up to 10 items). Ignore navigation menus, boilerplate, and general background prose.';
  }

  return [
    'You are Ross, a precise task and deadline extraction assistant.',
    `CURRENT_DATE: ${currentDate} (${weekday})`,
    `USER_TIMEZONE: ${timezone}`,
    modeInstruction,
    'Rules:',
    '1. Return ONLY valid JSON matching {"items": [...]}. Never include emojis or decorative symbols.',
    '2. Resolve relative dates ("today", "later", "mamaya", "ngayon", "tomorrow", "bukas", "next Friday", "in 3 days") relative to CURRENT_DATE into YYYY-MM-DD, or null if unspecified.',
    '3. Format due_time in 24-hour HH:MM ("17:00" for 5pm/EOD), or null if unspecified.',
    '4. Default priority to "medium". Only set priority to "high" when the text explicitly expresses urgency or high importance ("urgent", "asap", "high priority", "priority niya", "importante", "kailangan agad", "mandatory", "final exam", "midterm"), or "low" when explicitly optional/low priority. Never guess "high" on casual or neutral phrasing.',
    '5. Classify calls and meetings ("meeting", "call", "tawag", "pulong") as item_type "event", and tasks/deliverables as "task".',
    '6. Keep title concise, plain-English, and action-oriented (max 60 chars). Never repeat raw uncleaned speech or repeat the title inside description; set description to null unless concise supporting context is helpful.',
    '7. Copy source_quote VERBATIM (exact characters, 15 to 110 chars, within a single sentence/line) from the input text so browser text-fragment highlighting matches cleanly.',
    '8. Set confidence between 0.55 and 0.98 based on clarity.'
  ].join('\n');
}

/**
 * Safeguard #1: Probes `LanguageModel.params()` and returns `{ temperature, topK }`
 * together when supported, or `{}` (omitting both) if unavailable.
 *
 * @returns {Promise<{ temperature?: number, topK?: number }>}
 */
async function getSafeSamplingParams() {
  try {
    if (typeof globalThis.LanguageModel?.params === 'function') {
      const params = await globalThis.LanguageModel.params();
      const maxTemp = Number(params?.maxTemperature);
      const maxTopK = Number(params?.maxTopK);
      if (Number.isFinite(maxTemp) && maxTemp > 0 && Number.isFinite(maxTopK) && maxTopK >= 1) {
        return {
          temperature: Math.min(0.2, maxTemp),
          topK: Math.max(1, Math.min(3, Math.floor(maxTopK)))
        };
      }
    }
  } catch {
    // Omit both parameters if params() fails or is unsupported.
  }
  return {};
}

/**
 * Safeguard #1: Measures prompt token usage across both newer (`measureContextUsage`)
 * and older (`measureInputUsage`) Chrome Prompt API builds, falling back to `ceil(len / 4)`.
 *
 * @param {any} session
 * @param {string} promptText
 * @param {Record<string, any>} [constraintOptions]
 * @returns {Promise<number>}
 */
async function measurePromptTokens(session, promptText, constraintOptions = {}) {
  try {
    const measureFn = session?.measureContextUsage ?? session?.measureInputUsage;
    if (typeof measureFn === 'function') {
      const measured = await measureFn.call(session, promptText, constraintOptions);
      if (typeof measured === 'number' && Number.isFinite(measured) && measured > 0) {
        return measured;
      }
    }
  } catch {
    // Fall back to character-based token heuristic.
  }
  return Math.ceil(String(promptText || '').length / 4);
}

/**
 * Safeguard #1: Reads remaining input token budget using `contextWindow ?? inputQuota ?? 9000`.
 *
 * @param {any} session
 * @returns {number}
 */
function getSessionInputBudget(session) {
  const totalWindow = Number(session?.contextWindow ?? session?.inputQuota ?? DEFAULT_CONTEXT_WINDOW);
  const usedSoFar = Number(session?.contextUsage ?? session?.inputUsage ?? session?.tokensSoFar ?? 0);
  const safeWindow = Number.isFinite(totalWindow) && totalWindow > 0 ? totalWindow : DEFAULT_CONTEXT_WINDOW;
  const safeUsed = Number.isFinite(usedSoFar) && usedSoFar >= 0 ? usedSoFar : 0;
  return Math.max(900, safeWindow - safeUsed - OUTPUT_TOKEN_HEADROOM);
}

/**
 * Splits webpage blocks into bounded prompt chunks that fit safely inside `tokenBudget`
 * so `session.prompt()` never throws `QuotaExceededError`.
 *
 * @param {any} session
 * @param {string[]} blocks
 * @param {string} fallbackText
 * @param {string} pageTitle
 * @returns {Promise<string[]>}
 */
async function buildBoundedPromptChunks(session, blocks, fallbackText, pageTitle) {
  const budget = getSessionInputBudget(session);
  const cleanBlocks =
    Array.isArray(blocks) && blocks.length > 0
      ? blocks
      : String(fallbackText || '')
          .split(/\r?\n+/)
          .map((s) => s.trim())
          .filter(Boolean);

  const headerPrefix = pageTitle ? `Page Title: ${pageTitle.slice(0, 120)}\n\nContent:\n` : 'Content:\n';
  const fullJoined = `${headerPrefix}${cleanBlocks.join('\n')}`;

  const fullTokens = await measurePromptTokens(session, fullJoined, {
    responseConstraint: EXTRACTION_SCHEMA
  });
  if (fullTokens <= budget) {
    return [fullJoined];
  }

  // Build up to 2 chunks along clean block boundaries, prioritizing blocks within budget.
  const maxCharPerChunk = Math.max(1800, Math.floor((budget - 120) * 3.4));
  const chunks = [];
  let currentLines = [];
  let currentChars = headerPrefix.length;

  for (const block of cleanBlocks) {
    const trimmedBlock = block.slice(0, Math.min(600, maxCharPerChunk - headerPrefix.length - 20));
    if (currentChars + trimmedBlock.length + 1 > maxCharPerChunk && currentLines.length > 0) {
      chunks.push(`${headerPrefix}${currentLines.join('\n')}`);
      if (chunks.length >= 2) {
        break;
      }
      currentLines = [trimmedBlock];
      currentChars = headerPrefix.length + trimmedBlock.length + 1;
    } else {
      currentLines.push(trimmedBlock);
      currentChars += trimmedBlock.length + 1;
    }
  }

  if (currentLines.length > 0 && chunks.length < 2) {
    chunks.push(`${headerPrefix}${currentLines.join('\n')}`);
  }

  // Final token verification trim per chunk if dense punctuation inflated token count
  const verifiedChunks = [];
  for (const candidateChunk of chunks) {
    let working = candidateChunk;
    let tokens = await measurePromptTokens(session, working, {
      responseConstraint: EXTRACTION_SCHEMA
    });
    while (tokens > budget && working.length > 800) {
      working = working.slice(0, Math.floor(working.length * 0.8));
      tokens = await measurePromptTokens(session, working, {
        responseConstraint: EXTRACTION_SCHEMA
      });
    }
    verifiedChunks.push(working);
  }

  return verifiedChunks.length ? verifiedChunks : [fullJoined.slice(0, 3000)];
}

/**
 * Strips markdown fences and parses JSON safely from an LLM text response.
 *
 * @param {string} rawResponse
 * @returns {{ items: Array<Record<string, any>> } | null}
 */
function parseStructuredJSONResponse(rawResponse) {
  if (typeof rawResponse !== 'string' || !rawResponse.trim()) {
    return null;
  }

  const cleaned = rawResponse
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();

  const candidates = [cleaned];
  const firstBrace = cleaned.indexOf('{');
  const lastBrace = cleaned.lastIndexOf('}');
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    candidates.push(cleaned.slice(firstBrace, lastBrace + 1));
  }

  for (const jsonCandidate of candidates) {
    try {
      const parsed = JSON.parse(jsonCandidate);
      if (parsed && Array.isArray(parsed.items)) {
        return { items: parsed.items };
      }
      if (Array.isArray(parsed)) {
        return { items: parsed };
      }
    } catch {
      // Try next candidate substring
    }
  }

  return null;
}

/**
 * Tier 1: Runs extraction on-device using Chrome's Built-in AI (`LanguageModel` API).
 *
 * @param {{
 *   mode: 'batch' | 'single',
 *   text: string,
 *   blocks: string[],
 *   pageTitle?: string,
 *   referenceDate: Date,
 *   signal?: AbortSignal,
 *   allowDownloadGesture?: boolean,
 *   onDownloadProgress?: (fraction: number) => void
 * }} params
 * @returns {Promise<{ items: Array<Record<string, any>> } | null>}
 */
async function runTier1BuiltInAI(params) {
  if (
    typeof globalThis.LanguageModel === 'undefined' ||
    typeof globalThis.LanguageModel.availability !== 'function' ||
    typeof globalThis.LanguageModel.create !== 'function'
  ) {
    return null;
  }

  const availability = await globalThis.LanguageModel.availability(AI_LANGUAGE_OPTIONS);
  if (availability === 'unavailable' || availability === 'no') {
    return null;
  }

  // Avoid NotAllowedError when model download requires an explicit user gesture.
  const needsDownload =
    availability === 'downloadable' ||
    availability === 'downloading' ||
    availability === 'after-download';
  if (needsDownload && !params.allowDownloadGesture) {
    return null;
  }

  let session = null;
  try {
    const samplingParams = await getSafeSamplingParams();
    const createOptions = {
      ...AI_LANGUAGE_OPTIONS,
      ...samplingParams,
      initialPrompts: [
        {
          role: 'system',
          content: buildSystemPrompt(params.mode, params.referenceDate)
        }
      ]
    };

    if (params.signal) {
      createOptions.signal = params.signal;
    }

    if (typeof params.onDownloadProgress === 'function') {
      createOptions.monitor = (monitorTarget) => {
        monitorTarget.addEventListener('downloadprogress', (event) => {
          const loaded = typeof event.loaded === 'number' ? event.loaded : 0;
          params.onDownloadProgress(Math.min(1, Math.max(0, loaded)));
        });
      };
    }

    session = await globalThis.LanguageModel.create(createOptions);

    const chunks =
      params.mode === 'single'
        ? [params.text.slice(0, 1500)]
        : await buildBoundedPromptChunks(
            session,
            params.blocks,
            params.text,
            params.pageTitle || ''
          );

    const collectedItems = [];
    for (const chunk of chunks) {
      if (params.signal?.aborted) {
        throw new DOMException('Aborted', 'AbortError');
      }

      let rawReply;
      try {
        rawReply = await session.prompt(chunk, {
          responseConstraint: EXTRACTION_SCHEMA,
          signal: params.signal
        });
      } catch (promptErr) {
        if (isAbortError(promptErr, params.signal)) {
          throw promptErr;
        }
        // Fallback without responseConstraint if a browser build rejects union schema types
        rawReply = await session.prompt(
          `${chunk}\n\nRespond strictly with JSON matching {"items":[...]}.`,
          { signal: params.signal }
        );
      }

      const parsed = parseStructuredJSONResponse(rawReply);
      if (parsed?.items?.length) {
        collectedItems.push(...parsed.items);
      }
      if (collectedItems.length >= 10) {
        break;
      }
    }

    return { items: collectedItems.slice(0, 10) };
  } finally {
    if (session && typeof session.destroy === 'function') {
      try {
        session.destroy();
      } catch {
        // Ignore cleanup errors
      }
    }
  }
}

/**
 * Tier 2: Calls the user's configured BYOK HTTPS endpoint (OpenAI-compatible or Gemini REST).
 * Never logs the user's API key.
 *
 * @param {{
 *   mode: 'batch' | 'single',
 *   text: string,
 *   pageTitle?: string,
 *   referenceDate: Date,
 *   settings: typeof DEFAULT_SETTINGS,
 *   signal?: AbortSignal
 * }} params
 * @returns {Promise<{ items: Array<Record<string, any>> } | null>}
 */
async function runTier2BYOK(params) {
  const { settings } = params;
  if (!settings.byok_enabled || !settings.byok_api_key?.trim() || !settings.byok_endpoint?.trim()) {
    return null;
  }

  const parsedEndpoint = parseBYOKEndpoint(settings.byok_endpoint);
  if (!parsedEndpoint) {
    return null;
  }

  const granted = await hasBYOKHostPermission(parsedEndpoint.originPattern);
  if (!granted) {
    return null;
  }

  const apiKey = settings.byok_api_key.trim();
  const systemPrompt = `${buildSystemPrompt(params.mode, params.referenceDate)}\n\nJSON Schema:\n${JSON.stringify(EXTRACTION_SCHEMA)}`;
  const boundedInput = params.text.slice(0, 8000);
  const userContent = params.pageTitle
    ? `Page Title: ${params.pageTitle.slice(0, 120)}\n\n${boundedInput}`
    : boundedInput;

  const isGeminiEndpoint =
    parsedEndpoint.url.hostname.includes('generativelanguage.googleapis.com') ||
    parsedEndpoint.url.pathname.includes(':generateContent');

  let fetchUrl = parsedEndpoint.url.toString();
  /** @type {RequestInit} */
  let fetchOptions;

  if (isGeminiEndpoint) {
    // Support pasting base Gemini models URL if user omitted :generateContent
    if (!parsedEndpoint.url.pathname.includes(':generateContent')) {
      const modelId = (settings.byok_model || 'gemini-2.5-flash').trim();
      fetchUrl = `${parsedEndpoint.url.origin}/v1beta/models/${encodeURIComponent(modelId)}:generateContent`;
    }
    fetchOptions = {
      method: 'POST',
      signal: params.signal,
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': apiKey
      },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: systemPrompt }] },
        contents: [{ role: 'user', parts: [{ text: userContent }] }],
        generationConfig: {
          temperature: 0.1,
          responseMimeType: 'application/json'
        }
      })
    };
  } else {
    // OpenAI-compatible Chat Completions endpoint
    if (/\/v1\/?$/i.test(parsedEndpoint.url.pathname)) {
      fetchUrl = `${fetchUrl.replace(/\/$/, '')}/chat/completions`;
    }
    fetchOptions = {
      method: 'POST',
      signal: params.signal,
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`
      },
      body: JSON.stringify({
        model: (settings.byok_model || 'gpt-4o-mini').trim(),
        temperature: 0.1,
        response_format: { type: 'json_object' },
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: userContent }
        ]
      })
    };
  }

  const response = await fetchBYOKWithTimeout(fetchUrl, fetchOptions, BYOK_FETCH_TIMEOUT_MS);
  if (!response.ok) {
    throw new Error(`BYOK endpoint returned HTTP ${response.status}`);
  }

  const data = await response.json();
  const contentText = isGeminiEndpoint
    ? data?.candidates?.[0]?.content?.parts?.[0]?.text || ''
    : data?.choices?.[0]?.message?.content || '';

  return parseStructuredJSONResponse(contentText);
}

/**
 * Snaps a proposed AI `source_quote` (or `fallbackTitle`) to an exact verbatim
 * substring inside a single DOM `blocks[]` element so `#:~:text=` never breaks
 * due to LLM paraphrasing or cross-block concatenation.
 *
 * @param {string | null | undefined} proposedQuote
 * @param {string | null | undefined} fallbackTitle
 * @param {string[]} blocks
 * @returns {string | null}
 */
export function snapVerbatimQuote(proposedQuote, fallbackTitle, blocks = []) {
  if (!Array.isArray(blocks) || blocks.length === 0) {
    return null;
  }

  const cleanCandidate = String(proposedQuote || '')
    .replace(/^["'“”‘’\s]+|["'“”‘’\s]+$/g, '')
    .replace(/^\s*(?:[-*•]|\d+[.)])\s+/, '')
    .replace(/\s+/g, ' ')
    .trim();

  // 1. Direct case-insensitive substring match inside a single DOM block
  if (cleanCandidate.length >= 8) {
    const needle = cleanCandidate.toLowerCase();
    for (const block of blocks) {
      const idx = block.toLowerCase().indexOf(needle);
      if (idx !== -1) {
        return block.slice(idx, idx + Math.min(cleanCandidate.length, 120)).trim();
      }
    }

    // Try matching a shorter 6-word prefix of proposedQuote if the AI truncated the tail
    const candidateWords = cleanCandidate.split(/\s+/);
    if (candidateWords.length >= 5) {
      const prefixNeedle = candidateWords.slice(0, 6).join(' ').toLowerCase();
      for (const block of blocks) {
        const idx = block.toLowerCase().indexOf(prefixNeedle);
        if (idx !== -1) {
          return block.slice(idx, idx + 110).trim();
        }
      }
    }
  }

  // 2. Token-overlap match against single blocks (recovers from minor punctuation/wording drift)
  const searchBasis = cleanCandidate.length >= 6 ? cleanCandidate : String(fallbackTitle || '');
  const queryTokens = (searchBasis.toLowerCase().match(/[a-z0-9]{3,}/g) || []).slice(0, 12);
  if (queryTokens.length < 2) {
    return null;
  }

  let bestBlock = null;
  let bestScore = 0;

  for (const block of blocks) {
    const lowerBlock = block.toLowerCase();
    let matchedCount = 0;
    for (const token of queryTokens) {
      if (lowerBlock.includes(token)) {
        matchedCount += 1;
      }
    }
    const coverage = matchedCount / queryTokens.length;
    if (matchedCount >= Math.min(3, queryTokens.length) && coverage >= 0.6 && coverage > bestScore) {
      bestScore = coverage;
      bestBlock = block;
    }
  }

  if (!bestBlock) {
    return null;
  }

  // Slice a clean verbatim excerpt around the first matched keyword inside bestBlock
  const lowerBest = bestBlock.toLowerCase();
  let anchorPos = 0;
  for (const token of queryTokens) {
    const pos = lowerBest.indexOf(token);
    if (pos !== -1) {
      anchorPos = pos;
      break;
    }
  }

  // Snap start back to the start of the word/clause
  let start = Math.max(0, anchorPos - 18);
  if (start > 0) {
    const nextSpace = bestBlock.indexOf(' ', start);
    if (nextSpace !== -1 && nextSpace <= anchorPos) {
      start = nextSpace + 1;
    }
  }

  let slice = bestBlock.slice(start, start + 115).trim();
  if (start + 115 < bestBlock.length) {
    const lastSpace = slice.lastIndexOf(' ');
    if (lastSpace > 24) {
      slice = slice.slice(0, lastSpace).trim();
    }
  }

  // Strip leading bullet symbols so WICG text directives match cleanly
  slice = slice.replace(/^\s*(?:[-*•]|\d+[.)])\s+/, '').trim();
  return slice.length >= 8 ? slice : null;
}

/**
 * Applies Section 6.1 post-processing to raw items from any tier:
 * - Validates fields against Section 5.1 constraints
 * - Runs deterministic date/time/priority safety-net backfill if missing
 * - Snaps `source_quote` verbatim to `blocks[]` and attaches hash-aware `deep_link`
 * - Populates canonical `source_url` and normalized `source_domain`
 *
 * @param {Array<Record<string, any>>} rawItems
 * @param {{
 *   blocks?: string[],
 *   sourceUrl?: string | null,
 *   sourceDomain?: string | null,
 *   referenceDate: Date,
 *   defaultPriority: 'low' | 'medium' | 'high',
 *   defaultTags: string[],
 *   tierUsed: 1 | 2 | 3
 * }} context
 * @returns {Array<Record<string, any>>}
 */
function postProcessExtractedItems(rawItems, context) {
  if (!Array.isArray(rawItems)) {
    return [];
  }

  const canonicalUrl = stripTextDirective(context.sourceUrl);
  const normalizedDomain =
    normalizeDomain(context.sourceDomain) || normalizeDomain(canonicalUrl);
  const blocks = Array.isArray(context.blocks) ? context.blocks : [];

  const seen = new Set();
  const processed = [];

  for (const raw of rawItems) {
    if (!raw || typeof raw !== 'object') {
      continue;
    }

    const title = typeof raw.title === 'string' ? raw.title.replace(/\s+/g, ' ').trim().slice(0, 60) : '';
    if (title.length < 2) {
      continue;
    }

    const itemType = ['task', 'event', 'unknown'].includes(raw.item_type)
      ? raw.item_type
      : 'task';

    // Snap quote verbatim against DOM blocks when blocks are available
    const verbatimQuote = blocks.length > 0
      ? snapVerbatimQuote(raw.source_quote, title, blocks)
      : typeof raw.source_quote === 'string' && raw.source_quote.trim()
        ? raw.source_quote.trim().slice(0, 120)
        : null;

    // Section 6.1 #4: Deterministic date/time/priority safety-net backfill
    const safetyProbeText = `${title} ${verbatimQuote || raw.source_quote || ''}`;

    let dueDate =
      typeof raw.due_date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(raw.due_date.trim())
        ? raw.due_date.trim()
        : null;
    if (!dueDate) {
      dueDate = extractDueDate(safetyProbeText, context.referenceDate).due_date;
    }

    let dueTime =
      typeof raw.due_time === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(raw.due_time.trim())
        ? raw.due_time.trim()
        : null;
    if (!dueTime) {
      dueTime = extractDueTime(safetyProbeText).due_time;
    }

    let priority = ['low', 'medium', 'high'].includes(raw.priority)
      ? raw.priority
      : context.defaultPriority;
    if (priority === 'medium') {
      const detectedPriority = extractPriority(safetyProbeText, 'medium').priority;
      if (detectedPriority === 'high') {
        priority = 'high';
      }
    }

    const rawDesc = typeof raw.description === 'string' ? raw.description.replace(/\s+/g, ' ').trim() : '';
    const description =
      rawDesc &&
      rawDesc.toLowerCase() !== title.toLowerCase() &&
      rawDesc.toLowerCase() !== String(verbatimQuote || '').toLowerCase()
        ? rawDesc.slice(0, 200)
        : null;

    const aiTags = Array.isArray(raw.tags)
      ? raw.tags.map((t) => String(t).trim().replace(/^#+/, '').toLowerCase()).filter(Boolean)
      : [];
    const tags = extractTags(safetyProbeText, [...context.defaultTags, ...aiTags]);

    const subtasks = Array.isArray(raw.subtasks)
      ? raw.subtasks
          .map((s) => String(s).replace(/^\s*(?:[-*•]|\d+[.)])\s+/, '').trim())
          .filter((s) => s.length >= 2)
          .slice(0, 8)
      : [];

    const defaultConf = context.tierUsed === 3 ? 0.4 : 0.82;
    const rawConf = typeof raw.confidence === 'number' && Number.isFinite(raw.confidence)
      ? raw.confidence
      : defaultConf;
    const confidence = Math.min(1, Math.max(0, Number(rawConf.toFixed(2))));

    const deepLink =
      canonicalUrl && verbatimQuote
        ? buildTextFragmentUrl(canonicalUrl, verbatimQuote)
        : null;

    const dedupeKey = `${title.toLowerCase()}|${dueDate || ''}|${dueTime || ''}`;
    if (seen.has(dedupeKey)) {
      continue;
    }
    seen.add(dedupeKey);

    processed.push({
      draft_id: crypto.randomUUID(),
      selected: true,
      item_type: itemType,
      title,
      description,
      priority,
      due_date: dueDate,
      due_time: dueTime,
      duration_minutes:
        typeof raw.duration_minutes === 'number' && raw.duration_minutes > 0
          ? Math.round(raw.duration_minutes)
          : itemType === 'event'
            ? 60
            : null,
      tags,
      subtasks,
      source_url: canonicalUrl,
      source_domain: normalizedDomain,
      source_quote: verbatimQuote,
      deep_link: deepLink,
      confidence
    });

    if (processed.length >= 10) {
      break;
    }
  }

  return processed;
}

/**
 * Executes the 3-Tier AI Router for Angle A (`Scan Page`) batch extraction.
 *
 * @param {{
 *   text: string,
 *   blocks?: string[],
 *   url?: string | null,
 *   domain?: string | null,
 *   pageTitle?: string
 * }} pagePayload
 * @param {{
 *   settings?: Partial<typeof DEFAULT_SETTINGS>,
 *   signal?: AbortSignal,
 *   allowDownloadGesture?: boolean,
 *   onDownloadProgress?: (fraction: number) => void,
 *   referenceDate?: Date
 * }} [options]
 * @returns {Promise<{
 *   items: Array<Record<string, any>>,
 *   tierUsed: 1 | 2 | 3,
 *   tierLabel: string
 * }>}
 */
export async function routeBatchExtraction(pagePayload, options = {}) {
  const settings = { ...DEFAULT_SETTINGS, ...(options.settings || {}) };
  const referenceDate = options.referenceDate instanceof Date ? options.referenceDate : new Date();
  const text = String(pagePayload?.text || '').trim();
  const blocks = Array.isArray(pagePayload?.blocks) ? pagePayload.blocks : [];

  if (!text && blocks.length === 0) {
    return { items: [], tierUsed: 3, tierLabel: 'Local parser' };
  }

  /** @type {{ items: Array<Record<string, any>> } | null} */
  let rawResult = null;
  /** @type {1 | 2 | 3} */
  let tierUsed = 3;
  let tierLabel = 'Local parser';

  if (!settings.force_offline_parser) {
    // Tier 1: Chrome Built-in AI (`LanguageModel`)
    try {
      const tier1 = await runTier1BuiltInAI({
        mode: 'batch',
        text,
        blocks,
        pageTitle: pagePayload?.pageTitle || '',
        referenceDate,
        signal: options.signal,
        allowDownloadGesture: options.allowDownloadGesture !== false,
        onDownloadProgress: options.onDownloadProgress
      });
      if (tier1 && Array.isArray(tier1.items)) {
        rawResult = tier1;
        tierUsed = 1;
        tierLabel = 'On-device AI';
      }
    } catch (err) {
      if (isAbortError(err, options.signal)) {
        throw err;
      }
      console.warn('[Ross] Tier 1 Built-in AI unavailable or failed, falling back:', err?.message || err);
    }

    // Tier 2: Optional User BYOK
    if (!rawResult) {
      try {
        const tier2 = await runTier2BYOK({
          mode: 'batch',
          text,
          pageTitle: pagePayload?.pageTitle || '',
          referenceDate,
          settings,
          signal: options.signal
        });
        if (tier2 && Array.isArray(tier2.items)) {
          rawResult = tier2;
          tierUsed = 2;
          tierLabel = 'Cloud AI';
        }
      } catch (err) {
        if (isAbortError(err, options.signal)) {
          throw err;
        }
        console.warn('[Ross] Tier 2 BYOK failed, falling back to Tier 3:', err?.message || err);
      }
    }
  }

  // Tier 3: Deterministic JS Fallback
  if (!rawResult) {
    rawResult = parseBatchDeterministically(text, {
      blocks,
      referenceDate,
      defaultPriority: settings.default_priority,
      defaultTags: settings.default_tags
    });
    tierUsed = 3;
    tierLabel = 'Local parser';
  }

  const items = postProcessExtractedItems(rawResult.items, {
    blocks,
    sourceUrl: pagePayload?.url || null,
    sourceDomain: pagePayload?.domain || null,
    referenceDate,
    defaultPriority: settings.default_priority,
    defaultTags: settings.default_tags,
    tierUsed
  });

  return { items, tierUsed, tierLabel };
}

/**
 * Executes the 3-Tier AI Router for a single natural-language note in the `Clip` tab
 * (`Smart fill`), extracting title, schedule, priority, tags, and subtasks.
 *
 * @param {string} rawText
 * @param {{
 *   settings?: Partial<typeof DEFAULT_SETTINGS>,
 *   signal?: AbortSignal,
 *   allowDownloadGesture?: boolean,
 *   onDownloadProgress?: (fraction: number) => void,
 *   referenceDate?: Date
 * }} [options]
 * @returns {Promise<{
 *   item: Record<string, any> | null,
 *   tierUsed: 1 | 2 | 3,
 *   tierLabel: string
 * }>}
 */
export async function routeSingleCapture(rawText, options = {}) {
  const settings = { ...DEFAULT_SETTINGS, ...(options.settings || {}) };
  const referenceDate = options.referenceDate instanceof Date ? options.referenceDate : new Date();
  const trimmed = String(rawText || '').trim();

  if (!trimmed) {
    return { item: null, tierUsed: 3, tierLabel: 'Local parser' };
  }

  let rawResult = null;
  /** @type {1 | 2 | 3} */
  let tierUsed = 3;
  let tierLabel = 'Local parser';

  if (!settings.force_offline_parser) {
    try {
      const tier1 = await runTier1BuiltInAI({
        mode: 'single',
        text: trimmed,
        blocks: [trimmed],
        referenceDate,
        signal: options.signal,
        allowDownloadGesture: options.allowDownloadGesture !== false,
        onDownloadProgress: options.onDownloadProgress
      });
      if (tier1?.items?.length) {
        rawResult = tier1;
        tierUsed = 1;
        tierLabel = 'On-device AI';
      }
    } catch (err) {
      if (isAbortError(err, options.signal)) {
        throw err;
      }
    }

    if (!rawResult) {
      try {
        const tier2 = await runTier2BYOK({
          mode: 'single',
          text: trimmed,
          referenceDate,
          settings,
          signal: options.signal
        });
        if (tier2?.items?.length) {
          rawResult = tier2;
          tierUsed = 2;
          tierLabel = 'Cloud AI';
        }
      } catch (err) {
        if (isAbortError(err, options.signal)) {
          throw err;
        }
      }
    }
  }

  if (!rawResult) {
    const single = parseTextDeterministically(trimmed, {
      referenceDate,
      defaultPriority: settings.default_priority,
      defaultTags: settings.default_tags
    });
    rawResult = { items: single ? [single] : [] };
    tierUsed = 3;
    tierLabel = 'Local parser';
  }

  const processed = postProcessExtractedItems(rawResult.items, {
    blocks: [],
    sourceUrl: null,
    sourceDomain: null,
    referenceDate,
    defaultPriority: settings.default_priority,
    defaultTags: settings.default_tags,
    tierUsed
  });

  const singleItem = processed[0] || null;
  // Prevent on-device LLM from hallucinating "high" priority on neutral speech/filler
  // (e.g. "yeah yeah yeah") when the user's default priority is not "high" and the
  // input contains zero urgency, high-stakes, or same-day deadline cues.
  if (
    singleItem &&
    tierUsed !== 3 &&
    singleItem.priority === 'high' &&
    settings.default_priority !== 'high'
  ) {
    const explicitHighCheck = extractPriority(trimmed, 'medium').priority === 'high';
    const hasUrgentCue =
      explicitHighCheck ||
      /\b(deadline|due\s+today|due\s+tonight|eod|cob|right\s+away|today|tonight|ngayon|mamaya|agad|rush|crucial|priority)\b/i.test(
        trimmed
      );
    if (!hasUrgentCue) {
      singleItem.priority = settings.default_priority || 'medium';
    }
  }

  return {
    item: singleItem,
    tierUsed,
    tierLabel
  };
}

/**
 * Safeguard #2: Tier 1 Multimodal on-device image extraction using Chrome's
 * `LanguageModel` API with a binary `Blob` (`{ type: 'image', value: imageBlob }`).
 *
 * @param {{
 *   croppedDataUrl: string,
 *   pageTitle?: string,
 *   referenceDate: Date,
 *   signal?: AbortSignal,
 *   allowDownloadGesture?: boolean,
 *   onDownloadProgress?: (fraction: number) => void
 * }} params
 * @returns {Promise<{ items: Array<Record<string, any>> | null, needsGesture: boolean }>}
 */
async function runTier1MultimodalImageAI(params) {
  if (
    typeof globalThis.LanguageModel === 'undefined' ||
    typeof globalThis.LanguageModel.availability !== 'function' ||
    typeof globalThis.LanguageModel.create !== 'function'
  ) {
    return { items: null, needsGesture: false };
  }

  const availability = await getMultimodalAvailability();
  if (availability === 'unavailable' || availability === 'no') {
    return { items: null, needsGesture: false };
  }

  const needsDownload =
    availability === 'downloadable' ||
    availability === 'downloading' ||
    availability === 'after-download';
  if (needsDownload && !params.allowDownloadGesture) {
    return { items: null, needsGesture: true };
  }

  const imageBlob = dataUrlToBlob(params.croppedDataUrl);
  let session = null;

  try {
    const samplingParams = await getSafeSamplingParams();
    const createOptions = {
      ...MULTIMODAL_LANGUAGE_OPTIONS,
      ...samplingParams,
      initialPrompts: [
        {
          role: 'system',
          content: buildSystemPrompt('image', params.referenceDate)
        }
      ]
    };

    if (params.signal) {
      createOptions.signal = params.signal;
    }

    if (typeof params.onDownloadProgress === 'function') {
      createOptions.monitor = (monitorTarget) => {
        monitorTarget.addEventListener('downloadprogress', (event) => {
          const loaded = typeof event.loaded === 'number' ? event.loaded : 0;
          params.onDownloadProgress(Math.min(1, Math.max(0, loaded)));
        });
      };
    }

    session = await globalThis.LanguageModel.create(createOptions);

    const promptInstruction = params.pageTitle
      ? `Page Title: ${params.pageTitle.slice(0, 120)}\nExtract the commitment, deadline, or event shown in this screenshot snippet.`
      : 'Extract the commitment, deadline, or event shown in this screenshot snippet.';

    const multimodalPrompt = [
      {
        role: 'user',
        content: [
          { type: 'text', value: promptInstruction },
          { type: 'image', value: imageBlob }
        ]
      }
    ];

    let rawReply;
    try {
      rawReply = await session.prompt(multimodalPrompt, {
        responseConstraint: EXTRACTION_SCHEMA,
        signal: params.signal
      });
    } catch (promptErr) {
      if (isAbortError(promptErr, params.signal)) {
        throw promptErr;
      }
      rawReply = await session.prompt(
        [
          {
            role: 'user',
            content: [
              {
                type: 'text',
                value: `${promptInstruction}\n\nRespond strictly with JSON matching {"items":[...]}.`
              },
              { type: 'image', value: imageBlob }
            ]
          }
        ],
        { signal: params.signal }
      );
    }

    const parsed = parseStructuredJSONResponse(rawReply);
    return {
      items: parsed?.items?.length ? parsed.items.slice(0, 3) : null,
      needsGesture: false
    };
  } finally {
    if (session && typeof session.destroy === 'function') {
      try {
        session.destroy();
      } catch {
        // Ignore cleanup errors
      }
    }
  }
}

/**
 * Tier 2 Vision BYOK fallback (Gemini `inlineData` or OpenAI-compatible `image_url`).
 * Only called when the user explicitly enabled BYOK and granted host access.
 *
 * @param {{
 *   croppedDataUrl: string,
 *   pageTitle?: string,
 *   referenceDate: Date,
 *   settings: typeof DEFAULT_SETTINGS,
 *   signal?: AbortSignal
 * }} params
 * @returns {Promise<{ items: Array<Record<string, any>> } | null>}
 */
async function runTier2VisionBYOK(params) {
  const { settings } = params;
  if (!settings.byok_enabled || !settings.byok_api_key?.trim() || !settings.byok_endpoint?.trim()) {
    return null;
  }

  const parsedEndpoint = parseBYOKEndpoint(settings.byok_endpoint);
  if (!parsedEndpoint) {
    return null;
  }

  const granted = await hasBYOKHostPermission(parsedEndpoint.originPattern);
  if (!granted) {
    return null;
  }

  const imageParts = extractDataUrlParts(params.croppedDataUrl);
  if (!imageParts) {
    return null;
  }

  const apiKey = settings.byok_api_key.trim();
  const systemPrompt = `${buildSystemPrompt('image', params.referenceDate)}\n\nJSON Schema:\n${JSON.stringify(EXTRACTION_SCHEMA)}`;
  const userText = params.pageTitle
    ? `Page Title: ${params.pageTitle.slice(0, 120)}\nExtract the actionable task or event from this cropped screenshot.`
    : 'Extract the actionable task or event from this cropped screenshot.';

  const isGeminiEndpoint =
    parsedEndpoint.url.hostname.includes('generativelanguage.googleapis.com') ||
    parsedEndpoint.url.pathname.includes(':generateContent');

  let fetchUrl = parsedEndpoint.url.toString();
  /** @type {RequestInit} */
  let fetchOptions;

  if (isGeminiEndpoint) {
    if (!parsedEndpoint.url.pathname.includes(':generateContent')) {
      const modelId = (settings.byok_model || 'gemini-2.5-flash').trim();
      fetchUrl = `${parsedEndpoint.url.origin}/v1beta/models/${encodeURIComponent(modelId)}:generateContent`;
    }
    fetchOptions = {
      method: 'POST',
      signal: params.signal,
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': apiKey
      },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: systemPrompt }] },
        contents: [
          {
            role: 'user',
            parts: [
              { text: userText },
              {
                inlineData: {
                  mimeType: imageParts.mimeType,
                  data: imageParts.base64Data
                }
              }
            ]
          }
        ],
        generationConfig: {
          temperature: 0.1,
          responseMimeType: 'application/json'
        }
      })
    };
  } else {
    if (/\/v1\/?$/i.test(parsedEndpoint.url.pathname)) {
      fetchUrl = `${fetchUrl.replace(/\/$/, '')}/chat/completions`;
    }
    fetchOptions = {
      method: 'POST',
      signal: params.signal,
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`
      },
      body: JSON.stringify({
        model: (settings.byok_model || 'gpt-4o-mini').trim(),
        temperature: 0.1,
        response_format: { type: 'json_object' },
        messages: [
          { role: 'system', content: systemPrompt },
          {
            role: 'user',
            content: [
              { type: 'text', text: userText },
              { type: 'image_url', image_url: { url: params.croppedDataUrl } }
            ]
          }
        ]
      })
    };
  }

  const response = await fetchBYOKWithTimeout(fetchUrl, fetchOptions, BYOK_FETCH_TIMEOUT_MS);
  if (!response.ok) {
    throw new Error(`BYOK vision endpoint returned HTTP ${response.status}`);
  }

  const data = await response.json();
  const contentText = isGeminiEndpoint
    ? data?.candidates?.[0]?.content?.parts?.[0]?.text || ''
    : data?.choices?.[0]?.message?.content || '';

  return parseStructuredJSONResponse(contentText);
}

/**
 * Executes the 3-Tier AI Router for Phase 4 Screenshot Region Capture:
 * 1. Tier 1 Multimodal `LanguageModel` (binary `Blob` input)
 * 2. Tier 2 Vision BYOK (if configured & host-permitted)
 * 3. Graceful fallback: routes intersecting DOM text inside the crop box through
 *    `routeSingleCapture`, or prompts calm manual entry when cropping pure graphics offline.
 *
 * @param {{
 *   croppedDataUrl: string,
 *   mimeType?: string,
 *   intersectingText?: string,
 *   verbatimQuote?: string | null,
 *   pageUrl?: string | null,
 *   domain?: string | null,
 *   pageTitle?: string
 * }} cropPayload
 * @param {{
 *   settings?: Partial<typeof DEFAULT_SETTINGS>,
 *   signal?: AbortSignal,
 *   allowDownloadGesture?: boolean,
 *   onDownloadProgress?: (fraction: number) => void,
 *   referenceDate?: Date
 * }} [options]
 * @returns {Promise<{
 *   item: Record<string, any> | null,
 *   tierUsed: 1 | 2 | 3,
 *   tierLabel: string,
 *   fallbackNote: string | null,
 *   multimodalNeedsGesture: boolean
 * }>}
 */
export async function routeImageCapture(cropPayload, options = {}) {
  const settings = { ...DEFAULT_SETTINGS, ...(options.settings || {}) };
  const referenceDate = options.referenceDate instanceof Date ? options.referenceDate : new Date();
  const croppedDataUrl = String(cropPayload?.croppedDataUrl || '');
  const regionText = String(cropPayload?.intersectingText || '').trim();
  const regionBlocks = regionText
    ? regionText.split(/\r?\n+/).map((line) => line.trim()).filter(Boolean)
    : [];

  const canonicalUrl = stripTextDirective(cropPayload?.pageUrl || null);
  const normalizedDomain =
    normalizeDomain(cropPayload?.domain) || normalizeDomain(canonicalUrl);

  let rawItems = null;
  /** @type {1 | 2 | 3} */
  let tierUsed = 3;
  let tierLabel = 'Region text';
  let fallbackNote = null;
  let multimodalNeedsGesture = false;

  if (!settings.force_offline_parser && croppedDataUrl) {
    // Tier 1: Multimodal Chrome Built-in AI
    try {
      const tier1 = await runTier1MultimodalImageAI({
        croppedDataUrl,
        pageTitle: cropPayload?.pageTitle || '',
        referenceDate,
        signal: options.signal,
        allowDownloadGesture: Boolean(options.allowDownloadGesture),
        onDownloadProgress: options.onDownloadProgress
      });
      multimodalNeedsGesture = Boolean(tier1.needsGesture);
      if (tier1.items?.length) {
        rawItems = tier1.items;
        tierUsed = 1;
        tierLabel = 'On-device Vision AI';
      }
    } catch (err) {
      if (isAbortError(err, options.signal)) {
        throw err;
      }
      console.warn('[Ross] Tier 1 Multimodal AI unavailable, falling back:', err?.message || err);
    }

    // Tier 2: Optional Vision BYOK
    if (!rawItems) {
      try {
        const tier2 = await runTier2VisionBYOK({
          croppedDataUrl,
          pageTitle: cropPayload?.pageTitle || '',
          referenceDate,
          settings,
          signal: options.signal
        });
        if (tier2?.items?.length) {
          rawItems = tier2.items;
          tierUsed = 2;
          tierLabel = 'Cloud Vision AI';
          multimodalNeedsGesture = false;
        }
      } catch (err) {
        if (isAbortError(err, options.signal)) {
          throw err;
        }
        console.warn('[Ross] Tier 2 Vision BYOK failed, falling back:', err?.message || err);
      }
    }
  }

  // Tier 3 / Text-Only Hardware Fallback: use intersecting DOM text if available
  if (!rawItems) {
    if (regionText) {
      const textFallback = await routeSingleCapture(regionText, {
        ...options,
        settings
      });
      if (textFallback.item) {
        rawItems = [textFallback.item];
        tierUsed = textFallback.tierUsed;
        tierLabel = `${textFallback.tierLabel} · Region text`;
        fallbackNote = multimodalNeedsGesture
          ? 'Drafted from region text — tap "Analyze image" to run Vision AI.'
          : 'Extracted from text inside your selected region.';
      }
    }

    if (!rawItems) {
      return {
        item: null,
        tierUsed: 3,
        tierLabel: 'Manual entry',
        fallbackNote: multimodalNeedsGesture
          ? 'Tap "Analyze image" to run on-device Vision AI, or type a title below.'
          : 'Vision AI is unavailable offline — enter the details from your snippet below.',
        multimodalNeedsGesture
      };
    }
  }

  const processed = postProcessExtractedItems(rawItems, {
    blocks: regionBlocks,
    sourceUrl: canonicalUrl,
    sourceDomain: normalizedDomain,
    referenceDate,
    defaultPriority: settings.default_priority,
    defaultTags: settings.default_tags,
    tierUsed
  });

  const bestItem = processed[0] || null;
  if (bestItem) {
    // Ensure verbatim quote & hash-aware deep link fall back to the crop box's DOM quote
    const fallbackDomQuote =
      typeof cropPayload?.verbatimQuote === 'string' && cropPayload.verbatimQuote.trim()
        ? cropPayload.verbatimQuote.trim().slice(0, 120)
        : null;

    if (!bestItem.source_quote && fallbackDomQuote) {
      bestItem.source_quote = fallbackDomQuote;
    }
    if (!bestItem.deep_link && canonicalUrl && bestItem.source_quote) {
      bestItem.deep_link = buildTextFragmentUrl(canonicalUrl, bestItem.source_quote);
    }

    // Extra date/time backfill against regionText if Vision AI omitted date/time
    if (regionText && (!bestItem.due_date || !bestItem.due_time)) {
      if (!bestItem.due_date) {
        bestItem.due_date = extractDueDate(regionText, referenceDate).due_date;
      }
      if (!bestItem.due_time) {
        bestItem.due_time = extractDueTime(regionText).due_time;
      }
    }
  }

  return {
    item: bestItem,
    tierUsed,
    tierLabel,
    fallbackNote,
    multimodalNeedsGesture
  };
}
