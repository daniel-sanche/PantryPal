"""Chronological inventory simulator for Pantry Pal.

Projects what will be in your pantry on any future date ``target_date`` by
replaying a discrete-event timeline from ``today`` through ``target_date``:

1. Starts from current Grocy stock lots (preserving per-lot ``best_before_date``
   and location) and current unchecked shopping list items per store.
2. Walks forward day-by-day across:
   - Enabled ``ShoppingAutomation`` firings (including repeating weekly/daily
     cycles up to ``target_date``, skipping duplicates already on that store's
     virtual shopping list).
   - Scheduled ``ShoppingTrip`` events from the Meal Plan calendar. On each
     trip date ``T``, everything on that store's virtual list is "purchased"
     into simulated inventory with ``best_before_date = T + shelf_life_days``
     (resolved from Grocy's ``default_best_before_days`` or Pantry Pal's
     category defaults), and that store's virtual list is cleared for future
     automation cycles.
3. Evaluates every lot (initial stock + newly bought trip lots) against
   ``target_date``:
   - Lots with ``best_before_date < target_date`` (including trip-bought items
     that expire before ``target_date``, e.g. an avocado bought next week when
     simulating a month out) move into ``expired_items``.
   - Remaining lots stay active with ``days_remaining`` and ``urgency``
     recalculated relative to ``target_date``.
"""
from __future__ import annotations

from datetime import date, timedelta
from typing import Callable

from fastapi.concurrency import run_in_threadpool
from sqlalchemy.orm import Session

NEVER_EXPIRES = "2999-12-31"

_STORAGE_TO_BUCKET = {
    "refrigerated": "refrigerated",
    "frozen": "frozen",
    "room_temp": "room_temp",
    "dry": "pantry",
}


def _parse_iso(s: str | None) -> date | None:
    if not s:
        return None
    raw = str(s).strip()[:10]
    try:
        return date.fromisoformat(raw)
    except ValueError:
        return None


def compute_urgency(days_remaining: int | None, best_before_date: str | None) -> str:
    """Mirror GrocyClient's urgency buckets relative to a simulated date. Pure."""
    if not best_before_date or best_before_date == NEVER_EXPIRES or days_remaining is None:
        return "unknown"
    if days_remaining < 0:
        return "expired"
    if days_remaining == 0:
        return "today"
    if days_remaining <= 3:
        return "3d"
    if days_remaining <= 7:
        return "7d"
    return "ok"


def extract_consumed_ingredients(recipe: dict | None) -> list[str]:
    """Return cleaned ingredient texts marked ``[consumes]`` on ``recipe``. Pure."""
    from . import recipe_match

    if not isinstance(recipe, dict):
        return []
    out: list[str] = []
    for ing in recipe.get("recipeIngredient") or []:
        raw = recipe_match._ingredient_text(ing).strip()
        if not raw:
            continue
        if recipe_match.is_consumed_ingredient(raw, ing):
            cleaned = recipe_match.strip_consumes_marker(raw)
            if cleaned:
                out.append(cleaned)
    return out


def simulate_inventory_pure(
    *,
    today: date,
    target_date: date,
    stock_lots: list[dict],
    shopping_lists: list[dict],
    shopping_items: list[dict],
    automations: list[dict],
    trips: list[dict],
    item_resolver: Callable[[str, int | None, date], dict],
    interval_days_fn: Callable[[int, str], int],
    valid_buckets: set[str] | None = None,
    planned_meals: list[dict] | None = None,
) -> dict:
    """Pure chronological simulation from ``today`` through ``target_date``.

    Every trip item acquires its own ``best_before_date`` anchored to the trip
    date, so items bought on an earlier trip naturally expire before a later
    ``target_date`` while a subsequent trip can replenish them with fresh dates.
    """
    sim_target = target_date if target_date >= today else today
    store_names = {
        str(l["id"]): str(l.get("name") or f"Store #{l['id']}")
        for l in (shopping_lists or [])
        if l.get("id") is not None
    }

    # 1. Seed per-store virtual shopping lists with current unchecked items
    virtual_lists: dict[str, dict[str, dict]] = {}
    for row in shopping_items or []:
        if int(row.get("done") or 0):
            continue
        lid = str(row.get("shopping_list_id") or "").strip()
        if not lid:
            continue
        note = str(row.get("note") or "").strip()
        pname = str(row.get("product_name") or "").strip()
        label = note or pname
        if not label:
            continue
        key = label.lower()
        try:
            qty = float(row.get("amount") or 1.0)
            if qty <= 0:
                qty = 1.0
        except (TypeError, ValueError):
            qty = 1.0
        raw_pid = row.get("product_id")
        try:
            pid = int(raw_pid) if raw_pid else None
        except (TypeError, ValueError):
            pid = None
        virtual_lists.setdefault(lid, {})[key] = {
            "name": label,
            "product_id": pid,
            "quantity": qty,
            "from_automation": False,
            "automation_id": None,
            "due_date": None,
        }

    # 2. Build chronological event stream in [today, sim_target]
    # Tuple: (event_date, priority, seq, kind, payload)
    # priority 0 = automation firing (runs before same-day shopping trips)
    # priority 1 = shopping trip purchase
    events: list[tuple[date, int, int, str, dict]] = []
    seq = 0

    for rule in automations or []:
        if not rule.get("enabled"):
            continue
        lid = str(rule.get("list_id") or "").strip()
        name = str(rule.get("item_name") or "").strip()
        if not lid or not name:
            continue
        unit = str(rule.get("interval_unit") or "weeks").strip().lower()
        is_once = unit in ("once", "one-time", "one_time", "onetime") or bool(rule.get("one_shot"))
        step = int(interval_days_fn(rule.get("interval_value", 1), unit))
        next_d = _parse_iso(rule.get("next_run_date")) or today
        if next_d < today:
            next_d = today
        if is_once or step <= 0:
            if next_d <= sim_target:
                events.append((next_d, 0, seq, "automation", rule))
                seq += 1
        else:
            while next_d <= sim_target:
                events.append((next_d, 0, seq, "automation", rule))
                seq += 1
                next_d = next_d + timedelta(days=step)

    for trip in trips or []:
        td = _parse_iso(trip.get("date"))
        if td is None or td < today or td > sim_target:
            continue
        events.append((td, 1, seq, "trip", trip))
        seq += 1

    for meal in planned_meals or []:
        md = _parse_iso(meal.get("date"))
        if md is None or md < today or md > sim_target:
            continue
        c_ings = meal.get("consumed_ingredients") or []
        if not c_ings:
            continue
        events.append((md, 2, seq, "meal", meal))
        seq += 1

    events.sort(key=lambda ev: (ev[0], ev[1], ev[2]))

    # 3. Initial lots copied from current stock
    all_lots: list[dict] = []
    for s in stock_lots or []:
        lot = dict(s)
        lot["sim_source"] = "stock"
        lot["sim_store"] = ""
        lot["sim_trip_date"] = ""
        all_lots.append(lot)

    trips_applied: list[dict] = []
    meals_consumed: list[dict] = []
    synth_seq = 0

    # 4. Replay events chronologically
    for ev_date, _prio, _seq, kind, payload in events:
        if kind == "automation":
            lid = str(payload.get("list_id") or "").strip()
            name = str(payload.get("item_name") or "").strip()
            key = name.lower()
            store_bag = virtual_lists.setdefault(lid, {})
            if key not in store_bag:
                try:
                    qty = float(payload.get("quantity") or 1.0)
                    if qty <= 0:
                        qty = 1.0
                except (TypeError, ValueError):
                    qty = 1.0
                store_bag[key] = {
                    "name": name,
                    "product_id": None,
                    "quantity": qty,
                    "from_automation": True,
                    "automation_id": payload.get("id"),
                    "due_date": ev_date.isoformat(),
                }
        elif kind == "trip":
            lid = str(payload.get("list_id") or "").strip()
            store_name = store_names.get(lid) or str(payload.get("store_name") or f"Store #{lid}")
            store_bag = virtual_lists.get(lid) or {}
            bought = list(store_bag.values())
            virtual_lists[lid] = {}

            auto_count = 0
            for entry in bought:
                synth_seq += 1
                if entry.get("from_automation"):
                    auto_count += 1
                meta = item_resolver(entry["name"], entry.get("product_id"), ev_date)
                bucket = meta.get("storage_bucket") or "other"
                if valid_buckets is not None and bucket not in valid_buckets:
                    bucket = "other"
                all_lots.append({
                    "product_id": meta.get("product_id"),
                    "sim_row_id": f"sim-{synth_seq}",
                    "name": meta.get("name") or entry["name"],
                    "amount": float(entry["quantity"]),
                    "product_amount": float(entry["quantity"]),
                    "amount_opened": 0.0,
                    "unit": meta.get("unit") or "",
                    "unit_plural": meta.get("unit_plural") or meta.get("unit") or "",
                    "best_before_date": meta.get("best_before_date"),
                    "shelf_life_days": meta.get("shelf_life_days"),
                    "location_id": meta.get("location_id"),
                    "location_name": meta.get("location_name") or "",
                    "storage_bucket": bucket,
                    "product_group_id": meta.get("product_group_id"),
                    "product_group_name": meta.get("product_group_name") or "",
                    "added_date": ev_date.isoformat(),
                    "sim_source": "automation" if entry.get("from_automation") else "shopping_trip",
                    "sim_store": store_name,
                    "sim_trip_date": ev_date.isoformat(),
                    "sim_due_date": entry.get("due_date") or "",
                })

            trips_applied.append({
                "id": payload.get("id"),
                "date": ev_date.isoformat(),
                "list_id": lid,
                "store_name": store_name,
                "items_added": len(bought),
                "automation_items": auto_count,
            })
        elif kind == "meal":
            from . import recipe_match

            ev_iso = ev_date.isoformat()
            used_names: list[str] = []
            for ing_text in payload.get("consumed_ingredients") or []:
                ing_keys = recipe_match._ingredient_keys(ing_text)
                if not ing_keys:
                    continue
                candidates = []
                for idx_lot, lot in enumerate(all_lots):
                    try:
                        amt = float(lot.get("amount") or 0.0)
                    except (TypeError, ValueError):
                        amt = 0.0
                    if amt <= 1e-9:
                        continue
                    bbd = lot.get("best_before_date")
                    if bbd and bbd != NEVER_EXPIRES and str(bbd) < ev_iso:
                        continue
                    lkey = recipe_match._food_key(str(lot.get("name") or ""))
                    if not lkey or not recipe_match._owns(ing_keys, lkey):
                        continue
                    sort_bbd = "9999-99-99" if (not bbd or bbd == NEVER_EXPIRES) else str(bbd)
                    candidates.append((sort_bbd, idx_lot, lot))
                if not candidates:
                    continue
                candidates.sort(key=lambda x: (x[0], x[1]))
                need = 1.0
                touched_pids: set[int] = set()
                first_name = str(candidates[0][2].get("name") or ing_text)
                for _sbbd, _idx, lot in candidates:
                    if need <= 1e-9:
                        break
                    amt = float(lot.get("amount") or 0.0)
                    take = min(need, amt)
                    lot["amount"] = round(amt - take, 4)
                    need -= take
                    pid = lot.get("product_id")
                    if pid is not None:
                        try:
                            touched_pids.add(int(pid))
                        except (TypeError, ValueError):
                            pass
                    else:
                        lot["product_amount"] = lot["amount"]
                # Keep product_amount synchronized across remaining lots of touched products
                for pid in touched_pids:
                    total_amt = round(
                        sum(
                            float(l.get("amount") or 0.0)
                            for l in all_lots
                            if l.get("product_id") is not None
                            and int(l["product_id"]) == pid
                            and float(l.get("amount") or 0.0) > 1e-9
                        ),
                        4,
                    )
                    for l in all_lots:
                        if l.get("product_id") is not None and int(l["product_id"]) == pid:
                            l["product_amount"] = total_amt
                used_names.append(first_name)

            if used_names:
                meals_consumed.append({
                    "id": payload.get("id"),
                    "date": ev_iso,
                    "title": payload.get("title") or "",
                    "items_consumed": used_names,
                })

    # 5. Evaluate every remaining lot against sim_target (split active vs expired-before-target)
    active_items: list[dict] = []
    expired_items: list[dict] = []

    for lot in all_lots:
        try:
            if float(lot.get("amount") or 0.0) <= 1e-9:
                continue
        except (TypeError, ValueError):
            pass
        bbd = lot.get("best_before_date")
        if bbd == NEVER_EXPIRES or not bbd:
            lot["days_remaining"] = None
            lot["urgency"] = "unknown"
            active_items.append(lot)
            continue

        bbd_d = _parse_iso(bbd)
        if bbd_d is None:
            lot["days_remaining"] = None
            lot["urgency"] = "unknown"
            active_items.append(lot)
            continue

        days_rem = (bbd_d - sim_target).days
        lot["days_remaining"] = days_rem
        lot["urgency"] = compute_urgency(days_rem, bbd)
        if days_rem < 0:
            expired_items.append(lot)
        else:
            active_items.append(lot)

    # Sort expired items most-recently-expired first
    expired_items.sort(key=lambda x: (-(x.get("days_remaining") or -99999), str(x.get("name") or "").lower()))

    unbought_list_count = sum(len(bag) for bag in virtual_lists.values())
    virtual_lists_wire: dict[str, list[dict]] = {}
    for lid, bag in virtual_lists.items():
        if not bag:
            continue
        sname = store_names.get(lid, f"Store #{lid}")
        virtual_lists_wire[lid] = [
            {
                "name": entry["name"],
                "product_id": entry.get("product_id"),
                "quantity": float(entry.get("quantity") or 1.0),
                "from_automation": bool(entry.get("from_automation")),
                "due_date": entry.get("due_date") or "",
                "list_id": lid,
                "store_name": sname,
            }
            for entry in bag.values()
        ]
    from_trips = sum(1 for i in active_items if i.get("sim_source") in ("shopping_trip", "automation"))
    from_automations = sum(1 for i in active_items if i.get("sim_source") == "automation")
    expiring_soon = sum(1 for i in active_items if i.get("urgency") in ("today", "3d"))

    return {
        "today": today.isoformat(),
        "target_date": sim_target.isoformat(),
        "is_projected": sim_target > today,
        "items": active_items,
        "expired_items": expired_items,
        "trips_applied": trips_applied,
        "meals_consumed": meals_consumed,
        "virtual_lists": virtual_lists_wire,
        "summary": {
            "total": len(active_items),
            "from_stock": len(active_items) - from_trips,
            "from_trips": from_trips,
            "from_automations": from_automations,
            "expired_by_date": len(expired_items),
            "expiring_soon": expiring_soon,
            "unbought_list_count": unbought_list_count,
            "meals_consumed": len(meals_consumed),
        },
    }


async def simulate_inventory(
    db: Session,
    target_date: str | date,
    *,
    today: date | None = None,
) -> dict:
    """Run the chronological inventory simulation against live Grocy + SQLite."""
    from ..models.db_models import ExpiryDefault
    from ..models.food import FoodCategory, FoodItem, StorageType
    from ..storage_categories import category_keys, classify_location
    from . import meal_plan, recipe_store, shopping_automations, shopping_source, shopping_trips
    from .defaults import apply_defaults, pattern_matches
    from .grocy import GrocyClient

    today_d = today or date.today()
    target_d = target_date if isinstance(target_date, date) else _parse_iso(target_date)
    if target_d is None:
        raise ValueError("Invalid date; expected YYYY-MM-DD.")
    if target_d < today_d:
        target_d = today_d

    g = GrocyClient()
    stock_lots = await g.get_full_stock(dates="split")
    products = await g.get_products()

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

    shopping_lists: list[dict] = []
    shopping_items: list[dict] = []
    if shopping_source.active_backend() == shopping_source.BACKEND_GROCY:
        try:
            shopping_lists = await g.get_shopping_lists()
            shopping_items = await g.get_all_shopping_items()
        except Exception:  # noqa: BLE001
            shopping_lists = []
            shopping_items = []

    automations = await run_in_threadpool(shopping_automations.list_rules, db)
    trips = await run_in_threadpool(
        shopping_trips.list_trips, db, today_d.isoformat(), target_d.isoformat()
    )

    def _load_planned_meals() -> list[dict]:
        today_s = today_d.isoformat()
        target_s = target_d.isoformat()
        rows = meal_plan.list_range(db, today_s, target_s)
        rec_cache: dict[str, list[str]] = {}
        out: list[dict] = []
        for m in rows:
            mdate = str(m.get("date") or "")
            slug = m.get("recipe_slug")
            if not slug or not (today_s <= mdate <= target_s):
                continue
            if slug not in rec_cache:
                det = recipe_store.detail(db, slug)
                rec_cache[slug] = extract_consumed_ingredients(det)
            c_ings = rec_cache[slug]
            if c_ings:
                out.append({
                    "id": m.get("id"),
                    "date": mdate,
                    "title": m.get("title") or "",
                    "recipe_slug": slug,
                    "consumed_ingredients": c_ings,
                })
        return out

    planned_meals = await run_in_threadpool(_load_planned_meals)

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

    def _run_sim() -> dict:
        default_patterns = [
            r.name_pattern for r in db.query(ExpiryDefault.name_pattern).all()
            if r.name_pattern
        ]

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
                    best_before_date = NEVER_EXPIRES
                elif default_days > 0:
                    shelf_life_days = default_days
                    best_before_date = (purchase_date + timedelta(days=default_days)).isoformat()

            # Fall back to Pantry Pal's shelf-life defaults when Grocy doesn't
            # specify default_best_before_days or a storage location.
            # For unrecognized custom entries (not in Grocy AND no expiry_defaults
            # rule match), place honestly in "other" with no date rather than
            # guessing Refrigerated + 7 days.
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
                        storage_bucket = _STORAGE_TO_BUCKET.get(fi.storage_type.value, "other")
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

        result = simulate_inventory_pure(
            today=today_d,
            target_date=target_d,
            stock_lots=stock_lots,
            shopping_lists=shopping_lists,
            shopping_items=shopping_items,
            automations=automations,
            trips=trips,
            item_resolver=_resolve_item,
            interval_days_fn=shopping_automations.interval_days,
            valid_buckets=valid_buckets,
            planned_meals=planned_meals,
        )
        result["_product_groups"] = g.dashboard_product_groups()
        return result

    return await run_in_threadpool(_run_sim)
