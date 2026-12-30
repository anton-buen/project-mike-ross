# Project Mike Ross (v3.0)

**Minimalist, 100% local-first Chrome extension with eidetic browser memory.**

Project Mike Ross turns syllabi, email threads, docs, screenshots, and voice notes into structured tasks and events—complete with verbatim `#:~:text=...` deep links back to the exact sentence on the page, live schedule conflict detection before you save, and contextual resurfacing when you return to a website.

---

## Core Capabilities

- **Angle A — Batch `Scan Page`**: Extracts up to 10 tasks, deadlines, exams, and meetings from the active webpage (or highlighted selection) in one pass, attaching hash-aware WICG Text-Fragment deep links (`View on page ↗`).
- **Quick `Clip` (`Text` · `Screenshot` · `Voice`)**:
  - **Text**: Instant `<1ms` parsed preview chips (`Tomorrow · 5:00 PM`, `High`, `#legal`) with progressive-disclosure details and 1-tap `Smart fill`.
  - **Screenshot**: Crosshair spotlight region cropper (`OffscreenCanvas`, DPR-scaled) routed to multimodal on-device Vision AI with region-text fallback. Zero raw image bytes are ever written to disk.
  - **Voice**: Pause-tolerant Web Speech dictation (`60s` cap) with live preview chips and automatic structuring.
- **Angle B — Eidetic Memory (`Recall` & `Conflict Radar`)**:
  - **Contextual Resurface & Silk Navy Badge**: Quietly displays the open item count (`#1E3A5F` badge) on the toolbar icon when revisiting a page or domain with open commitments, surfacing `"On This Page"` vs `"Also on {domain}"` in **Recall**.
  - **Live Conflict Radar**: Flags overlapping scheduled events, duplicate commitments, and busy days *before* you save—both inline in **Clip** / **Scan Page** and inside **Briefing**.
- **3-Tier Resilient AI Router**:
  1. **Tier 1**: Chrome Built-in AI (`LanguageModel` Prompt API — 100% private and on-device).
  2. **Tier 2**: Optional Bring-Your-Own-Key (BYOK) HTTPS endpoint (OpenAI-compatible or Gemini REST), gated by runtime `chrome.permissions.request()`.
  3. **Tier 3**: Zero-dependency deterministic offline JS parser (`deterministic_parser.js`) so every feature works offline on any hardware.
- **Day-1 Calendar & Todoist Sync**:
  - **Google Calendar**: Zero-setup `Calendar ↗` template links and strict RFC 5545 `.ics` downloads on Day 1, plus optional OAuth (`calendar.events`) direct API push.
  - **Todoist Unified API v1**: Supports both Personal API Tokens and OAuth 2.0 PKCE (`POST https://api.todoist.com/api/v1/tasks`), backed by an offline-resilient `sync_queue` with `chrome.alarms` exponential backoff (`5s` → `30s` → `5m` → `30m`).

---

## Tech Stack & Hard Constraints

- **Manifest V3 Chrome Extension only** — zero backend servers, zero databases to host, `$0/month` operating cost.
- **Pure Vanilla JavaScript (ES Modules), HTML5, and CSS3** — zero frameworks, zero bundlers, zero `npm` dependencies, and `0` `.innerHTML` calls.
- **100% Local Storage** — `IndexedDB` (`MikeRossDB` v1) + `chrome.storage.local` + volatile `chrome.storage.session`.

---

## Local Installation (Zero Build Step)

1. Open Google Chrome and navigate to `chrome://extensions`.
2. Toggle **Developer mode** ON in the top-right corner.
3. Click **Load unpacked** and select the [`extension/`](./extension) directory inside this repository.
4. Pin **Project Mike Ross** (suit-and-tie monogram) to your Chrome toolbar.

---

## Optional AI & Sync Setup

### 1. Chrome Built-in AI (Tier 1 On-Device)
On supported desktop hardware in modern Chrome builds:
1. Enable `chrome://flags/#optimization-guide-on-device-model` (**Enabled BypassPerfRequirement**) and `chrome://flags/#prompt-api-for-gemini-nano` (plus `#prompt-api-for-gemini-nano-multimodal-input` for on-device Screenshot Vision).
2. Relaunch Chrome. Open **Preferences (`⚙`)** in Mike Ross to verify `On-device AI ready` / `On-device AI available`.

### 2. Google Calendar Direct API Sync (Optional)
Every dated item works out of the box with **Calendar ↗** and **`.ics`** download. To enable 1-tap background push via the Google Calendar API:
- **Unpacked Testing via Preferences**: Create an OAuth 2.0 Web Application Client ID in Google Cloud Console (enable the **Google Calendar API**, add scope `https://www.googleapis.com/auth/calendar.events`, and add the exact `https://<extension-id>.chromiumapp.org/google` Authorized Redirect URI shown inside **Preferences → Google Calendar → Setup**), then paste the Client ID into Preferences and click **Connect Google**.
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
Open **Preferences (`⚙`) → Todoist sync → Setup**:
- **Fastest (Personal Token)**: Copy your API token from **Todoist Settings → Integrations → Developer**, paste it into **Personal API Token**, and click **Save token**.
- **OAuth 2.0 PKCE**: Register an app in the Todoist App Management Console using the `https://<extension-id>.chromiumapp.org/todoist` OAuth Redirect URI displayed in Preferences, paste your `client_id`, and click **Connect OAuth**.

---

## Chrome Web Store Submission Checklist

### Single-Purpose Summary
> Project Mike Ross extracts actionable tasks, deadlines, and events from webpages or quick notes into a private, local-first browser agenda with schedule conflict detection and contextual page recall.

### Least-Privilege Permission Justifications

| Permission | Chrome Web Store Reviewer Justification |
|------------|----------------------------------------|
| `storage` | Persists user preferences in `chrome.storage.local` and temporary in-review scan/crop drafts in RAM-only `chrome.storage.session`. |
| `activeTab` | Grants temporary access to the current tab strictly when the user clicks **Scan This Page** or **Select Region on Page**. |
| `scripting` | Injects `content_script.js` or `crop_tool.js`/`crop_tool.css` on-demand when initiated by the user, avoiding persistent `<all_urls>` content scripts. |
| `tabs` | Reads the active tab's URL/hostname locally to update the contextual toolbar badge count and surface open commitments saved from that page or site. |
| `alarms` | Drives MV3-compliant exponential backoff retries for offline Calendar/Todoist sync jobs and runs daily 30-day archival maintenance. |
| `identity` | Authenticates opt-in Google Calendar and Todoist OAuth 2.0 PKCE flows without a backend server. |
| `optional_host_permissions` (`https://*/*`) | Requested dynamically at runtime via `chrome.permissions.request()` *only* for specific origins the user explicitly configures (Google Calendar API, Todoist API, or a user-supplied BYOK AI endpoint). Zero host permissions are requested at install time. |

### Pre-Publish Verification
- **Remote Code**: Select **"No, I am not using Remote code"** (100% bundled vanilla ES modules; zero external `<script>` tags or CDN imports).
- **Privacy Policy URL**: Enable GitHub Pages on the `docs/` folder (or root) and point your Chrome Web Store & Google OAuth verification forms to `docs/privacy-policy.html`.
- **Package Zip**: Zip the contents of `extension/` (`manifest.json` at the archive root) and upload to the Chrome Developer Dashboard.
