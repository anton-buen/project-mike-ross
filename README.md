# Ross — Page Tasks & Deadline Helper (v3.0)

**Trustworthy, 100% local-first Chrome extension for turning webpages, screenshots, and voice notes into organized tasks and deadlines.**

Ross pulls tasks, dates, and meetings from syllabi, email threads, docs, cropped page areas, and live voice notes—complete with verbatim `#:~:text=...` deep links back to the exact sentence on the page, live time-overlap checks before you save, and quiet page badges when you return to a website.

## Availability and Browser Stores

Ross is free, open-source, and available across Chromium browsers:

- **GitHub Releases (Chrome, Edge, Brave, Arc):** Download `ross-v3.0.0.zip` from [GitHub Releases](https://github.com/anton-buen/project-mike-ross/releases), extract it, and load unpacked at `chrome://extensions` (or `edge://extensions`).
- **Microsoft Edge Add-ons:** Official free store listing for Microsoft Edge (submission in progress).
- **Chrome Web Store (Community-Driven):** Ross is already packaged and audited for Chrome Web Store compliance, and I intend to publish it on the Chrome Web Store if and only if there is demand for it. If you want one-click Chrome Web Store installation, star this repository or ask on [GitHub Issues](https://github.com/anton-buen/project-mike-ross/issues) — if people ask for it, I will definitely put it up.

---

## Core Capabilities

- **Quick Omnibox (Default) & Classic 4-Tab Toggle**:
  - **Quick Omnibox**: Opens straight into a calm, warm editorial prompt (`"Write, paste, or dictate a task..."`) with 1-tap voice dictation, 1-tap webpage region crop with inline attachment thumbnail, automatic conversational and Taglish phrasing cleanup on `Enter`, an inline `"Scan this page"` bar, and progressive-disclosure single-row task cards.
  - **Classic Tabs Toggle**: Switch anytime between **Quick Omnibox** and the 4-tab layout (`Scan`, `Add`, `Saved`, `Upcoming`) from the top-right header toggle without losing typed text, active scans, or cropped snippets.
- **Global Keyboard Shortcuts (Zero Extra Permissions)**:
  - `Alt+R` (`MacCtrl+R` on macOS): Open Ross quick capture with the input already focused.
  - `Alt+Shift+C` (`MacCtrl+Shift+C` on macOS): Launch (or cancel) area crop directly on the current webpage in one step.
- **`Scan` — Batch Page Extraction**: Pulls up to 10 tasks, deadlines, exams, and meetings from the current webpage (or selected text) in one pass, attaching hash-aware WICG Text-Fragment deep links (`View on page`).
- **`Add` — Multimodal Capture (`Text` · `Crop` · `Voice`)**:
  - **Text & Conversational Cleanup**: Instant `<1ms` parsed preview chips (`Tomorrow, 5:00 PM`, `High`, `#work`), plus automatic AI phrasing cleanup for messy speech or mixed-language/Taglish notes with a `3.5s` offline fallback.
  - **Crop**: Crosshair spotlight region selector (`OffscreenCanvas`, DPR-scaled) routed to multimodal on-device Vision AI with region-text fallback. Zero raw image bytes are ever written to disk.
  - **Voice**: 1-tap pause-tolerant Web Speech dictation (`60s` cap) with an Iris Violet pulse dot, tabular `0:00` timer, and automatic structuring.
- **`Saved` & `Upcoming` — Contextual Recall & Overlap Detection**:
  - **Contextual Resurface & Iris Violet Badge**: Quietly displays the open task count (`#5B46E5` badge) on the toolbar icon when revisiting a page or domain with open tasks, surfacing `"On this page"` automatically at the top of your feed.
  - **Live Time Overlap Checks**: Flags overlapping scheduled events, duplicate tasks, and busy days *before* you save—both inline in the composer/batch checklist and inside **Upcoming** (`Time overlaps`, `Overdue`, `Today`, `Upcoming`, `No date`).
- **3-Tier Resilient AI Router**:
  1. **Tier 1**: Chrome Built-in AI (`LanguageModel` Prompt API — 100% private and on-device).
  2. **Tier 2**: Optional Bring-Your-Own-Key (BYOK) HTTPS endpoint (OpenAI-compatible or Gemini REST), gated by runtime `chrome.permissions.request()`.
  3. **Tier 3**: Zero-dependency deterministic offline JS parser (`deterministic_parser.js`) so every feature works offline on any hardware.
- **Day-1 Calendar & Todoist Sync**:
  - **Google Calendar**: Zero-setup `Calendar` template links and strict RFC 5545 `.ics` downloads on Day 1, plus optional OAuth (`calendar.events`) direct API push.
  - **Todoist Unified API v1**: Supports both Personal API Tokens and OAuth 2.0 PKCE (`POST https://api.todoist.com/api/v1/tasks`), backed by an offline-resilient `sync_queue` with `chrome.alarms` exponential backoff (`5s` -> `30s` -> `5m` -> `30m`).

---

## Tech Stack & Hard Constraints

- **Manifest V3 Chrome Extension only** — zero backend servers, zero databases to host, `$0/month` operating cost.
- **Pure Vanilla JavaScript (ES Modules), HTML5, and CSS3** — zero frameworks, zero bundlers, zero `npm` dependencies, and `0` `.innerHTML` calls.
- **100% Local Storage** — `IndexedDB` (`MikeRossDB` v1) + `chrome.storage.local` + volatile `chrome.storage.session`.

---

## Local Installation (Zero Build Step)

1. Open Google Chrome (`chrome://extensions`) or Microsoft Edge (`edge://extensions`).
2. Toggle **Developer mode** ON in the top-right corner.
3. Click **Load unpacked** and select the [`extension/`](./extension) directory inside this repository.
4. Pin **Ross** (Iris Violet bookmark-fold icon) to your Chrome toolbar.

---

## Optional AI & Sync Setup

### 1. Chrome Built-in AI (Tier 1 On-Device)
On supported desktop hardware in modern Chrome builds:
1. Enable `chrome://flags/#optimization-guide-on-device-model` (**Enabled BypassPerfRequirement**) and `chrome://flags/#prompt-api-for-gemini-nano` (plus `#prompt-api-for-gemini-nano-multimodal-input` for on-device Crop Vision).
2. Relaunch Chrome. Open **Preferences** in Ross to verify `On-device AI ready` / `On-device AI available`.

### 2. Google Calendar Direct API Sync (Optional)
Every dated item works out of the box with **Calendar** links and **`.ics`** download. To enable 1-click background push via the Google Calendar API:
- **Unpacked Testing via Preferences**: Create an OAuth 2.0 Web Application Client ID in Google Cloud Console (enable the **Google Calendar API**, add scope `https://www.googleapis.com/auth/calendar.events`, and add the exact `https://<extension-id>.chromiumapp.org/google` Authorized Redirect URI shown inside **Preferences -> Google Calendar -> Setup**), then paste the Client ID into Preferences and click **Connect Google**.
- **Production Chrome Web Store `manifest.json` (`getAuthToken`)**: Register a Chrome Extension OAuth Client ID bound to your published extension ID and add this block to `extension/manifest.json` before zipping:
  ```json
  "oauth2": {
    "client_id": "YOUR_CHROME_EXTENSION_CLIENT_ID.apps.googleusercontent.com",
    "scopes": [
      "https://www.googleapis.com/auth/calendar.events"
    ]
  }
  ```

### 3. Todoist Sync (API v1)
Open **Preferences -> Todoist sync -> Setup**:
- **Fastest (Personal Token)**: Copy your API token from **Todoist Settings -> Integrations -> Developer**, paste it into **Personal API Token**, and click **Save token**.
- **OAuth 2.0 PKCE**: Register an app in the Todoist App Management Console using the `https://<extension-id>.chromiumapp.org/todoist` OAuth Redirect URI displayed in Preferences, paste your `client_id`, and click **Connect OAuth**.

---

## Chrome Web Store Submission Checklist

### Single-Purpose Summary
> Ross extracts tasks, deadlines, and events from webpages, screenshots, or voice notes into a private, local-first browser task list with time-overlap detection and page-level recall.

### Least-Privilege Permission Justifications

| Permission | Chrome Web Store Reviewer Justification |
|------------|----------------------------------------|
| `storage` | Persists user preferences in `chrome.storage.local` and temporary in-review scan/crop/PKCE state in RAM-only `chrome.storage.session`. |
| `activeTab` | Grants temporary access to the current tab strictly when the user clicks **Scan this page**, clicks **Crop** / **Select area**, or presses the `Alt+Shift+C` (`MacCtrl+Shift+C`) quick-crop shortcut. |
| `scripting` | Injects `content_script.js` or `crop_tool.js`/`crop_tool.css` on-demand when initiated by the user, avoiding persistent `<all_urls>` content scripts. |
| `tabs` | Reads the active tab's URL/hostname locally to update the contextual toolbar badge count and surface open tasks saved from that page or site. |
| `alarms` | Drives MV3-compliant exponential backoff retries for offline Calendar/Todoist sync jobs and runs daily 30-day archival maintenance. |
| `identity` | Authenticates opt-in Google Calendar and Todoist OAuth 2.0 PKCE flows without a backend server. |
| `optional_host_permissions` (`https://*/*`) | Requested dynamically at runtime via `chrome.permissions.request()` *only* for specific origins the user explicitly configures (Google Calendar API, Todoist API, or a user-supplied BYOK AI endpoint). Zero host permissions are requested at install time. |

### Pre-Publish Verification
- **Remote Code**: Select **"No, I am not using Remote code"** (100% bundled vanilla ES modules; zero external `<script>` tags or CDN imports).
- **Privacy Policy URL**: Enable GitHub Pages on the `docs/` folder (or root) and point your Chrome Web Store & Google OAuth verification forms to `docs/privacy-policy.html`.
- **Package Zip**: Zip the contents of `extension/` (`manifest.json` at the archive root) and upload to the Chrome Developer Dashboard.
