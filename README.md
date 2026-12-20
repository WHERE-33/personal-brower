# PersonaWeb — Account-Based Personal Web Browser

An account-based desktop web browser built with **Electron**, **encrypted per-account SQLite caching**, and **Supabase** authentication & cross-device synchronization.

## Architecture Overview

- **Strong Account Isolation**:
  - Every authenticated account uses a dedicated Chromium storage partition (`persist:acct_<accountId>`), isolating cookies, localStorage, IndexedDB, and web sessions.
  - Every account stores its local browser state (workspaces, tab groups, tabs, bookmarks, history, downloads, extensions, settings, themes, encrypted vault, and offline sync outbox) inside an AES-256-GCM encrypted SQLite database at `<userData>/account-browser-data/profiles/<accountId>/profile.db.enc`.
  - Saved passwords & credentials use an extra End-to-End Encryption (AES-256-GCM) layer so neither the local disk nor Supabase Postgres ever stores plaintext passwords.
- **Account Lifecycle**:
  - Cloud accounts (Supabase Auth + Postgres Row Level Security) and optional Local-Only accounts.
  - Login restores personal settings, themes, workspaces, tab groups, tabs, bookmarks, history, downloads, extensions, and encrypted credentials.
  - Logout saves & syncs latest changes, destroys active `WebContentsView` instances, closes & zeroes in-memory encryption keys and SQLite handles, clears active auth tokens, and returns to the login screen without deleting cloud data.
- **Offline-First Cross-Device Sync**:
  - Mutations write to local SQLite and enqueue into `sync_outbox`.
  - `SyncEngine` pushes outbox changes for user-enabled categories, pulls remote deltas, and resolves conflicts via deterministic Last-Write-Wins (timestamp + version + soft-delete tombstones).

## Setup

1. Install dependencies:
   ```bash
   npm install
   ```
2. Configure Supabase Cloud Sync (optional if using Local-Only accounts):
   - Create a Supabase project and run [supabase/migrations/001_initial_schema.sql](supabase/migrations/001_initial_schema.sql) in the Supabase SQL Editor.
   - Copy `.env.example` to `.env` and fill in `SUPABASE_URL` and `SUPABASE_ANON_KEY` (or configure them inside the app via **Cloud Setup**).
3. Launch the browser:
   ```bash
   npm start
   ```
4. Run automated tests:
   ```bash
   npm test
   ```
