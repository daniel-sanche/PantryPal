# PantryPal Fork Changes

This file tracks every customization made in this fork of [Pantry Raider](https://pantryraider.app/) (kept separate from upstream `CHANGELOG.md` to avoid merge conflicts).

---

## 2026-11-29 — Barcode-Buddy-Inspired Scan Home Screen (`/ui/scan`)

### Summary
Replaced the default landing experience at `/ui/` with a clean, iPad-friendly **Scan** home screen inspired by Barcode Buddy while keeping the standard top navigation bar and preserving `/ui/add` (full Manage Pantry) and `/ui/start` (Glance) intact.

### What Changed
- **New Scan home page (`/ui/scan`)**:
  - **"Ready to scan" status hero** tinted to the active scanner mode (green for Add, amber for Remove, blue for Shopping, purple for Audit) with live scanner heartbeat indicator and a brief pulse when a scan arrives.
  - **4-mode toggle bar** (`Add`, `Remove`, `Shopping`, `Audit`) synced with the shared `/pending/scanner-mode` backend and `PRKioskStatus` loop so hardware scanners, Stream Deck, and NeoKeys stay in sync.
  - **Single unified scan bar** supporting hardware/Bluetooth keyboard-wedge scanning anywhere on the page, manual barcode entry (plus item-name entry with autocomplete in Shopping mode), fullscreen camera scanning, and a snap-barcode-photo fallback.
  - **Inline "Just Scanned" quick editor** right below the scan bar in Add mode:
    - Rename the item inline (auto-saves via `PATCH /pending/{id}`, highlights unknown barcodes cleanly).
    - Set expiration / best-by date via date picker or one-tap preset chips (`+3 days`, `+1 week`, `+2 weeks`, `+1 month`, `+3 months`, `+6 months`, `Clear`).
    - Step quantity (`-` / `+`) and change storage location (automatically reflects server-recomputed expiry rules).
    - Perform pending actions without leaving the screen: **Add to Inventory** (single item) or **Discard**.
  - **Live Pending Queue** in Add mode (and Recent Scans feed in Remove / Shopping / Audit modes):
    - Tap any pending item to edit it in the quick editor, commit individual items, discard items, or click **Add All to Inventory** directly from the home screen (with a link to the full `/ui/pending` Review page).
- **Default home routing**:
  - Added `Scan` (`ui/scan`) as the first tab in `NAV_TABS` so `/ui/` opens on `/ui/scan` by default (custom `nav_order` in Settings still overrides it).
  - Kept the standard `base.html` top navigation bar for reaching all other pages.
- **Background enrichment race guard**:
  - Updated `enrich_pending_item()` in `service/app/routers/pending.py` to re-query the row before writing and preserve user-edited `name` and `best_by_date` values if a background barcode lookup completes after an inline edit (and safely no-op if the item was already discarded/committed).

### Files Added / Modified
- Added: `service/app/templates/scan.html`
- Added: `service/app/static/css/scan.css`
- Added: `service/app/static/js/pages/scan.js`
- Added: `tests/test_scan_home.py`
- Added: `FORK_CHANGES.md`
- Modified: `service/app/routers/ui.py` (`GET /ui/scan`)
- Modified: `service/app/routers/pending.py` (`enrich_pending_item` user-edit guard)
- Modified: `service/app/navigation.py` (added `scan` tab as default home)
- Modified: `service/app/services/url_safety.py` (added `ui/scan` to `NAV_PAGES`)
- Modified: `service/app/static/js/barcode-capture.js` (avoid double-capturing wedge scans on `/ui/scan`)
- Modified: `tests/data/route_families.json` (added `GET /ui/scan`)
- Modified: `tests/test_navigation.py` (updated default-home assertions for `ui/scan`)
