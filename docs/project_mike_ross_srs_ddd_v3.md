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
**Operating Cost**: $0/month forever (only Google's one-time $5 Chrome Web Store developer registration fee)

---

## HOW TO READ THIS DOCUMENT (Instructions for the Implementing AI)

1. Implement strictly in the Phase order defined in Section 15 (Phase 1 → Phase 5). Do not skip ahead or bundle multiple phases into one unverified dump.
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
   ├── content_script.js  ──► DOM readable text extraction + text-fragment anchor builder
   └── crop_tool.js       ──► User-triggered screenshot selection overlay

[Extension Popup (380px) — Ross Iris Violet SaaS UI]
   ├── Scan       ──► Batch page task & deadline review
   ├── Add        ──► Unified composer (Text / Crop / Voice) + Open tasks
   ├── Saved      ──► Items linked to current URL/domain + search + Archived
   └── Upcoming   ──► Grouped schedule + time overlap alerts + Preferences

[Background Service Worker (background.js)]
   ├── Tab URL listener ──► Queries IndexedDB ──► Updates toolbar badge count
   ├── 3-Tier AI Router (ai_router.js)
   │     ├── Tier 1: Chrome Built-in AI (LanguageModel API, on-device)
   │     ├── Tier 2: Optional User BYOK (OpenAI-compatible / Gemini REST)
   │     └── Tier 3: Deterministic JS Parser (regex dates + priority + manual floor)
   ├── Conflict Radar (conflict_radar.js) ──► Checks IndexedDB date/time overlaps
   └── Sync Manager (sync_manager.js)
         ├── Google Calendar (chrome.identity.getAuthToken + .ics/deep-link fallback)
         └── Todoist API v1 (OAuth 2.0 PKCE + offline retry queue via chrome.alarms)

[Local Storage]
   ├── IndexedDB: MikeRossDB (items, sync_queue)
   └── chrome.storage.local (user preferences, BYOK config, OAuth state)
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

- `settings`: `{ default_priority: 'medium', default_tags: [], auto_badge: true, byok_enabled: false, byok_endpoint: '', byok_model: '', byok_api_key: '' }`
- `todoist_auth`: `{ access_token, refresh_token, expires_at }` (PKCE tokens)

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

# 7. TRUSTWORTHY IRIS VIOLET SAAS DESIGN SYSTEM

## 7.1 Visual Philosophy
Clean, trustworthy, plain-English SaaS utility aesthetic (inspired by Grammarly, Scribbr, Loom, and Stripe). Crisp `#F8FAFC` slate canvas, flat `#FFFFFF` `10px`-radius cards with `1px solid #E2E8F0` hairline borders, `8px`-radius controls, solid **Iris Violet (`#5B46E5`)** primary actions, `tabular-nums` alignment on dates/timers/counts, quiet borderless empty states, and literal plain-English microcopy—zero neon gradients, zero puffy pill stacks, zero dramatic jargon.

## 7.2 CSS Design Tokens (`popup.css`)

```css
:root {
  --bg-canvas: #F8FAFC;
  --bg-surface: #FFFFFF;
  --bg-subtle: #F1F5F9;
  --border-subtle: #E2E8F0;
  --border-strong: #CBD5E1;
  --text-primary: #0F172A;
  --text-secondary: #475569;
  --text-muted: #94A3B8;
  --accent: #5B46E5;
  --accent-hover: #4C38CC;
  --accent-tint: #F3F1FF;
  --accent-border: #DDD6FE;
  --focus-ring: rgba(91, 70, 229, 0.16);
  --status-warn: #B45309;
  --status-warn-bg: #FEF3C7;
  --status-danger: #BE123C;
  --status-danger-bg: #FFE4E6;
  --shadow-card: 0 1px 2px rgba(15, 23, 42, 0.04);
  --radius-card: 10px;
  --radius-control: 8px;
  --radius-chip: 6px;
  --font-sans: Inter, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
}
```

## 7.3 Icon Specification (`Bookmark-Fold` Mark)
- `icon16.png`, `icon48.png`, `icon128.png`: High-contrast rounded-square **Iris Violet (`#5B46E5`)** badge containing a crisp white (`#FFFFFF`) bookmark silhouette with a folded top-right page corner (`#DDD6FE` fold accent at `48x48` and `128x128`; bold pixel-snapped silhouette at `16x16`) for sharp legibility on both light and dark Chrome toolbars.

## 7.4 Popup Layout & UX Principles (380px width × up to 580px height)
- **Header (44px)**: Clean `#FFFFFF` header with inline Bookmark-Fold `<svg>` + sentence-case **`Ross`** wordmark (`font-weight: 650`, `#0F172A`, `-0.015em` tracking) + Preferences button.
- **Single Top Navigation Bar (4 tabs)**:
  1. **Scan** — `"Scan this page"` / `"Scan selected text"` + `"Found on this page"` review checklist + `"Save selected"`.
  2. **Add** — Persistent unified composer card:
     - Upper area swaps smoothly between quick text input (`"Add a task or deadline..."`), region crop launcher/preview, and the 60s voice recorder.
     - Single-row bottom toolbar (`380px`-safe, `nowrap`) with compact icon+label switches (**`Text`**, **`Crop`**, **`Voice`**) on the left and **`Details`** + `8px`-radius **`Save`** on the right.
     - **`"Open tasks"`** list below (with quiet canvas-level empty text when empty).
  3. **Saved** — Surfaces `"On this page"` and `"Also on {domain}"` open tasks with 1-click `View on page ↗` deep-link jump, search bar, and filter chips (`All`, `Open`, `Events`, `High`, `Archived`).
  4. **Upcoming** — Plain-English grouped schedule (`Time overlaps`, `Overdue`, `Today`, `Upcoming`, `No date`, `Completed`) + Calendar/`.ics`/Todoist sync chips.
- **Human-Centric Card & Empty-State Rules**:
  - `18px` rounded checkboxes with smooth `#5B46E5` completion fill.
  - Natural 12-hour date/time labels (`Today · 5:00 PM`, `Tomorrow · 9:30 AM`) rendered with `font-variant-numeric: tabular-nums`.
  - Empty states render quietly centered on the `#F8FAFC` canvas without elevated white boxes.
  - Never repeat raw input underneath cleaned titles, and never show raw `%` confidence badges (only show `"Double-check details"` when `confidence < 0.5`).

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
├── extension/
│   ├── manifest.json
│   ├── popup.html
│   ├── popup.css
│   ├── popup.js
│   ├── background.js
│   ├── content_script.js
│   ├── crop_tool.js
│   ├── crop_tool.css
│   ├── utils/
│   │   ├── db.js                  # IndexedDB wrapper (MikeRossDB)
│   │   ├── ai_router.js           # 3-Tier AI Router (Built-in -> BYOK -> JS)
│   │   ├── deterministic_parser.js# Offline date/time/priority parser
│   │   ├── conflict_radar.js      # Schedule overlap & duplicate detector
│   │   ├── google_calendar.js     # chrome.identity + .ics/deep-link fallback
│   │   ├── todoist.js             # Todoist API v1 + OAuth 2.0 PKCE
│   │   └── sync_queue.js          # chrome.alarms exponential backoff
│   └── icons/
│       ├── icon16.png
│       ├── icon48.png
│       └── icon128.png
├── docs/
│   ├── project-mike-ross-SRS-DDD-v3.md
│   └── privacy-policy.html        # For free GitHub Pages (CWS + Google OAuth)
├── .gitignore
├── LICENSE
└── README.md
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

---

**END OF DOCUMENT**