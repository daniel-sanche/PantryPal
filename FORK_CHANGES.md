# PantryPal Fork Changes

This file tracks every customization made in this fork of [Pantry Raider](https://pantryraider.app/) (kept separate from upstream `CHANGELOG.md` to avoid merge conflicts).

---

## 2026-11-30 — Rewritten "On the Line" Cook Guide (`/ui/current-recipe`)

### Summary
Redesigned `/ui/current-recipe` (**On the Line**) into a calm, iPad-friendly two-column **Cook Guide** with independent out-of-order step checkoffs, checkable ingredients, a non-busy **Active Timers strip + slide-over Timers drawer**, multi-course recipe switching + an in-page **`+ Add recipe`** picker, a smart empty state showing Today's planned meals + recipe search, and a zero-fear **Finish cooking** checklist modal so pantry stock is never deducted by surprise.

### What Changed
- **Backend Preview & Selective Deduction (`service/app/routers/current_recipe.py`, `service/app/routers/screens.py`, `tests/data/route_families.json`)**:
  - Added `_match_recipe_ingredients_to_stock()` and `GET /current-recipe/{slot}/finish-preview` (registered under `kitchen` in `route_families.json`) returning live pantry matches split into `[consumes]` items (`default_checked: true`) and optional other matches (`default_checked: false`), excluding zero-stock products.
  - Extended `POST /current-recipe/cooked`, `POST /current-recipe/{slot}/cooked`, and `POST /api/screens/recipe/cooked` with optional `CookedIn` fields (`skip_inventory`, `product_ids`, `skip_leftover_prompt`) while remaining 100% backwards-compatible when called with no body.
  - Added optional `slot` support to `GET /current-recipe/timer-suggestions` and `POST /current-recipe/timers/start` so secondary concurrent courses also get inline step timer pills.
- **Smarter Step Timer Naming (`service/app/services/recipe_timers.py`)**:
  - Improved automatic duration label extraction to ignore doneness adjectives after `until` (`until brown and crispy`), preserve phrasal objects (`Stir in Parmesan` → `Stir parmesan`, `Whisk in heavy cream` → `Whisk heavy cream`), pull the food noun from preceding `Add <food> ... and cook` clauses (`Cook garlic`, `Cook bacon`, `Cook chicken`), and use `step_sections` headings when disambiguating repeated timer verbs.
- **Unified Meal-Plan + On-the-Line Cook History (`service/app/services/cook_counts.py`, `service/app/models/db_models.py`, `service/app/database.py`, `service/app/routers/mealie.py`, `service/app/static/js/pages/recipes.js`, `service/app/static/js/pages/cook-clean.js`, `service/app/static/js/pages/current-recipe.js`)**:
  - Updated `cook_counts.counts_for()` / `annotate()` to combine strictly past `meal_plan_entries` (`date < today`) with On-the-Line `recipe_cook_counts` (storing `dates_json` on `RecipeCookCount` so finishing a recipe during an already-planned meal span never double-counts, today/future meals don't count early, and deleting a skipped meal plan entry immediately drops it from the count).
  - Annotated `GET /mealie/recipes/detail` with `cook_count`, `last_cooked_at`, and `cook_dates` (newest-first).
  - Kept recipe list cards and the On the Line header calm; cook history (`Made N× (dates…)`) displays quietly inside the recipe detail/quick-view modals (`#pv-meta` on `/ui/recipes` and `#cpv-meta` on `/ui/cook`).
- **From the Web `Save` & `Plan` Actions (`/ui/cook`, `service/app/templates/cook_clean.html`, `service/app/static/js/pages/cook-clean.js`, `service/app/routers/mealie.py`)**:
  - Included native `id` in `POST /mealie/recipes/import-external` responses.
  - Added **`Save`** (imports to My Recipes via `POST /mealie/recipes/import-external` and turns into **`Saved ✓`**) and **`Plan`** (opens the Plan modal with a subtle *"This will also save the recipe to My Recipes"* notice and automatically imports the recipe before adding it to the meal plan) on both **From the Web** cards and their quick-view modal.
- **Recipes List Thumbnails (`service/app/static/js/pages/recipes.js`)**:
  - Added clickable `64×64` rounded photo thumbnails (`safeImageUrl(r.image)` with a clean placeholder tile when no photo exists) to every saved recipe row on `/ui/recipes`.
- **Inline `[optional]` Markup Replacing Separate Optional Box (`service/app/templates/recipes.html`, `service/app/static/js/pages/recipes.js`, `service/app/services/recipe_match.py`, `service/app/services/current_recipe.py`, `service/app/static/js/pages/current-recipe.js`)**:
  - Removed the separate `#ed-optional-ingredients` textarea in the Recipe Editor so optional items stay inside their real ingredient groups using inline `[optional]` markup (matching `[consumes]`), while keeping full backwards-compatibility with existing `Optional:` sections and `(optional)` text.
  - Added `strip_optional_bracket()` in `recipe_match.py` (so shopping-list adds strip `[optional]`) and `Ingredient.optional` on `ActiveRecipe` so **On the Line** strips `[optional]` and displays a subtle `optional` badge next to the ingredient.
- **Two-Column Cook Guide & Uncluttered Timers (`service/app/templates/current-recipe.html`, `service/app/static/css/current-recipe.css`, `service/app/static/js/pages/current-recipe.js`)**:
  - **Ingredients column (left, sticky on iPad/desktop)**: quick scale pills (`½× / 1× / 2×`), servings stepper, section headings (`i.section`), and tappable checkable rows persisted per recipe in `localStorage`.
  - **Steps column (right)**: large readable cards with independent out-of-order checkoffs (tap any step in any order; first unchecked step gets a subtle accent bar; checked steps soften out of the way), grouped step section headings (`recipe_steps.section` / `step_sections`, mirrored in `recipe_store.py`, `mealie.py`, and the Recipe Editor via `Group:` lines), progress badge (`X / Y done`), and inline `▶ <duration>` timer buttons on steps that mention cooking times.
  - **Timers without clutter**: zero timer panels on screen when idle (just a header **`Timers`** button with live badge); a slim **Active Timers strip** appears automatically only while 1+ timers are running (`+1m`, `✕`, pulsing `Dismiss` + chime when done); tapping **`Timers`** opens a right-edge **Bootstrap Offcanvas drawer** with full running timer cards, recipe-detected timers, Quick minutes (`1/5/10/15/30/60m`), Custom timer form, and collapsible Common foods presets.
  - **Toolbar & Multi-Course**: kept the header focused on 4 clear controls (**`Timers`**, **`+ Add recipe`**, quiet **`Close`** that never touches pantry, and **`Finish cooking`**) with a comfortable default large cooking font (`1.22rem` steps / `1.06rem` ingredients), **`+ Add recipe`** modal (Today's planned meals + live search to cook a side dish or second course alongside with automatic course tabs), and a **smart empty state** with Today's planned meals + live recipe search.
  - **Zero-fear Finish Cooking modal (`#crFinishModal`)**: shows exact matched pantry items with checkboxes (only `[consumes]` items pre-checked; other matches tucked unchecked in a collapsible section) and explicit **`Finish without changing pantry`** vs **`Finish & deduct N item(s)`** actions (skipping Pending leftover prompts).

### Files Added / Modified
- Added: `service/app/static/css/current-recipe.css`
- Added: `tests/test_current_recipe_cook_guide.py`
- Modified: `service/app/routers/current_recipe.py`
- Modified: `service/app/routers/screens.py`
- Modified: `service/app/templates/current-recipe.html`
- Modified: `service/app/static/js/pages/current-recipe.js`
- Modified: `tests/data/route_families.json`
- Modified: `tests/test_current_recipe_cooked_confirm.py`

---

## 2026-11-30 — Google Calendar 2-Way Sync (Service Account Push & Pull)

### Summary
Added outbound **Google Calendar 2-way sync** for planned meals and shopping trips using a Google Cloud Service Account JSON key (zero OAuth browser flow, zero public URLs needed, zero extra dependencies beyond `cryptography` + `httpx`), with support for either a single combined calendar or separate **Meals** and **Shopping Trips** calendars and full step-by-step setup documentation inside Settings.

### What Changed
- **Sync Engine & DB Mapping (`service/app/services/gcal_sync.py`, `service/app/models/db_models.py`, `service/app/config.py`)**:
  - Added `GcalSyncLink` (`gcal_sync_links`) table (with `ensure_schema()` column backfill in `service/app/database.py`) mapping Pantry Pal meal entries and shopping-trip occurrences to Google Calendar event IDs, last synced dates, payload hash, Google's `updated` timestamp, and optional user-dragged time overrides (`custom_start_time`, `custom_duration_min`, `custom_all_day`).
  - Added `gcal_enabled`, `gcal_service_account_json` (`secret=True`), `gcal_meals_calendar_id`, `gcal_shopping_calendar_id`, `gcal_two_way`, `gcal_sync_days_ahead`, and `gcal_event_times` structured around **3 independent switches**:
    1. **🛒 Shopping trips** (`enabled`, `all_day` or `time` + `duration_min`)
    2. **🍽️ All-day meal banners** (`enabled`, covers all days of each meal's span)
    3. **🍳 Cook-time events (`Make: <meal>`)** (`enabled`, `skip_eat_out` default `True` to skip *Eat Out* / *Takeout* / *Leftovers* entries, with independent per-meal-type toggles, start times, and durations for Breakfast, Lunch, Dinner, and Side).
  - Built `GcalClient` (RS256 JWT assertion + cached Bearer tokens + cached calendar `timeZone` + Google Calendar v3 REST with `PATCH` all-day ↔ timed null-clearing) tagging all events with `extendedProperties.private.pantrypal_managed = "1"` so Pantry Pal never reads or touches personal calendar events.
  - Built `sync_all()`:
    - **2-way pull**: detects moves, multi-day meal resizes, custom time-of-day drags (including dragging a `🍳 Make:` event to an earlier prep day or deleting just the `Make:` block without removing the meal), and cancellations made in Google Calendar and applies them back to `meal_plan_entries` and `shopping_trips`.
    - **Push**: creates, patches, or removes events for planned meals (full-span all-day `🍽️` / `☀️` / `🥗` / `🥄` banner + Day 1 timed `🍳 Make: <meal>` block when timed) and shopping trips (`🛒 <Store>` with configured time and projected shopping list items & notes in the description), automatically migrating events if you switch between combined and separate calendars.
- **Automatic Triggers & Endpoints (`service/app/routers/setup/save.py`, `service/app/routers/setup/page.py`, `service/app/routers/mealie.py`, `service/app/main.py`, `service/app/routers/ui.py`, `tests/data/route_families.json`)**:
  - Added `POST /setup/gcal`, `POST /setup/gcal/test` (`admin`), and `POST /mealie/mealplan/gcal-sync` (`kitchen`).
  - Wired debounced instant background pushes (`gcal_sync.schedule_push()`) after every meal plan and shopping trip create/update/delete, plus a 10-minute periodic 2-way poll (`_periodic_gcal_sync`) in `main.py`.
- **Settings UI + In-App Setup Guide & Meal Plan Sync Button (`service/app/templates/setup/_pane_personalization_recipes.html`, `service/app/static/js/setup/helpers.js`, `service/app/static/js/setup/dirty-guard.js`, `service/app/templates/mealplan_month.html`, `service/app/static/js/pages/mealplan-month.js`)**:
  - Added the **Google Calendar sync** panel in **Settings → Recipes** with Enable & 2-way toggles, masked Service Account JSON field (showing configured `client_email` with 1-click Copy & Clear), Meals & optional Shopping Calendar IDs, **Save**, **Test connection**, **Sync now**, and a built-in step-by-step setup guide (`<details>`).
  - Added a compact **Sync** button (`#mp-gcal-sync-btn`) to the `/ui/mealplan` toolbar whenever Google Calendar sync is configured.

### Files Added / Modified
- Added: `service/app/services/gcal_sync.py`
- Added: `tests/test_gcal_sync.py`
- Modified: `service/app/models/db_models.py`
- Modified: `service/app/config.py`
- Modified: `service/app/main.py`
- Modified: `service/app/routers/setup/save.py`
- Modified: `service/app/routers/setup/page.py`
- Modified: `service/app/routers/mealie.py`
- Modified: `service/app/routers/ui.py`
- Modified: `service/app/templates/setup/_pane_personalization_recipes.html`
- Modified: `service/app/static/js/setup/helpers.js`
- Modified: `service/app/static/js/setup/dirty-guard.js`
- Modified: `service/app/templates/mealplan_month.html`
- Modified: `service/app/static/js/pages/mealplan-month.js`
- Modified: `tests/data/route_families.json`

---

## 2026-11-30 — Removal Reasons (Consumed / Thrown Away / Deleted) & Real 1-Tap Undo

### Summary
Added explicit **Consumed / Thrown away / Deleted** removal reasons to both the Inventory Edit modal and Scan → Remove mode—mapped natively to Grocy's `consume`, `spoiled`, and `inventory-correction` stock journal types—plus real 1-tap **Undo** on Scan → Remove backed by Grocy's `/stock/transactions/{id}/undo`.

### What Changed
- **Backend (`service/app/services/grocy.py`, `service/app/routers/inventory.py`, `service/app/routers/pending.py`, `tests/data/route_families.json`)**:
  - Added `normalize_removal_reason()` and `removal_reason_params()` mapping `consumed` → `consume`, `spoiled` → `spoiled: True`, and `deleted` → `transaction_type: "inventory-correction"`.
  - Extended `GrocyClient.consume_stock()`, `consume_by_barcode()`, `consume_stock_entry()`, and `edit_product()` with `spoiled` / `transaction_type` support, and added `GrocyClient.undo_transaction(transaction_id)` calling `POST /stock/transactions/{id}/undo`.
  - Added `remove_reason` on `EditEntryRequest` (`PATCH /inventory/edit/{product_id}`) and `reason` on `POST /inventory/consume/{product_id}`, `POST /pending/scan`, `POST /pending/manual`, and `POST /pending/consume-link`; consume replies now include `transaction_id` and `reason`.
  - Added `POST /pending/undo-transaction` and `POST /pending/change-remove-reason` (both registered under `kitchen` in `route_families.json`).
- **Inventory Edit Modal (`service/app/templates/inventory.html`, `service/app/static/css/inventory-sim.css`, `service/app/static/js/pages/inventory.js`)**:
  - Tapping **`🗑`** on a lot in **Stock & expiry dates** now shows an inline 3-way pill selector (**Consumed** / **Thrown away** / **Deleted (fix)**) alongside **Undo** before saving.
  - Tapping **Remove** / **Remove all** in the modal footer opens an inline 3-button choice (**Consumed** / **Thrown away** / **Deleted (fix)** + **Cancel**) instead of removing immediately without asking.
- **Scan Page → Remove Mode (`service/app/templates/scan.html`, `service/app/static/css/scan.css`, `service/app/static/js/pages/scan.js`)**:
  - Kept the idle **Remove** screen uncluttered (no permanent reason bar above the feed); removals default to **Consumed** and each row in the **Recent** removals list carries its own inline **`Consumed` · `Thrown away` · `Deleted`** pill switcher (calling `POST /pending/change-remove-reason` to undo and re-book under the new Grocy transaction type) plus a 1-tap **Undo** button.

### Files Added / Modified
- Modified: `service/app/services/grocy.py`
- Modified: `service/app/routers/inventory.py`
- Modified: `service/app/routers/pending.py`
- Modified: `service/app/templates/inventory.html`
- Modified: `service/app/static/css/inventory-sim.css`
- Modified: `service/app/static/js/pages/inventory.js`
- Modified: `service/app/templates/scan.html`
- Modified: `service/app/static/css/scan.css`
- Modified: `service/app/static/js/pages/scan.js`
- Modified: `tests/data/route_families.json`
- Modified: `tests/test_inventory_edit_full.py`
- Modified: `tests/test_scan_manual.py`

---

## 2026-11-30 — Shopping Lists Copy as Markdown Button

### Summary
Added a one-tap **Copy Markdown** button to `/ui/shopping` (plus per-store copy buttons when viewing **All stores**) that copies unchecked items as a plain Markdown bullet list (`## Store Name` + `- Item`), with an HTTP LAN / iPad Safari clipboard fallback.

### What Changed
- **Shopping Lists UI (`service/app/templates/shopping.html`, `service/app/static/js/pages/shopping.js`)**:
  - Added `#copy-md-btn` (**Copy Markdown**) to the `/ui/shopping` header bar (copies the currently selected store tab, or all non-empty stores with headings in **All stores** view) and per-store clipboard buttons on store cards in **All stores** view.
  - Added `formatStoreMarkdown()`, `buildShoppingMarkdown()`, `copyTextToClipboard()` (using `navigator.clipboard.writeText` with a `textarea` + `document.execCommand('copy')` fallback for non-HTTPS LAN / iPad Safari), and `copyShoppingMarkdown()` with instant green `Copied!` feedback.

### Files Added / Modified
- Modified: `service/app/templates/shopping.html`
- Modified: `service/app/static/js/pages/shopping.js`

---

## 2026-11-30 — Unified Editable Storage Locations, Order-Based Defaults & Grocy Location Rename

### Summary
Removed the built-in vs. custom split for inventory storage categories so every storage location in Settings can be renamed, re-typed, recolored, reordered, or deleted uniformly—with the first location per storage type automatically acting as the default destination for newly scanned items, and renames synced directly to Grocy.

### What Changed
- **Unified Storage Categories & Order-Based Defaults (`service/app/config.py`, `service/app/storage_categories.py`, `service/app/services/grocy.py`)**:
  - Added `settings.storage_categories` (`list | None`, falling back smoothly to legacy `custom_storage_categories` / `disabled_storage_categories` / `storage_category_order` when unset) and `normalize_unified_categories()`.
  - Added `default_category_for_storage_type()`, `default_location_for_storage_type()`, and `default_type_owners()`: the **first** active location in display order for each `storage_type` (`refrigerated`, `frozen`, `room_temp`, `dry`) automatically becomes the default destination when importing/scanning new items, with smart fallback (e.g., missing `room_temp` falls back to default `dry` instead of creating orphaned items in **Other / Unsorted**).
  - Updated `GrocyClient.import_item()` and `GrocyClient.add_to_product()` to use `default_location_for_storage_type()` and added `GrocyClient.rename_location(old_name, new_name)` (with `Fridge` ↔ `Refrigerator` alias support and collision guard).
  - Improved `classify_location()` to check exact location/label matches first and rank keyword substring matches by longest keyword first so specific areas (e.g., `Deep Freeze`) always win over shorter keywords (`Freezer`).
- **Unified Settings Editor UI (`service/app/routers/setup/save.py`, `service/app/routers/setup/page.py`, `service/app/templates/setup/_pane_inventory.html`, `service/app/static/js/setup/helpers.js`)**:
  - Replaced the separate read-only built-in rows and custom rows in Settings → Inventory with one uniform **Storage locations** editor where every row lets you edit **Name**, **Type**, **Icon** (with a live color-tinted icon preview beside the input), **Color**, reorder with arrows, or remove—with live **`Default for <Type>`** badges that update immediately as you reorder or change types, plus a **Reset defaults** action.
  - Extended `POST /setup/storage-categories` with `unified: true` so saving automatically renames changed locations in Grocy (best-effort) and persists the unified list.

### Files Added / Modified
- Modified: `service/app/config.py`
- Modified: `service/app/storage_categories.py`
- Modified: `service/app/services/grocy.py`
- Modified: `service/app/routers/setup/save.py`
- Modified: `service/app/routers/setup/page.py`
- Modified: `service/app/templates/setup/_pane_inventory.html`
- Modified: `service/app/static/js/setup/helpers.js`
- Modified: `tests/test_storage_categories.py`

---

## 2026-11-30 — Clean Tap-to-Edit Inventory Rows & In-Modal Move / Lot Removal

### Summary
Removed the 5 small unlabeled icon buttons from every row on `/ui/inventory` so each row is a clean, iPad-friendly tap target that opens the Edit modal—and added Location moving, per-lot Delete buttons (with Undo), stepper-to-zero removal, and a direct Remove button inside `#editModal`.

### What Changed
- **Backend (`service/app/services/grocy.py`, `service/app/routers/inventory.py`)**:
  - Updated `PATCH /inventory/edit/{product_id}` to accept `amount: 0` on existing stock entries (`id != None`) while keeping `amount > 0` required for newly added entries.
  - Updated `GrocyClient.edit_product()` so any existing stock entry sent with `amount <= 0` is cleanly removed via `consume_stock_entry(product_id, stock_id, old_amt)` (falling back to `consume_stock` if `stock_id` is absent).
- **Clean Inventory Rows (`service/app/static/js/pages/inventory.js`, `service/app/static/css/inventory-sim.css`, `service/app/storage_categories.py`)**:
  - Replaced per-row `Edit`, `Move`, `Open`, `Use 1`, `Use All`, and `Print` icon buttons with full-row tap-to-edit (`inv-row-tappable`, `min-height: 48px`, trailing chevron `›`, Enter key support) while preserving desktop drag-and-drop between storage buckets.
  - Renamed built-in storage panel labels from `Refrigerated` / `Frozen` to **`Fridge`** / **`Freezer`** (`service/app/storage_categories.py`) and updated `renderItems()` in `inventory.js` so `📍` location subtitles only appear in **Other / Unsorted** (e.g. `Spice Rack`) or when a panel contains multiple distinct Grocy locations.
- **Edit Modal Move & Removal (`service/app/templates/inventory.html`, `service/app/static/css/inventory-sim.css`, `service/app/static/js/pages/inventory.js`)**:
  - Added a **Location** selector (`#editLocation`) populated from configured storage buckets; saving a changed location calls `POST /inventory/move/{product_id}` so expiry estimates update automatically when moving between Fridge, Freezer, and Pantry.
  - Added a **Trash / Delete** button (`inv-edit-del-btn`) on every row of **Stock & expiry dates** and allowed the **`−`** stepper to go down to `0`—removing unsaved new lots immediately and marking existing lots as *"Will remove"* with a 1-tap **Undo** before Save.
  - Added a direct **`Remove` / `Remove all`** button (`#editRemoveAllBtn`) in the modal footer (and optional `Print` button when label printing is enabled).

### Files Added / Modified
- Modified: `service/app/services/grocy.py`
- Modified: `service/app/routers/inventory.py`
- Modified: `service/app/templates/inventory.html`
- Modified: `service/app/static/css/inventory-sim.css`
- Modified: `service/app/static/js/pages/inventory.js`
- Modified: `tests/test_inventory_edit_full.py`
- Modified: `tests/test_ui_a11y.py`

---

## 2026-11-30 — Scan Page Manual Product-Name Entry & Mode-Aware Autocomplete

### Summary
Enabled typing and auto-filling product names across all four modes on `/ui/scan` (**Add**, **Remove**, **Shop**, **Audit**), replacing the native `<datalist>` with an iPad-friendly tappable dropdown while keeping barcode and Grocycode scanning completely unchanged.

### What Changed
- **Backend (`service/app/routers/pending.py`, `tests/data/route_families.json`)**:
  - Added `GET /pending/products/suggest?q=&mode=&limit=` (registered under `kitchen`) returning mode-aware Grocy product suggestions (prefix hits first, then substring matches) with stock quantity and unit metadata. In `consume` (Remove) mode, suggestions are filtered to currently in-stock items only; in `shopping` mode, Mealie-backed installs continue falling back to Mealie's foods catalog.
  - Added `POST /pending/manual` (registered under `kitchen`) dispatching non-barcode product names across all four modes:
    - `inventory` (Add): queues into Pending immediately (`enriching=0`, `lookup_failed=0`), inheriting unit, category, location, and default shelf-life from a matching Grocy product (falling back to Pantry Pal `apply_defaults()` when `-1`/unset or for new items).
    - `consume` (Remove): consumes 1 unit FIFO from Grocy by `product_id` or case-insensitive name, returning friendly status messages when unknown or out of stock.
    - `shopping` (Shop): adds to the default shopping list via `shopping_source.quick_add()`.
    - `audit` (Audit): auto-starts an all-areas count if needed and records the canonical product name directly.
- **Scan Page UI (`service/app/templates/scan.html`, `service/app/static/css/scan.css`, `service/app/static/js/pages/scan.js`)**:
  - Switched `#scanInput` to `inputmode="text"` across all 4 modes with mode-specific placeholders and replaced `<datalist>` with a custom `#scanSuggestMenu` listbox (46px touch targets, stock badges following the `0/1` unit rule, mode-colored active state, full Arrow/Enter/Escape keyboard support, and 1-tap submit on iPad).
  - Kept numeric barcodes (`6+` digits) and printed `grcy:...` codes routing through `POST /pending/scan`, while product names route through `POST /pending/manual`.

### Files Added / Modified
- Added: `tests/test_scan_manual.py`
- Modified: `service/app/routers/pending.py`
- Modified: `service/app/templates/scan.html`
- Modified: `service/app/static/css/scan.css`
- Modified: `service/app/static/js/pages/scan.js`
- Modified: `tests/data/route_families.json`

---

## 2026-11-30 — Upgraded Inventory Edit Modal (Name, Unit, Category, Per-Lot Quantities & Split Expiry Dates)

### Summary
Upgraded the `/ui/inventory` Edit modal so you can edit an item's **Name**, **Unit type** (including custom units), **Category**, and **every individual stock entry's quantity and expiry date** in one spacious, touch-friendly dialog—including a **Split 1** button to split a multi-unit lot onto separate expiry dates.

### What Changed
- **Backend (`service/app/services/grocy.py`, `service/app/routers/inventory.py`, `tests/data/route_families.json`)**:
  - Added `GrocyClient.get_product_edit_details()` and `GET /inventory/product/{product_id}/details` (registered under `kitchen` in `route_families.json`) returning product metadata, all available Grocy quantity units, and every open stock entry across all dates & locations.
  - Extended `GrocyClient.edit_product()` and `PATCH /inventory/edit/{product_id}` with optional `name` (with duplicate-name `409` guard and empty-name `400` guard), `unit` (updating `qu_id_stock` / `qu_id_purchase` via `ensure_quantity_unit()`), and `entries` (updating modified existing entries via `PUT /stock/entry/{id}` and adding split-off lots via `POST /stock/products/{id}/add` with `inventory-correction`), while staying 100% backwards-compatible with existing scoped single-date callers.
- **Inventory Edit Modal UI (`service/app/templates/inventory.html`, `service/app/static/css/inventory-sim.css`, `service/app/static/js/pages/inventory.js`)**:
  - Expanded `#editModal` (`modal-dialog-scrollable`) with **Name**, **Category**, **Unit** (existing Grocy units + **`+ Custom unit…`**), and a **Stock & expiry dates** list showing every open lot with touch-friendly `- / amount / +` steppers, plain selectable `YYYY-MM-DD` date text inputs paired with a native calendar picker button (so full dates can be visibly selected, copied, pasted, or picked), location & opened badges, and an **`+ Add another <Unit>`** button underneath that pre-fills the default expiration date (`default_new_best_before_date`) as if bought today.

### Files Added / Modified
- Added: `tests/test_inventory_edit_full.py`
- Modified: `service/app/services/grocy.py`
- Modified: `service/app/routers/inventory.py`
- Modified: `service/app/templates/inventory.html`
- Modified: `service/app/static/css/inventory-sim.css`
- Modified: `service/app/static/js/pages/inventory.js`
- Modified: `tests/data/route_families.json`

---

## 2026-11-30 — Inline `[consumes]` Recipe Markup for Strict 0/1 Inventory Deduction & Meal Simulation

### Summary
Added inline `[consumes]` markup for recipe ingredients (zero schema changes or extra editor UI) so Pantry Pal strictly deducts **only** ingredients explicitly marked as used up by a recipe—both when marking a recipe cooked and during chronological Meal Plan / Look Ahead inventory simulation.

### What Changed
- **Markup Parser & Recipe Editor Hint (`service/app/services/recipe_match.py`, `service/app/services/mealplan_missing.py`, `service/app/templates/recipes.html`)**:
  - Added `is_consumed_ingredient()` and `strip_consumes_marker()` recognizing `[consumes]` (case-insensitive, plus `[uses up]` / `[exhausts]` aliases) while stripping the tag cleanly from ingredient matching, Cook cards, Current Recipe display names, and shopping list names (raw text stays intact in the Recipe Editor).
  - Replaced the single-line hint above `#ed-ingredients` in `service/app/templates/recipes.html` with a compact bullet list explaining `[consumes]` as using up one full inventory unit (e.g., a whole can, jar, or frozen meal).
  - Forwarded `meals_consumed` in `GET /inventory/simulate` (`service/app/routers/inventory.py`).
  - Renamed Grocy's default count unit from `Piece` / `Pieces` to `Unit` / `Units` and updated `service/app/static/js/pages/inventory.js` (`rowQtyHtml`) to hide single generic units (`1 Unit` / `1 Piece` omitted for clean `0/1` rows) while displaying counts `!= 1` (e.g. `2 Units`) and always showing custom units (`1 Stick`, `1 Bag`, etc.).
- **Strict `[consumes]`-Only Mark Cooked (`service/app/services/current_recipe.py`, `service/app/routers/current_recipe.py`, `service/app/routers/mealie.py`)**:
  - Preserved `consumes: bool` on active `Ingredient` records when loading a recipe into Current Recipe (`from_mealie_detail` / `_normalize_ingredient`).
  - Updated `POST /mealie/cooked` and `_consume_active_recipe()` (`POST /current-recipe/cooked`) to consume **only** `[consumes]`-marked ingredients (using `recipe_match` food-key matching) and leave unmarked multi-use items untouched.
- **Chronological Planned-Meal Deduction (`service/app/services/inventory_sim.py`, `service/app/services/mealplan_missing.py`)**:
  - Extended `simulate_inventory_pure()` / `simulate_inventory()` with `planned_meals` events (`priority 2` after same-day automations and shopping trips) that deduct `1.0` FIFO from active matching lots for every `[consumes]` ingredient on each planned meal's start date, removing depleted lots from future simulated stock.
  - Updated `mealplan_missing.compute_missing_for_meals_pure()` and `get_missing_for_range()` to replay earlier planned meals' `[consumes]` deductions chronologically (including cross-month prior meals) so planning the same single-use item twice automatically flags the second meal as missing until replenished by a shopping trip.

### Files Added / Modified
- Added: `tests/test_consumes_markup.py`
- Modified: `service/app/services/recipe_match.py`
- Modified: `service/app/services/current_recipe.py`
- Modified: `service/app/routers/current_recipe.py`
- Modified: `service/app/routers/mealie.py`
- Modified: `service/app/services/inventory_sim.py`
- Modified: `service/app/services/mealplan_missing.py`
- Modified: `service/app/templates/recipes.html`

---

## 2026-11-30 — Date-Aware Visual Recipe Suggestions in Meal Plan Modal (`/ui/mealplan`)

### Summary
Added date-aware visual **Recipe Suggestions** with recipe photos directly inside the **Plan a Meal** modal (`/ui/mealplan`), ranked against the simulated pantry on the selected start date (accounting for scheduled shopping trips, shopping automations, and expirations).

### What Changed
- **Backend (`service/app/routers/mealie.py`, `tests/data/route_families.json`)**:
  - Added `GET /mealie/mealplan/suggest?date=YYYY-MM-DD&category=...&top=...` (registered in `route_families.json` under `kitchen`).
  - Simulates pantry inventory for the requested meal date via `inventory_sim.simulate_inventory()`, filters out recipes already planned (`meal_plan_entries`) or cooked (`recipe_cook_counts`) within the 14 days leading up to `date` (returning `excluded_recent_count`), scores local recipes with `recipe_match.classify_recipes()` (`ready` → `staples` → `shopping`, plus remaining category recipes under `other`), and returns image URLs (`/recipes/images/<id>`), coverage, expiring items used on that date, missing ingredients, and estimated meal span days.
- **Meal Plan Modal UI (`service/app/templates/mealplan_month.html`, `service/app/static/css/mealplan-month.css`, `service/app/static/js/pages/mealplan-month.js`)**:
  - Upgraded `#mpMealModal` to `modal-lg modal-dialog-scrollable` (`<form class="modal-content">` so header and Cancel/Save footer stay pinned) with a compact single-row Start Date / Meal / Days layout and a dedicated scrollable visual photo-card grid (`#mp-suggest-section`, `.mp-sug-scroll`, `.mp-sug-grid`, `.mp-sug-card`, up to 60 recipes) shown when adding a meal.
  - Each card displays the recipe photo (with a clean placeholder fallback when a recipe has no photo), coverage badge, expiring-soon indicator, readiness/missing summary, and servings/time/calorie metadata.
  - Automatically refreshes when **Start date** or **Meal** type changes, supports a 1-tap category / **`All`** toggle, live-filters as you type in **Meal or recipe**, and populates the recipe name, estimated days, and selected highlight on tap.

### Files Added / Modified
- Modified: `service/app/routers/mealie.py`
- Modified: `service/app/templates/mealplan_month.html`
- Modified: `service/app/static/css/mealplan-month.css`
- Modified: `service/app/static/js/pages/mealplan-month.js`
- Modified: `tests/data/route_families.json`
- Modified: `tests/test_mealplan_month.py`

---

## 2026-11-30 — One-Shot Shopping Automations & Shelf-Life-Aware Missing Ingredient Queueing

### Summary
Added **one-time (one-shot)** scheduled adds to **Shopping Automations** (`/ui/shopping-automations`) and wired shelf-life awareness into the Meal Plan **Missing Ingredients** panel so perishable ingredients aren't added to today's shopping list when an earlier scheduled trip would cause them to spoil before the meal.

### What Changed
- **One-Shot Shopping Automations (`service/app/services/shopping_automations.py`, `service/app/services/inventory_sim.py`, `service/app/services/shopping_trips.py`)**:
  - Extended `VALID_UNITS` with `"once"` (`one_shot: true` in `rule_wire()`, zero-migration reusing `interval_unit`).
  - `run_due_automations()` automatically disables (`enabled = 0`) a one-shot rule after it runs (whether added or skipped because already on list), while preserving `last_added_at`.
  - Updated `simulate_inventory_pure()` so one-shot rules trigger only once on `next_run_date`, and updated `projected_automations_for_date()` (plus `get_trips_for_range()` / `get_trip_preview()`) so:
    - Only the **first upcoming trip** to a store shows the current live shopping list; subsequent trips to that store assume the earlier trip cleared the list and show **only newly scheduled items** (one-shot adds + recurring cycles firing strictly after the previous trip date).
    - Streamlined the Shopping Trip modal preview (removed checkboxes, `"Add to list now"` buttons, and custom-entry pencil icons; added compact link icons beside headings to `/ui/shopping` and `/ui/shopping-automations`), keeping a single clean quick-add bar + `×` remove buttons for live list items on the next upcoming trip and for one-off scheduled items on subsequent trips (recurring automations stay read-only).
- **Shopping Automations UI (`service/app/templates/shopping_automations.html`, `service/app/static/js/pages/shopping-automations.js`)**:
  - Added a **`Once`** schedule option to the Add Rule form (hiding the interval number input and switching the date label to **Add on**) and to every inline-editable rule row (`Once (one-time)` ↔ recurring `days`/`weeks`), with a `Done` badge once completed.
- **Shelf-Life-Aware Missing Ingredients (`service/app/services/mealplan_missing.py`, `service/app/static/js/pages/mealplan-month.js`)**:
  - Evaluates each missing ingredient's shelf life against every store's scheduled trips before the meal date (`store_plans`, `add_mode`, `schedule_date`, `target_trip_date`, `too_early_trip_date`, `shelf_life_days`, `earliest_fresh_date`):
    - **Safe now (`add_now`)**: keeps 1-tap **`+ Add to <Store>`**.
    - **Too perishable for an earlier trip, fresh trip exists (`schedule_add`)**: replaces `+ Add` with **`Add on <Schedule Date>`**, which creates a one-shot automation scheduled the day after the immediately preceding trip to that store so it lands right on the fresh trip and clears the alert immediately.
    - **All scheduled trips are too early (`trip_too_early` / `need_fresh_trip`)**: suppresses premature `+ Add` and offers **`Schedule <Store>`** pre-filled inside the fresh window.
  - Updated the embedded Shopping Trip modal preview to distinguish one-time scheduled items (`One-time · <date>` with calendar icon).

### Files Added / Modified
- Modified: `service/app/services/shopping_automations.py`
- Modified: `service/app/services/inventory_sim.py`
- Modified: `service/app/services/shopping_trips.py`
- Modified: `service/app/services/mealplan_missing.py`
- Modified: `service/app/templates/shopping_automations.html`
- Modified: `service/app/static/js/pages/shopping-automations.js`
- Modified: `service/app/static/js/pages/mealplan-month.js`
- Modified: `tests/test_shopping_automations.py`
- Modified: `tests/test_inventory_sim.py`
- Modified: `tests/test_mealplan_missing.py`

---

## 2026-11-30 — Meal Plan Missing Ingredients Panel with Actionable Resolutions (`/ui/mealplan`)

### Summary
Added a live **Missing Ingredients** card directly under the Monthly Meal Plan calendar (`/ui/mealplan`) that checks all upcoming recipe-backed meals in the visible month against date-simulated inventory (expirations + scheduled repeating shopping trips + shopping automations) and offers 1-tap resolution buttons.

### What Changed
- **Analysis Service & Route (`service/app/services/mealplan_missing.py`, `service/app/services/inventory_sim.py`, `service/app/routers/mealie.py`, `tests/data/route_families.json`)**:
  - Exposed unbought `virtual_lists` snapshots from `simulate_inventory_pure()`.
  - Built `compute_missing_for_meals_pure()` and `GET /mealie/mealplan/missing?start=...&end=...` reusing `recipe_match` matching (skipping past meals, free-form entries, water/freebies, pantry staples, and optional ingredients).
  - Classifies each deduplicated missing ingredient into `on_list_no_trip`, `expired_before_meal`, `not_on_list`, or `not_on_list_no_trip`, links matched Grocy product names cleanly for adding, and recommends the closest scheduled store trip (or default store).
- **Meal Plan UI (`service/app/templates/mealplan_month.html`, `service/app/static/css/mealplan-month.css`, `service/app/static/js/pages/mealplan-month.js`)**:
  - Added `#mp-missing-section` below the calendar with deduplicated ingredient rows, needed-for meal dates, color-coded reason pills, an optional `Add to:` store override selector (defaulting to `Auto (next trip)`), and 1-tap **Add to `<Store>`** and **Schedule `<Store>` trip** resolution buttons. Auto-refreshes whenever meals, trips, or shopping items change.

### Files Added / Modified
- Added: `service/app/services/mealplan_missing.py`
- Added: `tests/test_mealplan_missing.py`
- Modified: `service/app/services/inventory_sim.py`
- Modified: `service/app/routers/mealie.py`
- Modified: `service/app/templates/mealplan_month.html`
- Modified: `service/app/static/css/mealplan-month.css`
- Modified: `service/app/static/js/pages/mealplan-month.js`
- Modified: `tests/data/route_families.json`

---

## 2026-11-30 — Chronological Inventory Simulation Engine & Inventory Simulation View (`/ui/inventory`)

### Summary
Built a discrete-event chronological inventory simulator (`GET /inventory/simulate?date=YYYY-MM-DD`) and a read-only **Simulation View** right on `/ui/inventory`. Picking any future date replays expirations, repeating **Shopping Automations**, and scheduled **Shopping Trips** day-by-day — including shelf-life expiration of newly bought items across multi-week/month horizons (e.g., an automated avocado bought next week expiring a week later, then replenished on a later trip).

### What Changed
- **Simulation Engine (`service/app/services/inventory_sim.py`, `service/app/services/defaults.py`, `service/app/routers/inventory.py`, `tests/data/route_families.json`)**:
  - Built `simulate_inventory_pure()` & `simulate_inventory()`: seeds per-store virtual shopping lists from current unchecked items, walks all enabled automation cycles and scheduled `ShoppingTrip` dates chronologically up to `target_date`, assigns each trip-bought lot a `best_before_date` from Grocy's `default_best_before_days` (falling back to Pantry Pal's `apply_defaults(..., infer_storage=True)` for matched rules, or honestly placing unrecognized non-DB custom entries in `other` with no expiry date), clears each store's virtual list on purchase so future automation cycles replenish cleanly, and splits lots into active vs. `expired_items` relative to `target_date`.
  - Added singular/plural pattern matching (`pattern_matches()`, e.g. `egg` ↔ `eggs`) in `service/app/services/defaults.py`.
  - Added `GET /inventory/simulate?date=YYYY-MM-DD&sort=...` returning the exact bucketed dashboard shape plus `_simulation` metadata (`trips_applied`, `expired_items`, `summary`).
- **Inventory Simulation View (`service/app/templates/inventory.html`, `service/app/static/css/inventory-sim.css`, `service/app/static/js/pages/inventory.js`)**:
  - Added a **Look Ahead** toggle button in the `/ui/inventory` toolbar (with `?sim=YYYY-MM-DD` support) that opens a simulation banner containing the date picker, `+1w`/`+1m` quick jumps, applied-trip chips, and **Back to Live**.
  - Renders projected items inside the familiar storage panels with cyan trip/automation provenance badges (read-only while simulating), and shows items expired before the target date **in place** with a red strikethrough and expired badge.

### Files Added / Modified
- Added: `service/app/services/inventory_sim.py`
- Added: `service/app/static/css/inventory-sim.css`
- Added: `tests/test_inventory_sim.py`
- Modified: `service/app/routers/inventory.py`
- Modified: `service/app/templates/inventory.html`
- Modified: `service/app/static/js/pages/inventory.js`
- Modified: `tests/data/route_families.json`

---

## 2026-11-30 — Meal Plan Shopping Trips with Live Embedded Lists & Projected Automations (`/ui/mealplan`)

### Summary
Added **Shopping Trips** directly on the Monthly Meal Plan calendar (`/ui/mealplan`). You can schedule a trip for any store on any date (via the **Shopping trip** button or by tapping any calendar date and switching to **Shopping trip**), drag trips between dates, and click a trip to interact with a live embedded view of that store's current shopping list plus any enabled Shopping Automations that will become due on or before the trip date.

### What Changed
- **Data Model & Service (`service/app/models/db_models.py`, `service/app/database.py`, `service/app/services/shopping_trips.py`)**:
  - Added the `shopping_trips` SQLite table (`date`, `list_id`, `store_name`, `notes`, `repeat_interval`, `repeat_unit`, `series_id`, `occurrence_date`, `cancelled`, with `_SCHEMA_BACKFILL` migration in `database.py`).
  - Added recurring series expansion (`Every <Weekday>`, `Every N weeks on <Weekday>`, `Every N days`) with single-occurrence drag/store overrides, single-occurrence skip/cancel, reset-to-scheduled-day, and full series edit/delete — flowing automatically into `inventory_sim.py` Look Ahead simulations across multi-month horizons.
  - Added `projected_automations_for_date()`, `get_trips_for_range()`, and `get_trip_preview()` to combine live Grocy items for the target store with upcoming enabled `ShoppingAutomation` rules due `<= trip_date` (deduplicated against items already on the list).
- **API & Routes (`service/app/routers/mealie.py`, `service/app/routers/ui.py`, `tests/data/route_families.json`)**:
  - Added `GET /mealie/mealplan/shopping-trips`, `GET /mealie/mealplan/shopping-trips/preview`, `POST /mealie/mealplan/shopping-trips`, `PUT /mealie/mealplan/shopping-trips/{trip_id}`, and `DELETE /mealie/mealplan/shopping-trips/{trip_id}`.
- **Calendar UI (`service/app/templates/mealplan_month.html`, `service/app/static/css/mealplan-month.css`, `service/app/static/js/pages/mealplan-month.js`)**:
  - Rendered distinct cyan/teal shopping-trip bars with cart icon and live item-count badge (current unchecked + scheduled automations due by that date), with Pointer Events drag-to-move that recalculates projected counts for the new date.
  - Added `#mpTripModal` with store/date pickers and a live embedded shopping list (inventory autocomplete quick-add, live check-off, delete, automated/custom indicators, and a **Scheduled automations** section with 1-tap early add); for past trips (`date < today`), hides the current shopping list and instead displays items logged as purchased into inventory on that date from Grocy's stock log.
  - Updated the calendar legend to dynamically show only the entry types actually present on the currently visible month, and subtly muted/hatched past days and past bars so today and upcoming plans stand out.
- **Cook Plan Modal Fix (`service/app/routers/mealie.py`, `service/app/services/recipe_match.py`, `service/app/templates/cook_clean.html`, `service/app/static/js/pages/cook-clean.js`)**:
  - Accepted integer `recipe_id` in `MealplanEntryPayload` / `MealplanUpdatePayload` (fixing the HTTP 422 `[object Object]` error when planning from the Cook tab) and added a **How many days** (`1..14`) stepper pre-filled from each recipe's servings estimate.

### Files Added / Modified
- Added: `service/app/services/shopping_trips.py`
- Added: `tests/test_shopping_trips.py`
- Modified: `service/app/models/db_models.py`
- Modified: `service/app/routers/mealie.py`
- Modified: `service/app/routers/ui.py`
- Modified: `service/app/templates/mealplan_month.html`
- Modified: `service/app/static/css/mealplan-month.css`
- Modified: `service/app/static/js/pages/mealplan-month.js`
- Modified: `tests/data/route_families.json`

---

## 2026-11-30 — Shopping Automations Page & Automated Entry Indicator (`/ui/shopping-automations`)

### Summary
Added a **Shopping Automations** page (`/ui/shopping-automations`, nested under **Shopping** in the nav) where you can configure recurring items to be added automatically to specific store lists every N days or weeks. If an item is already on that store's list, the automation skips it without duplicating, and newly added items display a subtle automated-entry icon (`bi-arrow-repeat`) on `/ui/shopping`.

### What Changed
- **Models & Runner (`service/app/models/db_models.py`, `service/app/services/shopping_automations.py`, `service/app/services/shopping_source.py`, `service/app/main.py`)**:
  - Added `shopping_automations` and `automated_shopping_entries` SQLite tables.
  - Built `run_due_automations()` (runs hourly in the background lifespan loop, automatically on `/ui/shopping` load when rules are due, and optionally per-rule via the row play button). Skips items already present on the target store list (case-insensitive match on note or product name), advances `next_run_date`, and records created item IDs so `grocy_item_wire()` exposes `"automated": true` (auto-pruning stale IDs).
- **Routes & Navigation (`service/app/routers/mealie.py`, `service/app/routers/ui.py`, `service/app/navigation.py`, `service/app/services/url_safety.py`, `tests/data/route_families.json`)**:
  - Added `GET /ui/shopping-automations`, `GET /mealie/shopping/automations`, `POST /mealie/shopping/automations`, `PUT /mealie/shopping/automations/{rule_id}`, `DELETE /mealie/shopping/automations/{rule_id}`, and `POST /mealie/shopping/automations/run`.
- **UI (`service/app/templates/shopping_automations.html`, `service/app/static/css/shopping-automations.css`, `service/app/static/js/pages/shopping-automations.js`, `service/app/templates/shopping.html`, `service/app/static/js/pages/shopping.js`)**:
  - Built a clean centered Shopping Automations page with DB autocomplete on both the Add Rule input and every inline-editable rule row, store selector, `Every N days/weeks`, next-run date picker, store filter tabs, enable/pause switches, and per-rule quick-add trigger.
  - Added a subtle `bi-arrow-repeat` icon + legend on `/ui/shopping` for automated entries.

### Files Added / Modified
- Added: `service/app/services/shopping_automations.py`
- Added: `service/app/templates/shopping_automations.html`
- Added: `service/app/static/css/shopping-automations.css`
- Added: `service/app/static/js/pages/shopping-automations.js`
- Added: `tests/test_shopping_automations.py`
- Modified: `service/app/models/db_models.py`
- Modified: `service/app/services/shopping_source.py`
- Modified: `service/app/routers/mealie.py`
- Modified: `service/app/routers/ui.py`
- Modified: `service/app/navigation.py`
- Modified: `service/app/services/url_safety.py`
- Modified: `service/app/main.py`
- Modified: `service/app/templates/shopping.html`
- Modified: `service/app/static/css/shopping.css`
- Modified: `service/app/static/js/pages/shopping.js`
- Modified: `tests/data/route_families.json`

---

## 2026-11-30 — Multi-Store Shopping Lists Board, Reordering & Drag-Between-Stores (`/ui/shopping`)

### Summary
Upgraded `/ui/shopping` into a multi-store shopping board (one list card per store/shopping location, backed natively by Grocy `shopping_lists`) with add/rename/delete store management, drag-and-drop and button reordering of stores, and Pointer Events drag-and-drop of items between stores (mouse + iPad touch).

### What Changed
- **Store & item ordering (`service/app/config.py`, `service/app/services/grocy.py`, `service/app/services/shopping_source.py`)**:
  - Added `shopping_list_order`, `shopping_item_order`, and `default_shopping_list_id` settings (`pull=True`, documented in `docs/settings-matrix.md` and `tests/test_settings_metadata.py`), `order_lists()`, `resolve_default_list_id()`, `save_default_list_id()`, and `save_item_order()` / custom-ordered `sort_items_wire()`.
  - Updated `GrocyClient.ensure_shopping_list()`, `grocy_get_shopping()`, `grocy_get_all_shopping()`, and `grocy_unchecked_items()` so all quick-add / Cook missing-ingredient / Scan / Manage Pantry / Restock / Automations defaults route to the user-selected default store (falling back to the first store in display order if unset or deleted).
  - Added `create_shopping_list()`, `rename_shopping_list()`, `delete_shopping_list()`, `get_all_shopping_items()`, and `move_shopping_item()` on `GrocyClient`, plus `grocy_get_all_shopping()`.
- **Multi-store API (`service/app/routers/mealie.py`, `tests/data/route_families.json`)**:
  - Added `GET /mealie/shopping/all`, `POST /mealie/shopping/lists`, `PUT /mealie/shopping/lists/order`, `PUT /mealie/shopping/lists/default`, `PUT /mealie/shopping/lists/{list_id}`, `DELETE /mealie/shopping/lists/{list_id}`, `POST /mealie/shopping/items/{item_id}/move`, and `PUT /mealie/shopping/items/order`.
- **Focused Single-Store + Edit Mode UI (`service/app/templates/shopping.html`, `service/app/static/css/shopping.css`, `service/app/static/js/pages/shopping.js`)**:
  - Added a horizontal store pill tab bar (`Costco`, `Trader Joe's`, …, **`All stores`**, defaulting to `All stores` in a centered 2-column-max layout, with 1-tap focus into a single store) with checkboxes on the far left, swipe-left-to-reveal-Delete in Shopping Mode, a quiet muted pencil icon for custom entries, and instant-add on autocomplete selection with no extra `+` click needed.
  - Added an **Edit / Done** mode toggle that reveals a star toggle (`bi-star` / `bi-star-fill`) to choose the default store, inline item renaming (auto-relinking `product_id` in Grocy when renamed to match an inventory item via `PUT /mealie/shopping/items/{item_id}`), delete buttons, right-side drag grips (for within-store reordering and cross-store moving onto store tabs/cards), and store management/reordering controls.
  - Added a store selector on **Restock suggestions** so suggestions can be added directly into any store list.

---

## 2026-11-29 — Custom Monthly Meal Plan Calendar (`/ui/mealplan`)

### Summary
Replaced `/ui/mealplan` with a custom monthly calendar planner supporting month-to-month navigation, click-a-date meal creation, multi-day meal spans estimated from recipe servings (with manual override), drag-to-move and left/right edge resize handles (mouse + iPad touch), recipe autocomplete or free-form entry, and distinct color highlighting for entries containing **"Eat Out"**.

### What Changed
- **Schema & Meal Plan Store (`service/app/models/db_models.py`, `service/app/database.py`, `service/app/services/meal_plan.py`, `service/app/services/recipe_store.py`)**:
  - Added `span_days` (`INTEGER`, default `1`) to `meal_plan_entries` with automatic `ALTER TABLE` backfill via `ensure_schema()`.
  - Added `estimate_span_days(servings, serving_size)` (e.g. `4 servings` → `4 days`, `6 cookies` with `2 cookies` serving size → `3 days`, capped at 7 days by default), overlap-aware `list_range()` (so spans crossing month boundaries render in both months), `update_entry()` for moving/resizing/editing, and span-aware `summary()`.
  - Exposed `servings` on `recipe_store.list_recipes()` and `GET /mealie/recipes`.
- **Meal Plan API (`service/app/routers/mealie.py`, `tests/data/route_families.json`)**:
  - Extended `GET /mealie/mealplan` to accept `start` / `end` ISO dates (up to 46 days for 6-week month grids) and return flat span-aware `entries` alongside the existing `days` map.
  - Extended `POST /mealie/mealplan` with optional `span_days` (auto-estimated when omitted for a recipe).
  - Added `PUT /mealie/mealplan/{entry_id}` and registered it in `tests/data/route_families.json`.
- **Monthly Calendar UI (`service/app/templates/mealplan_month.html`, `service/app/static/css/mealplan-month.css`, `service/app/static/js/pages/mealplan-month.js`, `service/app/routers/ui.py`)**:
  - Wired `GET /ui/mealplan` to `mealplan_month.html` (keeping upstream `mealplan.html` intact on disk).
  - Implemented 7-column month grid with Prev / Today / Next controls, greedy multi-day lane packing across week rows (ordered Breakfast → Lunch → Dinner → Side), unified Pointer Events drag-to-move and left/right resize handles, Add/Edit modal with meal-type selector (auto-inferred from recipe category, defaulting to Dinner), instant saved-recipe autocomplete + free-form input + `-`/`+` days stepper, and meal-type color hues (amber Breakfast, blue Lunch, emerald Dinner, purple Side) where recipes (with book icon) and free-form entries (no icon) share solid styling and **Eat Out** uses the lighter dashed shade with a shop icon.

### Files Added / Modified
- Added: `service/app/templates/mealplan_month.html`
- Added: `service/app/static/css/mealplan-month.css`
- Added: `service/app/static/js/pages/mealplan-month.js`
- Added: `tests/test_mealplan_month.py`
- Modified: `service/app/models/db_models.py`
- Modified: `service/app/database.py`
- Modified: `service/app/services/meal_plan.py`
- Modified: `service/app/services/recipe_store.py`
- Modified: `service/app/routers/mealie.py`
- Modified: `service/app/routers/ui.py`
- Modified: `tests/data/route_families.json`

---

## 2026-11-29 — Configurable Iframe Embedding for Home Assistant (`allowed_frame_ancestors`)

### Summary
Added an **Allowed embed origins** (`allowed_frame_ancestors`) setting on **Settings → Security** (and automatic Home Assistant origin allowance when `streamdeck_ha_base_url` is configured) so Pantry Pal can be embedded inside Home Assistant dashboards without weakening clickjacking protection for other sites.

### What Changed
- Added `allowed_frame_ancestors` (`form=True`, env var `ALLOWED_FRAME_ANCESTORS`) to `service/app/config.py`, `docs/settings-matrix.md`, and `tests/test_settings_metadata.py`.
- Added `parse_frame_ancestors()` and updated `_add_security_headers()` in `service/app/main.py`:
  - Empty default keeps `X-Frame-Options: SAMEORIGIN` and `Content-Security-Policy: ... frame-ancestors 'self'`.
  - When origins (e.g. `http://homeassistant.local:8123 https://ha.example.com`), a configured `streamdeck_ha_base_url`, or `*` are set, omits `X-Frame-Options` and emits `frame-ancestors 'self' <origins>` (or `frame-ancestors *`), rejecting malformed or injection-bearing tokens.
- Added the **Embedding (iframes)** panel on `service/app/templates/setup/_pane_security.html` and wired `allowed_frame_ancestors` into `savePaneSecurity()` in `service/app/static/js/setup/panes.js`.

### Files Added / Modified
- Added: `tests/test_frame_ancestors.py`
- Modified: `service/app/config.py`
- Modified: `service/app/main.py`
- Modified: `service/app/templates/setup/_pane_security.html`
- Modified: `service/app/static/js/setup/panes.js`
- Modified: `docs/settings-matrix.md`
- Modified: `tests/test_settings_metadata.py`

---

## 2026-11-29 — Shopping List Autocomplete, Free-Form Indicators & Record Checked

### Summary
Upgraded `/ui/shopping` with an iPad-friendly interactive inventory DB autocomplete dropdown, a non-blocking icon highlighting free-form entries not yet in your inventory database, and a **Record checked** button beside **Clear checked** that moves checked shopping items into Pending (pre-filled with Grocy product defaults when matched) and clears them from the list.

### What Changed
- **Backend (`service/app/services/shopping_source.py`, `service/app/routers/mealie.py`)**:
  - Added `in_db` to `grocy_item_wire()` (true when linked by `product_id` or case-insensitive match to an existing Grocy product name) so the UI can flag unmapped free-form entries without enforcing DB matches.
  - Added `grocy_record_done_to_pending()` and `POST /mealie/shopping/record-done`: queues every checked-off shopping item into `PendingItem` (`source="shopping"`)—carrying `grocy_product_id`, unit, default location, category, storage type, and default best-by days for matched Grocy products, and applying category/expiry defaults for free-form items—commits them to Pending first, then deletes them from the Grocy shopping list.
  - Registered `POST /mealie/shopping/record-done` in `tests/data/route_families.json`.
- **Shopping UI (`service/app/templates/shopping.html`, `service/app/static/css/shopping.css`, `service/app/static/js/pages/shopping.js`)**:
  - Replaced `<datalist>` with a custom touch- & keyboard-accessible dropdown (`#new-item-dropdown`) querying `GET /mealie/foods/suggest` from the first character (120ms debounce, `ArrowUp`/`ArrowDown`/`Enter`/`Escape`, tap-to-pick).
  - Flagged free-form entries (`in_db === false`) with a `bi-pencil-square` warning icon and a compact legend shown only when free-form items are present.
  - Added **Record checked** beside **Clear checked** (both showing live checked counts and disabled when nothing is checked) with a success banner linking directly to **Review Pending**.

### Files Added / Modified
- Added: `service/app/static/css/shopping.css`
- Added: `tests/test_shopping_improvements.py`
- Modified: `service/app/services/shopping_source.py`
- Modified: `service/app/routers/mealie.py`
- Modified: `service/app/templates/shopping.html`
- Modified: `service/app/static/js/pages/shopping.js`
- Modified: `tests/data/route_families.json`

---

## 2026-11-29 — Rename App UI Branding to "Pantry Pal"

### Summary
Renamed user-facing app branding across the UI from **Pantry Raider** to **Pantry Pal** (navbar, page titles, PWA install manifest, setup wizard/settings, modals, and JS messages) while keeping internal identifiers, theme keys (`pantryraider`), and external links (`pantryraider.app`) intact.

### What Changed
- Updated `APP_NAME = "Pantry Pal"` and the brand theme label (`"Pantry Pal (brand)"`) in `service/app/config.py`.
- Replaced `"Pantry Raider"` with `"Pantry Pal"` across all 50 HTML templates under `service/app/templates/` (titles, headings, navbar/meta tags, setup wizard, settings panes, and modals).
- Updated `service/app/static/pwa/manifest.webmanifest` (`name` and `short_name`), `service/app/static/icons/favicon.svg`, user-facing JS strings in 13 files under `service/app/static/js/`, and recipe library UI strings in `service/app/integrations/recipes.py`, `service/app/routers/mealie.py`, and `service/app/routers/recipes.py`.

---

## 2026-11-29 — Recipe Per-Serving Nutrition & Serving Size

### Summary
Added optional **Serving size** (defaulting to `1 plate` in the editor, customizable e.g. `2 cookies`) and per-serving **Calories**, **Protein (g)**, **Carbs (g)**, and **Fat (g)** fields across the SQLite schema (with automatic backfill on existing databases), recipe APIs, Recipe Editor, recipe rows/previews, and Cook cards.

### What Changed
- **Schema & store (`service/app/models/db_models.py`, `service/app/database.py`, `service/app/services/recipe_store.py`)**:
  - Added `serving_size` (`VARCHAR`), `calories_per_serving` (`INTEGER`), `protein_per_serving` (`FLOAT`), `carbs_per_serving` (`FLOAT`), and `fat_per_serving` (`FLOAT`) on `recipes` and registered all five in `database._COLUMN_ADDITIONS` so existing databases upgrade automatically via `ensure_schema()`.
  - Added `_parse_calories()` and `_parse_macro()` normalizing numbers and unit strings (`"450 kcal"`, `"32g"`, `"9.5 grams"`), and exposed all fields in `list_recipes()`, `_detail_dict()`, `create_from_parsed()`, and `update_from_parsed()` (preserving existing values on partial `PUT`s, clearing on explicit `null`/`""`).
- **APIs (`service/app/routers/mealie.py`, `service/app/services/recipe_match.py`)**:
  - Added all five nutrition fields to `CreateRecipePayload`, `GET /mealie/recipes`, `GET /mealie/recipes/detail` (also reading Mealie's `nutrition` fields when applicable), and `classify_recipes()` (`GET /mealie/suggest`).
- **Recipes & Cook UI (`service/app/templates/recipes.html`, `service/app/static/js/pages/recipes.js`, `service/app/static/js/pages/cook-clean.js`)**:
  - Added a dedicated **Serving size / Calories / Protein / Carbs / Fat** row to the Recipe Editor modal (defaulting **Serving size** to `1 plate`, preserved across AI Optimize passes).
  - Displayed compact `N cal` and `Ng protein` badges on recipe rows and Cook cards (with full per-serving macro tooltip), and a full `Per <serving_size>: N cal · Ng protein · Ng carbs · Ng fat` summary in both quick-view modals.

### Files Added / Modified
- Added: `tests/test_recipe_calories.py`
- Modified: `service/app/models/db_models.py`
- Modified: `service/app/database.py`
- Modified: `service/app/services/recipe_store.py`
- Modified: `service/app/services/recipe_match.py`
- Modified: `service/app/routers/mealie.py`
- Modified: `service/app/templates/recipes.html`
- Modified: `service/app/static/js/pages/recipes.js`
- Modified: `service/app/static/js/pages/cook-clean.js`

---

## 2026-11-29 — Optional Recipe Ingredients (`>100%` Ready Coverage, Ranking Boost & Shopping)

### Summary
Added first-class **optional ingredients** support for recipes: missing optional ingredients never prevent a recipe from appearing as **Ready to Cook** (or **With Pantry Staples**), matched optional ingredients push ready coverage above `100%` (e.g. `110%`, `120%`) and rank recipes with more optional ingredients on hand higher, and missing optional ingredients are still added to the shopping list when tapping **Shop** / **Add to cart**.

### What Changed
- **Matching, tiering & ranking (`service/app/services/recipe_match.py`)**:
  - Added `is_optional_ingredient()` recognizing an `"Optional"` ingredient section (e.g. `Optional`, `Optional Toppings`), an explicit `optional: true` flag, or inline markers (`(optional)`, `[optional]`, `, optional`, `optional:`).
  - Updated `classify_recipes()` to separate optional ingredients into `optional_matched_ingredients`, `optional_staple_ingredients`, and `optional_unmatched_ingredients`.
  - Tier placement ignores missing optional ingredients; in the `ready` tier each matched optional adds `+10%` to `coverage` (`> 100%`), and across all tiers matched optional ingredients (`+0.10`) and optional staples (`+0.03`) boost ranking `score`. Matched expiring optional ingredients also credit `expiring_items_used`.
  - `partition_recipe_ingredients()` (used by `POST /mealie/suggest/add-missing`) continues to include all non-owned, non-staple ingredients—required and optional—in `needed`, so missing optionals are added to the shopping list.
  - Fixed `_ingredient_keys_cached()` to strip parenthetical comments `(...)` *before* splitting on `or` / `/` (so notes like `(chicken or vegetable)` or `(9 ounce/255 gram)` never corrupt the outer ingredient or leak standalone words), and added safe sauce synonyms (`marinara` ↔ `marinara sauce`, `alfredo` ↔ `alfredo sauce`, `pesto` ↔ `pesto sauce`).
- **Recipe Editor (`service/app/templates/recipes.html`, `service/app/static/js/pages/recipes.js`)**:
  - Added a dedicated **Optional ingredients** textarea (`#ed-optional-ingredients`) to `#editorModal` that loads existing `Optional`-section lines and saves them with `section = "Optional"`.
  - Added helper text under **Ingredients** noting to use `or` for alternatives and parentheses for comments.
- **Clean Cook Page (`service/app/static/js/pages/cook-clean.js`, `service/app/static/css/cook-clean.css`)**:
  - Displays `> 100%` coverage badges with a helpful tooltip (`All required ingredients + N optional in stock`).
  - Lists optional ingredients in the collapsible **Ingredients (N)** drawer with clear `(optional)`, `(optional, expires soon)`, and `(optional, staple)` labels.
  - Shows which concrete inventory item(s) matched each ingredient (`→ Rao's Marinara Sauce, Basil Pesto`) via `matched_stock` from `classify_recipes()` whenever the matched stock name differs from the recipe ingredient (also used for exact `(expires soon)` highlighting).
  - Shows the **Shop** / **Add to cart** button whenever any required OR optional ingredients are missing.

### Files Added / Modified
- Added: `tests/test_optional_ingredients.py`
- Modified: `service/app/services/recipe_match.py`
- Modified: `service/app/templates/recipes.html`
- Modified: `service/app/static/js/pages/recipes.js`
- Modified: `service/app/static/js/pages/cook-clean.js`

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
