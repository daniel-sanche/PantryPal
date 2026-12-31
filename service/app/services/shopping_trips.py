"""Scheduled shopping trips on the Monthly Meal Plan calendar (Pantry Pal).

A shopping trip pins a store shopping list (Grocy ``shopping_lists`` ID) to a
calendar date, and can optionally repeat every N weeks (anchored to a weekday,
e.g. "Every Saturday" or "Every 2 weeks on Saturday") or every N days.

Individual occurrences of a repeating series can be dragged to a different date,
switched to a different store, or skipped without modifying the underlying
series — stored as lightweight override rows referencing ``series_id`` and
``occurrence_date``.
"""
from __future__ import annotations

from datetime import date, timedelta

from fastapi.concurrency import run_in_threadpool
from sqlalchemy.orm import Session

from ..models.db_models import ShoppingTrip

_WEEKDAY_NAMES = (
    "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday",
)


def _parse_iso(s: str | None) -> date | None:
    if not s:
        return None
    try:
        return date.fromisoformat(str(s).strip()[:10])
    except ValueError:
        return None


def _format_display(name: str, quantity: float) -> str:
    if quantity and quantity != 1:
        int_qty = int(quantity) if float(quantity).is_integer() else quantity
        return f"{int_qty} x {name}"
    return name


def normalize_repeat(interval, unit: str | None) -> tuple[int, str]:
    """Normalize (repeat_interval, repeat_unit). ``0`` means does not repeat."""
    try:
        n = int(interval or 0)
    except (TypeError, ValueError):
        n = 0
    u = str(unit or "weeks").strip().lower()
    if n <= 0:
        return 0, "weeks"
    if u in ("day", "days", "d"):
        return max(1, min(365, n)), "days"
    return max(1, min(52, n)), "weeks"


def repeat_step_days(interval: int, unit: str) -> int:
    n, u = normalize_repeat(interval, unit)
    if n <= 0:
        return 0
    return n * 7 if u == "weeks" else n


def format_repeat_label(anchor_date: str | date | None, interval: int, unit: str) -> str:
    """Human-friendly weekday-aware recurrence label, e.g. 'Every Saturday' or
    'Every 2 weeks on Saturday'. Pure."""
    n, u = normalize_repeat(interval, unit)
    if n <= 0:
        return "Does not repeat"
    if u == "days":
        return "Every day" if n == 1 else f"Every {n} days"
    d = anchor_date if isinstance(anchor_date, date) else _parse_iso(anchor_date)
    if d is None:
        return "Every week" if n == 1 else f"Every {n} weeks"
    wd = _WEEKDAY_NAMES[d.weekday()]
    return f"Every {wd}" if n == 1 else f"Every {n} weeks on {wd}"


def trip_wire(
    row: ShoppingTrip,
    *,
    master: ShoppingTrip | None = None,
    occurrence_date: str | None = None,
) -> dict:
    """Serialize a standalone trip, a virtual recurring occurrence, or an override."""
    if master is not None:
        # Override row belonging to ``master``
        rep_n, rep_u = normalize_repeat(master.repeat_interval, master.repeat_unit)
        occ = occurrence_date or row.occurrence_date or row.date
        is_override = (row.date != occ) or (str(row.list_id) != str(master.list_id))
        return {
            "id": row.id,
            "instance_key": f"r:{master.id}:{occ}",
            "date": row.date or "",
            "list_id": str(row.list_id or ""),
            "store_name": row.store_name or master.store_name or "",
            "notes": row.notes or "",
            "repeat_interval": rep_n,
            "repeat_unit": rep_u,
            "series_id": master.id,
            "series_anchor_date": master.date or "",
            "occurrence_date": occ,
            "is_recurring": True,
            "is_override": is_override,
            "repeat_label": format_repeat_label(master.date, rep_n, rep_u),
        }

    rep_n, rep_u = normalize_repeat(row.repeat_interval, row.repeat_unit)
    is_rec = rep_n > 0
    occ = occurrence_date if is_rec else None
    eff_date = occ or row.date or ""
    return {
        "id": row.id,
        "instance_key": f"r:{row.id}:{eff_date}" if is_rec else f"s:{row.id}",
        "date": eff_date,
        "list_id": str(row.list_id or ""),
        "store_name": row.store_name or "",
        "notes": row.notes or "",
        "repeat_interval": rep_n,
        "repeat_unit": rep_u,
        "series_id": row.id if is_rec else None,
        "series_anchor_date": row.date if is_rec else None,
        "occurrence_date": eff_date if is_rec else None,
        "is_recurring": is_rec,
        "is_override": False,
        "repeat_label": format_repeat_label(row.date, rep_n, rep_u),
    }


def list_trips(db: Session, start: str, end: str) -> list[dict]:
    """Return all shopping trips (standalone + expanded recurring occurrences +
    single-occurrence overrides, minus cancelled occurrences) falling in [start, end]."""
    start_d = _parse_iso(start)
    end_d = _parse_iso(end)
    if start_d is None or end_d is None or end_d < start_d:
        return []

    masters = (
        db.query(ShoppingTrip)
        .filter(ShoppingTrip.series_id.is_(None), ShoppingTrip.date <= end_d.isoformat())
        .order_by(ShoppingTrip.date, ShoppingTrip.id)
        .all()
    )
    if not masters:
        return []

    rec_ids = [m.id for m in masters if normalize_repeat(m.repeat_interval, m.repeat_unit)[0] > 0]
    exceptions_by_key: dict[tuple[int, str], ShoppingTrip] = {}
    if rec_ids:
        ex_rows = (
            db.query(ShoppingTrip)
            .filter(ShoppingTrip.series_id.in_(rec_ids))
            .all()
        )
        for ex in ex_rows:
            if ex.series_id is not None and ex.occurrence_date:
                exceptions_by_key[(int(ex.series_id), str(ex.occurrence_date))] = ex

    out: list[dict] = []
    # Buffer allows an occurrence originally up to 45 days outside [start, end]
    # that was dragged into [start, end] to be picked up cleanly.
    buf = timedelta(days=45)
    window_start = start_d - buf
    window_end = end_d + buf

    for m in masters:
        m_date = _parse_iso(m.date)
        if m_date is None:
            continue
        rep_n, rep_u = normalize_repeat(m.repeat_interval, m.repeat_unit)
        if rep_n <= 0:
            if start_d <= m_date <= end_d:
                out.append(trip_wire(m))
            continue

        step = repeat_step_days(rep_n, rep_u)
        until_d = _parse_iso(getattr(m, "repeat_until", None))
        eff_window_end = min(window_end, until_d) if until_d is not None else window_end
        if m_date < window_start:
            skip_steps = ((window_start - m_date).days + step - 1) // step
            cur = m_date + timedelta(days=skip_steps * step)
        else:
            cur = m_date

        seen_occs: set[str] = set()
        while cur <= eff_window_end:
            occ_iso = cur.isoformat()
            seen_occs.add(occ_iso)
            ex = exceptions_by_key.get((m.id, occ_iso))
            if ex is not None:
                if not int(ex.cancelled or 0):
                    ex_d = _parse_iso(ex.date)
                    if ex_d is not None and start_d <= ex_d <= end_d:
                        out.append(trip_wire(ex, master=m, occurrence_date=occ_iso))
            elif start_d <= cur <= end_d:
                out.append(trip_wire(m, occurrence_date=occ_iso))
            cur = cur + timedelta(days=step)

        # Also catch any override dragged >45 days away that landed in [start_d, end_d]
        for (sid, occ_iso), ex in exceptions_by_key.items():
            if sid != m.id or occ_iso in seen_occs or int(ex.cancelled or 0):
                continue
            occ_d = _parse_iso(occ_iso)
            if until_d is not None and occ_d is not None and occ_d > until_d:
                continue
            ex_d = _parse_iso(ex.date)
            if ex_d is not None and start_d <= ex_d <= end_d:
                out.append(trip_wire(ex, master=m, occurrence_date=occ_iso))

    out.sort(key=lambda t: (t["date"], t.get("series_id") or t["id"], t.get("occurrence_date") or ""))
    return out


def create_trip(
    db: Session,
    *,
    trip_date: str,
    list_id: str,
    store_name: str = "",
    notes: str = "",
    repeat_interval: int = 0,
    repeat_unit: str = "weeks",
) -> dict:
    parsed = _parse_iso(trip_date)
    if parsed is None:
        raise ValueError("Invalid date; expected YYYY-MM-DD.")
    lid = str(list_id or "").strip()
    if not lid:
        raise ValueError("Store list is required.")
    rep_n, rep_u = normalize_repeat(repeat_interval, repeat_unit)
    row = ShoppingTrip(
        date=parsed.isoformat(),
        list_id=lid,
        store_name=(store_name or "").strip(),
        notes=(notes or "").strip(),
        repeat_interval=rep_n,
        repeat_unit=rep_u,
        series_id=None,
        occurrence_date=None,
        cancelled=0,
    )
    db.add(row)
    db.commit()
    db.refresh(row)
    return trip_wire(row)


def _find_master(db: Session, trip_id: int) -> ShoppingTrip | None:
    row = db.query(ShoppingTrip).filter(ShoppingTrip.id == int(trip_id)).one_or_none()
    if row is None:
        return None
    if row.series_id is not None:
        return db.query(ShoppingTrip).filter(ShoppingTrip.id == int(row.series_id)).one_or_none()
    return row


def update_trip(
    db: Session,
    trip_id: int,
    *,
    trip_date: str | None = None,
    list_id: str | None = None,
    store_name: str | None = None,
    notes: str | None = None,
    repeat_interval: int | None = None,
    repeat_unit: str | None = None,
    occurrence_date: str | None = None,
    scope: str = "single",
    reset_override: bool = False,
) -> dict | None:
    """Update a standalone trip, a single occurrence of a repeating series, or the entire series."""
    row = db.query(ShoppingTrip).filter(ShoppingTrip.id == int(trip_id)).one_or_none()
    if row is None:
        return None

    master = _find_master(db, trip_id)
    if master is None:
        return None

    master_rep_n, master_rep_u = normalize_repeat(master.repeat_interval, master.repeat_unit)
    is_series = master_rep_n > 0

    # Resetting a moved/overridden occurrence back to its original series schedule
    if reset_override and is_series:
        occ = occurrence_date or row.occurrence_date
        if occ:
            ex = (
                db.query(ShoppingTrip)
                .filter(ShoppingTrip.series_id == master.id, ShoppingTrip.occurrence_date == occ)
                .one_or_none()
            )
            if ex is not None:
                db.delete(ex)
                db.commit()
            return trip_wire(master, occurrence_date=occ)

    # Single-occurrence override on a repeating series (keeps the rest of the series untouched)
    if is_series and scope == "single" and (occurrence_date or row.series_id is not None):
        occ = str(occurrence_date or row.occurrence_date or "").strip()
        if _parse_iso(occ) is None:
            raise ValueError("Invalid occurrence_date; expected YYYY-MM-DD.")
        ex = (
            db.query(ShoppingTrip)
            .filter(ShoppingTrip.series_id == master.id, ShoppingTrip.occurrence_date == occ)
            .one_or_none()
        )
        new_date = ex.date if ex is not None else occ
        if trip_date is not None:
            parsed = _parse_iso(trip_date)
            if parsed is None:
                raise ValueError("Invalid date; expected YYYY-MM-DD.")
            new_date = parsed.isoformat()
        new_lid = (str(list_id).strip() if list_id is not None else (ex.list_id if ex is not None else master.list_id))
        if not new_lid:
            raise ValueError("Store list is required.")
        new_store = (
            store_name.strip()
            if store_name is not None
            else (ex.store_name if ex is not None else master.store_name)
        )
        new_notes = notes.strip() if notes is not None else (ex.notes if ex is not None else master.notes)

        # If the edit puts the occurrence right back on the master's date & store, remove the override row!
        if new_date == occ and str(new_lid) == str(master.list_id) and not new_notes:
            if ex is not None:
                db.delete(ex)
                db.commit()
            return trip_wire(master, occurrence_date=occ)

        if ex is None:
            ex = ShoppingTrip(
                date=new_date,
                list_id=new_lid,
                store_name=new_store or "",
                notes=new_notes or "",
                repeat_interval=0,
                repeat_unit="weeks",
                series_id=master.id,
                occurrence_date=occ,
                cancelled=0,
            )
            db.add(ex)
        else:
            ex.date = new_date
            ex.list_id = new_lid
            ex.store_name = new_store or ""
            ex.notes = new_notes or ""
            ex.cancelled = 0
        db.commit()
        db.refresh(ex)
        return trip_wire(ex, master=master, occurrence_date=occ)

    # Editing "this & following" on a later occurrence of a repeating series:
    # cap the old series before ``occurrence_date`` so past/earlier trips stay
    # completely intact, and create a new trip/series from this occurrence onward!
    if is_series and scope in ("following", "series") and occurrence_date:
        occ_d = _parse_iso(occurrence_date)
        master_d = _parse_iso(master.date)
        if occ_d is not None and master_d is not None and occ_d > master_d:
            # Preserve all occurrences strictly before occ_d
            prev_end = (occ_d - timedelta(days=1)).isoformat()
            master.repeat_until = prev_end
            (
                db.query(ShoppingTrip)
                .filter(
                    ShoppingTrip.series_id == master.id,
                    ShoppingTrip.occurrence_date >= occ_d.isoformat(),
                )
                .delete(synchronize_session=False)
            )
            new_date = occ_d.isoformat()
            if trip_date is not None:
                parsed = _parse_iso(trip_date)
                if parsed is None:
                    raise ValueError("Invalid date; expected YYYY-MM-DD.")
                new_date = parsed.isoformat()
            new_lid = str(list_id).strip() if list_id is not None else str(master.list_id)
            if not new_lid:
                raise ValueError("Store list is required.")
            new_store = store_name.strip() if store_name is not None else (master.store_name or "")
            new_notes = notes.strip() if notes is not None else (master.notes or "")
            new_n, new_u = normalize_repeat(
                repeat_interval if repeat_interval is not None else master_rep_n,
                repeat_unit if repeat_unit is not None else master_rep_u,
            )
            new_row = ShoppingTrip(
                date=new_date,
                list_id=new_lid,
                store_name=new_store,
                notes=new_notes,
                repeat_interval=new_n,
                repeat_unit=new_u,
                repeat_until=None,
                series_id=None,
                occurrence_date=None,
                cancelled=0,
            )
            db.add(new_row)
            db.commit()
            db.refresh(new_row)
            return trip_wire(new_row)

    # Otherwise: update the standalone trip OR the series master starting from its first date
    if trip_date is not None:
        parsed = _parse_iso(trip_date)
        if parsed is None:
            raise ValueError("Invalid date; expected YYYY-MM-DD.")
        master.date = parsed.isoformat()
    if list_id is not None:
        lid = str(list_id).strip()
        if not lid:
            raise ValueError("Store list is required.")
        master.list_id = lid
    if store_name is not None:
        master.store_name = store_name.strip()
    if notes is not None:
        master.notes = notes.strip()
    if repeat_interval is not None or repeat_unit is not None:
        new_n, new_u = normalize_repeat(
            repeat_interval if repeat_interval is not None else master_rep_n,
            repeat_unit if repeat_unit is not None else master_rep_u,
        )
        master.repeat_interval = new_n
        master.repeat_unit = new_u
        if new_n == 0:
            master.repeat_until = None
            db.query(ShoppingTrip).filter(ShoppingTrip.series_id == master.id).delete()
    db.commit()
    db.refresh(master)
    return trip_wire(master)


def delete_trip(
    db: Session,
    trip_id: int,
    *,
    occurrence_date: str | None = None,
    scope: str = "series",
) -> bool:
    """Delete a standalone trip, skip one occurrence (``scope='single'``),
    stop a repeating series from ``occurrence_date`` forward (``scope='following'``),
    or delete an entire series (``scope='series'``)."""
    row = db.query(ShoppingTrip).filter(ShoppingTrip.id == int(trip_id)).one_or_none()
    if row is None:
        return False

    master = _find_master(db, trip_id)
    if master is None:
        return False

    master_rep_n, _ = normalize_repeat(master.repeat_interval, master.repeat_unit)
    if master_rep_n > 0 and scope == "single":
        occ = str(occurrence_date or row.occurrence_date or "").strip()
        if _parse_iso(occ) is None:
            raise ValueError("Invalid occurrence_date; expected YYYY-MM-DD.")
        ex = (
            db.query(ShoppingTrip)
            .filter(ShoppingTrip.series_id == master.id, ShoppingTrip.occurrence_date == occ)
            .one_or_none()
        )
        if ex is None:
            db.add(ShoppingTrip(
                date=occ,
                list_id=master.list_id,
                store_name=master.store_name,
                notes="",
                repeat_interval=0,
                repeat_unit="weeks",
                series_id=master.id,
                occurrence_date=occ,
                cancelled=1,
            ))
        else:
            ex.cancelled = 1
        db.commit()
        return True

    if master_rep_n > 0 and scope == "following" and occurrence_date:
        occ_d = _parse_iso(occurrence_date)
        master_d = _parse_iso(master.date)
        if occ_d is not None and master_d is not None and occ_d > master_d:
            master.repeat_until = (occ_d - timedelta(days=1)).isoformat()
            (
                db.query(ShoppingTrip)
                .filter(
                    ShoppingTrip.series_id == master.id,
                    ShoppingTrip.occurrence_date >= occ_d.isoformat(),
                )
                .delete(synchronize_session=False)
            )
            db.commit()
            return True

    # Delete the master row AND any override rows referencing it
    db.query(ShoppingTrip).filter(ShoppingTrip.series_id == master.id).delete()
    db.delete(master)
    db.commit()
    return True


def projected_automations_for_date(
    rules: list[dict],
    list_id: str,
    trip_date: str,
    existing_names: set[str],
    known_names: set[str] | None = None,
    *,
    prev_trip_date: str | None = None,
    today_iso: str | None = None,
) -> list[dict]:
    """Return enabled automation items for ``list_id`` expected to land on ``trip_date``. Pure.

    - **Next trip to this store** (no ``prev_trip_date``): returns rules due on
      or before ``trip_date`` that are not already present on the live list.
    - **Subsequent trip** (``prev_trip_date`` falls in ``[today, trip_date)``):
      assumes the earlier trip cleared the live list and earlier firings, and
      returns only rules (one-shot or recurring cycles) that fire strictly
      after ``prev_trip_date`` and on or before ``trip_date``.
    """
    from . import shopping_automations

    lid = str(list_id or "").strip()
    trip_d = _parse_iso(trip_date)
    if not lid or trip_d is None:
        return []

    today_d = _parse_iso(today_iso) or date.today()
    prev_d = _parse_iso(prev_trip_date)
    has_earlier = prev_d is not None and today_d <= prev_d < trip_d

    seen: set[str] = (
        set()
        if has_earlier
        else {s.strip().lower() for s in (existing_names or set()) if str(s).strip()}
    )
    out: list[dict] = []
    for r in rules or []:
        if not r.get("enabled"):
            continue
        if str(r.get("list_id") or "") != lid:
            continue
        unit = str(r.get("interval_unit") or "weeks").strip().lower()
        is_once = unit in ("once", "one-time", "one_time", "onetime") or bool(r.get("one_shot"))
        raw_next = _parse_iso(r.get("next_run_date"))
        eff_next = raw_next if raw_next is not None else today_d
        if eff_next < today_d:
            eff_next = today_d

        if not has_earlier:
            if eff_next > trip_d:
                continue
            fire_d = eff_next
        else:
            if is_once:
                if not (prev_d < eff_next <= trip_d):
                    continue
                fire_d = eff_next
            else:
                step = max(1, int(shopping_automations.interval_days(r.get("interval_value", 1), unit)))
                cur = eff_next
                if cur <= prev_d:
                    jumps = ((prev_d - cur).days // step) + 1
                    cur = cur + timedelta(days=jumps * step)
                if cur > trip_d:
                    continue
                fire_d = cur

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
            "due_date": fire_d.isoformat(),
            "interval_value": int(r.get("interval_value") or 1),
            "interval_unit": unit or "weeks",
            "one_shot": is_once,
            "list_id": lid,
            "meals": list(r.get("meals") or []),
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
    # Include trips from today up through ``end`` so prev_trip_date is accurate
    # even when browsing a future month (start > today).
    all_upcoming_trips = (
        await run_in_threadpool(list_trips, db, today_iso, end)
        if end >= today_iso
        else []
    )
    upcoming_dates_by_list: dict[str, list[str]] = {}
    for ut in all_upcoming_trips:
        ulid = str(ut.get("list_id") or "")
        ud = str(ut.get("date") or "")
        if ulid and ud:
            upcoming_dates_by_list.setdefault(ulid, []).append(ud)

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
                "items": [],
                "projected": [],
            })
            continue
        earlier = [d for d in upcoming_dates_by_list.get(lid, []) if today_iso <= d < t["date"]]
        prev_td = max(earlier) if earlier else None
        has_earlier = prev_td is not None
        wire_items: list[dict] = []
        if has_earlier:
            existing_names = set()
            unchecked = 0
        else:
            rows = items_by_list.get(lid, [])
            existing_names = set()
            unchecked = 0
            for r in rows:
                if not int(r.get("done") or 0):
                    unchecked += 1
                for k in (r.get("note"), r.get("product_name")):
                    if k:
                        existing_names.add(str(k).strip().lower())
            wire_items = shopping_source.sort_items_wire(
                [shopping_source.grocy_item_wire(r) for r in rows],
                item_order=shopping_source._saved_item_order(lid),
            )
        projected = projected_automations_for_date(
            rules, lid, t["date"], existing_names,
            prev_trip_date=prev_td, today_iso=today_iso,
        )
        enriched.append({
            **t,
            "store_name": store_names.get(lid) or t["store_name"] or f"Store #{lid}",
            "is_past": False,
            "has_earlier_trip": has_earlier,
            "prev_trip_date": prev_td or "",
            "current_count": unchecked,
            "projected_count": len(projected),
            "total_count": unchecked + len(projected),
            "items": wire_items,
            "projected": projected,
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

    known_names: set[str] = set()
    try:
        products = await g.get_products()
        known_names = {str(p.get("name") or "").strip().lower() for p in products or [] if p.get("name")}
    except Exception:  # noqa: BLE001
        known_names = set()

    today_iso = date.today().isoformat()
    earlier_trips = await run_in_threadpool(list_trips, db, today_iso, iso_date)
    earlier_same_store = [
        str(t.get("date") or "")
        for t in earlier_trips
        if str(t.get("list_id") or "") == lid and today_iso <= str(t.get("date") or "") < iso_date
    ]
    prev_td = max(earlier_same_store) if earlier_same_store else None
    has_earlier = prev_td is not None

    wire_items: list[dict] = []
    existing_names: set[str] = set()
    if not has_earlier:
        from . import shopping_item_meals

        rows = await g.get_shopping_items(int(lid))
        active_ids = {str(r.get("id")) for r in rows or [] if r.get("id") is not None}
        automated_ids = await run_in_threadpool(
            shopping_automations.get_automated_item_ids, db, None
        )
        automated_ids = automated_ids & active_ids
        try:
            meals_by_id = await run_in_threadpool(
                shopping_item_meals.build_meals_map, db, rows or [], active_ids=None
            )
        except Exception:  # noqa: BLE001
            meals_by_id = {}

        wire_items = shopping_source.sort_items_wire(
            [
                shopping_source.grocy_item_wire(
                    r,
                    known_names=known_names,
                    automated_ids=automated_ids,
                    meals_by_id=meals_by_id,
                )
                for r in rows or []
            ],
            item_order=shopping_source._saved_item_order(lid),
        )

        for r in rows or []:
            for k in (r.get("note"), r.get("product_name")):
                if k:
                    existing_names.add(str(k).strip().lower())

    projected = projected_automations_for_date(
        rules, lid, iso_date, existing_names, known_names=known_names,
        prev_trip_date=prev_td, today_iso=today_iso,
    )

    return {
        "list_id": lid,
        "store_name": store_name,
        "date": iso_date,
        "is_past": False,
        "has_earlier_trip": has_earlier,
        "prev_trip_date": prev_td or "",
        "items": wire_items,
        "projected": projected,
        "added_to_inventory": [],
    }
