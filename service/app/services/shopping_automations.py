"""Recurring shopping list automations (Pantry Pal).

Each rule watches a store shopping list and adds an item automatically every N
days or weeks. If the item is already on that store's list (checked or
unchecked, matching by note or linked product name case-insensitively), the
runner leaves the list untouched and simply schedules the next cycle.

Items inserted by a rule have their Grocy shopping_list row ID recorded in
``automated_shopping_entries`` so the Shopping List UI can show a subtle
automated-entry icon without polluting the item's text.
"""
from __future__ import annotations

from datetime import date, timedelta

from fastapi.concurrency import run_in_threadpool
from sqlalchemy.orm import Session

from ..models.db_models import AutomatedShoppingEntry, ShoppingAutomation

VALID_UNITS = ("days", "weeks", "once")


def is_one_shot(unit: str | None) -> bool:
    return str(unit or "").strip().lower() in ("once", "one-time", "one_time", "onetime")


def normalize_interval(value, unit: str) -> tuple[int, str]:
    try:
        n = int(value)
    except (TypeError, ValueError):
        n = 1
    u = str(unit or "weeks").strip().lower()
    if is_one_shot(u):
        return 1, "once"
    if u in ("day", "days", "d"):
        u = "days"
        n = max(1, min(365, n))
    else:
        u = "weeks"
        n = max(1, min(52, n))
    return n, u


def interval_days(value: int, unit: str) -> int:
    n, u = normalize_interval(value, unit)
    if u == "once":
        return 0
    return n * 7 if u == "weeks" else n


def advance_next_date(from_date: date, value: int, unit: str) -> str:
    days = interval_days(value, unit)
    if days <= 0:
        return from_date.isoformat()
    return (from_date + timedelta(days=days)).isoformat()


def _parse_iso(s: str | None) -> date | None:
    if not s:
        return None
    try:
        return date.fromisoformat(str(s).strip())
    except ValueError:
        return None


def rule_wire(row: ShoppingAutomation) -> dict:
    from . import shopping_item_meals

    unit = row.interval_unit or "weeks"
    return {
        "id": row.id,
        "item_name": row.item_name or "",
        "list_id": str(row.list_id or ""),
        "quantity": float(row.quantity or 1.0),
        "interval_value": int(row.interval_value or 1),
        "interval_unit": unit,
        "one_shot": is_one_shot(unit),
        "enabled": bool(row.enabled),
        "last_added_at": row.last_added_at or "",
        "next_run_date": row.next_run_date or "",
        "meals": shopping_item_meals.decode_meals_json(getattr(row, "meals_json", None)),
    }


def list_rules(db: Session) -> list[dict]:
    rows = (
        db.query(ShoppingAutomation)
        .order_by(ShoppingAutomation.list_id, ShoppingAutomation.item_name, ShoppingAutomation.id)
        .all()
    )
    return [rule_wire(r) for r in rows]


def create_rule(
    db: Session,
    *,
    item_name: str,
    list_id: str,
    quantity: float = 1.0,
    interval_value: int = 1,
    interval_unit: str = "weeks",
    next_run_date: str | None = None,
    enabled: bool = True,
    meals: list[dict] | None = None,
) -> dict:
    from . import shopping_item_meals

    name = (item_name or "").strip()
    lid = str(list_id or "").strip()
    if not name:
        raise ValueError("Item name is required.")
    if not lid:
        raise ValueError("Store list is required.")
    n, u = normalize_interval(interval_value, interval_unit)
    try:
        qty = float(quantity or 1.0)
        if qty <= 0:
            qty = 1.0
    except (TypeError, ValueError):
        qty = 1.0

    parsed_next = _parse_iso(next_run_date)
    if next_run_date and parsed_next is None:
        raise ValueError("Next date must be YYYY-MM-DD.")
    resolved_next = parsed_next.isoformat() if parsed_next else date.today().isoformat()

    row = ShoppingAutomation(
        item_name=name,
        list_id=lid,
        quantity=qty,
        interval_value=n,
        interval_unit=u,
        enabled=1 if enabled else 0,
        next_run_date=resolved_next,
        meals_json=shopping_item_meals.encode_meals_json(meals),
    )
    db.add(row)
    db.commit()
    db.refresh(row)
    return rule_wire(row)


def update_rule(
    db: Session,
    rule_id: int,
    *,
    item_name: str | None = None,
    list_id: str | None = None,
    quantity: float | None = None,
    interval_value: int | None = None,
    interval_unit: str | None = None,
    next_run_date: str | None = None,
    enabled: bool | None = None,
) -> dict | None:
    row = db.query(ShoppingAutomation).filter(ShoppingAutomation.id == int(rule_id)).one_or_none()
    if row is None:
        return None
    if item_name is not None:
        clean = item_name.strip()
        if not clean:
            raise ValueError("Item name cannot be empty.")
        row.item_name = clean
    if list_id is not None:
        lid = str(list_id).strip()
        if not lid:
            raise ValueError("Store list is required.")
        row.list_id = lid
    if quantity is not None:
        try:
            qty = float(quantity)
            if qty <= 0:
                raise ValueError("Quantity must be positive.")
        except (TypeError, ValueError):
            raise ValueError("Quantity must be positive.")
        row.quantity = qty
    if interval_value is not None or interval_unit is not None:
        n, u = normalize_interval(
            interval_value if interval_value is not None else row.interval_value,
            interval_unit if interval_unit is not None else row.interval_unit,
        )
        row.interval_value = n
        row.interval_unit = u
    if next_run_date is not None:
        if not str(next_run_date).strip():
            row.next_run_date = date.today().isoformat()
        else:
            parsed = _parse_iso(next_run_date)
            if parsed is None:
                raise ValueError("Next date must be YYYY-MM-DD.")
            row.next_run_date = parsed.isoformat()
    if enabled is not None:
        row.enabled = 1 if enabled else 0
    db.commit()
    db.refresh(row)
    return rule_wire(row)


def delete_rule(db: Session, rule_id: int) -> bool:
    row = db.query(ShoppingAutomation).filter(ShoppingAutomation.id == int(rule_id)).one_or_none()
    if row is None:
        return False
    db.delete(row)
    db.commit()
    return True


def has_due_rules(db: Session, today: date | None = None) -> bool:
    today_iso = (today or date.today()).isoformat()
    return (
        db.query(ShoppingAutomation.id)
        .filter(
            ShoppingAutomation.enabled == 1,
            (ShoppingAutomation.next_run_date.is_(None))
            | (ShoppingAutomation.next_run_date <= today_iso),
        )
        .first()
        is not None
    )


def get_automated_item_ids(db: Session, active_ids: set[str] | None = None) -> set[str]:
    """Return Grocy shopping item IDs created by automations, pruning stale rows."""
    rows = db.query(AutomatedShoppingEntry).all()
    out: set[str] = set()
    stale: list[AutomatedShoppingEntry] = []
    for r in rows:
        sid = str(r.shopping_item_id)
        if active_ids is not None and sid not in active_ids:
            stale.append(r)
        else:
            out.add(sid)
    if stale:
        for r in stale:
            db.delete(r)
        db.commit()
    return out


def mark_item_automated(db: Session, shopping_item_id: str, automation_id: int | None = None) -> None:
    sid = str(shopping_item_id or "").strip()
    if not sid:
        return
    exists = (
        db.query(AutomatedShoppingEntry.id)
        .filter(AutomatedShoppingEntry.shopping_item_id == sid)
        .first()
    )
    if exists:
        return
    db.add(AutomatedShoppingEntry(shopping_item_id=sid, automation_id=automation_id))
    db.commit()


async def run_due_automations(
    db: Session,
    *,
    force_ids: list[int] | None = None,
    today: date | None = None,
) -> dict:
    """Evaluate due automation rules and add missing items to their target store lists.

    - If ``force_ids`` is given, runs those exact rules regardless of schedule/enabled.
    - If an item is already on its target store list (case-insensitive match on
      either ``note`` or ``product_name``), does nothing and advances the schedule.
    - Newly added items are marked in ``automated_shopping_entries`` so the
      Shopping UI renders the automated-entry icon.
    """
    from .grocy import GrocyClient
    from . import shopping_source

    today_d = today or date.today()
    today_iso = today_d.isoformat()

    def _load_candidates() -> list[dict]:
        q = db.query(ShoppingAutomation)
        if force_ids is not None:
            q = q.filter(ShoppingAutomation.id.in_([int(i) for i in force_ids]))
        else:
            q = q.filter(
                ShoppingAutomation.enabled == 1,
                (ShoppingAutomation.next_run_date.is_(None))
                | (ShoppingAutomation.next_run_date <= today_iso),
            )
        return [rule_wire(r) for r in q.order_by(ShoppingAutomation.id).all()]

    candidates = await run_in_threadpool(_load_candidates)
    if not candidates:
        return {"ok": True, "checked": 0, "added": [], "skipped": []}

    g = GrocyClient()
    lists = await g.get_shopping_lists()
    valid_list_ids = {str(l["id"]) for l in lists or []}
    all_items = await g.get_all_shopping_items()

    existing_by_list: dict[str, set[str]] = {lid: set() for lid in valid_list_ids}
    for it in all_items or []:
        lid = str(it.get("shopping_list_id") or "")
        if lid not in existing_by_list:
            continue
        for key in (it.get("note"), it.get("product_name")):
            cleaned = str(key or "").strip().lower()
            if cleaned:
                existing_by_list[lid].add(cleaned)

    added: list[dict] = []
    skipped: list[dict] = []
    # (rule_id, did_add, next_dt, created_id, deactivate, meals)
    updates: list[tuple[int, bool, str | None, str | None, bool, list[dict]]] = []

    for rule in candidates:
        lid = str(rule["list_id"])
        name = rule["item_name"].strip()
        if not name or lid not in valid_list_ids:
            skipped.append({"id": rule["id"], "item_name": name, "list_id": lid, "reason": "missing_list"})
            continue

        key = name.lower()
        one_shot = is_one_shot(rule.get("interval_unit"))
        next_dt = None if one_shot else advance_next_date(today_d, rule["interval_value"], rule["interval_unit"])
        if key in existing_by_list[lid]:
            skipped.append({"id": rule["id"], "item_name": name, "list_id": lid, "reason": "already_on_list"})
            updates.append((rule["id"], False, next_dt, None, one_shot, []))
            continue

        res = await shopping_source.grocy_add_item(lid, name, rule["quantity"])
        created_id = str(res.get("id") or "").strip() or None
        existing_by_list[lid].add(key)
        added.append({
            "id": rule["id"],
            "item_name": name,
            "list_id": lid,
            "shopping_item_id": created_id,
        })
        updates.append((rule["id"], True, next_dt, created_id, one_shot, rule.get("meals") or []))

    def _commit_updates() -> None:
        from . import shopping_item_meals

        for rule_id, did_add, next_dt, created_id, deactivate, rule_meals in updates:
            row = db.query(ShoppingAutomation).filter(ShoppingAutomation.id == rule_id).one_or_none()
            if row is not None:
                if next_dt is not None:
                    row.next_run_date = next_dt
                if did_add:
                    row.last_added_at = today_iso
                if deactivate:
                    row.enabled = 0
            if did_add and created_id:
                exists = (
                    db.query(AutomatedShoppingEntry.id)
                    .filter(AutomatedShoppingEntry.shopping_item_id == created_id)
                    .first()
                )
                if not exists:
                    db.add(AutomatedShoppingEntry(shopping_item_id=created_id, automation_id=rule_id))
                if rule_meals:
                    shopping_item_meals.record_item_meals(db, created_id, rule_meals)
        db.commit()

    await run_in_threadpool(_commit_updates)
    if added:
        from . import gcal_sync
        gcal_sync.schedule_push()
    return {
        "ok": True,
        "checked": len(candidates),
        "added": added,
        "skipped": skipped,
    }
