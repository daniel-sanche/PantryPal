"""Pantry Pal's own meal plan (FoodAssistant-g0fd + monthly multi-day spans).

The native store behind the /mealie/mealplan endpoints when the recipe
library is Pantry Pal's own: rows in the app's SQLite database
(models/db_models.MealPlanEntry) instead of Mealie's mealplans API. Every
read shape mirrors what the Meal Plan page, the Stream Deck today-meal key,
and the Home Assistant summary already consume, while adding multi-day
``span_days`` support for the monthly calendar view.
"""
from __future__ import annotations

import math
import re
from datetime import date, timedelta

from sqlalchemy.orm import Session

from ..models.db_models import MealPlanEntry, Recipe
from ..plain_digits import is_plain_digits, plain_int

MAX_SPAN_DAYS = 14


def clamp_span_days(value) -> int:
    """Coerce a span length into [1, MAX_SPAN_DAYS]."""
    try:
        n = int(value)
    except (TypeError, ValueError):
        return 1
    return max(1, min(MAX_SPAN_DAYS, n))


def _first_number(text: str) -> float | None:
    m = re.search(r"(\d+(?:\.\d+)?)", text or "")
    if not m:
        return None
    try:
        return float(m.group(1))
    except ValueError:
        return None


def _unit_word(text: str) -> str:
    cleaned = re.sub(r"\d+(?:\.\d+)?", " ", (text or "").lower())
    words = re.findall(r"[a-z]+", cleaned)
    if not words:
        return ""
    w = words[0]
    if w.endswith("s") and len(w) > 3:
        w = w[:-1]
    return w


def estimate_span_days(servings: str = "", serving_size: str = "") -> int:
    """Estimate how many days a recipe will last from its servings text.

    - Parses the leading number in ``servings`` (e.g. ``"4 SERVINGS"`` -> 4,
      ``"8 servings"`` -> 8).
    - When ``servings`` and ``serving_size`` share a countable item unit (e.g.
      ``servings="36cookies"`` with ``serving_size="2 cookies"``), divides by
      the count per serving (36 / 2 = 18 -> capped at 7 days for default
      estimates so snacks don't fill half a month automatically).
    - Falls back to 1 day when servings is blank or unparseable.
    """
    total = _first_number(servings)
    if not total or total <= 0:
        return 1

    per_serving = _first_number(serving_size)
    srv_unit = _unit_word(servings)
    size_unit = _unit_word(serving_size)
    if (
        per_serving
        and per_serving > 1
        and srv_unit
        and size_unit
        and srv_unit == size_unit
        and srv_unit not in ("serving", "portion")
    ):
        days = math.ceil(total / per_serving)
    else:
        days = int(round(total))
    return max(1, min(7, days))


def entry_wire(row: MealPlanEntry) -> dict:
    """One entry in the shape the Meal Plan page reads. Pure."""
    return {
        "id": row.id,
        "entry_type": row.entry_type or "dinner",
        "title": row.title or "",
        "recipe_slug": row.recipe_slug,
        "span_days": clamp_span_days(getattr(row, "span_days", 1)),
    }


def _parse_iso(s: str) -> date | None:
    try:
        return date.fromisoformat((s or "").strip())
    except ValueError:
        return None


def list_range(db: Session, start: str, end: str) -> list[dict]:
    """Wire entries that overlap [start, end], date-ascending.

    Includes multi-day entries that started before ``start`` (up to
    MAX_SPAN_DAYS - 1 days earlier) whose span reaches into [start, end].
    Each entry carries its ISO ``date`` and ``span_days``.
    """
    start_d = _parse_iso(start)
    end_d = _parse_iso(end)
    if start_d is None or end_d is None:
        rows = (db.query(MealPlanEntry)
                .filter(MealPlanEntry.date >= start, MealPlanEntry.date <= end)
                .order_by(MealPlanEntry.date, MealPlanEntry.id)
                .all())
        return [{**entry_wire(r), "date": r.date} for r in rows]

    lookback = (start_d - timedelta(days=MAX_SPAN_DAYS - 1)).isoformat()
    rows = (db.query(MealPlanEntry)
            .filter(MealPlanEntry.date >= lookback, MealPlanEntry.date <= end)
            .order_by(MealPlanEntry.date, MealPlanEntry.id)
            .all())
    out: list[dict] = []
    for r in rows:
        d0 = _parse_iso(r.date)
        if d0 is None:
            continue
        span = clamp_span_days(getattr(r, "span_days", 1))
        d_end = d0 + timedelta(days=span - 1)
        if d_end >= start_d and d0 <= end_d:
            out.append({**entry_wire(r), "date": r.date})
    return out


def _resolve_recipe(db: Session, recipe_id: str | None) -> Recipe | None:
    """The native recipe a picked ``recipe_id`` names, or None."""
    value = str(recipe_id or "").strip()
    if not value:
        return None
    rid = plain_int(value)
    if rid is not None:
        return db.query(Recipe).filter(Recipe.id == rid).one_or_none()
    if is_plain_digits(value):
        return None  # an id too long to be one of ours
    return db.query(Recipe).filter(Recipe.slug == value).one_or_none()


def add_entry(db: Session, date: str, entry_type: str,
              recipe_id: str | None = None, title: str = "",
              span_days: int | None = None) -> dict:
    """Plan one meal and return its wire entry (with ``date`` and ``span_days``)."""
    recipe = _resolve_recipe(db, recipe_id)
    if recipe is None and recipe_id and not (title or "").strip():
        raise ValueError("That recipe could not be found in your library.")
    if recipe is None and not (title or "").strip():
        raise ValueError("Provide a recipe or a free-text title.")
    if span_days is not None:
        resolved_span = clamp_span_days(span_days)
    elif recipe is not None:
        resolved_span = estimate_span_days(
            recipe.servings or "",
            getattr(recipe, "serving_size", "") or "",
        )
    else:
        resolved_span = 1
    row = MealPlanEntry(
        date=(date or "").strip(),
        entry_type=(entry_type or "dinner").strip().lower() or "dinner",
        title=(recipe.name if recipe is not None else title).strip(),
        recipe_slug=recipe.slug if recipe is not None else None,
        span_days=resolved_span,
    )
    db.add(row)
    db.commit()
    db.refresh(row)
    return {**entry_wire(row), "date": row.date}


def update_entry(db: Session, entry_id: int, *,
                 date: str | None = None,
                 entry_type: str | None = None,
                 recipe_id: str | None = None,
                 title: str | None = None,
                 span_days: int | None = None,
                 clear_recipe: bool = False) -> dict | None:
    """Update an existing planned meal's date, span length, title, type, or recipe.

    Returns the updated wire entry (with ``date``), or None if not found.
    """
    row = (db.query(MealPlanEntry)
           .filter(MealPlanEntry.id == int(entry_id)).one_or_none())
    if row is None:
        return None
    if date is not None:
        cleaned_date = str(date).strip()
        if _parse_iso(cleaned_date) is None:
            raise ValueError("Invalid date; expected YYYY-MM-DD.")
        row.date = cleaned_date
    if entry_type is not None:
        row.entry_type = str(entry_type).strip().lower() or "dinner"
    if span_days is not None:
        row.span_days = clamp_span_days(span_days)
    if clear_recipe:
        row.recipe_slug = None
    if recipe_id is not None:
        recipe = _resolve_recipe(db, recipe_id)
        if recipe is not None:
            row.recipe_slug = recipe.slug
            if title is None or not str(title).strip():
                row.title = recipe.name
    if title is not None:
        cleaned_title = str(title).strip()
        if not cleaned_title:
            raise ValueError("Meal name cannot be empty.")
        row.title = cleaned_title
    db.commit()
    db.refresh(row)
    return {**entry_wire(row), "date": row.date}


def delete_entry(db: Session, entry_id: int) -> bool:
    """Remove one planned meal. True when it existed."""
    from ..models.db_models import MealPlanDismissedIngredient

    row = (db.query(MealPlanEntry)
           .filter(MealPlanEntry.id == int(entry_id)).one_or_none())
    if row is None:
        return False
    (
        db.query(MealPlanDismissedIngredient)
        .filter(MealPlanDismissedIngredient.meal_plan_entry_id == int(entry_id))
        .delete(synchronize_session=False)
    )
    db.delete(row)
    db.commit()
    return True


def summary(db: Session, today: str, tomorrow: str) -> dict:
    """The lean today/tomorrow view the Home Assistant sensor reads.

    Includes multi-day meals whose span covers today or tomorrow.
    """
    def lean(e: dict) -> dict:
        return {"type": e.get("entry_type", ""), "name": e.get("title") or "?"}

    today_d = _parse_iso(today)
    tomorrow_d = _parse_iso(tomorrow)
    entries = list_range(db, today, tomorrow)
    today_list: list[dict] = []
    tomorrow_list: list[dict] = []
    for e in entries:
        d0 = _parse_iso(e.get("date", ""))
        if d0 is None:
            continue
        span = clamp_span_days(e.get("span_days", 1))
        d_end = d0 + timedelta(days=span - 1)
        if today_d and d0 <= today_d <= d_end:
            today_list.append(lean(e))
        if tomorrow_d and d0 <= tomorrow_d <= d_end:
            tomorrow_list.append(lean(e))
    return {"count": len(today_list),
            "today": today_list, "tomorrow": tomorrow_list}
