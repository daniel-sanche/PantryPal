# PantryPal Fork Changes

This file tracks every customization made in this fork of [Pantry Raider](https://pantryraider.app/) (kept separate from upstream `CHANGELOG.md` to avoid merge conflicts).

---

## 2026-11-29 — Decluttered Category-Filtered Cook Page (`/ui/cook`)

### Summary
Replaced the default `/ui/cook` view with a cleaner PantryPal Cook variation that filters both local and **"From the Web"** suggestions using your customizable recipe categories, removes the heavy tuning/wizard chrome, and collapses **Worth a Shop Run** and **From the Web** by default.

### What Changed
- **Category filtering on `GET /mealie/suggest?category=...`**:
  - Added `matches_category()` and `filter_recipes_by_category()` in `service/app/recipe_categories.py`.
  - Local recipes filter by exact case-insensitive match on their saved `categories`.
  - External ("From the Web") recipes now carry normalized `categories` from TheMealDB (`strCategory` + `strTags`) and Spoonacular (`dishTypes`) via `service/app/services/recipes_external.py`, and filter using word-boundary category/keyword matching (so e.g. *Dinner* excludes pure breakfast/dessert/starter web items, while *Breakfast*, *Baking*, *Snacks*, *Lunch*, and custom categories each match cleanly).
  - Filtering runs before tiering in `service/app/routers/mealie.py` so top slots aren't wasted on other categories.
- **Clean Cook UI (`cook_clean.html`, `cook-clean.css`, `cook-clean.js`)**:
  - Removed the "What Can I Cook?" banner, full-width "Launch cook wizard" CTA, "Tune My Suggestions" mega-panel, and extra header button pile.
  - Added the same horizontal category pill tabs as `/ui/recipes` (defaulting to **Dinner** and placing **`All` last**).
  - Kept **Ready to Cook** and **With Pantry Staples** front and center; made **Worth a Shop Run** and **From the Web** collapsible drawer cards that start **collapsed** with live item counts.
  - Added larger `88×88` clickable recipe thumbnails and a collapsible **Ingredients (N)** list inside each card showing in-stock, pantry staple, and missing ingredients at a glance.
  - Preserved in-app quick view (`#cookPreviewModal`), **Cook**, **Plan**, **Add missing**, **Print**, **Ask AI**, and `/ui/cook?generate=<dish>` deep links, while keeping upstream `cook.html` intact on disk.

### Files Added / Modified
- Added: `service/app/templates/cook_clean.html`
- Added: `service/app/static/css/cook-clean.css`
- Added: `service/app/static/js/pages/cook-clean.js`
- Added: `tests/test_cook_clean.py`
- Modified: `service/app/recipe_categories.py`
- Modified: `service/app/services/recipes_external.py`
- Modified: `service/app/routers/mealie.py`
- Modified: `service/app/routers/ui.py`

---

## 2026-11-29 — Customizable Recipe Categories & Category Tabs (`/ui/recipes`)

### Summary
Added customizable recipe categories (`Dinner`, `Breakfast`, `Lunch`, `Snacks`, `Baking` by default) with a pill tab bar on `/ui/recipes` (defaulting to **Dinner** and placing **All** last), a 1-tap multi-category picker in the Recipe Editor modal, and a reorderable **Recipe categories** editor on **Settings → Kitchen → Recipes**.

### What Changed
- **Recipe category settings & registry**:
  - Added `recipe_categories` (default `["Dinner", "Breakfast", "Lunch", "Snacks", "Baking"]`) and `recipe_default_category` (default `"Dinner"`) in `service/app/config.py`, plus normalization helpers in `service/app/recipe_categories.py`.
  - Added `POST /setup/recipe-categories` in `service/app/routers/setup/save.py` and a reorderable **Recipe categories** panel (↑/↓ reorder, add/remove, Default tab selector) in `service/app/templates/setup/_pane_personalization_recipes.html` and `service/app/static/js/setup/helpers.js`.
- **Recipe APIs & UI (`/ui/recipes`)**:
  - Exposed `categories` on `GET /mealie/recipes`, `GET /mealie/recipes/detail`, `POST /mealie/recipes/create`, and `PUT /mealie/recipes/{slug}` (wired into the existing `Recipe.categories` column in `recipe_store.py`).
  - Added a horizontal category pill bar above the recipe list (`Dinner`, `Breakfast`, `Lunch`, `Snacks`, `Baking`, optional `Uncategorized` when present, and **`All` last**). Opens on the configured default tab (falling back to `All` if that tab has no recipes yet), searches across all categories when typing in the search box, and displays compact category badges on cards.
  - Added tappable multi-select category pills inside the Recipe Editor modal so recipes can be tagged in one tap.

### Files Added / Modified
- Added: `service/app/recipe_categories.py`
- Added: `tests/test_recipe_categories.py`
- Modified: `service/app/config.py`
- Modified: `service/app/services/recipe_store.py`
- Modified: `service/app/routers/mealie.py`
- Modified: `service/app/routers/ui.py`
- Modified: `service/app/routers/setup/page.py`
- Modified: `service/app/routers/setup/save.py`
- Modified: `service/app/templates/recipes.html`
- Modified: `service/app/static/js/pages/recipes.js`
- Modified: `service/app/templates/setup/_pane_personalization_recipes.html`
- Modified: `service/app/static/js/setup/helpers.js`
- Modified: `docs/settings-matrix.md`
- Modified: `tests/test_settings_metadata.py`
- Modified: `tests/data/route_families.json`

---

## 2026-11-29 — Configurable, Reorderable Storage Areas & Custom Category Storage Types

### Summary
Unified built-in and custom storage categories on **Settings → Inventory → Storage categories** into one reorderable list with up/down buttons, enable/disable switches for built-ins (such as *Room Temp / Counter*), and a **Type** selector (`Refrigerated`, `Frozen`, `Room Temp`, `Dry / Pantry`, or `None`) on custom categories so custom areas like **Deep Freeze** behave like real freezers.

### What Changed
- **Reorder & disable storage categories**:
  - Added `disabled_storage_categories` and `storage_category_order` settings in `service/app/config.py` (both pulled by satellites alongside `custom_storage_categories`).
  - Merged built-ins and custom categories into a single unified list on **Settings → Inventory → Storage categories** with ↑/↓ reorder buttons (so custom areas like *Deep Freeze* can sit right beside *Frozen*) and enable/disable switches on the four built-ins, saved via `POST /setup/storage-categories`.
  - Applied `storage_category_order` to `all_categories()` so Inventory dashboard panels and Move menus follow your chosen order; disabled built-ins are hidden while `location_for()` keeps its fallback so internal Grocy helpers never break.
- **Storage types on custom categories**:
  - Added an optional `storage_type` field (`refrigerated`, `frozen`, `room_temp`, `dry`, or empty) to custom categories in `service/app/storage_categories.py`, the Settings UI, and `POST /setup/storage-categories`.
  - Wired `defaults.storage_kind_for_bucket()`, `grocy.ensure_location()` (`is_freezer=1`), and `kitchen_history._is_freezer()` to honor a custom category's `storage_type` (so a custom **Deep Freeze** set to `Frozen` extends best-by dates on moves into it, shortens them on thaw, sets Grocy's `is_freezer` flag if auto-created, and is exempt from waste-learning shelf-life shortening).
- **Dev asset cache-busting on `/setup`**:
  - Added `PR_DEV=1` cache-busting timestamp to `/setup` page's `version` variable in `service/app/routers/setup/page.py` so live JS edits to `setup/helpers.js` load immediately on refresh.

### Files Added / Modified
- Added: `tests/test_storage_categories.py`
- Modified: `service/app/config.py`
- Modified: `service/app/storage_categories.py`
- Modified: `service/app/services/defaults.py`
- Modified: `service/app/services/grocy.py`
- Modified: `service/app/services/kitchen_history.py`
- Modified: `service/app/routers/setup/page.py`
- Modified: `service/app/routers/setup/save.py`
- Modified: `service/app/templates/setup/_pane_inventory.html`
- Modified: `service/app/static/js/setup/helpers.js`
- Modified: `docs/settings-matrix.md`
- Modified: `tests/test_settings_metadata.py`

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
    - Hidden completely when empty so the idle screen has only three elements: **"Ready to scan"**, one segmented mode pill bar, and one unified input + smart camera button (live camera on HTTPS, snap-photo fallback on HTTP).
    - Quantity & storage tuck behind a subtle `Qty & storage` toggle on the post-scan edit card so only **Name** and **Expiration date** (`+1w`, `+2w`, `+1m`, `+6m`, `Clear`) appear by default.
    - Tap any pending item to edit it in the quick editor, commit individual items, discard items, or click **Add all** directly from the home screen (with a link to the full `/ui/pending` Review page).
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
- Modified: `service/app/main.py` (disable 1-year immutable caching for static assets when `PR_DEV=1`)
- Modified: `service/app/templating.py` (append dev cache-busting timestamp to `app_version` when `PR_DEV=1`)
- Modified: `tests/data/route_families.json` (added `GET /ui/scan`)
- Modified: `tests/test_navigation.py` (updated default-home assertions for `ui/scan`)
