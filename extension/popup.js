/**
 * Project Mike Ross — Tailored Minimalist Popup Controller (Phase 1)
 *
 * Implements:
 * - iOS-style capsule segmented navigation (`Scan Page`, `Clip`, `Recall`, `Briefing`)
 * - Effortless progressive-disclosure capture (`"Remind me to..."` + live preview chips + `"Edit details"`)
 * - Natural human date/time formatting (`Tomorrow · 5:00 PM`) and zero duplicate raw-input lines
 * - Full IndexedDB CRUD (`addItem`, `getAllItems`, `updateItem`, `deleteItem`)
 * - Warning-free Chrome Built-in AI (`LanguageModel.availability`) probe with explicit `en` I/O languages
 */

import {
  addItem,
  deleteItem,
  getAllItems,
  getSettings,
  saveSettings,
  updateItem
} from './utils/db.js';
import {
  extractTags,
  formatLocalDate,
  parseTextDeterministically
} from './utils/deterministic_parser.js';

/**
 * Explicit input/output language options required by Chrome's Prompt API
 * so `LanguageModel.availability(...)` never logs a missing-output-language warning.
 */
const AI_LANGUAGE_OPTIONS = Object.freeze({
  expectedInputs: [{ type: 'text', languages: ['en'] }],
  expectedOutputs: [{ type: 'text', languages: ['en'] }]
});

const state = {
  activeTab: 'clip',
  detailsOpen: false,
  detailsManuallyEdited: false,
  items: [],
  settings: null,
  draftConfidence: 1.0,
  draftTags: [],
  draftSourceQuote: null,
  recallQuery: ''
};

const dom = {
  settingsToggle: document.getElementById('settings-toggle'),
  settingsPanel: document.getElementById('settings-panel'),
  settingDefaultPriority: document.getElementById('setting-default-priority'),
  aiStatusBadge: document.getElementById('ai-status-badge'),

  tabButtons: Array.from(document.querySelectorAll('.capsule-tab[data-tab]')),
  tabPanels: Array.from(document.querySelectorAll('.tab-panel[data-panel]')),
  briefingCount: document.getElementById('briefing-count'),
  jumpToClipBtn: document.getElementById('jump-to-clip-btn'),

  itemForm: document.getElementById('item-form'),
  quickCaptureInput: document.getElementById('quick-capture-input'),
  previewChips: document.getElementById('preview-chips'),
  toggleDetailsBtn: document.getElementById('toggle-details-btn'),
  toggleDetailsLabel: document.getElementById('toggle-details-label'),
  clearDraftBtn: document.getElementById('clear-draft-btn'),
  detailsDrawer: document.getElementById('details-drawer'),

  fieldTitle: document.getElementById('field-title'),
  fieldType: document.getElementById('field-type'),
  fieldPriority: document.getElementById('field-priority'),
  fieldDueDate: document.getElementById('field-due-date'),
  fieldDueTime: document.getElementById('field-due-time'),
  fieldNotes: document.getElementById('field-notes'),
  formFeedback: document.getElementById('form-feedback'),

  clipSavedSummary: document.getElementById('clip-saved-summary'),
  clipItemsList: document.getElementById('clip-items-list'),

  recallSearchInput: document.getElementById('recall-search-input'),
  recallItemsList: document.getElementById('recall-items-list'),

  statOpen: document.getElementById('stat-open'),
  statToday: document.getElementById('stat-today'),
  statDone: document.getElementById('stat-done'),
  briefingItemsList: document.getElementById('briefing-items-list')
};

/**
 * Safely checks Chrome Built-in AI (`LanguageModel`) availability with explicit
 * English input/output descriptors, returning a friendly human label.
 *
 * @returns {Promise<string>}
 */
async function detectBuiltInAIStatus() {
  try {
    if (
      typeof globalThis.LanguageModel !== 'undefined' &&
      typeof globalThis.LanguageModel.availability === 'function'
    ) {
      const status = await globalThis.LanguageModel.availability(AI_LANGUAGE_OPTIONS);
      if (status === 'available' || status === 'readily') {
        return 'On-device AI ready';
      }
      if (status === 'downloadable' || status === 'downloading' || status === 'after-download') {
        return 'On-device AI available';
      }
    }
  } catch {
    // Fall through quietly to local parser floor.
  }

  return 'Instant local parser';
}

/**
 * Formats a 24-hour `"HH:MM"` string into natural 12-hour clock text (`"5:00 PM"`).
 *
 * @param {string | null} time24
 * @returns {string | null}
 */
function formatTime12h(time24) {
  if (!time24 || !/^([01]\d|2[0-3]):([0-5]\d)$/.test(time24)) {
    return null;
  }
  const [hourStr, minuteStr] = time24.split(':');
  let hours = Number(hourStr);
  const meridiem = hours >= 12 ? 'PM' : 'AM';
  hours = hours % 12 || 12;
  return `${hours}:${minuteStr} ${meridiem}`;
}

/**
 * Parses a `"YYYY-MM-DD"` string into a local midnight Date object.
 *
 * @param {string} isoDate
 * @returns {Date | null}
 */
function parseLocalISODate(isoDate) {
  if (!isoDate || !/^\d{4}-\d{2}-\d{2}$/.test(isoDate)) {
    return null;
  }
  const [y, m, d] = isoDate.split('-').map(Number);
  return new Date(y, m - 1, d);
}

/**
 * Formats a `"YYYY-MM-DD"` date + optional `"HH:MM"` time into human-centric copy
 * (`"Tomorrow · 5:00 PM"`, `"Today"`, `"Fri, Jan 2 · 9:30 AM"`).
 *
 * @param {string | null} dueDate
 * @param {string | null} dueTime
 * @returns {{ label: string | null, isOverdue: boolean }}
 */
function formatNaturalSchedule(dueDate, dueTime) {
  const timeLabel = formatTime12h(dueTime);
  if (!dueDate && !timeLabel) {
    return { label: null, isOverdue: false };
  }

  const now = new Date();
  const todayMidnight = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  let dateLabel = null;
  let isOverdue = false;

  if (dueDate) {
    const targetDate = parseLocalISODate(dueDate);
    if (targetDate) {
      const dayDiff = Math.round((targetDate - todayMidnight) / 86400000);

      if (dayDiff === 0) {
        dateLabel = 'Today';
        if (dueTime) {
          const [h, m] = dueTime.split(':').map(Number);
          const dueDateTime = new Date(now.getFullYear(), now.getMonth(), now.getDate(), h, m);
          isOverdue = dueDateTime < now;
        }
      } else if (dayDiff === 1) {
        dateLabel = 'Tomorrow';
      } else if (dayDiff === -1) {
        dateLabel = 'Yesterday';
        isOverdue = true;
      } else if (dayDiff > 1 && dayDiff <= 6) {
        dateLabel = new Intl.DateTimeFormat('en-US', {
          weekday: 'short',
          month: 'short',
          day: 'numeric'
        }).format(targetDate);
      } else {
        const sameYear = targetDate.getFullYear() === todayMidnight.getFullYear();
        dateLabel = new Intl.DateTimeFormat(
          'en-US',
          sameYear
            ? { month: 'short', day: 'numeric' }
            : { month: 'short', day: 'numeric', year: 'numeric' }
        ).format(targetDate);
        isOverdue = dayDiff < 0;
      }
    }
  }

  const combined =
    dateLabel && timeLabel
      ? `${dateLabel} · ${timeLabel}`
      : dateLabel || timeLabel;

  return { label: combined, isOverdue };
}

/**
 * Strips standalone `#hashtag` tokens from user notes so tags render cleanly as chips
 * without leaving redundant `#tag` text lines underneath the title.
 *
 * @param {string} rawNotes
 * @returns {string | null}
 */
function cleanUserNotes(rawNotes) {
  if (!rawNotes) {
    return null;
  }
  const withoutTags = rawNotes
    .replace(/(?:^|\s)#[a-z0-9_-]{1,24}\b/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return withoutTags ? withoutTags.slice(0, 200) : null;
}

/**
 * Switches the active navigation tab.
 *
 * @param {'scan' | 'clip' | 'recall' | 'briefing'} tabName
 */
function setActiveTab(tabName) {
  state.activeTab = tabName;

  for (const btn of dom.tabButtons) {
    const isTarget = btn.dataset.tab === tabName;
    btn.classList.toggle('is-active', isTarget);
    btn.setAttribute('aria-selected', String(isTarget));
  }

  for (const panel of dom.tabPanels) {
    panel.hidden = panel.dataset.panel !== tabName;
  }
}

/**
 * Expands or collapses the `"Edit details"` progressive disclosure drawer.
 *
 * @param {boolean} open
 */
function setDetailsDrawerOpen(open) {
  state.detailsOpen = open;
  dom.detailsDrawer.hidden = !open;
  dom.toggleDetailsBtn.setAttribute('aria-expanded', String(open));
  dom.toggleDetailsLabel.textContent = open ? 'Hide details' : 'Edit details';
}

/**
 * Shows subtle inline feedback inside the capture card.
 *
 * @param {string} message
 * @param {boolean} [isError=false]
 */
let feedbackTimer = null;
function showFormFeedback(message, isError = false) {
  if (feedbackTimer) {
    clearTimeout(feedbackTimer);
  }
  dom.formFeedback.textContent = message;
  dom.formFeedback.classList.toggle('is-error', isError);
  dom.formFeedback.hidden = false;

  if (!isError) {
    feedbackTimer = setTimeout(() => {
      dom.formFeedback.hidden = true;
    }, 2200);
  }
}

/**
 * Renders live parsed preview chips (`Tomorrow · 5:00 PM`, `High`, `#legal`)
 * from the current draft fields so quick captures give instant visual confirmation.
 */
function renderDraftPreviewChips() {
  dom.previewChips.replaceChildren();

  const hasAnyInput = Boolean(
    dom.quickCaptureInput.value.trim() ||
    dom.fieldTitle.value.trim() ||
    dom.fieldDueDate.value ||
    dom.fieldDueTime.value ||
    dom.fieldNotes.value.trim()
  );
  dom.clearDraftBtn.hidden = !hasAnyInput;

  if (!hasAnyInput) {
    dom.previewChips.hidden = true;
    return;
  }

  const chips = [];
  const defaultPriority = state.settings?.default_priority || 'medium';
  const schedule = formatNaturalSchedule(
    dom.fieldDueDate.value || null,
    dom.fieldDueTime.value || null
  );

  if (schedule.label) {
    chips.push({ text: schedule.label, className: 'chip chip-schedule' });
  }

  if (dom.fieldType.value === 'event') {
    chips.push({ text: 'Event', className: 'chip' });
  }

  const priority = dom.fieldPriority.value;
  if (priority === 'high') {
    chips.push({ text: 'High', className: 'chip chip-high' });
  } else if (priority === 'low' && defaultPriority !== 'low') {
    chips.push({ text: 'Low', className: 'chip chip-low' });
  }

  const allTags = extractTags(
    `${dom.quickCaptureInput.value} ${dom.fieldNotes.value}`,
    state.draftTags
  );
  for (const tag of allTags) {
    chips.push({ text: `#${tag}`, className: 'chip chip-tag' });
  }

  if (!chips.length) {
    dom.previewChips.hidden = true;
    return;
  }

  const fragment = document.createDocumentFragment();
  for (const chipData of chips) {
    const span = document.createElement('span');
    span.className = chipData.className;
    span.textContent = chipData.text;
    fragment.appendChild(span);
  }
  dom.previewChips.appendChild(fragment);
  dom.previewChips.hidden = false;
}

/**
 * Live-parses `"Remind me to..."` keystrokes into the draft fields & preview chips.
 */
function syncQuickCaptureDraft() {
  const raw = dom.quickCaptureInput.value.trim();

  if (!raw) {
    if (!state.detailsManuallyEdited) {
      dom.fieldTitle.value = '';
      dom.fieldType.value = 'task';
      dom.fieldPriority.value = state.settings?.default_priority || 'medium';
      dom.fieldDueDate.value = '';
      dom.fieldDueTime.value = '';
      dom.fieldNotes.value = '';
      state.draftTags = [];
      state.draftSourceQuote = null;
      state.draftConfidence = 1.0;
    }
    renderDraftPreviewChips();
    return;
  }

  const parsed = parseTextDeterministically(raw, {
    defaultPriority: state.settings?.default_priority || 'medium',
    defaultTags: state.settings?.default_tags || []
  });

  if (!parsed) {
    return;
  }

  if (!state.detailsManuallyEdited) {
    dom.fieldTitle.value = parsed.title;
    dom.fieldType.value = parsed.item_type;
    dom.fieldPriority.value = parsed.priority;
    dom.fieldDueDate.value = parsed.due_date || '';
    dom.fieldDueTime.value = parsed.due_time || '';

    // Pre-fill hashtags in Notes & tags if present, keeping user notes clean.
    const tagText = (parsed.tags || []).map((t) => `#${t}`).join(' ');
    dom.fieldNotes.value = [parsed.description, tagText].filter(Boolean).join(' ');

    state.draftConfidence = parsed.confidence;
  }

  state.draftTags = parsed.tags || [];
  state.draftSourceQuote = parsed.source_quote || null;
  dom.formFeedback.hidden = true;
  renderDraftPreviewChips();
}

/**
 * Resets the Clip capture card back to a clean slate.
 */
function resetCaptureForm() {
  const defaultPriority = state.settings?.default_priority || 'medium';

  dom.quickCaptureInput.value = '';
  dom.fieldTitle.value = '';
  dom.fieldType.value = 'task';
  dom.fieldPriority.value = defaultPriority;
  dom.fieldDueDate.value = '';
  dom.fieldDueTime.value = '';
  dom.fieldNotes.value = '';

  state.detailsManuallyEdited = false;
  state.draftConfidence = 1.0;
  state.draftTags = [];
  state.draftSourceQuote = null;

  dom.previewChips.replaceChildren();
  dom.previewChips.hidden = true;
  dom.clearDraftBtn.hidden = true;
  dom.formFeedback.hidden = true;
  setDetailsDrawerOpen(false);
}

/**
 * Builds a single XSS-safe, human-centric squircle item card.
 *
 * @param {Record<string, any>} item
 * @returns {HTMLElement}
 */
function createItemCardElement(item) {
  const isDone = item.status === 'done';

  const card = document.createElement('article');
  card.className = `item-card${isDone ? ' is-done' : ''}`;
  card.dataset.itemId = item.id;

  // 1. Circular 20px completion checkbox
  const checkbox = document.createElement('input');
  checkbox.type = 'checkbox';
  checkbox.className = 'item-checkbox';
  checkbox.checked = isDone;
  checkbox.dataset.action = 'toggle-status';
  checkbox.dataset.id = item.id;
  checkbox.title = isDone ? 'Mark as incomplete' : 'Complete';
  checkbox.setAttribute('aria-label', `Mark "${item.title}" as ${isDone ? 'incomplete' : 'complete'}`);

  // 2. Card content
  const body = document.createElement('div');
  body.className = 'item-body';

  const titleEl = document.createElement('h3');
  titleEl.className = 'item-title';
  titleEl.textContent = item.title;
  body.appendChild(titleEl);

  // Only show description when it contains genuine user notes (never duplicate raw quick-capture input)
  const cleanNotes = cleanUserNotes(item.description || '');
  if (
    cleanNotes &&
    cleanNotes.toLowerCase() !== item.title.toLowerCase() &&
    cleanNotes.toLowerCase() !== String(item.source_quote || '').toLowerCase()
  ) {
    const notesEl = document.createElement('p');
    notesEl.className = 'item-notes';
    notesEl.textContent = cleanNotes;
    body.appendChild(notesEl);
  }

  // Metadata chips (natural schedule, non-default priority/type, tags, subtle review hint)
  const metaRow = document.createElement('div');
  metaRow.className = 'item-meta-row';

  const schedule = formatNaturalSchedule(item.due_date, item.due_time);
  if (schedule.label) {
    const dueChip = document.createElement('span');
    dueChip.className =
      schedule.isOverdue && !isDone
        ? 'meta-chip meta-chip-overdue'
        : 'meta-chip meta-chip-schedule';
    dueChip.textContent = schedule.label;
    metaRow.appendChild(dueChip);
  }

  if (item.item_type === 'event') {
    const eventChip = document.createElement('span');
    eventChip.className = 'meta-chip';
    eventChip.textContent = 'Event';
    metaRow.appendChild(eventChip);
  }

  if (item.priority === 'high') {
    const highChip = document.createElement('span');
    highChip.className = 'meta-chip meta-chip-high';
    highChip.textContent = 'High';
    metaRow.appendChild(highChip);
  } else if (item.priority === 'low') {
    const lowChip = document.createElement('span');
    lowChip.className = 'meta-chip';
    lowChip.textContent = 'Low';
    metaRow.appendChild(lowChip);
  }

  if (Array.isArray(item.tags)) {
    for (const tag of item.tags) {
      const tagChip = document.createElement('span');
      tagChip.className = 'meta-chip';
      tagChip.textContent = `#${tag}`;
      metaRow.appendChild(tagChip);
    }
  }

  // Subtle human review hint ONLY when confidence < 0.5 on open items (zero "40% CONF" jargon)
  if (!isDone && typeof item.confidence === 'number' && item.confidence < 0.5) {
    const hintChip = document.createElement('span');
    hintChip.className = 'meta-chip meta-chip-review';
    hintChip.textContent = 'Double-check details';
    metaRow.appendChild(hintChip);
  }

  if (metaRow.childElementCount > 0) {
    body.appendChild(metaRow);
  }

  // 3. Quiet delete button
  const deleteBtn = document.createElement('button');
  deleteBtn.type = 'button';
  deleteBtn.className = 'delete-btn';
  deleteBtn.dataset.action = 'delete-item';
  deleteBtn.dataset.id = item.id;
  deleteBtn.title = 'Delete';
  deleteBtn.setAttribute('aria-label', `Delete "${item.title}"`);
  deleteBtn.innerHTML = `
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      <polyline points="3 6 5 6 21 6"></polyline>
      <path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"></path>
      <path d="M10 11v6"></path>
      <path d="M14 11v6"></path>
      <path d="M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2"></path>
    </svg>
  `;

  card.append(checkbox, body, deleteBtn);
  return card;
}

/**
 * Renders items into a container, optionally grouping Open vs Completed items.
 *
 * @param {HTMLElement} container
 * @param {Array<Record<string, any>>} items
 * @param {string} emptyMessage
 * @param {boolean} [showGroupHeaders=false]
 */
function renderItemList(container, items, emptyMessage, showGroupHeaders = false) {
  container.replaceChildren();

  if (!items.length) {
    const emptyEl = document.createElement('div');
    emptyEl.className = 'empty-list';
    emptyEl.textContent = emptyMessage;
    container.appendChild(emptyEl);
    return;
  }

  const fragment = document.createDocumentFragment();
  if (!showGroupHeaders) {
    for (const item of items) {
      fragment.appendChild(createItemCardElement(item));
    }
    container.appendChild(fragment);
    return;
  }

  const openItems = items.filter((item) => item.status === 'open');
  const doneItems = items.filter((item) => item.status === 'done');

  if (openItems.length) {
    const openHeader = document.createElement('div');
    openHeader.className = 'group-label';
    openHeader.textContent = 'Up Next';
    fragment.appendChild(openHeader);
    for (const item of openItems) {
      fragment.appendChild(createItemCardElement(item));
    }
  }

  if (doneItems.length) {
    const doneHeader = document.createElement('div');
    doneHeader.className = 'group-label';
    doneHeader.textContent = 'Completed';
    fragment.appendChild(doneHeader);
    for (const item of doneItems) {
      fragment.appendChild(createItemCardElement(item));
    }
  }

  container.appendChild(fragment);
}

/**
 * Synchronizes counters and lists across Clip, Recall, and Briefing.
 */
function renderAllViews() {
  const allItems = state.items;
  const todayStr = formatLocalDate(new Date());

  const openItems = allItems.filter((item) => item.status === 'open');
  const doneItems = allItems.filter((item) => item.status === 'done');
  const dueTodayOpen = openItems.filter((item) => item.due_date === todayStr);

  // Capsule tab badge (hidden when 0 so empty states look calm)
  dom.briefingCount.textContent = String(openItems.length);
  dom.briefingCount.hidden = openItems.length === 0;

  dom.statOpen.textContent = String(openItems.length);
  dom.statToday.textContent = String(dueTodayOpen.length);
  dom.statDone.textContent = String(doneItems.length);

  // 1. Clip "Up Next" section
  if (openItems.length > 0) {
    dom.clipSavedSummary.textContent =
      openItems.length === 1 ? '1 open' : `${openItems.length} open`;
  } else if (doneItems.length > 0) {
    dom.clipSavedSummary.textContent = 'All caught up';
  } else {
    dom.clipSavedSummary.textContent = '';
  }

  renderItemList(
    dom.clipItemsList,
    allItems,
    'Nothing up next. Type a quick reminder above to get started.'
  );

  // 2. Recall filtered list
  const query = state.recallQuery.trim().toLowerCase();
  const recallMatches = query
    ? allItems.filter((item) => {
        const haystack = [
          item.title,
          item.description || '',
          ...(item.tags || []).map((t) => `#${t}`)
        ]
          .join(' ')
          .toLowerCase();
        return haystack.includes(query);
      })
    : allItems;

  renderItemList(
    dom.recallItemsList,
    recallMatches,
    query
      ? `No matches for "${state.recallQuery.trim()}".`
      : 'Your saved reminders will appear here for instant search and recall.'
  );

  // 3. Briefing grouped agenda
  renderItemList(
    dom.briefingItemsList,
    allItems,
    'Nothing on your radar yet.',
    true
  );
}

/**
 * Fetches all items from `MikeRossDB` and updates the views.
 */
async function refreshItemsFromDB() {
  state.items = await getAllItems();
  renderAllViews();
}

/**
 * Saves a quick-captured or detailed item to `MikeRossDB`.
 *
 * @param {SubmitEvent} event
 */
async function handleFormSubmit(event) {
  event.preventDefault();

  if (!dom.fieldTitle.value.trim() && dom.quickCaptureInput.value.trim()) {
    syncQuickCaptureDraft();
  }

  const title = dom.fieldTitle.value.trim();
  if (!title) {
    showFormFeedback('Type a reminder first before saving.', true);
    if (state.detailsOpen) {
      dom.fieldTitle.focus();
    } else {
      dom.quickCaptureInput.focus();
    }
    return;
  }

  const rawNotes = dom.fieldNotes.value.trim();
  const tags = extractTags(
    `${dom.quickCaptureInput.value} ${title} ${rawNotes}`,
    state.draftTags.length ? state.draftTags : state.settings?.default_tags || []
  );
  const cleanDescription = cleanUserNotes(rawNotes);

  try {
    await addItem({
      capture_type: 'text',
      item_type: dom.fieldType.value,
      title,
      description: cleanDescription,
      priority: dom.fieldPriority.value,
      due_date: dom.fieldDueDate.value || null,
      due_time: dom.fieldDueTime.value || null,
      tags,
      source_quote: state.draftSourceQuote,
      confidence: state.detailsManuallyEdited ? 1.0 : state.draftConfidence,
      status: 'open'
    });

    resetCaptureForm();
    await refreshItemsFromDB();
    showFormFeedback('Saved');
  } catch (error) {
    showFormFeedback(error?.message || 'Unable to save reminder.', true);
  }
}

/**
 * Delegated listener for circular completion checkboxes and delete buttons.
 *
 * @param {Event} event
 */
async function handleItemListAction(event) {
  const target = event.target instanceof Element ? event.target : null;
  if (!target) {
    return;
  }

  const checkbox = target.closest('input[data-action="toggle-status"]');
  if (checkbox && event.type === 'change') {
    const id = checkbox.dataset.id;
    const nextStatus = checkbox.checked ? 'done' : 'open';
    try {
      await updateItem(id, { status: nextStatus });
      await refreshItemsFromDB();
    } catch (error) {
      console.error('[Mike Ross] Failed to toggle item status:', error);
      await refreshItemsFromDB();
    }
    return;
  }

  const deleteBtn = target.closest('button[data-action="delete-item"]');
  if (deleteBtn && event.type === 'click') {
    const id = deleteBtn.dataset.id;
    try {
      await deleteItem(id);
      await refreshItemsFromDB();
    } catch (error) {
      console.error('[Mike Ross] Failed to delete item:', error);
    }
  }
}

/**
 * Wires up all popup UI interactions.
 */
function bindEvents() {
  for (const btn of dom.tabButtons) {
    btn.addEventListener('click', () => {
      setActiveTab(btn.dataset.tab);
    });
  }

  dom.settingsToggle.addEventListener('click', () => {
    const willOpen = dom.settingsPanel.hidden;
    dom.settingsPanel.hidden = !willOpen;
    dom.settingsToggle.setAttribute('aria-expanded', String(willOpen));
  });

  dom.settingDefaultPriority.addEventListener('change', async () => {
    const nextPriority = dom.settingDefaultPriority.value;
    state.settings = await saveSettings({ default_priority: nextPriority });
    if (!dom.quickCaptureInput.value.trim() && !state.detailsManuallyEdited) {
      dom.fieldPriority.value = nextPriority;
      renderDraftPreviewChips();
    }
  });

  dom.jumpToClipBtn.addEventListener('click', () => {
    setActiveTab('clip');
    dom.quickCaptureInput.focus();
  });

  // Live instant natural-language parsing as the user types
  dom.quickCaptureInput.addEventListener('input', syncQuickCaptureDraft);

  // Press Enter (without Shift) or Cmd/Ctrl+Enter in "Remind me to..." to save immediately
  dom.quickCaptureInput.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      dom.itemForm.requestSubmit();
    }
  });

  // Progressive disclosure toggle ("Edit details" <-> "Hide details")
  dom.toggleDetailsBtn.addEventListener('click', () => {
    setDetailsDrawerOpen(!state.detailsOpen);
    if (state.detailsOpen && !dom.fieldTitle.value.trim()) {
      dom.fieldTitle.focus();
    }
  });

  dom.clearDraftBtn.addEventListener('click', () => {
    resetCaptureForm();
    dom.quickCaptureInput.focus();
  });

  // Keep preview chips synced when the user manually tweaks detail fields
  const detailInputs = [
    dom.fieldTitle,
    dom.fieldType,
    dom.fieldPriority,
    dom.fieldDueDate,
    dom.fieldDueTime,
    dom.fieldNotes
  ];
  for (const control of detailInputs) {
    control.addEventListener('input', () => {
      state.detailsManuallyEdited = true;
      state.draftConfidence = 1.0;
      renderDraftPreviewChips();
    });
    control.addEventListener('change', () => {
      state.detailsManuallyEdited = true;
      state.draftConfidence = 1.0;
      renderDraftPreviewChips();
    });
  }

  dom.itemForm.addEventListener('submit', handleFormSubmit);

  dom.recallSearchInput.addEventListener('input', () => {
    state.recallQuery = dom.recallSearchInput.value;
    renderAllViews();
  });

  for (const listEl of [dom.clipItemsList, dom.recallItemsList, dom.briefingItemsList]) {
    listEl.addEventListener('change', handleItemListAction);
    listEl.addEventListener('click', handleItemListAction);
  }
}

/**
 * Bootstraps the popup view.
 */
async function initPopup() {
  bindEvents();

  try {
    state.settings = await getSettings();
    dom.settingDefaultPriority.value = state.settings.default_priority;
    dom.fieldPriority.value = state.settings.default_priority;

    await refreshItemsFromDB();
  } catch (error) {
    console.error('[Mike Ross] Popup initialization failed:', error);
    showFormFeedback('Unable to open local storage.', true);
  }

  dom.aiStatusBadge.textContent = await detectBuiltInAIStatus();
}

initPopup();
