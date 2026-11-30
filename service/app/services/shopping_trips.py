"""Scheduled shopping trips on the Monthly Meal Plan calendar (Pantry Pal).

A shopping trip pins a store shopping list (Grocy ``shopping_lists`` ID) to a
calendar date. Opening a trip renders an embedded live view of that store's
current shopping list PLUS any enabled Shopping Automations that will become
due on or before the trip date (skipping items already on the list).
"""
from __future__ import annotations

from datetime import date

from fastapi.concurrency import run_in_threadpool
from sqlalchemy.orm import Session

from ..models.db_models import ShoppingTrip


def _parse_iso(s: str | None) -> date | None:
    if not s:
        return None
    try:
        return date.fromisoformat(str(s).strip())
    except ValueError:
        return None


def _format_display(name: str, quantity: float) -> str:
    if quantity and quantity != 1:
        int_qty = int(quantity) if float(quantity).is_integer() else quantity
        return f"{int_qty} x {name}"
    return name


def trip_wire(row: ShoppingTrip) -> dict:
    return {
        "id": row.id,
        "date": row.date or "",
        "list_id": str(row.list_id or ""),
        "store_name": row.store_name or "",
        "notes": row.notes or "",
    }


def list_trips(db: Session, start: str, end: str) -> list[dict]:
    rows = (
        db.query(ShoppingTrip)
        .filter(ShoppingTrip.date >= start, ShoppingTrip.date <= end)
        .order_by(ShoppingTrip.date, ShoppingTrip.id)
        .all()
    )
    return [trip_wire(r) for r in rows]


def create_trip(
    db: Session,
    *,
    trip_date: str,
    list_id: str,
    store_name: str = "",
    notes: str = "",
) -> dict:
    parsed = _parse_iso(trip_date)
    if parsed is None:
        raise ValueError("Invalid date; expected YYYY-MM-DD.")
    lid = str(list_id or "").strip()
    if not lid:
        raise ValueError("Store list is required.")
    row = ShoppingTrip(
        date=parsed.isoformat(),
        list_id=lid,
        store_name=(store_name or "").strip(),
        notes=(notes or "").strip(),
    )
    db.add(row)
    db.commit()
    db.refresh(row)
    return trip_wire(row)


def update_trip(
    db: Session,
    trip_id: int,
    *,
    trip_date: str | None = None,
    list_id: str | None = None,
    store_name: str | None = None,
    notes: str | None = None,
) -> dict | None:
    row = db.query(ShoppingTrip).filter(ShoppingTrip.id == int(trip_id)).one_or_none()
    if row is None:
        return None
    if trip_date is not None:
        parsed = _parse_iso(trip_date)
        if parsed is None:
            raise ValueError("Invalid date; expected YYYY-MM-DD.")
        row.date = parsed.isoformat()
    if list_id is not None:
        lid = str(list_id).strip()
        if not lid:
            raise ValueError("Store list is required.")
        row.list_id = lid
    if store_name is not None:
        row.store_name = store_name.strip()
    if notes is not None:
        row.notes = notes.strip()
    db.commit()
    db.refresh(row)
    return trip_wire(row)


def delete_trip(db: Session, trip_id: int) -> bool:
    row = db.query(ShoppingTrip).filter(ShoppingTrip.id == int(trip_id)).one_or_none()
    if row is None:
        return False
    db.delete(row)
    db.commit()
    return True


def projected_automations_for_date(
    rules: list[dict],
    list_id: str,
    trip_date: str,
    existing_names: set[str],
    known_names: set[str] | None = None,
) -> list[dict]:
    """Return enabled automation items for ``list_id`` due on or before ``trip_date``
    that are not already present on the store's current shopping list. Pure."""
    lid = str(list_id or "").strip()
    if not lid or _parse_iso(trip_date) is None:
        return []

    seen: set[str] = {s.strip().lower() for s in (existing_names or set()) if str(s).strip()}
    out: list[dict] = []
    for r in rules or []:
        if not r.get("enabled"):
            continue
        if str(r.get("list_id") or "") != lid:
            continue
        next_dt = str(r.get("next_run_date") or "").strip()
        if next_dt and next_dt > trip_date:
            continue
        name = str(r.get("item_name") or "").strip()
        if not name:
            continue
        key = name.lower()
        if key in seen:
            continue
        seen.add(key)
        try:
            qty = float(r.get("quantity") or 1.0)
            if qty <= 0:
                qty = 1.0
        except (TypeError, ValueError):
            qty = 1.0
        out.append({
            "automation_id": r.get("id"),
            "note": name,
            "display": _format_display(name, qty),
            "quantity": qty,
            "checked": False,
            "in_db": bool(known_names and key in known_names),
            "automated": True,
            "projected": True,
            "due_date": next_dt or trip_date,
            "interval_value": int(r.get("interval_value") or 1),
            "interval_unit": r.get("interval_unit") or "weeks",
            "list_id": lid,
        })
    out.sort(key=lambda x: (x["due_date"], x["note"].lower()))
    return out


async def get_trips_for_range(db: Session, start: str, end: str) -> dict:
    """Return shopping trips in [start, end] enriched with store names & item counts."""
    from . import shopping_automations, shopping_source
    from .grocy import GrocyClient

    raw_trips = await run_in_threadpool(list_trips, db, start, end)
    rules = await run_in_threadpool(shopping_automations.list_rules, db)

    stores: list[dict] = []
    store_names: dict[str, str] = {}
    items_by_list: dict[str, list[dict]] = {}
    grocy_error: str | None = None

    if shopping_source.active_backend() == shopping_source.BACKEND_GROCY:
        try:
            g = GrocyClient()
            await g.ensure_shopping_list()
            raw_lists = await g.get_shopping_lists()
            stores = shopping_source.order_lists([
                {"id": str(l["id"]), "name": l.get("name") or "Shopping list"}
                for l in raw_lists or []
            ])
            store_names = {s["id"]: s["name"] for s in stores}
            all_rows = await g.get_all_shopping_items()
            for row in all_rows or []:
                lid = str(row.get("shopping_list_id") or "")
                items_by_list.setdefault(lid, []).append(row)
        except Exception as e:  # noqa: BLE001
            grocy_error = getattr(e, "detail", None) or str(e)

    today_iso = date.today().isoformat()
    enriched: list[dict] = []
    for t in raw_trips:
        lid = t["list_id"]
        is_past = bool(t["date"] and t["date"] < today_iso)
        if is_past:
            enriched.append({
                **t,
                "store_name": store_names.get(lid) or t["store_name"] or f"Store #{lid}",
                "is_past": True,
                "current_count": 0,
                "projected_count": 0,
                "total_count": 0,
            })
            continue
        rows = items_by_list.get(lid, [])
        existing_names: set[str] = set()
        unchecked = 0
        for r in rows:
            if not int(r.get("done") or 0):
                unchecked += 1
            for k in (r.get("note"), r.get("product_name")):
                if k:
                    existing_names.add(str(k).strip().lower())
        projected = projected_automations_for_date(rules, lid, t["date"], existing_names)
        enriched.append({
            **t,
            "store_name": store_names.get(lid) or t["store_name"] or f"Store #{lid}",
            "is_past": False,
            "current_count": unchecked,
            "projected_count": len(projected),
            "total_count": unchecked + len(projected),
        })

    return {
        "trips": enriched,
        "stores": stores,
        "default_list_id": shopping_source.resolve_default_list_id(stores),
        "error": grocy_error,
    }


async def get_trip_preview(db: Session, list_id: str, trip_date: str) -> dict:
    """Return the embedded view for (list_id, trip_date).

    - Today or future dates: live store shopping list + projected automations due <= trip_date.
    - Past dates (< today): omits the current shopping list and instead returns items
      logged as purchased into inventory on ``trip_date`` from Grocy's stock log.
    """
    from . import shopping_automations, shopping_source
    from .grocy import GrocyClient

    lid = str(list_id or "").strip()
    parsed = _parse_iso(trip_date)
    if not lid:
        raise ValueError("Store list is required.")
    if parsed is None:
        raise ValueError("Invalid date; expected YYYY-MM-DD.")
    iso_date = parsed.isoformat()
    is_past = parsed < date.today()

    g = GrocyClient()
    raw_lists = await g.get_shopping_lists()
    store_name = next(
        (str(l.get("name") or "Shopping list") for l in raw_lists or [] if str(l.get("id")) == lid),
        f"Store #{lid}",
    )

    if is_past:
        added_totals: dict[str, tuple[str, float]] = {}
        try:
            log_rows = await g.get_stock_log(limit=500)
        except Exception:  # noqa: BLE001
            log_rows = []
        for row in log_rows or []:
            if (row.get("transaction_type") or "").lower() != "purchase":
                continue
            ts = str(row.get("timestamp") or "")[:10]
            if ts != iso_date:
                continue
            amt = float(row.get("amount") or 0)
            if amt <= 0:
                continue
            pname = str(row.get("product_name") or "").strip()
            if not pname:
                continue
            key = pname.lower()
            if key in added_totals:
                prev_name, prev_amt = added_totals[key]
                added_totals[key] = (prev_name, prev_amt + amt)
            else:
                added_totals[key] = (pname, amt)
        added_list = [
            {
                "name": nm,
                "amount": round(amt, 2),
                "display": _format_display(nm, round(amt, 2)),
            }
            for nm, amt in sorted(added_totals.values(), key=lambda x: x[0].lower())
        ]
        return {
            "list_id": lid,
            "store_name": store_name,
            "date": iso_date,
            "is_past": True,
            "items": [],
            "projected": [],
            "added_to_inventory": added_list,
        }

    rules = await run_in_threadpool(shopping_automations.list_rules, db)
    rows = await g.get_shopping_items(int(lid))

    known_names: set[str] = set()
    try:
        products = await g.get_products()
        known_names = {str(p.get("name") or "").strip().lower() for p in products or [] if p.get("name")}
    except Exception:  # noqa: BLE001
        known_names = set()

    active_ids = {str(r.get("id")) for r in rows or [] if r.get("id") is not None}
    automated_ids = await run_in_threadpool(
        shopping_automations.get_automated_item_ids, db, None
    )
    automated_ids = automated_ids & active_ids

    wire_items = shopping_source.sort_items_wire(
        [
            shopping_source.grocy_item_wire(
                r, known_names=known_names, automated_ids=automated_ids
            )
            for r in rows or []
        ],
        item_order=shopping_source._saved_item_order(lid),
    )

    existing_names: set[str] = set()
    for r in rows or []:
        for k in (r.get("note"), r.get("product_name")):
            if k:
                existing_names.add(str(k).strip().lower())

    projected = projected_automations_for_date(
        rules, lid, iso_date, existing_names, known_names=known_names
    )

    return {
        "list_id": lid,
        "store_name": store_name,
        "date": iso_date,
        "is_past": False,
        "items": wire_items,
        "projected": projected,
        "added_to_inventory": [],
    }
