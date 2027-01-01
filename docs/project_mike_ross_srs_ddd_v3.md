# ROSS (PROJECT MIKE ROSS v3)
## Software Requirements Specification & Detailed Design Document (SRS/DDD)
## Version 3.0 — Chrome Web Store, Local-First & AI-Implementation-Ready Edition

---

**Document Purpose**: Single source of truth for building Project Mike Ross from scratch with an AI coding agent (e.g., Google Antigravity + Gemini Carbon). Every section is self-contained, unambiguous, and specifies exact data contracts, algorithms, and UI constraints.

**Document Version**: 3.0.0  
**Architecture**: Pure Chrome Extension (Manifest V3, zero backend, zero build step)  
**Frontend Stack**: Vanilla JavaScript (ES Modules), HTML5, CSS3 (No React/Vue/Node.js)  
**Database**: Browser `IndexedDB` + `chrome.storage.local`  
**AI Engine**: 3-Tier Resilient Router — Chrome Built-in AI (`LanguageModel` Prompt API) → Optional BYOK → Deterministic JS Fallback  
**Sync Targets**: Google Calendar API (`chrome.identity`) + `.ics`/deep-link fallback, Todoist API v1 (OAuth 2.0 PKCE)  
**Operating Cost**: $0/month forever ($0 launch via GitHub Releases + Microsoft Edge Add-ons; Chrome Web Store publication gated on community demand)

---

## HOW TO READ THIS DOCUMENT (Instructions for the Implementing AI)

1. Implement strictly in the Phase order defined in Section 10 (Phase 1 -> Phase 7). Do not skip ahead or bundle multiple phases into one unverified dump.
2. Treat all JSON Schemas, IndexedDB stores, and CSS design tokens as strict contracts.
3. Do NOT introduce npm, Webpack, Vite, TypeScript, React, or any backend server. The extension must load directly via `chrome://extensions` → **Load unpacked** from the `/extension` folder.
4. Never store raw screenshots or raw audio in `IndexedDB` or `chrome.storage.local`. Process in memory only, then discard.
5. Every external integration must degrade gracefully so the extension remains 100% functional offline and on any hardware.

---

# 1. SYSTEM OVERVIEW

## 1.1 Product Vision

**Ross** (`Ross — Page Tasks & Deadline Helper`) is a trustworthy, plain-English Chrome extension with local browser memory. Instead of acting as a passive single-item clipper, it combines two core capabilities:

1. **Angle A — Batch Page Extraction (`Scan`)**: Reads the active webpage (syllabus, email thread, Slack/Discord channel, client doc) or a quick capture (`Text`, `Crop`, or `Voice` in `Add`) and extracts **all** tasks, events, deadlines, and subtasks in one pass—attaching a browser **text-fragment deep-link** (`#:~:text=...`) back to the exact source sentence.
2. **Angle B — Contextual Recall & Overlap Detection (`Saved` & `Upcoming`)**: Indexes every saved item locally in `IndexedDB` (`MikeRossDB`) by domain/URL, date/time, and keywords. It flags schedule overlaps *before* you save a new item, and quietly updates the Iris Violet (`#5B46E5`) toolbar badge (`2`) whenever you revisit a page that has open tasks linked to it.

## 1.2 Core Principle: 100% Local-First, Zero-Server

- All data lives in the user's browser (`IndexedDB` + `chrome.storage.local`).
- Primary AI parsing runs **on-device** via Chrome's Built-in AI (`LanguageModel` API).
- External network calls happen **only** when:
  1. The user explicitly configures a Bring-Your-Own-Key (BYOK) cloud AI fallback in Settings, OR
  2. The user explicitly clicks **Sync** to push a confirmed item to Google Calendar or Todoist.
- Zero developer-hosted servers, zero telemetry, zero analytics, zero recurring fees.

---

# 2. GOALS, NON-GOALS, AND CONSTRAINTS

## 2.1 Goals

| ID | Goal | Success Metric |
|----|------|----------------|
| G1 | One-click Chrome Web Store install | Zero terminal commands, zero local servers, works immediately after install |
| G2 | Batch extraction speed | Full page scan returns structured action plan in < 8 seconds on-device |
| G3 | Zero recurring operating cost | $0/month hosting and AI cost at any user count |
| G4 | Proactive recall without spam | Toolbar badge updates accurately on revisit; zero unsolicited page popups |
| G5 | Universal hardware resilience | Works on 100% of Chrome desktops via 3-tier AI fallback |

## 2.2 Non-Goals

- No Python/Node.js backend server.
- No multi-user accounts, cloud sync database, or team workspaces.
- No free-form chatbot UI—strictly structured extraction, recall, and conflict detection.
- No intrusive floating widgets injected onto websites (except the user-triggered screenshot crop overlay).

## 2.3 Hard Constraints

| ID | Constraint |
|----|------------|
| C1 | Chrome Manifest V3 only |
| C2 | Pure vanilla JavaScript (ES Modules), HTML5, CSS3 — zero frameworks, zero bundlers |
| C3 | Local persistence via `IndexedDB` (`MikeRossDB`) and `chrome.storage.local` |
| C4 | No paid APIs, no paid hosting, no third-party tracking |
| C5 | Raw images and audio are NEVER persisted to storage |

---

# 3. SYSTEM ARCHITECTURE

```
[Active Web Tab]
   |-- content_script.js  --> DOM readable text extraction + text-fragment anchor builder
   `-- crop_tool.js       --> Idempotent user-triggered screenshot selection overlay

[Extension Popup (380px) — Dual-Layout Single-DOM Shell (ui_mode: "omnibox" | "classic")]
   |-- Quick Omnibox (default):
   |     |-- Unified Omnibox Composer (1-tap Voice, 1-tap Crop thumbnail, Enter cleanup)
   |     |-- Contextual "Scan this page" / "Scan selected text" bar + inline review
   |     `-- Smart Feed ("On this page" when non-empty + unified Upcoming + header search)
   `-- Classic Tabs (header toggle):
         |-- Scan      --> Batch page task & deadline review
         |-- Add       --> Unified composer (Text / Crop / Voice) + Open tasks
         |-- Saved     --> Items linked to current URL/domain + search + Archived
         `-- Upcoming  --> Grouped schedule + time overlap alerts + Preferences

[Background Service Worker (background.js)]
   |-- Global Commands (Alt+R / MacCtrl+R popup, Alt+Shift+C / MacCtrl+Shift+C quick-crop)
   |-- Tab URL listener --> Queries IndexedDB --> Updates toolbar badge count
   |-- 3-Tier AI Router (ai_router.js)
   |     |-- Tier 1: Chrome Built-in AI (LanguageModel API, on-device, languages: ["en"])
   |     |-- Tier 2: Optional User BYOK (OpenAI-compatible / Gemini REST)
   |     `-- Tier 3: Deterministic JS Parser (regex dates + priority + Taglish/speech rules)
   |-- Conflict Radar (conflict_radar.js) --> Checks IndexedDB date/time overlaps
   `-- Sync Manager (sync_queue.js)
         |-- Google Calendar (chrome.identity + .ics/template link fallback)
         `-- Todoist API v1 (OAuth 2.0 PKCE + Personal Token + chrome.alarms retry queue)

[Local Storage]
   |-- IndexedDB: MikeRossDB (items, sync_queue)
   |-- chrome.storage.local (settings incl. ui_mode, BYOK config, OAuth state)
   `-- chrome.storage.session (ephemeral scan_session & clip_crop_session)
```

---

# 4. DATA MODELS (INDEXEDDB & STORAGE SCHEMA)

## 4.1 IndexedDB Database: `MikeRossDB` (Version 1)

### Object Store: `items`
- **KeyPath**: `id` (UUID v4 string)
- **Indexes**:
  - `by_domain` (`source_domain`, non-unique) — powers Recall badge & domain grouping
  - `by_url` (`source_url`, non-unique) — powers exact-page Recall
  - `by_due_date` (`due_date`, non-unique) — powers Briefing & Conflict Radar
  - `by_status` (`status`, non-unique) — `'open' | 'done' | 'archived'`

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `id` | string (UUID) | Yes | Primary key |
| `capture_type` | `'page_scan' \| 'screenshot' \| 'voice' \| 'text'` | Yes | How it was captured |
| `item_type` | `'task' \| 'event' \| 'unknown'` | Yes | Classification |
| `title` | string (max 60 chars) | Yes | Concise action title |
| `description` | string \| null (max 200 chars) | No | Supporting detail |
| `priority` | `'low' \| 'medium' \| 'high'` | Yes | Default `'medium'` |
| `due_date` | string (`YYYY-MM-DD`) \| null | No | Absolute ISO date |
| `due_time` | string (`HH:MM`, 24h) \| null | No | Local time |
| `duration_minutes` | number \| null | No | Default `60` for events if unspecified |
| `tags` | string[] | Yes | Default `[]` |
| `subtasks` | string[] | Yes | Default `[]` |
| `source_url` | string \| null | No | Canonical page URL (without hash) |
| `source_domain` | string \| null | No | Hostname (e.g., `canvas.instructure.com`) |
| `source_quote` | string \| null | No | Exact short excerpt (≤ 120 chars) from page |
| `deep_link` | string \| null | No | `source_url + '#:~:text=' + encodeURIComponent(source_quote)` |
| `confidence` | number (`0.0`–`1.0`) | Yes | Extraction confidence |
| `status` | `'open' \| 'done' \| 'archived'` | Yes | Default `'open'` |
| `synced_to_calendar` | boolean | Yes | Default `false` |
| `synced_to_todoist` | boolean | Yes | Default `false` |
| `calendar_event_id` | string \| null | No | External Google Calendar event ID |
| `todoist_task_id` | string \| null | No | External Todoist API v1 task ID |
| `created_at` | string (ISO 8601) | Yes | Creation timestamp |

### Object Store: `sync_queue`
- **KeyPath**: `id` (UUID v4 string)
- **Indexes**: `by_status` (`status`), `by_next_retry` (`next_retry_at`)

| Field | Type | Description |
|-------|------|-------------|
| `id` | string (UUID) | Primary key |
| `item_id` | string (UUID) | Foreign reference to `items.id` |
| `service` | `'google' \| 'todoist'` | Target service |
| `status` | `'pending' \| 'synced' \| 'failed'` | Queue state |
| `retry_count` | number | `0` to `4` |
| `last_error` | string \| null | Last failure reason |
| `next_retry_at` | number (epoch ms) \| null | Scheduled via `chrome.alarms` |

## 4.2 `chrome.storage.local` Keys

- `settings`: `{ ui_mode: 'omnibox', default_priority: 'medium', default_tags: [], auto_badge: true, auto_archive_days: 30, auto_delete_archived: false, force_offline_parser: false, byok_enabled: false, byok_endpoint: '', byok_model: '', byok_api_key: '', google_client_id: '', todoist_client_id: '' }`
- `google_auth`: `{ mode, connected, access_token?, expires_at?, connected_at }`
- `todoist_auth`: `{ mode, access_token, refresh_token?, expires_at?, connected_at }`

---

# 5. 3-TIER AI ROUTER SPECIFICATION (`utils/ai_router.js`)

## 5.1 Canonical Extraction JSON Schema (Batch Output)

Both Tier 1 and Tier 2 MUST return an object matching this schema (single-item clips simply return a 1-element `items` array):

```json
{
  "type": "object",
  "properties": {
    "items": {
      "type": "array",
      "maxItems": 10,
      "items": {
        "type": "object",
        "properties": {
          "item_type": { "type": "string", "enum": ["task", "event", "unknown"] },
          "title": { "type": "string", "maxLength": 60 },
          "description": { "type": ["string", "null"], "maxLength": 200 },
          "priority": { "type": "string", "enum": ["low", "medium", "high"] },
          "due_date": { "type": ["string", "null"] },
          "due_time": { "type": ["string", "null"] },
          "duration_minutes": { "type": ["integer", "null"] },
          "tags": { "type": "array", "items": { "type": "string" } },
          "subtasks": { "type": "array", "items": { "type": "string" } },
          "source_quote": { "type": ["string", "null"], "maxLength": 120 },
          "confidence": { "type": "number", "minimum": 0, "maximum": 1 }
        },
        "required": ["item_type", "title", "priority", "confidence"]
      }
    }
  },
  "required": ["items"]
}
```

## 5.2 Routing Algorithm

1. **Tier 1 — Chrome Built-in AI (`LanguageModel`)**:
   - Check `typeof LanguageModel !== 'undefined'` and `await LanguageModel.availability()`.
   - If `'available'` (or `'downloadable'` with user consent to download):
     - Create session with `initialPrompts` (system instructions + `CURRENT_DATE` + `USER_TIMEZONE`).
     - Call `session.prompt(input, { responseConstraint: EXTRACTION_SCHEMA })`.
     - For screenshots, pass the cropped image `Blob`/`ImageBitmap` using multimodal input (`expectedInputs: [{ type: 'image' }, { type: 'text' }]`).
     - Destroy session after use (`session.destroy()`) to free RAM.
2. **Tier 2 — Optional User BYOK**:
   - If Tier 1 is unavailable AND `settings.byok_enabled && settings.byok_api_key`:
     - Send HTTPS `POST` to user's configured endpoint with the same system prompt and JSON schema instructions.
     - Strip markdown fences and validate JSON before returning.
3. **Tier 3 — Deterministic JS Fallback (`utils/deterministic_parser.js`)**:
   - Runs automatically if Tier 1 & Tier 2 are unavailable or fail.
   - Extracts relative/explicit dates (`today`, `tomorrow`, `next Friday`, `in N days`, `MM/DD`, `Month DD`), time (`5pm`, `17:00`, `EOD` → `17:00`), and priority keywords (`urgent`/`asap`/`critical` → `high`).
   - Returns a pre-filled editable item with `confidence: 0.4` so the user is never blocked.

---

# 6. CORE ALGORITHMS

## 6.1 Angle A — Batch Page Scan (`Scan Page`)

1. Popup sends `{ type: 'EXTRACT_PAGE_TEXT' }` to `content_script.js` in the active tab.
2. `content_script.js` extracts visible readable text from `document.body` (excluding `<script>`, `<style>`, `<nav>`, `<footer>`), collapses whitespace, and caps at **6,000 characters** (prioritizing user's current text selection if `window.getSelection()` is non-empty).
3. Sends text + `{ url, domain, title, current_date, timezone }` to `ai_router.js`.
4. For each extracted item:
   - Run deterministic date/priority safety-net check if `due_date` is null despite relative-date keywords.
   - If `source_quote` is present, build `deep_link = canonicalUrl + '#:~:text=' + encodeURIComponent(source_quote.trim())`.
   - Run **Conflict Radar** (Section 6.2) and **Duplicate Check** (matching `title` + `due_date` within 7 days).
5. Render the **Batch Review List** in the popup where the user can check/uncheck items, edit any field inline, and click **Save Selected** (persists to `IndexedDB` and optionally syncs).

## 6.2 Angle B — Eidetic Memory (`Recall & Conflict Radar`)

### Conflict Radar (`utils/conflict_radar.js`)
1. Given a candidate item with `due_date` (and optional `due_time`, `duration_minutes`):
2. Query `IndexedDB` `items` store via `by_due_date` index for all `status === 'open'` items on the same `due_date`.
3. If both have `due_time`: check interval overlap (`startA < endB && startB < endA`, defaulting duration to 60 min).
4. If overlap exists: attach `conflict_warning: "Overlaps with '{existing.title}' at {existing.due_time}"`.
5. If same `due_date` with no time (or >3 high-priority items that day): attach `density_warning: "Busy day: {N} other items due {due_date}"`.

### Contextual Resurface (`background.js`)
1. Listen to `chrome.tabs.onActivated` and `chrome.tabs.onUpdated` (when `status === 'complete'`).
2. Extract `hostname` and canonical `url` of the active tab.
3. Query `IndexedDB` (`by_domain` index) for `status === 'open'` items matching that domain (prioritizing exact `source_url` matches first).
4. If `count > 0`: set toolbar badge text to `String(count)` with background color `#5B46E5` (Iris Violet).
5. If `count === 0`: clear toolbar badge (`""`).

---

# 7. WARM EDITORIAL & IRIS VIOLET DESIGN SYSTEM (OMNIBOX + CLASSIC)

## 7.1 Visual Philosophy
Calm, low-friction, human-centric utility aesthetic inspired by Claude's warm editorial paper composer and Spotlight-style instant capture. Built on a `#FAF9F5` warm paper canvas, flat `#FFFFFF` `10px`-radius cards with `1px solid #E7E5E4` warm-stone hairline borders, warm charcoal typography (`#1C1917` primary, `#57534E` secondary, `#655F5B` muted metadata, `#A8A29E` input placeholders), `tabular-nums` alignment on all dates/timers/counts, and flat **Iris Violet (`#5B46E5`)** reserved strictly for the Bookmark-Fold mark, `:focus-visible` rings, active listening pulse indicator, and primary submit action—zero gradients, zero glowing shadows, zero multi-pill card clutter, and zero Unicode emojis or decorative dingbats anywhere.

## 7.2 CSS Design Tokens (`popup.css`)

```css
:root {
  --bg-canvas: #FAF9F5;
  --bg-surface: #FFFFFF;
  --bg-subtle: #F2F0EB;
  --border-subtle: #E7E5E4;
  --border-strong: #D6D3D1;
  --text-primary: #1C1917;
  --text-secondary: #57534E;
  --text-muted: #655F5B;
  --text-placeholder: #A8A29E;
  --accent: #5B46E5;
  --accent-hover: #4C38CC;
  --accent-tint: #F3F1FF;
  --accent-border: #DDD6FE;
  --focus-ring: rgba(91, 70, 229, 0.2);
  --status-warn: #B45309;
  --status-warn-bg: #FEF3C7;
  --status-warn-border: #FDE68A;
  --status-danger: #BE123C;
  --status-danger-bg: #FFE4E6;
  --status-danger-border: #FECDD3;
  --shadow-card: 0 1px 2px rgba(28, 25, 23, 0.04);
  --radius-card: 10px;
  --radius-control: 8px;
  --radius-chip: 6px;
  --font-sans: Inter, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
}
```

## 7.3 Icon Specification (`Bookmark-Fold` Mark & Uniform Inline `<svg>` System)
- `icon16.png`, `icon48.png`, `icon128.png`: High-contrast rounded-square **Iris Violet (`#5B46E5`)** badge containing a crisp white (`#FFFFFF`) bookmark silhouette with a folded top-right page corner (`#DDD6FE` fold accent at `48x48` and `128x128`; bold pixel-snapped silhouette at `16x16`).
- **Uniform Monochrome Inline SVGs**: Every UI icon (`microphone`, `crop`, `scan`, `search`, `layout`, `settings`, `submitArrow`, `externalArrow`, `check`, `trash`, `chevronDown`, `close`, `edit`) is rendered as an inline `<svg>` (`16x16` or `18x18`, `viewBox="0 0 24 24"`, `stroke="currentColor"`, `stroke-width="1.75"`, `stroke-linecap="round"`, `stroke-linejoin="round"`, `fill="none"`), built in JS strictly via `document.createElementNS("http://www.w3.org/2000/svg", ...)` with `0` `.innerHTML` usage and `0` Unicode emojis/dingbats.

## 7.4 Dual-Layout Popup UX (`380px` width × up to `580px` height)
- **Single-DOM State Machine (`document.body.dataset.uiMode = "omnibox" | "classic"`)**:
  - Default `ui_mode` is `"omnibox"` (persisted in `chrome.storage.local` under `settings.ui_mode`).
  - Zero duplicate `#item-form` or duplicate element `id`s: switching between **Quick Omnibox** and **Classic Tabs** via `#toggle-ui-mode` (or Preferences `Layout`) preserves live typed text, active voice transcripts, cropped snippet thumbnails, and scanned page drafts without breaking listeners.
- **Header (`44px`)**: `#FFFFFF` bar with Bookmark-Fold `<svg>` + **`Ross`** wordmark on the left, and compact `<svg>` icon buttons on the right: Search toggle (`#omnibox-search-toggle`, Omnibox mode), Layout toggle (`#toggle-ui-mode`), and Preferences (`#settings-toggle`).
- **Global Keyboard Shortcuts (`manifest.json` `"commands"`, `0` new permissions)**:
  - `_execute_action` (`Alt+R` default, `MacCtrl+R` on macOS): Opens Ross and auto-focuses `#quick-capture-input` for instant typing + `Enter` save.
  - `quick-crop` (`Alt+Shift+C` default, `MacCtrl+Shift+C` on macOS): Handled in `background.js` (`chrome.commands.onCommand`) to inject/toggle `crop_tool.css` and `crop_tool.js` idempotently on the active tab while catching protected `chrome://` tabs without console errors.
  - Preferences displays active `chrome.commands.getAll()` bindings alongside a button opening `chrome://extensions/shortcuts`.
- **Mode A — Quick Omnibox (Default)**:
  - **Unified Composer Card**: Single prompt (`"Write, paste, or dictate a task..."`) with live schedule/priority chips shown only when detected, 1-tap Microphone `<svg>` button (inline Iris Violet pulse dot + tabular `0:00` timer), 1-tap Region Crop `<svg>` button (restoring cropped snippets as a compact removable thumbnail inside the composer), `Details` disclosure, and Iris Violet submit arrow button.
  - **Conversational & Taglish Cleanup on `Enter`**: Clean short inputs save instantaneously via `deterministic_parser.js`; voice transcripts or conversational/multi-clause/Taglish inputs (when `Offline parser only` is OFF) route through `routeSingleCapture()` (`expectedInputs`/`expectedOutputs` strictly `languages: ["en"]`) with a bounded `3.5s` timeout fallback to `deterministic_parser.js` so saving never stalls.
  - **Contextual Inline Scan Bar**: Quiet `"Scan this page"` / `"Scan selected text"` bar directly below the composer (muted cleanly on protected browser tabs), unfolding `#scan-progress-card` and `#scan-review-section` inline.
  - **Smart Unified Feed**: Surfaces **`On this page`** directly below the composer *only* when open page-linked items exist (hidden when empty), followed by unified **`Upcoming`** groups (`Time overlaps`, `Overdue`, `Today`, `Upcoming`, `No date`, and collapsible `Completed`), plus an inline search bar toggled from `#omnibox-search-toggle`.
- **Mode B — Classic 4-Tab View (`ui_mode: "classic"`)**:
  - Preserves the 4-tab navigation bar (**`Scan`**, **`Add`** with `Text`/`Crop`/`Voice` pills + `Open tasks`, **`Saved`** with contextual recall + filters, and **`Upcoming`** with summary counts + schedule groups).
- **Progressive Disclosure on Saved Task Cards**:
  - **Collapsed (default)**: Single-row card with `18px` rounded checkbox, single-line title, optional `6px` semantic CSS dot (time overlap/overdue or high priority), and right-aligned `tabular-nums` schedule (`Today, 10:00 PM`).
  - **Expanded (click or `Enter`/`Space`)**: Smoothly (`140ms ease`) reveals description, subtasks, overlap details, `View on page`, `Calendar`, `.ics`, `Todoist`, inline edit fields, and `Delete`, with `stopPropagation()` on checkbox and inner controls.

---

# 8. OAUTH & SYNC SPECIFICATIONS (ZERO BACKEND)

## 8.1 Google Calendar (`utils/google_calendar.js`)
- **Primary**: `chrome.identity.getAuthToken({ interactive: true })` with scope `https://www.googleapis.com/auth/calendar.events`.
  - Calls `POST https://www.googleapis.com/calendar/v3/calendars/primary/events`.
  - `calendar.events` is a sensitive (non-restricted) scope—requires Google's free verification review (privacy policy on free GitHub Pages + demo video), no paid CASA audit.
- **Zero-Auth Instant Fallback**: Every event also supports one-click **"Open in Google Calendar"** (`https://calendar.google.com/calendar/render?action=TEMPLATE&...`) and **Download `.ics`**, ensuring Day-1 usability even before OAuth verification completes.

## 8.2 Todoist API v1 (`utils/todoist.js`)
- **Auth**: OAuth 2.0 Authorization Code Flow with **PKCE** (`code_verifier` / `code_challenge` via Web Crypto API) using `chrome.identity.launchWebAuthFlow`. No client secret or backend required.
- **Endpoint**: `POST https://api.todoist.com/api/v1/tasks` (Todoist unified API v1).
- **Retry Queue**: Failed 5xx/network syncs are written to `IndexedDB` `sync_queue` and retried via `chrome.alarms` (5s → 30s → 5m → 30m, max 4 attempts). 4xx auth errors never auto-retry and prompt reconnect.

---

# 9. FILE & FOLDER STRUCTURE

```
project-mike-ross/
|-- extension/
|   |-- manifest.json
|   |-- popup.html
|   |-- popup.css
|   |-- popup.js
|   |-- background.js
|   |-- content_script.js
|   |-- crop_tool.js
|   |-- crop_tool.css
|   |-- mic_permission.html
|   |-- mic_permission.js
|   |-- utils/
|   |   |-- db.js                   # IndexedDB wrapper (MikeRossDB) & settings
|   |   |-- ai_router.js            # 3-Tier AI Router (Built-in -> BYOK -> JS)
|   |   |-- deterministic_parser.js # Offline date/time/priority/Taglish parser
|   |   |-- conflict_radar.js       # Schedule overlap & duplicate detector
|   |   |-- google_calendar.js      # chrome.identity + .ics/template fallback
|   |   |-- todoist.js              # Todoist API v1 + OAuth 2.0 PKCE + Token
|   |   |-- sync_queue.js           # chrome.alarms exponential backoff
|   |   `-- icons.js                # Monochrome inline SVG DOM builders (0 innerHTML)
|   `-- icons/
|       |-- icon16.png
|       |-- icon48.png
|       `-- icon128.png
|-- docs/
|   |-- project_mike_ross_srs_ddd_v3.md
|   `-- privacy-policy.html         # For free GitHub Pages (CWS + Google OAuth)
|-- AGENTS.md
|-- .gitignore
`-- README.md
```

---

# 10. DEVELOPMENT PHASES & ACCEPTANCE CRITERIA

## Phase 1: Extension Shell, Suit & Tie UI, and Local Memory (`IndexedDB`)
- **Deliverables**: `manifest.json`, monochrome collar-and-tie icons, `popup.html/css/js` (4-tab Suit & Tie shell), `utils/db.js`, `utils/deterministic_parser.js`.
- **Acceptance**: Extension loads unpacked in Chrome with zero console errors; user can manually add, view, complete, and delete an item persisted in `IndexedDB`.

## Phase 2: Angle A — Batch `Scan Page` + 3-Tier AI Router
- **Deliverables**: `content_script.js` (readable DOM text + selection + `#:~:text=` builder), `utils/ai_router.js` (Chrome `LanguageModel` + BYOK + deterministic fallback), Batch Review UI in `Scan Page` tab.
- **Acceptance**: Clicking `"Scan This Page"` on a syllabus or email extracts multiple structured tasks/events with working deep-links back to the source text; degrades cleanly if Built-in AI is unavailable.

## Phase 3: Angle B — Eidetic Memory (`Recall` & `Conflict Radar`)
- **Deliverables**: `utils/conflict_radar.js`, `background.js` tab listener + Silk Navy toolbar badge, `Recall` tab ("On This Page" + search), `Briefing` tab (Today/Upcoming/Overdue).
- **Acceptance**: Revisiting a page with 2 open items displays `2` on the toolbar badge; creating an overlapping event displays a conflict warning before saving.

## Phase 4: Quick Clip Modes (Screenshot Crop + Voice + Text)
- **Deliverables**: `crop_tool.js` + `crop_tool.css`, Web Speech API voice capture (60s cap), `Clip` tab wiring into `ai_router.js`.
- **Acceptance**: User can crop any region of a tab or record a voice note and save the parsed item; zero raw image/audio bytes stored in `IndexedDB`.

## Phase 5: Sync, Settings, Export/Wipe & Chrome Web Store Prep
- **Deliverables**: `utils/google_calendar.js` (OAuth + `.ics`/deep-link), `utils/todoist.js` (API v1 PKCE), `utils/sync_queue.js`, Settings panel (BYOK, export JSON, delete all data), `docs/privacy-policy.html`, `README.md`.
- **Acceptance**: End-to-end sync verified for Google Calendar and Todoist; offline sync retries via `chrome.alarms`; extension passes Chrome Web Store manifest/permission review checklist.

## Phase 6: Ross Rebrand, Bookmark-Fold Mark & Unified Composer
- **Deliverables**: Rebrand to **Ross**, Iris Violet Bookmark-Fold icons (`icon16/48/128.png`), unified `Add` composer (`Text` / `Crop` / `Voice`), plain-English copy across `Scan`, `Add`, `Saved`, and `Upcoming`.
- **Acceptance**: Crisp visual hierarchy, zero-jargon labels, and 100% backward compatibility with `MikeRossDB` v1.

## Phase 7: Human-Centric Omnibox UX, Global Shortcuts, and Classic View Toggle
- **Deliverables**:
  1. Single-DOM dual-layout state machine (`settings.ui_mode: 'omnibox' | 'classic'`, default `'omnibox'`, controlled via `document.body.dataset.uiMode` + `#toggle-ui-mode` header toggle + Preferences control).
  2. MV3 `"commands"` shortcuts (`_execute_action`: `Alt+R` / `MacCtrl+R` with input auto-focus; idempotent `quick-crop`: `Alt+Shift+C` / `MacCtrl+Shift+C` in `background.js` + `crop_tool.js`) and Preferences shortcut viewer (`chrome.commands.getAll()` + `chrome://extensions/shortcuts` link) with `0` new permissions.
  3. Warm Editorial Paper (`#FAF9F5`) & Iris Violet (`#5B46E5`) palette across `popup.css`, `mic_permission.html`, and `docs/privacy-policy.html`.
  4. Zero-friction Omnibox composer (1-tap voice with Iris Violet pulse + `0:00` timer, 1-tap crop with inline removable thumbnail, inline `"Scan this page"` / `"Scan selected text"` unfolding, and conversational/Taglish cleanup on `Enter` with `3.5s` timeout fallback while keeping clean short inputs instantaneous).
  5. Progressive-disclosure single-row saved task cards (`6px` semantic dot, click/`Enter`/`Space` drawer with inline edit & sync actions) and Smart Feed (`On this page` when non-empty + unified `Upcoming` + header search toggle).
  6. Uniform monochrome inline `<svg>` system (`utils/icons.js`, `0` `.innerHTML`, `0` Unicode emojis/dingbats across the entire repository).
- **Acceptance**: All shortcuts, 1-tap voice/crop/scan flows, Taglish `Enter` cleanup, progressive card drawers, mid-draft mode toggles, and automated zero-emoji checks pass in `chrome://extensions` with zero regressions.

---

# 11. RELEASE & DISTRIBUTION STRATEGY ($0 LAUNCH)

- **GitHub Releases (`$0`)**: Primary universal distribution (`ross-v3.0.0.zip` with POSIX `/` forward-slash paths and `manifest.json` at the archive root) supporting unpacked installation across Google Chrome (`chrome://extensions`), Microsoft Edge (`edge://extensions`), Brave, and Arc.
- **Microsoft Edge Add-ons (`$0` Partner Center Registration)**: Official one-click store distribution for Microsoft Edge users, backed by automatic graceful fallback to Tier 2 BYOK / Tier 3 local parsing when Chrome's `LanguageModel` API is absent and zero-setup Calendar links / `.ics` export.
- **Chrome Web Store (Demand-Gated)**: The codebase, manifest, permissions, privacy policy, and 24-bit RGB promotional assets are audited for full Chrome Web Store compliance, with store publication held until community stars or GitHub Issues indicate clear user demand.

---

**END OF DOCUMENT**