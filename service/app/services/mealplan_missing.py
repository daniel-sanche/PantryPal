"""Missing ingredients analysis for upcoming planned meals (Pantry Pal).

Evaluates every upcoming recipe-backed meal in a calendar window against the
chronological inventory simulation on each meal's start date, detecting:

- ``on_list_no_trip``: item is on a store's shopping list (or queued by an
  automation by the meal date), but no shopping trip to that store is scheduled
  on or before the meal date.
- ``expired_before_meal``: item is in stock (or bought on an earlier trip),
  but expires before the meal date with no fresh replacement scheduled in time.
- ``not_on_list``: item is not in simulated stock or on any shopping list, and
  at least one shopping trip is scheduled on or before the meal date.
- ``not_on_list_no_trip``: item is not in simulated stock or on any shopping
  list, and no shopping trip is scheduled at all on or before the meal date.

Reuses ``recipe_match`` for ingredient normalization, staples, freebies, and
optional-ingredient handling so results match the Cook tab consistently.
"""
from __future__ import annotations

import re
from datetime import date, timedelta
from typing import Callable

from fastapi.concurrency import run_in_threadpool
from sqlalchemy.orm import Session

from . import inventory_sim, recipe_match

_QTY_PREFIX_RE = re.compile(
    r"^\s*(?:\d+\s+\d+/\d+|\d+/\d+|\d+(?:\.\d+)?(?:\s*[-–to]+\s*\d+(?:\.\d+)?)?)\s*",
    re.IGNORECASE,
)
_UNIT_PREFIX_RE = re.compile(
    r"^(?:cups?|tbsp|tablespoons?|tsp|teaspoons?|oz|ounces?|lbs?|pounds?|g|grams?|kg|ml|liters?|l|"
    r"cloves?|cans?|jars?|packages?|pkgs?|packs?|bags?|bunches?|stalks?|heads?|slices?|pieces?|"
    r"sprigs?|pinch(?:es)?|dash(?:es)?|sticks?|boxes?|bottles?|containers?|ears?|large|medium|small)\b\.?\s*(?:of\s+)?",
    re.IGNORECASE,
)


def _parse_iso(s: str | None) -> date | None:
    if not s:
        return None
    try:
        return date.fromisoformat(str(s).strip()[:10])
    except ValueError:
        return None


def _clean_ingredient_label(ing: dict, fallback_text: str) -> str:
    """Produce a clean, shopping-list-friendly name from a structured or raw ingredient."""
    food = ing.get("food") if isinstance(ing, dict) else None
    if isinstance(food, dict) and food.get("name"):
        cleaned = str(food["name"]).strip()
        if cleaned:
            return cleaned
    text = re.sub(r"\([^)]*\)", " ", fallback_text or "").strip()
    text = text.split(",")[0].strip()
    prev = None
    while text != prev:
        prev = text
        text = _QTY_PREFIX_RE.sub("", text).strip()
        text = _UNIT_PREFIX_RE.sub("", text).strip()
    text = re.sub(r"\s+", " ", text).strip(" ,;-")
    return text or fallback_text.strip()


def _index_items(items: list[dict], name_key: str = "name") -> dict[str, list[tuple[tuple, dict]]]:
    entries = []
    for it in items or []:
        k = recipe_match._food_key(it.get(name_key) or "")
        if k:
            entries.append((k, it))
    return recipe_match._index_by_head(entries, lambda pair: pair[0])


def _best_product_match(ing_keys: list, products_by_head: dict) -> dict | None:
    hits = [
        prod
        for pkey, prod in recipe_match._candidates(products_by_head, ing_keys)
        if recipe_match._owns(ing_keys, pkey)
    ]
    if not hits:
        return None
    # Prefer shortest/cleanest matching product name (e.g. "Avocado" over "Avocado Oil")
    hits.sort(key=lambda p: (len(str(p.get("name") or "")), str(p.get("name") or "").lower()))
    return hits[0]


def compute_missing_for_meals_pure(
    *,
    today: date,
    meals: list[dict],
    recipes_by_slug: dict[str, dict],
    stock_lots: list[dict],
    products: list[dict],
    shopping_lists: list[dict],
    shopping_items: list[dict],
    automations: list[dict],
    trips: list[dict],
    future_trips_all: list[dict],
    default_list_id: str,
    item_resolver: Callable[[str, int | None, date], dict],
    interval_days_fn: Callable[[int, str], int],
    units: list[dict] | None = None,
    conversions: list[dict] | None = None,
    valid_buckets: set[str] | None = None,
) -> dict:
    """Compute deduplicated missing ingredients for upcoming recipe-backed meals. Pure."""
    upcoming_meals = []
    for m in meals or []:
        slug = m.get("recipe_slug")
        md = _parse_iso(m.get("date"))
        if not slug or md is None or md < today:
            continue
        rec = recipes_by_slug.get(slug)
        if not rec:
            continue
        upcoming_meals.append((md, m, rec))

    upcoming_meals.sort(key=lambda x: (x[0], x[1].get("id") or 0))
    if not upcoming_meals:
        return {"meals_checked": 0, "missing": []}

    store_names = {
        str(l["id"]): str(l.get("name") or f"Store #{l['id']}")
        for l in (shopping_lists or [])
        if l.get("id") is not None
    }
    products_by_head = _index_items(products or [], "name")

    # Simulate once per unique meal date
    sim_cache: dict[str, dict] = {}
    for md, _m, _rec in upcoming_meals:
        iso = md.isoformat()
        if iso in sim_cache:
            continue
        sim_cache[iso] = inventory_sim.simulate_inventory_pure(
            today=today,
            target_date=md,
            stock_lots=stock_lots,
            shopping_lists=shopping_lists,
            shopping_items=shopping_items,
            automations=automations,
            trips=trips,
            item_resolver=item_resolver,
            interval_days_fn=interval_days_fn,
            valid_buckets=valid_buckets,
        )

    # Pre-index each date's simulated active stock, expired lots, and unbought virtual lists
    indexed_by_date: dict[str, tuple[dict, dict, dict]] = {}
    for iso, sim in sim_cache.items():
        active_idx = _index_items(sim["items"], "name")
        expired_idx = _index_items(sim["expired_items"], "name")
        vlist_flat = [entry for entries in (sim.get("virtual_lists") or {}).values() for entry in entries]
        vlist_idx = _index_items(vlist_flat, "name")
        indexed_by_date[iso] = (active_idx, expired_idx, vlist_idx)

    # Helper: find trips scheduled on or before meal date, and next trip after meal date per store
    def _trips_by_date(meal_iso: str) -> list[dict]:
        return [
            t for t in (trips or [])
            if today.isoformat() <= str(t.get("date") or "") <= meal_iso
        ]

    def _next_trip_for_store_after(lid: str, meal_iso: str) -> str:
        later = sorted(
            str(t.get("date") or "")
            for t in (future_trips_all or [])
            if str(t.get("list_id") or "") == str(lid) and str(t.get("date") or "") > meal_iso
        )
        return later[0] if later else ""

    grouped: dict[str, dict] = {}

    for md, meal, rec in upcoming_meals:
        meal_iso = md.isoformat()
        active_idx, expired_idx, vlist_idx = indexed_by_date[meal_iso]
        trips_before = _trips_by_date(meal_iso)
        has_any_trip_before = len(trips_before) > 0

        # Recommended store for adding a missing item: latest scheduled trip before the meal
        # (closest to cooking date so fresh items survive), or starred default store.
        if trips_before:
            latest_trip = max(trips_before, key=lambda t: str(t.get("date") or ""))
            rec_lid = str(latest_trip.get("list_id") or default_list_id)
        else:
            rec_lid = str(default_list_id or (shopping_lists[0]["id"] if shopping_lists else ""))
        rec_store = store_names.get(rec_lid, "")
        rec_trip_date = max(today, md - timedelta(days=1)).isoformat()

        current_section = ""
        for ing in rec.get("recipeIngredient") or []:
            if isinstance(ing, dict) and ing.get("title"):
                current_section = str(ing["title"]).strip()
            text = recipe_match._ingredient_text(ing).strip()
            ing_toks = recipe_match._tokens(text)
            if not text or not ing_toks or ing_toks <= recipe_match._FREEBIE_TOKENS:
                continue
            if recipe_match.is_optional_ingredient(text, current_section, ing):
                continue
            if recipe_match._is_staple_ingredient(ing_toks):
                continue

            ing_keys = recipe_match._ingredient_keys(text)
            if not ing_keys:
                continue

            # 1. Covered by active unexpired simulated stock on meal date?
            covered = any(
                recipe_match._owns(ing_keys, inv_key)
                and recipe_match._stock_covers_amount(ing, item, units, conversions) is not False
                for inv_key, item in recipe_match._candidates(active_idx, ing_keys)
            )
            if covered:
                continue

            # 2. Resolve canonical product match (for clean shopping-list linking + deduplication)
            prod_hit = _best_product_match(ing_keys, products_by_head)
            if prod_hit is not None:
                add_name = str(prod_hit.get("name") or "").strip()
                in_db = True
                dedup_key = f"prod:{add_name.lower()}"
            else:
                add_name = _clean_ingredient_label(ing if isinstance(ing, dict) else {}, text)
                in_db = False
                head = ing_keys[0][1] if ing_keys else add_name.lower()
                mods = " ".join(sorted(ing_keys[0][0])) if ing_keys else ""
                dedup_key = f"key:{mods}|{head}" if head else f"txt:{add_name.lower()}"

            # 3. Classify WHY it's unavailable on meal_iso
            vlist_hits = [
                entry
                for vkey, entry in recipe_match._candidates(vlist_idx, ing_keys)
                if recipe_match._owns(ing_keys, vkey)
            ]
            expired_hits = [
                lot
                for ekey, lot in recipe_match._candidates(expired_idx, ing_keys)
                if recipe_match._owns(ing_keys, ekey)
            ]
            latest_expired_date = ""
            if expired_hits:
                dates = [str(x.get("best_before_date") or "") for x in expired_hits if x.get("best_before_date")]
                latest_expired_date = max(dates) if dates else ""

            if vlist_hits:
                vh = vlist_hits[0]
                v_lid = str(vh.get("list_id") or "")
                v_store = str(vh.get("store_name") or store_names.get(v_lid, ""))
                reason = "on_list_no_trip"
                row_info = {
                    "reason": reason,
                    "list_id": v_lid,
                    "store_name": v_store,
                    "next_trip_after": _next_trip_for_store_after(v_lid, meal_iso),
                    "expired_date": latest_expired_date,
                    "from_automation": bool(vh.get("from_automation")),
                    "recommended_list_id": v_lid or rec_lid,
                    "recommended_store_name": v_store or rec_store,
                    "recommended_trip_date": rec_trip_date,
                    "has_trip_before": has_any_trip_before,
                }
            elif expired_hits:
                reason = "expired_before_meal"
                row_info = {
                    "reason": reason,
                    "list_id": "",
                    "store_name": "",
                    "next_trip_after": "",
                    "expired_date": latest_expired_date,
                    "from_automation": False,
                    "recommended_list_id": rec_lid,
                    "recommended_store_name": rec_store,
                    "recommended_trip_date": rec_trip_date,
                    "has_trip_before": has_any_trip_before,
                }
            elif has_any_trip_before:
                reason = "not_on_list"
                row_info = {
                    "reason": reason,
                    "list_id": "",
                    "store_name": "",
                    "next_trip_after": "",
                    "expired_date": "",
                    "from_automation": False,
                    "recommended_list_id": rec_lid,
                    "recommended_store_name": rec_store,
                    "recommended_trip_date": rec_trip_date,
                    "has_trip_before": True,
                }
            else:
                reason = "not_on_list_no_trip"
                row_info = {
                    "reason": reason,
                    "list_id": "",
                    "store_name": "",
                    "next_trip_after": "",
                    "expired_date": "",
                    "from_automation": False,
                    "recommended_list_id": rec_lid,
                    "recommended_store_name": rec_store,
                    "recommended_trip_date": rec_trip_date,
                    "has_trip_before": False,
                }

            meal_ref = {
                "id": meal.get("id"),
                "title": meal.get("title") or rec.get("name") or "Meal",
                "date": meal_iso,
                "recipe_slug": meal.get("recipe_slug"),
                "ingredient_text": text,
            }

            if dedup_key not in grouped:
                grouped[dedup_key] = {
                    "key": dedup_key,
                    "name": add_name,
                    "add_name": add_name,
                    "in_db": in_db,
                    "earliest_date": meal_iso,
                    "meals": [meal_ref],
                    **row_info,
                }
            else:
                existing = grouped[dedup_key]
                # Avoid duplicate meal entry for the same planned meal
                if not any(x["id"] == meal_ref["id"] and x["date"] == meal_ref["date"] for x in existing["meals"]):
                    existing["meals"].append(meal_ref)

    reason_rank = {
        "on_list_no_trip": 0,
        "expired_before_meal": 1,
        "not_on_list_no_trip": 2,
        "not_on_list": 3,
    }
    missing_list = sorted(
        grouped.values(),
        key=lambda x: (x["earliest_date"], reason_rank.get(x["reason"], 9), x["name"].lower()),
    )
    return {
        "meals_checked": len(upcoming_meals),
        "missing": missing_list,
    }


async def get_missing_for_range(
    db: Session,
    start: str,
    end: str,
    *,
    today: date | None = None,
) -> dict:
    """Load Grocy + SQLite state once and compute missing ingredients for [start, end]."""
    from ..models.db_models import ExpiryDefault
    from ..models.food import FoodCategory, FoodItem, StorageType
    from ..storage_categories import category_keys, classify_location
    from . import meal_plan, recipe_store, shopping_automations, shopping_source, shopping_trips
    from .defaults import apply_defaults, pattern_matches
    from .grocy import GrocyClient

    today_d = today or date.today()
    start_d = _parse_iso(start) or today_d
    end_d = _parse_iso(end) or (today_d + timedelta(days=31))
    if end_d < today_d:
        # Whole requested window is in the past
        return {
            "start": start_d.isoformat(),
            "end": end_d.isoformat(),
            "meals_checked": 0,
            "missing": [],
            "stores": [],
            "default_list_id": "",
            "error": None,
        }

    eff_start = max(today_d, start_d)

    def _load_plan_and_recipes():
        raw_meals = meal_plan.list_range(db, eff_start.isoformat(), end_d.isoformat())
        slugs = {m["recipe_slug"] for m in raw_meals if m.get("recipe_slug")}
        rec_map: dict[str, dict] = {}
        for slug in slugs:
            det = recipe_store.detail(db, slug)
            if det:
                rec_map[slug] = det
        rules = shopping_automations.list_rules(db)
        trips_window = shopping_trips.list_trips(db, today_d.isoformat(), end_d.isoformat())
        # Look 30 days beyond end_d to detect if a store's next trip is just after a meal
        trips_lookahead = shopping_trips.list_trips(
            db, today_d.isoformat(), (end_d + timedelta(days=30)).isoformat()
        )
        default_patterns = [
            r.name_pattern for r in db.query(ExpiryDefault.name_pattern).all()
            if r.name_pattern
        ]
        return raw_meals, rec_map, rules, trips_window, trips_lookahead, default_patterns

    raw_meals, rec_map, rules, trips_window, trips_lookahead, default_patterns = (
        await run_in_threadpool(_load_plan_and_recipes)
    )

    stores: list[dict] = []
    stock_lots: list[dict] = []
    products: list[dict] = []
    shopping_items: list[dict] = []
    units_rows: list[dict] = []
    conversions_rows: list[dict] = []
    units_by_id: dict[int, dict] = {}
    locs_by_id: dict[int, dict] = {}
    groups_by_id: dict[int, dict] = {}
    grocy_error: str | None = None

    try:
        g = GrocyClient()
        stock_lots = await g.get_full_stock(dates="split")
        products = await g.get_products()
        try:
            units_rows = await g._cached_list("/objects/quantity_units") or []
            conversions_rows = await g._cached_list("/objects/quantity_unit_conversions") or []
        except Exception:  # noqa: BLE001
            units_rows, conversions_rows = [], []

        async def _safe_map(path: str) -> dict[int, dict]:
            try:
                rows = await g._cached_list(path)
            except Exception:  # noqa: BLE001
                return {}
            out: dict[int, dict] = {}
            for r in rows or []:
                try:
                    out[int(r["id"])] = r
                except (KeyError, TypeError, ValueError):
                    continue
            return out

        units_by_id = await _safe_map("/objects/quantity_units")
        locs_by_id = await _safe_map("/objects/locations")
        groups_by_id = await _safe_map("/objects/product_groups")

        if shopping_source.active_backend() == shopping_source.BACKEND_GROCY:
            raw_lists = await g.get_shopping_lists()
            stores = shopping_source.order_lists([
                {"id": str(l["id"]), "name": l.get("name") or "Shopping list"}
                for l in raw_lists or []
            ])
            shopping_items = await g.get_all_shopping_items()
    except Exception as e:  # noqa: BLE001
        grocy_error = getattr(e, "detail", None) or str(e)
        return {
            "start": start_d.isoformat(),
            "end": end_d.isoformat(),
            "meals_checked": 0,
            "missing": [],
            "stores": [],
            "default_list_id": "",
            "error": grocy_error,
        }

    default_list_id = shopping_source.resolve_default_list_id(stores)

    by_id: dict[int, dict] = {}
    by_name: dict[str, dict] = {}
    for p in products or []:
        try:
            pid = int(p["id"])
        except (KeyError, TypeError, ValueError):
            continue
        by_id[pid] = p
        pname = str(p.get("name") or "").strip().lower()
        if pname and pname not in by_name:
            by_name[pname] = p

    valid_buckets = set(category_keys()) | {"other"}

    def _compute() -> dict:
        def _has_default_rule(text: str) -> bool:
            hay = (text or "").strip().lower()
            return any(pattern_matches(p, hay) for p in default_patterns)

        def _resolve_item(name: str, product_id: int | None, purchase_date: date) -> dict:
            prod = by_id.get(int(product_id)) if product_id else None
            if prod is None:
                prod = by_name.get(name.strip().lower())
            resolved_name = (str(prod.get("name") or "").strip() if prod else "") or name.strip()
            pid = int(prod["id"]) if prod is not None else None
            unit = ""
            unit_plural = ""
            location_id = None
            location_name = ""
            storage_bucket = ""
            product_group_id = None
            product_group_name = ""
            cat = None
            storage_type = None
            best_before_date: str | None = None
            shelf_life_days: int | None = None

            if prod is not None:
                try:
                    qu_id = int(prod["qu_id_stock"]) if prod.get("qu_id_stock") else None
                except (TypeError, ValueError):
                    qu_id = None
                if qu_id and qu_id in units_by_id:
                    u = units_by_id[qu_id]
                    unit = str(u.get("name") or "").strip()
                    unit_plural = str(u.get("name_plural") or unit).strip()
                try:
                    loc_id = int(prod["location_id"]) if prod.get("location_id") else None
                except (TypeError, ValueError):
                    loc_id = None
                if loc_id and loc_id in locs_by_id:
                    location_id = loc_id
                    location_name = str(locs_by_id[loc_id].get("name") or "").strip()
                    if location_name:
                        storage_bucket = classify_location(location_name)
                        st_key = "dry" if storage_bucket == "pantry" else storage_bucket
                        if st_key in StorageType._value2member_map_:
                            storage_type = StorageType(st_key)
                try:
                    grp_id = int(prod["product_group_id"]) if prod.get("product_group_id") else None
                except (TypeError, ValueError):
                    grp_id = None
                if grp_id and grp_id in groups_by_id:
                    product_group_id = grp_id
                    product_group_name = str(groups_by_id[grp_id].get("name") or "").strip()
                    for c in FoodCategory:
                        if c.value.lower() == product_group_name.lower():
                            cat = c
                            break
                try:
                    default_days = int(prod.get("default_best_before_days") or 0)
                except (TypeError, ValueError):
                    default_days = 0
                if default_days == -1:
                    best_before_date = inventory_sim.NEVER_EXPIRES
                elif default_days > 0:
                    shelf_life_days = default_days
                    best_before_date = (purchase_date + timedelta(days=default_days)).isoformat()

            if best_before_date is None or not storage_bucket:
                if prod is None and not _has_default_rule(resolved_name):
                    storage_bucket = storage_bucket or "other"
                else:
                    fi_kwargs: dict = {"name": resolved_name}
                    if cat is not None:
                        fi_kwargs["category"] = cat
                    if storage_type is not None:
                        fi_kwargs["storage_type"] = storage_type
                    fi = apply_defaults(
                        FoodItem(**fi_kwargs),
                        db,
                        infer_storage=(storage_type is None),
                        grocy_product_id=pid,
                    )
                    if not storage_bucket and fi.storage_type is not None:
                        storage_bucket = inventory_sim._STORAGE_TO_BUCKET.get(fi.storage_type.value, "other")
                    if best_before_date is None and fi.best_by_date is not None:
                        est_days = max(1, (fi.best_by_date - date.today()).days)
                        shelf_life_days = est_days
                        best_before_date = (purchase_date + timedelta(days=est_days)).isoformat()

            return {
                "name": resolved_name,
                "product_id": pid,
                "best_before_date": best_before_date,
                "shelf_life_days": shelf_life_days,
                "location_id": location_id,
                "location_name": location_name,
                "storage_bucket": storage_bucket or "other",
                "product_group_id": product_group_id,
                "product_group_name": product_group_name,
                "unit": unit,
                "unit_plural": unit_plural or unit,
            }

        res = compute_missing_for_meals_pure(
            today=today_d,
            meals=raw_meals,
            recipes_by_slug=rec_map,
            stock_lots=stock_lots,
            products=products,
            shopping_lists=stores,
            shopping_items=shopping_items,
            automations=rules,
            trips=trips_window,
            future_trips_all=trips_lookahead,
            default_list_id=default_list_id,
            item_resolver=_resolve_item,
            interval_days_fn=shopping_automations.interval_days,
            units=units_rows or None,
            conversions=conversions_rows or None,
            valid_buckets=valid_buckets,
        )
        return {
            "start": start_d.isoformat(),
            "end": end_d.isoformat(),
            "meals_checked": res["meals_checked"],
            "missing": res["missing"],
            "stores": stores,
            "default_list_id": default_list_id,
            "error": None,
        }

    return await run_in_threadpool(_compute)
