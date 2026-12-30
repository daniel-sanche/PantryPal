"""Missing ingredients analysis for upcoming planned meals (Pantry Pal).

Evaluates every upcoming recipe-backed meal in a calendar window against the
chronological inventory simulation on each meal's start date, detecting:

- ``on_list_no_trip``: item is on a store's shopping list (or queued by an
  automation by the meal date), but no shopping trip to that store is scheduled
  on or before the meal date.
- ``expired_before_meal``: item is in stock (or bought on an earlier trip),
  but expires before the meal date with no fresh replacement scheduled in time.
- ``trip_too_early``: shopping trip(s) are scheduled before the meal date, but
  every trip is earlier than this ingredient's shelf-life window so buying on
  any scheduled trip would expire before the meal.
- ``not_on_list``: item is not in simulated stock or on any shopping list, and
  at least one shopping trip is scheduled in its fresh window (either safe to
  add now, or ``add_mode == 'schedule_add'`` to queue a one-shot automation
  after an earlier trip to the same store).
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
        cleaned = recipe_match.strip_optional_bracket(
            recipe_match.strip_consumes_marker(str(food["name"]).strip())
        )
        if cleaned:
            return cleaned
    text = recipe_match.strip_optional_bracket(
        recipe_match.strip_consumes_marker(fallback_text or "")
    )
    text = re.sub(r"\([^)]*\)", " ", text).strip()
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


def _product_matches_for_shopping(ing_keys: list, pkey: tuple) -> bool:
    """Stricter match for substituting a Grocy product name onto a shopping list.

    Inventory matching (``_owns``) intentionally allows brand/extra words on the
    stock side so a branded fridge item covers a recipe ingredient. When
    deciding what to *buy*, however, we must not substitute a more specific or
    flavored Grocy product (e.g. "Strawberry Yogurt" or "Chobani Flip S'mores
    Yogurt") for a simpler recipe ingredient ("plain Greek yogurt"). Only allow
    extra words on the Grocy product that are harmless variety modifiers.
    """
    prod_words, _ = pkey
    for k in ing_keys:
        if not recipe_match._same_food(k, pkey):
            continue
        ing_words, _ = k
        prod_extra = prod_words - ing_words
        if not (prod_extra - recipe_match._VARIETY_WORDS):
            return True
    return False


def _best_product_match(ing_keys: list, products_by_head: dict) -> dict | None:
    hits = [
        prod
        for pkey, prod in recipe_match._candidates(products_by_head, ing_keys)
        if _product_matches_for_shopping(ing_keys, pkey)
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
    prior_planned_meals: list[dict] | None = None,
    dismissed_pairs: set[tuple[int, str]] | None = None,
) -> dict:
    """Compute deduplicated missing ingredients for upcoming recipe-backed meals. Pure."""
    meal_type_rank = {"breakfast": 0, "lunch": 1, "dinner": 2, "side": 3}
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

    upcoming_meals.sort(
        key=lambda x: (
            x[0],
            meal_type_rank.get(str(x[1].get("entry_type") or "dinner").lower(), 2),
            x[1].get("id") or 0,
        )
    )
    if not upcoming_meals:
        return {"meals_checked": 0, "missing": []}

    store_names = {
        str(l["id"]): str(l.get("name") or f"Store #{l['id']}")
        for l in (shopping_lists or [])
        if l.get("id") is not None
    }
    products_by_head = _index_items(products or [], "name")

    # Pre-build [consumes] event records for each upcoming meal (only those with marked items)
    base_prior_events: list[dict] = [
        pm for pm in (prior_planned_meals or []) if pm.get("consumed_ingredients")
    ]
    meal_consumed_cache: dict[str, list[str]] = {}

    def _consumed_for_recipe(slug: str, rec: dict) -> list[str]:
        if slug not in meal_consumed_cache:
            meal_consumed_cache[slug] = inventory_sim.extract_consumed_ingredients(rec)
        return meal_consumed_cache[slug]

    sim_indexed_cache: dict[tuple, tuple[dict, dict, dict]] = {}

    def _indexed_for_meal(md: date, prior_events: list[dict]) -> tuple[dict, dict, dict]:
        iso = md.isoformat()
        prior_key = tuple(
            (str(pm.get("date") or ""), pm.get("id"), tuple(pm.get("consumed_ingredients") or ()))
            for pm in prior_events
        )
        ckey = (iso, prior_key)
        if ckey not in sim_indexed_cache:
            sim = inventory_sim.simulate_inventory_pure(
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
                planned_meals=prior_events or None,
            )
            active_idx = _index_items(sim["items"], "name")
            expired_idx = _index_items(sim["expired_items"], "name")
            vlist_flat = [entry for entries in (sim.get("virtual_lists") or {}).values() for entry in entries]
            vlist_idx = _index_items(vlist_flat, "name")
            sim_indexed_cache[ckey] = (active_idx, expired_idx, vlist_idx)
        return sim_indexed_cache[ckey]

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

    survival_cache: dict[tuple[str, int | None, str, str], tuple[bool, int | None]] = {}

    def _check_survival(
        item_name: str,
        prod_id: int | None,
        trip_d: date,
        meal_d: date,
    ) -> tuple[bool, int | None]:
        ckey = (item_name.lower(), prod_id, trip_d.isoformat(), meal_d.isoformat())
        if ckey in survival_cache:
            return survival_cache[ckey]
        meta = item_resolver(item_name, prod_id, trip_d) or {}
        bbd = meta.get("best_before_date")
        shelf_days = meta.get("shelf_life_days")
        if shelf_days is not None:
            try:
                shelf_days = int(shelf_days)
            except (TypeError, ValueError):
                shelf_days = None
        if not bbd or bbd == inventory_sim.NEVER_EXPIRES:
            res = (True, shelf_days)
        else:
            bbd_d = _parse_iso(bbd)
            if shelf_days is None and bbd_d is not None:
                shelf_days = max(1, (bbd_d - trip_d).days)
            res = (str(bbd) >= meal_d.isoformat(), shelf_days)
        survival_cache[ckey] = res
        return res

    def _build_store_plans(
        item_name: str,
        prod_id: int | None,
        meal_d: date,
        trips_before: list[dict],
    ) -> tuple[dict[str, dict], int | None, str]:
        """Compute safe add strategy per store for (item, meal_d).

        Returns ``(store_plans, shelf_life_days, earliest_fresh_date)``.
        """
        by_store: dict[str, list[tuple[date, dict]]] = {}
        for t in trips_before:
            slid = str(t.get("list_id") or "")
            td = _parse_iso(t.get("date"))
            if slid and td is not None:
                by_store.setdefault(slid, []).append((td, t))

        all_lids = list(store_names.keys())
        for slid in by_store:
            if slid not in store_names:
                all_lids.append(slid)

        detected_shelf: int | None = None
        plans: dict[str, dict] = {}

        for slid in all_lids:
            st_trips = sorted(by_store.get(slid, []), key=lambda pair: pair[0])
            if not st_trips:
                plans[slid] = {
                    "add_mode": "need_trip",
                    "schedule_date": "",
                    "target_trip_date": "",
                    "too_early_trip_date": "",
                }
                continue

            fresh: list[date] = []
            too_early: list[date] = []
            for td, _t in st_trips:
                survives, sdays = _check_survival(item_name, prod_id, td, meal_d)
                if detected_shelf is None and sdays is not None:
                    detected_shelf = sdays
                if survives:
                    fresh.append(td)
                else:
                    too_early.append(td)

            if not fresh:
                plans[slid] = {
                    "add_mode": "need_fresh_trip",
                    "schedule_date": "",
                    "target_trip_date": "",
                    "too_early_trip_date": too_early[-1].isoformat(),
                }
            elif not too_early:
                plans[slid] = {
                    "add_mode": "add_now",
                    "schedule_date": "",
                    "target_trip_date": fresh[-1].isoformat(),
                    "too_early_trip_date": "",
                }
            else:
                # Fresh trip exists, but an earlier trip to the same store would
                # buy this perishable too soon. Aim for the latest fresh trip
                # (maximizing freshness) and schedule the one-shot add the day
                # after the immediately preceding trip to that store so no
                # earlier trip picks it up prematurely.
                target_d = fresh[-1]
                last_early_d = too_early[-1]
                prev_before_target = [td for td, _t in st_trips if td < target_d]
                prev_d = prev_before_target[-1] if prev_before_target else last_early_d
                sched_d = prev_d + timedelta(days=1)
                if sched_d > target_d:
                    sched_d = target_d
                plans[slid] = {
                    "add_mode": "schedule_add",
                    "schedule_date": sched_d.isoformat(),
                    "target_trip_date": target_d.isoformat(),
                    "too_early_trip_date": last_early_d.isoformat(),
                }

        if detected_shelf is None:
            # Probe on meal_d to know shelf life even when no trips exist yet
            _, detected_shelf = _check_survival(item_name, prod_id, meal_d, meal_d)

        if detected_shelf is not None and detected_shelf > 0:
            earliest_fresh = max(today, meal_d - timedelta(days=detected_shelf)).isoformat()
        else:
            earliest_fresh = ""

        return plans, detected_shelf, earliest_fresh

    grouped: dict[str, dict] = {}
    running_prior: list[dict] = list(base_prior_events)

    for md, meal, rec in upcoming_meals:
        meal_iso = md.isoformat()
        active_idx, expired_idx, vlist_idx = _indexed_for_meal(md, running_prior)
        trips_before = _trips_by_date(meal_iso)
        has_any_trip_before = len(trips_before) > 0

        # Fallback recommended store when no fresh-trip preference applies
        if trips_before:
            latest_trip = max(trips_before, key=lambda t: str(t.get("date") or ""))
            fallback_lid = str(latest_trip.get("list_id") or default_list_id)
        else:
            fallback_lid = str(default_list_id or (shopping_lists[0]["id"] if shopping_lists else ""))
        rec_trip_date = max(today, md - timedelta(days=1)).isoformat()

        current_section = ""
        for ing in rec.get("recipeIngredient") or []:
            if isinstance(ing, dict) and ing.get("title"):
                current_section = str(ing["title"]).strip()
            raw_text = recipe_match._ingredient_text(ing).strip()
            text = recipe_match.strip_consumes_marker(raw_text)
            ing_toks = recipe_match._tokens(text)
            if not text or not ing_toks or ing_toks <= recipe_match._FREEBIE_TOKENS:
                continue
            is_optional = recipe_match.is_optional_ingredient(text, current_section, ing)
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
                try:
                    prod_id = int(prod_hit["id"]) if prod_hit.get("id") is not None else None
                except (TypeError, ValueError):
                    prod_id = None
                in_db = True
                dedup_key = f"prod:{add_name.lower()}"
            else:
                add_name = _clean_ingredient_label(ing if isinstance(ing, dict) else {}, text)
                prod_id = None
                in_db = False
                head = ing_keys[0][1] if ing_keys else add_name.lower()
                mods = " ".join(sorted(ing_keys[0][0])) if ing_keys else ""
                dedup_key = f"key:{mods}|{head}" if head else f"txt:{add_name.lower()}"

            # Skip optional ingredients explicitly dismissed for this planned meal
            meal_id_raw = meal.get("id")
            if is_optional and dismissed_pairs and meal_id_raw is not None:
                try:
                    if (int(meal_id_raw), dedup_key) in dismissed_pairs:
                        continue
                except (TypeError, ValueError):
                    pass

            # 2b. Evaluate shelf-life-aware store plans for this ingredient & meal date
            store_plans, shelf_life_days, earliest_fresh_date = _build_store_plans(
                add_name, prod_id, md, trips_before
            )
            add_now_lids = [lid for lid, p in store_plans.items() if p["add_mode"] == "add_now"]
            sched_lids = [lid for lid, p in store_plans.items() if p["add_mode"] == "schedule_add"]
            too_early_lids = [lid for lid, p in store_plans.items() if p["add_mode"] == "need_fresh_trip"]

            if add_now_lids:
                rec_lid = max(
                    add_now_lids,
                    key=lambda lid: (store_plans[lid]["target_trip_date"], 1 if lid == str(default_list_id) else 0),
                )
            elif sched_lids:
                rec_lid = max(
                    sched_lids,
                    key=lambda lid: (store_plans[lid]["target_trip_date"], 1 if lid == str(default_list_id) else 0),
                )
            elif too_early_lids:
                rec_lid = (
                    str(default_list_id)
                    if str(default_list_id) in too_early_lids
                    else max(too_early_lids, key=lambda lid: store_plans[lid]["too_early_trip_date"])
                )
            else:
                rec_lid = fallback_lid
            rec_store = store_names.get(rec_lid, "")
            rec_plan = store_plans.get(
                rec_lid,
                {"add_mode": "need_trip", "schedule_date": "", "target_trip_date": "", "too_early_trip_date": ""},
            )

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

            timing_fields = {
                "add_mode": rec_plan["add_mode"],
                "schedule_date": rec_plan["schedule_date"],
                "target_trip_date": rec_plan["target_trip_date"],
                "too_early_trip_date": rec_plan["too_early_trip_date"],
                "shelf_life_days": shelf_life_days,
                "earliest_fresh_date": earliest_fresh_date,
                "store_plans": store_plans,
            }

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
                    **timing_fields,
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
                    **timing_fields,
                }
            elif has_any_trip_before:
                reason = "trip_too_early" if rec_plan["add_mode"] == "need_fresh_trip" else "not_on_list"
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
                    **timing_fields,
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
                    **timing_fields,
                }

            clean_section = current_section.rstrip(":").strip()
            meal_ref = {
                "id": meal.get("id"),
                "title": meal.get("title") or rec.get("name") or "Meal",
                "date": meal_iso,
                "recipe_slug": meal.get("recipe_slug"),
                "ingredient_text": text,
                "optional": is_optional,
                "section": clean_section,
                "sections": [clean_section] if clean_section else [],
            }

            if dedup_key not in grouped:
                grouped[dedup_key] = {
                    "key": dedup_key,
                    "name": add_name,
                    "add_name": add_name,
                    "in_db": in_db,
                    "optional": is_optional,
                    "earliest_date": meal_iso,
                    "meals": [meal_ref],
                    **row_info,
                }
            else:
                existing = grouped[dedup_key]
                # If any meal requires this ingredient, the row is required (not optional)
                if not is_optional:
                    existing["optional"] = False
                # Avoid duplicate meal entry for the same planned meal
                prev_ref = next(
                    (x for x in existing["meals"] if x["id"] == meal_ref["id"] and x["date"] == meal_ref["date"]),
                    None,
                )
                if prev_ref is None:
                    existing["meals"].append(meal_ref)
                else:
                    if not is_optional:
                        prev_ref["optional"] = False
                    if clean_section and clean_section not in prev_ref["sections"]:
                        prev_ref["sections"].append(clean_section)
                        prev_ref["section"] = ", ".join(prev_ref["sections"])

        c_ings = _consumed_for_recipe(str(meal.get("recipe_slug") or ""), rec)
        if c_ings:
            running_prior.append({
                "id": meal.get("id"),
                "date": meal_iso,
                "title": meal.get("title") or rec.get("name") or "",
                "recipe_slug": meal.get("recipe_slug"),
                "consumed_ingredients": c_ings,
            })

    reason_rank = {
        "on_list_no_trip": 0,
        "expired_before_meal": 1,
        "trip_too_early": 2,
        "not_on_list_no_trip": 3,
        "not_on_list": 4,
    }
    missing_list = sorted(
        grouped.values(),
        key=lambda x: (
            1 if x.get("optional") else 0,
            x["earliest_date"],
            reason_rank.get(x["reason"], 9),
            x["name"].lower(),
        ),
    )
    return {
        "meals_checked": len(upcoming_meals),
        "missing": missing_list,
    }


def dismiss_optional_ingredient(
    db: Session,
    ingredient_key: str,
    meal_ids: list[int],
) -> int:
    """Persist dismissals for (meal_id, ingredient_key). Returns count added."""
    from ..models.db_models import MealPlanDismissedIngredient

    key = str(ingredient_key or "").strip()
    if not key:
        raise ValueError("ingredient_key is required.")
    clean_ids: list[int] = []
    for mid in meal_ids or []:
        try:
            clean_ids.append(int(mid))
        except (TypeError, ValueError):
            continue
    if not clean_ids:
        raise ValueError("At least one meal_id is required.")

    existing = {
        (int(r.meal_plan_entry_id), str(r.ingredient_key))
        for r in (
            db.query(MealPlanDismissedIngredient)
            .filter(
                MealPlanDismissedIngredient.ingredient_key == key,
                MealPlanDismissedIngredient.meal_plan_entry_id.in_(clean_ids),
            )
            .all()
        )
    }
    added = 0
    for mid in sorted(set(clean_ids)):
        if (mid, key) in existing:
            continue
        db.add(MealPlanDismissedIngredient(meal_plan_entry_id=mid, ingredient_key=key))
        added += 1
    if added:
        db.commit()
    return added


def undismiss_optional_ingredient(
    db: Session,
    ingredient_key: str,
    meal_ids: list[int],
) -> int:
    """Restore previously dismissed optional ingredient for the given meal IDs."""
    from ..models.db_models import MealPlanDismissedIngredient

    key = str(ingredient_key or "").strip()
    clean_ids: list[int] = []
    for mid in meal_ids or []:
        try:
            clean_ids.append(int(mid))
        except (TypeError, ValueError):
            continue
    if not key or not clean_ids:
        return 0
    deleted = (
        db.query(MealPlanDismissedIngredient)
        .filter(
            MealPlanDismissedIngredient.ingredient_key == key,
            MealPlanDismissedIngredient.meal_plan_entry_id.in_(clean_ids),
        )
        .delete(synchronize_session=False)
    )
    db.commit()
    return int(deleted or 0)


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
        prior_raw = (
            meal_plan.list_range(db, today_d.isoformat(), (eff_start - timedelta(days=1)).isoformat())
            if eff_start > today_d
            else []
        )
        slugs = {
            m["recipe_slug"]
            for m in (list(raw_meals) + list(prior_raw))
            if m.get("recipe_slug")
        }
        rec_map: dict[str, dict] = {}
        for slug in slugs:
            det = recipe_store.detail(db, slug)
            if det:
                rec_map[slug] = det
        prior_events: list[dict] = []
        today_iso = today_d.isoformat()
        eff_iso = eff_start.isoformat()
        for pm in prior_raw:
            pdate = str(pm.get("date") or "")
            pslug = pm.get("recipe_slug")
            if not pslug or not (today_iso <= pdate < eff_iso):
                continue
            det = rec_map.get(pslug)
            c_ings = inventory_sim.extract_consumed_ingredients(det)
            if c_ings:
                prior_events.append({
                    "id": pm.get("id"),
                    "date": pdate,
                    "title": pm.get("title") or "",
                    "recipe_slug": pslug,
                    "consumed_ingredients": c_ings,
                })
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
        from ..models.db_models import MealPlanDismissedIngredient
        meal_ids_in_range = [
            int(m["id"]) for m in raw_meals if m.get("id") is not None
        ]
        dismissed_pairs: set[tuple[int, str]] = set()
        if meal_ids_in_range:
            d_rows = (
                db.query(MealPlanDismissedIngredient)
                .filter(MealPlanDismissedIngredient.meal_plan_entry_id.in_(meal_ids_in_range))
                .all()
            )
            dismissed_pairs = {
                (int(r.meal_plan_entry_id), str(r.ingredient_key))
                for r in d_rows
            }
        return raw_meals, prior_events, rec_map, rules, trips_window, trips_lookahead, default_patterns, dismissed_pairs

    raw_meals, prior_events, rec_map, rules, trips_window, trips_lookahead, default_patterns, dismissed_pairs = (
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
            prior_planned_meals=prior_events or None,
            dismissed_pairs=dismissed_pairs or None,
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
