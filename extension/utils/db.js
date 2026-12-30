/**
 * Project Mike Ross — Local Storage & IndexedDB Layer (Section 4 & Section 6.2)
 *
 * Manages:
 * 1. IndexedDB database `MikeRossDB` (Version 1) with `items` and `sync_queue` object stores.
 * 2. User preferences in `chrome.storage.local` (`settings` key).
 * 3. Canonical URL/SPA-route matching, domain normalization, and WICG Text-Fragment deep links.
 * 4. Indexed queries (`by_domain`, `by_due_date`, `by_status`) for Recall, Badge Radar, and Conflict Radar.
 *
 * Safe to import from both `popup.js` and the MV3 `background.js` service worker.
 */

export const DB_NAME = 'MikeRossDB';
export const DB_VERSION = 1;

export const STORES = Object.freeze({
  ITEMS: 'items',
  SYNC_QUEUE: 'sync_queue'
});

/**
 * Default `chrome.storage.local` settings contract (Section 4.2 + Phase 5 lifecycle & OAuth client IDs).
 */
export const DEFAULT_SETTINGS = Object.freeze({
  ui_mode: 'omnibox',
  default_priority: 'medium',
  default_tags: [],
  auto_badge: true,
  auto_archive_days: 30,
  auto_delete_archived: false,
  force_offline_parser: false,
  byok_enabled: false,
  byok_endpoint: '',
  byok_model: '',
  byok_api_key: '',
  google_client_id: '',
  todoist_client_id: ''
});

const VALID_CAPTURE_TYPES = new Set(['page_scan', 'screenshot', 'voice', 'text']);
const VALID_ITEM_TYPES = new Set(['task', 'event', 'unknown']);
const VALID_PRIORITIES = new Set(['low', 'medium', 'high']);
const VALID_STATUSES = new Set(['open', 'done', 'archived']);

/** Cached connection promise for the current execution context. */
let dbPromise = null;

/**
 * Normalizes a hostname or URL into a clean lowercase domain without leading `www.`
 * so `MikeRossDB`'s `by_domain` index matches consistently.
 *
 * @param {string | null | undefined} domainOrUrl
 * @returns {string | null}
 */
export function normalizeDomain(domainOrUrl) {
  if (typeof domainOrUrl !== 'string' || !domainOrUrl.trim()) {
    return null;
  }
  const trimmed = domainOrUrl.trim();
  try {
    const hostname = trimmed.includes('://')
      ? new URL(trimmed).hostname
      : trimmed.split('/')[0].split(':')[0];
    const clean = hostname.toLowerCase().replace(/^www\./, '').trim();
    return clean || null;
  } catch {
    return null;
  }
}

/**
 * Strips any existing WICG `:text=` / `:~:` fragment directive from a URL while
 * preserving meaningful SPA or section hashes (e.g., Gmail `#inbox/...` or `#week-4`).
 *
 * @param {string | null | undefined} rawUrl
 * @returns {string | null}
 */
export function stripTextDirective(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
    return null;
  }
  const trimmed = rawUrl.trim();
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    const hashIndex = trimmed.indexOf('#');
    if (hashIndex === -1) {
      return trimmed;
    }
    const baseWithoutHash = trimmed.slice(0, hashIndex);
    const rawFragment = trimmed.slice(hashIndex + 1);
    const cleanFragment = rawFragment.split(':~:')[0];
    return cleanFragment ? `${baseWithoutHash}#${cleanFragment}` : baseWithoutHash;
  } catch {
    return null;
  }
}

/**
 * Safeguard #1: Computes a canonical page-matching key for `"On This Page"` & Badge Radar:
 * - Lowercases scheme + normalized hostname (strips leading `www.`).
 * - Normalizes trailing slashes on pathname (`"/syllabus/"` -> `"/syllabus"`).
 * - Strips WICG `:~:text=...` directives AND plain `#section` anchor hashes so opening a
 *   page via `"View on page"` or jumping to an in-page heading still matches `"On This Page"`.
 * - Preserves SPA route hashes containing `'/'` (e.g., Gmail `#inbox/<id>` or `#/board/12`).
 *
 * @param {string | null | undefined} rawUrl
 * @returns {string | null}
 */
export function normalizePageMatchKey(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
    return null;
  }
  const trimmed = rawUrl.trim();
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }

    const host = normalizeDomain(parsed.hostname);
    if (!host) {
      return null;
    }
    const port = parsed.port ? `:${parsed.port}` : '';
    const pathname =
      parsed.pathname.length > 1 ? parsed.pathname.replace(/\/+$/, '') : '/';

    let spaRouteHash = '';
    const hashIndex = trimmed.indexOf('#');
    if (hashIndex !== -1) {
      const rawFragment = trimmed.slice(hashIndex + 1);
      const withoutDirective = rawFragment.split(':~:')[0].trim();
      if (withoutDirective.includes('/')) {
        const cleanRoute =
          withoutDirective.length > 1
            ? withoutDirective.replace(/\/+$/, '')
            : withoutDirective;
        spaRouteHash = `#${cleanRoute}`;
      }
    }

    return `${parsed.protocol.toLowerCase()}//${host}${port}${pathname}${parsed.search}${spaRouteHash}`;
  } catch {
    return null;
  }
}

/**
 * Percent-encodes a quote for WICG Scroll-to-Text-Fragment, explicitly escaping
 * `-`, `,`, and `&` which `encodeURIComponent` leaves raw or treats as delimiters.
 *
 * @param {string} quote
 * @returns {string}
 */
export function encodeTextFragmentValue(quote) {
  return encodeURIComponent(quote.trim())
    .replace(/-/g, '%2D')
    .replace(/,/g, '%2C')
    .replace(/&/g, '%26');
}

/**
 * Builds a hash-aware WICG Text-Fragment deep link:
 * - No existing hash -> `https://site.com/page#:~:text=...`
 * - Existing hash (`#inbox/123` or `#week-4`) -> `https://site.com/page#week-4:~:text=...`
 *
 * @param {string | null | undefined} rawUrl
 * @param {string | null | undefined} quote
 * @returns {string | null}
 */
export function buildTextFragmentUrl(rawUrl, quote) {
  const cleanUrl = stripTextDirective(rawUrl);
  const trimmedQuote = typeof quote === 'string' ? quote.trim() : '';
  if (!cleanUrl || !trimmedQuote) {
    return null;
  }
  const encodedQuote = encodeTextFragmentValue(trimmedQuote.slice(0, 120));
  return cleanUrl.includes('#')
    ? `${cleanUrl}:~:text=${encodedQuote}`
    : `${cleanUrl}#:~:text=${encodedQuote}`;
}

/**
 * Opens (and initializes on first run) `MikeRossDB` v1.
 * Creates both `items` and `sync_queue` stores upfront so later phases never
 * encounter missing object stores on existing unpacked installations.
 *
 * @returns {Promise<IDBDatabase>}
 */
export function openDB() {
  if (dbPromise) {
    return dbPromise;
  }

  dbPromise = new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);

    request.onupgradeneeded = (event) => {
      const db = event.target.result;

      // Section 4.1 — Object Store: `items`
      if (!db.objectStoreNames.contains(STORES.ITEMS)) {
        const itemsStore = db.createObjectStore(STORES.ITEMS, { keyPath: 'id' });
        itemsStore.createIndex('by_domain', 'source_domain', { unique: false });
        itemsStore.createIndex('by_url', 'source_url', { unique: false });
        itemsStore.createIndex('by_due_date', 'due_date', { unique: false });
        itemsStore.createIndex('by_status', 'status', { unique: false });
      }

      // Section 4.1 — Object Store: `sync_queue` (used starting Phase 5)
      if (!db.objectStoreNames.contains(STORES.SYNC_QUEUE)) {
        const syncStore = db.createObjectStore(STORES.SYNC_QUEUE, { keyPath: 'id' });
        syncStore.createIndex('by_status', 'status', { unique: false });
        syncStore.createIndex('by_next_retry', 'next_retry_at', { unique: false });
      }
    };

    request.onsuccess = () => {
      const db = request.result;

      db.onversionchange = () => {
        db.close();
        dbPromise = null;
      };

      db.onclose = () => {
        dbPromise = null;
      };

      resolve(db);
    };

    request.onerror = () => {
      dbPromise = null;
      reject(request.error || new Error('Failed to open local Ross storage.'));
    };

    request.onblocked = () => {
      dbPromise = null;
      reject(new Error('Local Ross storage is busy in another open tab.'));
    };
  });

  return dbPromise;
}

/**
 * Opens an `IDBTransaction` on `MikeRossDB`, automatically resetting `dbPromise`
 * and re-opening a fresh handle if the cached `IDBDatabase` connection was closed
 * unexpectedly by the browser.
 *
 * @param {string | string[]} storeNames
 * @param {IDBTransactionMode} [mode]
 * @returns {Promise<IDBTransaction>}
 */
export async function openTransaction(storeNames, mode = 'readonly') {
  let db = await openDB();
  try {
    return db.transaction(storeNames, mode);
  } catch {
    dbPromise = null;
    try {
      db.close();
    } catch {
      // Ignore already-closed connection handle
    }
    db = await openDB();
    return db.transaction(storeNames, mode);
  }
}

/**
 * Normalizes and validates an item object against the Section 4.1 schema.
 *
 * @param { Partial<Record<string, any>> } input
 * @param { Record<string, any> | null } existing
 * @returns { Record<string, any> }
 */
export function normalizeItemRecord(input = {}, existing = null) {
  const merged = existing ? { ...existing, ...input } : { ...input };

  const rawTitle = typeof merged.title === 'string' ? merged.title.trim() : '';
  if (!rawTitle) {
    throw new Error('Item title is required.');
  }
  const title = rawTitle.slice(0, 60);

  const captureType = VALID_CAPTURE_TYPES.has(merged.capture_type)
    ? merged.capture_type
    : 'text';

  const itemType = VALID_ITEM_TYPES.has(merged.item_type)
    ? merged.item_type
    : 'task';

  const priority = VALID_PRIORITIES.has(merged.priority)
    ? merged.priority
    : 'medium';

  const status = VALID_STATUSES.has(merged.status)
    ? merged.status
    : 'open';

  const rawDesc = typeof merged.description === 'string' ? merged.description.trim() : '';
  const description = rawDesc ? rawDesc.slice(0, 200) : null;

  const dueDate =
    typeof merged.due_date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(merged.due_date.trim())
      ? merged.due_date.trim()
      : null;

  const dueTime =
    typeof merged.due_time === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(merged.due_time.trim())
      ? merged.due_time.trim()
      : null;

  let durationMinutes = null;
  if (typeof merged.duration_minutes === 'number' && Number.isFinite(merged.duration_minutes) && merged.duration_minutes > 0) {
    durationMinutes = Math.round(merged.duration_minutes);
  } else if (itemType === 'event') {
    // Section 4.1: Default 60 minutes for events if unspecified.
    durationMinutes = 60;
  }

  const tags = Array.isArray(merged.tags)
    ? [...new Set(merged.tags.map((t) => String(t).trim().replace(/^#+/, '').toLowerCase()).filter(Boolean))]
    : [];

  const subtasks = Array.isArray(merged.subtasks)
    ? merged.subtasks.map((s) => String(s).trim()).filter(Boolean).slice(0, 10)
    : [];

  const sourceUrl = stripTextDirective(merged.source_url);
  const sourceDomain = normalizeDomain(merged.source_domain) || normalizeDomain(sourceUrl);

  const rawQuote = typeof merged.source_quote === 'string' ? merged.source_quote.trim() : '';
  const sourceQuote = rawQuote ? rawQuote.slice(0, 120) : null;

  let deepLink = null;
  if (typeof merged.deep_link === 'string' && merged.deep_link.trim()) {
    try {
      const parsedDeep = new URL(merged.deep_link.trim());
      if (parsedDeep.protocol === 'http:' || parsedDeep.protocol === 'https:') {
        deepLink = merged.deep_link.trim();
      }
    } catch {
      deepLink = null;
    }
  } else if (sourceUrl && sourceQuote) {
    deepLink = buildTextFragmentUrl(sourceUrl, sourceQuote);
  }

  const rawConfidence = typeof merged.confidence === 'number' && Number.isFinite(merged.confidence)
    ? merged.confidence
    : 1.0;
  const confidence = Math.min(1, Math.max(0, Number(rawConfidence.toFixed(2))));

  const createdAt =
    existing?.created_at ||
    (typeof merged.created_at === 'string' && merged.created_at
      ? merged.created_at
      : new Date().toISOString());

  let completedAt = null;
  if (status === 'done') {
    if (existing?.status === 'done' && existing?.completed_at) {
      completedAt = existing.completed_at;
    } else if (typeof merged.completed_at === 'string' && merged.completed_at) {
      completedAt = merged.completed_at;
    } else {
      completedAt = new Date().toISOString();
    }
  } else if (status === 'archived') {
    completedAt =
      (typeof merged.completed_at === 'string' && merged.completed_at) ||
      existing?.completed_at ||
      null;
  }

  return {
    id: existing?.id || (typeof merged.id === 'string' && merged.id ? merged.id : crypto.randomUUID()),
    capture_type: captureType,
    item_type: itemType,
    title,
    description,
    priority,
    due_date: dueDate,
    due_time: dueTime,
    duration_minutes: durationMinutes,
    tags,
    subtasks,
    source_url: sourceUrl,
    source_domain: sourceDomain,
    source_quote: sourceQuote,
    deep_link: deepLink,
    confidence,
    status,
    synced_to_calendar: Boolean(merged.synced_to_calendar),
    synced_to_todoist: Boolean(merged.synced_to_todoist),
    calendar_event_id: typeof merged.calendar_event_id === 'string' && merged.calendar_event_id ? merged.calendar_event_id : null,
    todoist_task_id: typeof merged.todoist_task_id === 'string' && merged.todoist_task_id ? merged.todoist_task_id : null,
    completed_at: completedAt,
    created_at: createdAt
  };
}

/**
 * Sorts items for display:
 * 1. Open items before completed/archived items.
 * 2. Dated items ascending by `due_date` + `due_time` (undated after dated).
 * 3. Newest `created_at` first as tie-breaker.
 *
 * @param {Array<Record<string, any>>} items
 * @returns {Array<Record<string, any>>}
 */
export function sortItems(items) {
  return [...items].sort((a, b) => {
    const aOpen = a.status === 'open' ? 0 : 1;
    const bOpen = b.status === 'open' ? 0 : 1;
    if (aOpen !== bOpen) {
      return aOpen - bOpen;
    }

    if (a.due_date && b.due_date) {
      const aKey = `${a.due_date}T${a.due_time || '23:59'}`;
      const bKey = `${b.due_date}T${b.due_time || '23:59'}`;
      if (aKey !== bKey) {
        return aKey.localeCompare(bKey);
      }
    } else if (a.due_date && !b.due_date) {
      return -1;
    } else if (!a.due_date && b.due_date) {
      return 1;
    }

    return String(b.created_at || '').localeCompare(String(a.created_at || ''));
  });
}

/**
 * Inserts a new item into `MikeRossDB.items`.
 *
 * @param {Partial<Record<string, any>>} draft
 * @returns {Promise<Record<string, any>>}
 */
export async function addItem(draft) {
  const record = normalizeItemRecord(draft, null);
  const tx = await openTransaction(STORES.ITEMS, 'readwrite');

  return new Promise((resolve, reject) => {
    const store = tx.objectStore(STORES.ITEMS);
    store.add(record);

    tx.oncomplete = () => resolve(record);
    tx.onerror = () => reject(tx.error || new Error('Failed to add item to IndexedDB.'));
    tx.onabort = () => reject(tx.error || new Error('IndexedDB add transaction aborted.'));
  });
}

/**
 * Atomically inserts multiple items into `MikeRossDB.items` in one transaction.
 *
 * @param {Array<Partial<Record<string, any>>>} drafts
 * @returns {Promise<Array<Record<string, any>>>}
 */
export async function addItemsBatch(drafts) {
  if (!Array.isArray(drafts) || drafts.length === 0) {
    return [];
  }
  const records = drafts.map((draft) => normalizeItemRecord(draft, null));
  const tx = await openTransaction(STORES.ITEMS, 'readwrite');

  return new Promise((resolve, reject) => {
    const store = tx.objectStore(STORES.ITEMS);

    for (const record of records) {
      store.add(record);
    }

    tx.oncomplete = () => resolve(records);
    tx.onerror = () => reject(tx.error || new Error('Failed to batch-save items to IndexedDB.'));
    tx.onabort = () => reject(tx.error || new Error('IndexedDB batch add transaction aborted.'));
  });
}

/**
 * Fetches a single item by UUID `id`.
 *
 * @param {string} id
 * @returns {Promise<Record<string, any> | null>}
 */
export async function getItem(id) {
  if (!id || typeof id !== 'string') {
    return null;
  }
  const tx = await openTransaction(STORES.ITEMS, 'readonly');

  return new Promise((resolve, reject) => {
    const request = tx.objectStore(STORES.ITEMS).get(id);

    request.onsuccess = () => resolve(request.result || null);
    request.onerror = () => reject(request.error || new Error('Failed to read item from IndexedDB.'));
  });
}

/**
 * Retrieves items from `MikeRossDB.items`.
 * Never passes `null` into `IDBKeyRange.only()` (nullable keys are omitted from indexes).
 *
 * @param {{ status?: 'open' | 'done' | 'archived' }} [filter]
 * @returns {Promise<Array<Record<string, any>>>}
 */
export async function getAllItems(filter = {}) {
  const tx = await openTransaction(STORES.ITEMS, 'readonly');

  return new Promise((resolve, reject) => {
    const store = tx.objectStore(STORES.ITEMS);

    let request;
    if (typeof filter.status === 'string' && VALID_STATUSES.has(filter.status)) {
      const index = store.index('by_status');
      request = index.getAll(IDBKeyRange.only(filter.status));
    } else {
      request = store.getAll();
    }

    request.onsuccess = () => resolve(sortItems(request.result || []));
    request.onerror = () => reject(request.error || new Error('Failed to query items from IndexedDB.'));
  });
}

/**
 * Queries `MikeRossDB.items` via the `by_due_date` index for open items on `dueDate`.
 * Used by Conflict Radar (`utils/conflict_radar.js`).
 *
 * @param {string} dueDate `YYYY-MM-DD`
 * @returns {Promise<Array<Record<string, any>>>}
 */
export async function getOpenItemsByDueDate(dueDate) {
  if (typeof dueDate !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(dueDate.trim())) {
    return [];
  }
  const cleanDate = dueDate.trim();
  const tx = await openTransaction(STORES.ITEMS, 'readonly');

  return new Promise((resolve, reject) => {
    const index = tx.objectStore(STORES.ITEMS).index('by_due_date');
    const request = index.getAll(IDBKeyRange.only(cleanDate));

    request.onsuccess = () => {
      const openOnly = (request.result || []).filter((item) => item.status === 'open');
      resolve(sortItems(openOnly));
    };
    request.onerror = () => reject(request.error || new Error('Failed to query by_due_date index.'));
  });
}

/**
 * Partitions an array of items into `"On This Page"` vs `"Also on {domain}"` for a given tab URL,
 * deduplicating strictly by `item.id`.
 *
 * @param {Array<Record<string, any>>} candidateItems
 * @param {string | null | undefined} tabUrl
 * @returns {{
 *   domain: string | null,
 *   pageKey: string | null,
 *   pageItems: Array<Record<string, any>>,
 *   siteItems: Array<Record<string, any>>,
 *   badgeCount: number
 * }}
 */
export function partitionItemsForUrlContext(candidateItems, tabUrl) {
  const domain = normalizeDomain(tabUrl);
  const pageKey = normalizePageMatchKey(tabUrl);
  if (!domain || !pageKey || !Array.isArray(candidateItems)) {
    return {
      domain: null,
      pageKey: null,
      pageItems: [],
      siteItems: [],
      badgeCount: 0
    };
  }

  const seenIds = new Set();
  const pageItems = [];
  const siteItems = [];

  for (const item of sortItems(candidateItems)) {
    if (!item || item.status !== 'open' || seenIds.has(item.id)) {
      continue;
    }

    const itemDomain = normalizeDomain(item.source_domain) || normalizeDomain(item.source_url);
    if (itemDomain !== domain) {
      continue;
    }

    seenIds.add(item.id);
    const itemPageKey = normalizePageMatchKey(item.source_url);
    if (itemPageKey && itemPageKey === pageKey) {
      pageItems.push(item);
    } else {
      siteItems.push(item);
    }
  }

  // Prioritize exact-page count when present; fall back to domain count on site root/other pages.
  const badgeCount = pageItems.length > 0 ? pageItems.length : siteItems.length;

  return {
    domain,
    pageKey,
    pageItems,
    siteItems,
    badgeCount
  };
}

/**
 * Safeguard #1: Queries `MikeRossDB` via `by_domain` (with legacy `www.` + empty-domain fallback)
 * and partitions open commitments into `"On This Page"` (`pageItems`) vs `"Also on {domain}"` (`siteItems`).
 *
 * @param {string | null | undefined} tabUrl
 * @returns {Promise<ReturnType<typeof partitionItemsForUrlContext>>}
 */
export async function getOpenItemsForContext(tabUrl) {
  const domain = normalizeDomain(tabUrl);
  const pageKey = normalizePageMatchKey(tabUrl);
  if (!domain || !pageKey) {
    return {
      domain: null,
      pageKey: null,
      pageItems: [],
      siteItems: [],
      badgeCount: 0
    };
  }

  const tx = await openTransaction(STORES.ITEMS, 'readonly');

  return new Promise((resolve, reject) => {
    const store = tx.objectStore(STORES.ITEMS);
    const domainIndex = store.index('by_domain');

    const exactDomainReq = domainIndex.getAll(IDBKeyRange.only(domain));
    const wwwDomainReq = domainIndex.getAll(IDBKeyRange.only(`www.${domain}`));

    let domainMatches = [];
    let fallbackOpenMatches = [];

    exactDomainReq.onsuccess = () => {
      domainMatches.push(...(exactDomainReq.result || []));
    };

    wwwDomainReq.onsuccess = () => {
      domainMatches.push(...(wwwDomainReq.result || []));

      // Fallback if any legacy open item was saved with source_url but empty source_domain
      if (domainMatches.length === 0) {
        const openReq = store.index('by_status').getAll(IDBKeyRange.only('open'));
        openReq.onsuccess = () => {
          fallbackOpenMatches = openReq.result || [];
        };
      }
    };

    tx.oncomplete = () => {
      const combined = domainMatches.length > 0 ? domainMatches : fallbackOpenMatches;
      resolve(partitionItemsForUrlContext(combined, tabUrl));
    };

    tx.onerror = () => {
      reject(tx.error || new Error('Failed to query contextual items from IndexedDB.'));
    };
  });
}

/**
 * Updates fields on an existing item inside a single atomic `readwrite` transaction.
 *
 * @param {string} id
 * @param {Partial<Record<string, any>>} updates
 * @returns {Promise<Record<string, any>>}
 */
export async function updateItem(id, updates) {
  if (!id || typeof id !== 'string') {
    throw new Error('Valid item id is required for updateItem.');
  }
  const tx = await openTransaction(STORES.ITEMS, 'readwrite');

  return new Promise((resolve, reject) => {
    const store = tx.objectStore(STORES.ITEMS);
    const getReq = store.get(id);
    let updatedRecord = null;

    getReq.onsuccess = () => {
      const existing = getReq.result;
      if (!existing) {
        tx.abort();
        reject(new Error(`Item not found: ${id}`));
        return;
      }

      try {
        updatedRecord = normalizeItemRecord(updates, existing);
        store.put(updatedRecord);
      } catch (validationErr) {
        tx.abort();
        reject(validationErr);
      }
    };

    getReq.onerror = () => reject(getReq.error || new Error('Failed to load item for update.'));
    tx.oncomplete = () => {
      if (updatedRecord) {
        resolve(updatedRecord);
      }
    };
    tx.onerror = () => reject(tx.error || new Error('Failed to update item in IndexedDB.'));
  });
}

/**
 * Permanently deletes an item from `MikeRossDB.items` AND removes any
 * associated `sync_queue` entries in the same atomic transaction.
 *
 * @param {string} id
 * @returns {Promise<void>}
 */
export async function deleteItem(id) {
  if (!id || typeof id !== 'string') {
    throw new Error('Valid item id is required for deleteItem.');
  }
  const tx = await openTransaction([STORES.ITEMS, STORES.SYNC_QUEUE], 'readwrite');

  return new Promise((resolve, reject) => {
    tx.objectStore(STORES.ITEMS).delete(id);

    const syncStore = tx.objectStore(STORES.SYNC_QUEUE);
    const cursorReq = syncStore.openCursor();
    cursorReq.onsuccess = () => {
      const cursor = cursorReq.result;
      if (cursor) {
        if (cursor.value?.item_id === id) {
          cursor.delete();
        }
        cursor.continue();
      }
    };

    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error || new Error('Failed to delete item from IndexedDB.'));
    tx.onabort = () => reject(tx.error || new Error('IndexedDB delete transaction aborted.'));
  });
}

/**
 * Retrieves all records from `MikeRossDB.sync_queue`.
 *
 * @returns {Promise<Array<Record<string, any>>>}
 */
export async function getAllSyncQueueEntries() {
  const tx = await openTransaction(STORES.SYNC_QUEUE, 'readonly');

  return new Promise((resolve, reject) => {
    const req = tx.objectStore(STORES.SYNC_QUEUE).getAll();

    req.onsuccess = () => resolve(req.result || []);
    req.onerror = () => reject(req.error || new Error('Failed to read sync_queue.'));
  });
}

/**
 * Phase 5: Runs 30-day automatic lifecycle maintenance on completed items:
 * - Default (`deleteInstead = false`): transitions `done` items older than `maxAgeDays`
 *   to non-destructive `status: 'archived'`.
 * - Opt-in (`deleteInstead = true`): permanently removes `done` and `archived` items
 *   older than `maxAgeDays` (plus any associated `sync_queue` rows).
 *
 * @param {{
 *   maxAgeDays?: number,
 *   deleteInstead?: boolean,
 *   now?: Date
 * }} [options]
 * @returns {Promise<{ archivedCount: number, deletedCount: number }>}
 */
export async function runStaleItemsMaintenance(options = {}) {
  const maxAgeDays =
    typeof options.maxAgeDays === 'number' && options.maxAgeDays > 0
      ? options.maxAgeDays
      : 30;
  const deleteInstead = Boolean(options.deleteInstead);
  const nowMs = (options.now instanceof Date ? options.now : new Date()).getTime();
  const cutoffMs = nowMs - maxAgeDays * 86400000;

  const tx = await openTransaction([STORES.ITEMS, STORES.SYNC_QUEUE], 'readwrite');

  return new Promise((resolve, reject) => {
    const itemsStore = tx.objectStore(STORES.ITEMS);
    const syncStore = tx.objectStore(STORES.SYNC_QUEUE);

    let archivedCount = 0;
    let deletedCount = 0;
    const deletedIds = new Set();

    const req = itemsStore.getAll();
    req.onsuccess = () => {
      const all = req.result || [];
      for (const item of all) {
        if (!item) {
          continue;
        }
        const isEligibleStatus = deleteInstead
          ? item.status === 'done' || item.status === 'archived'
          : item.status === 'done';
        if (!isEligibleStatus) {
          continue;
        }

        const stamp = Date.parse(item.completed_at || item.created_at || '');
        if (!Number.isFinite(stamp) || stamp > cutoffMs) {
          continue;
        }

        if (deleteInstead) {
          itemsStore.delete(item.id);
          deletedIds.add(item.id);
          deletedCount += 1;
        } else {
          itemsStore.put({
            ...item,
            status: 'archived'
          });
          archivedCount += 1;
        }
      }

      if (deletedIds.size > 0) {
        const syncCursorReq = syncStore.openCursor();
        syncCursorReq.onsuccess = () => {
          const cursor = syncCursorReq.result;
          if (cursor) {
            if (deletedIds.has(cursor.value?.item_id)) {
              cursor.delete();
            }
            cursor.continue();
          }
        };
      }
    };

    tx.oncomplete = () => resolve({ archivedCount, deletedCount });
    tx.onerror = () => reject(tx.error || new Error('Maintenance transaction failed.'));
    tx.onabort = () => reject(tx.error || new Error('Maintenance transaction aborted.'));
  });
}

/**
 * Builds a portable, secret-sanitized JSON backup object for **Export JSON**.
 * Never exports `byok_api_key` or OAuth access tokens.
 *
 * @returns {Promise<Record<string, any>>}
 */
export async function buildSanitizedExportPayload() {
  const [items, syncQueue, rawSettings] = await Promise.all([
    getAllItems(),
    getAllSyncQueueEntries(),
    getSettings()
  ]);

  const sanitizedSettings = {
    ui_mode: rawSettings.ui_mode === 'classic' ? 'classic' : 'omnibox',
    default_priority: rawSettings.default_priority,
    default_tags: rawSettings.default_tags,
    auto_badge: rawSettings.auto_badge,
    auto_archive_days: rawSettings.auto_archive_days,
    auto_delete_archived: rawSettings.auto_delete_archived,
    force_offline_parser: rawSettings.force_offline_parser,
    byok_enabled: Boolean(rawSettings.byok_enabled),
    byok_endpoint: rawSettings.byok_endpoint || '',
    byok_model: rawSettings.byok_model || ''
  };

  return {
    schema: 'ross-export',
    version: '3.0.0',
    exported_at: new Date().toISOString(),
    counts: {
      total_items: items.length,
      open_items: items.filter((i) => i.status === 'open').length,
      done_items: items.filter((i) => i.status === 'done').length,
      archived_items: items.filter((i) => i.status === 'archived').length
    },
    settings: sanitizedSettings,
    items,
    sync_queue: syncQueue
  };
}

/**
 * Safeguard #4: Clears `items` and `sync_queue` via an atomic `readwrite`
 * `objectStore.clear()` transaction (never `indexedDB.deleteDatabase()`, which
 * triggers `onblocked` hangs when both popup and service worker hold connections).
 *
 * @returns {Promise<void>}
 */
export async function wipeAllIndexedDBStores() {
  const tx = await openTransaction([STORES.ITEMS, STORES.SYNC_QUEUE], 'readwrite');

  return new Promise((resolve, reject) => {
    tx.objectStore(STORES.ITEMS).clear();
    tx.objectStore(STORES.SYNC_QUEUE).clear();

    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error || new Error('Failed to clear local Ross storage.'));
    tx.onabort = () => reject(tx.error || new Error('Local Ross storage clear aborted.'));
  });
}

/**
 * Reads user settings from `chrome.storage.local`, merged with `DEFAULT_SETTINGS`.
 *
 * @returns {Promise<typeof DEFAULT_SETTINGS>}
 */
export async function getSettings() {
  if (typeof chrome === 'undefined' || !chrome.storage?.local) {
    return { ...DEFAULT_SETTINGS };
  }
  const stored = await chrome.storage.local.get('settings');
  const existing = stored?.settings && typeof stored.settings === 'object' ? stored.settings : {};
  const merged = { ...DEFAULT_SETTINGS, ...existing };
  merged.ui_mode = merged.ui_mode === 'classic' ? 'classic' : 'omnibox';
  return merged;
}

/**
 * Updates user settings in `chrome.storage.local` without clobbering unspecified keys.
 *
 * @param {Partial<typeof DEFAULT_SETTINGS>} updates
 * @returns {Promise<typeof DEFAULT_SETTINGS>}
 */
export async function saveSettings(updates = {}) {
  const current = await getSettings();
  const merged = { ...DEFAULT_SETTINGS, ...current, ...updates };
  merged.ui_mode = merged.ui_mode === 'classic' ? 'classic' : 'omnibox';
  if (typeof chrome !== 'undefined' && chrome.storage?.local) {
    await chrome.storage.local.set({ settings: merged });
  }
  return merged;
}
