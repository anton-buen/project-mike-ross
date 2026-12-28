# Project Mike Ross — Agent Rules

## Source of Truth
- Read `docs/project_mike_ross_srs_ddd_v3.md` before planning or writing any code.
- Treat the v3 spec as the single source of truth. Do not reference or reintroduce any Python, FastAPI, SQLite, or Hugging Face backend code from v2.

## Hard Technical Constraints
- Manifest V3 Chrome Extension only.
- Pure vanilla JavaScript (ES modules), HTML, and CSS only.
- ZERO build steps, ZERO bundlers, ZERO frameworks (no React, Vue, TypeScript, Tailwind, or npm dependencies).
- ZERO developer-hosted servers and ZERO paid APIs. All storage is local (`IndexedDB` + `chrome.storage.local`).
- Follow the minimalist "Suit & Tie" design tokens and 380px popup layout defined in v3.

## Required Workflow
1. Work strictly one phase at a time in the order defined in the v3 spec.
2. Before writing any code for a phase, present a concise file-by-file Implementation Plan and wait for my explicit approval.
3. Keep files small, modular, and clearly commented so I can read and understand every file we ship.
4. After implementing a phase, give me step-by-step manual verification instructions for `chrome://extensions` (Developer Mode -> Load unpacked).
5. Never run `git commit` or `git push` automatically—let me test first and approve each commit.