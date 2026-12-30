"""Meal/recipe tag associations for shopping list items (Pantry Pal).

Tracks which meal(s) / recipe(s) (and optional recipe section) a shopping list
item is needed for, combining:
1. Explicit associations saved when an ingredient is added from the Meal Plan
   missing-ingredients panel, a scheduled one-shot automation, the Cook tab,
   or the Recipes quick view.
2. Live upcoming planned meals (native recipe-backed meal plan entries within
   the next 30 days) whose non-staple required ingredients match items already
   on the shopping list, so planning a second meal that shares an ingredient
   automatically surfaces both meal tags.
"""
from __future__ import annotations

import json
from datetime import date, timedelta

from sqlalchemy.orm import Session

from ..models.db_models import ShoppingItemMeal


def _clean_section(raw: str | None) -> str | None:
    s = str(raw or "").strip().rstrip(":").strip()
    return s or None


def _split_sections(raw: str | None) -> list[str]:
    s = _clean_section(raw)
    if not s:
        return []
    out: list[str] = []
    for part in s.split(","):
        p = _clean_section(part)
        if p and p not in out:
            out.append(p)
    return out


def _merge_sections(a: str | None, b: str | None) -> str | None:
    parts = _split_sections(a)
    for p in _split_sections(b):
        if p not in parts:
            parts.append(p)
    return ", ".join(parts) if parts else None


def normalize_meals(meals: list[dict] | None) -> list[dict]:
    """Sanitize and deduplicate a list of meal refs into [{title, recipe_slug, section?}]. Pure."""
    out: list[dict] = []
    by_key: dict[str, dict] = {}
    for m in meals or []:
        if not isinstance(m, dict):
            continue
        title = str(m.get("title") or m.get("name") or "").strip()
        slug = str(m.get("recipe_slug") or m.get("slug") or "").strip() or None
        sec = _clean_section(m.get("section"))
        if not title:
            continue
        key = f"slug:{slug.lower()}" if slug else f"title:{title.lower()}"
        if key in by_key:
            merged_sec = _merge_sections(by_key[key].get("section"), sec)
            if merged_sec:
                by_key[key]["section"] = merged_sec
            continue
        entry: dict = {"title": title, "recipe_slug": slug}
        if sec:
            entry["section"] = sec
        by_key[key] = entry
        out.append(entry)
    return out


def encode_meals_json(meals: list[dict] | None) -> str | None:
    cleaned = normalize_meals(meals)
    return json.dumps(cleaned) if cleaned else None


def decode_meals_json(raw: str | None) -> list[dict]:
    if not raw:
        return []
    try:
        parsed = json.loads(raw)
    except (TypeError, ValueError):
        return []
    return normalize_meals(parsed if isinstance(parsed, list) else [])


def merge_item_meals(*groups: list[dict] | None) -> list[dict]:
    """Merge multiple meal-ref lists in order, deduplicating by slug/title. Pure."""
    combined: list[dict] = []
    for g in groups:
        if g:
            combined.extend(g)
    return normalize_meals(combined)


def record_item_meals(
    db: Session,
    shopping_item_id: str,
    meals: list[dict] | None,
) -> list[dict]:
    """Persist meal/recipe associations for ``shopping_item_id``."""
    sid = str(shopping_item_id or "").strip()
    cleaned = normalize_meals(meals)
    if not sid or not cleaned:
        return []
    existing_rows = (
        db.query(ShoppingItemMeal)
        .filter(ShoppingItemMeal.shopping_item_id == sid)
        .all()
    )
    existing_by_key = {
        (f"slug:{r.recipe_slug.lower()}" if r.recipe_slug else f"title:{(r.title or '').lower()}"): r
        for r in existing_rows
    }
    changed = False
    for m in cleaned:
        key = f"slug:{m['recipe_slug'].lower()}" if m["recipe_slug"] else f"title:{m['title'].lower()}"
        prev = existing_by_key.get(key)
        if prev is not None:
            merged_sec = _merge_sections(getattr(prev, "section", None), m.get("section"))
            if merged_sec != getattr(prev, "section", None):
                prev.section = merged_sec
                changed = True
            continue
        row = ShoppingItemMeal(
            shopping_item_id=sid,
            title=m["title"],
            recipe_slug=m["recipe_slug"],
            section=m.get("section"),
        )
        existing_by_key[key] = row
        db.add(row)
        changed = True
    if changed:
        db.commit()
    return cleaned


def delete_item_meals(db: Session, shopping_item_id: str) -> None:
    sid = str(shopping_item_id or "").strip()
    if not sid:
        return
    (
        db.query(ShoppingItemMeal)
        .filter(ShoppingItemMeal.shopping_item_id == sid)
        .delete(synchronize_session=False)
    )
    db.commit()


def get_meals_by_item_id(
    db: Session,
    active_ids: set[str] | None = None,
) -> dict[str, list[dict]]:
    """Return stored {shopping_item_id: [{title, recipe_slug, section?}]}, pruning stale rows."""
    rows = db.query(ShoppingItemMeal).order_by(ShoppingItemMeal.id).all()
    out: dict[str, list[dict]] = {}
    stale: list[ShoppingItemMeal] = []
    for r in rows:
        sid = str(r.shopping_item_id or "").strip()
        if not sid or (active_ids is not None and sid not in active_ids):
            stale.append(r)
            continue
        entry: dict = {
            "title": (r.title or "").strip(),
            "recipe_slug": (r.recipe_slug or "").strip() or None,
        }
        sec = _clean_section(getattr(r, "section", None))
        if sec:
            entry["section"] = sec
        out.setdefault(sid, []).append(entry)
    if stale:
        for r in stale:
            db.delete(r)
        db.commit()
    return {sid: normalize_meals(ms) for sid, ms in out.items()}


def upcoming_meal_matches_for_items(
    db: Session,
    items: list[dict],
    *,
    today: date | None = None,
    horizon_days: int = 30,
) -> dict[str, list[dict]]:
    """Match shopping items against upcoming planned native recipes.

    For each item in ``items`` (having ``id`` and ``note`` / ``product_name``),
    finds upcoming recipe-backed meal plan entries in ``[today, today + horizon_days]``
    that require that ingredient (skipping freebies, staples, and optional items),
    carrying the recipe section name when present.
    """
    from . import meal_plan, recipe_match, recipe_store

    if not items:
        return {}

    today_d = today or date.today()
    end_d = today_d + timedelta(days=max(1, int(horizon_days)))
    planned = meal_plan.list_range(db, today_d.isoformat(), end_d.isoformat())
    upcoming = [
        m for m in planned
        if m.get("recipe_slug") and str(m.get("date") or "") >= today_d.isoformat()
    ]
    if not upcoming:
        return {}

    # Build food keys for each shopping item once
    item_entries: list[tuple[str, list]] = []
    for row in items:
        sid = str(row.get("id") or "").strip()
        if not sid:
            continue
        keys = []
        for field in ("note", "product_name"):
            raw = str(row.get(field) or "").strip()
            if not raw:
                continue
            k = recipe_match._food_key(raw)
            if k and k not in keys:
                keys.append(k)
        if keys:
            item_entries.append((sid, keys))
    if not item_entries:
        return {}

    # Pre-compute (section, ingredient_keys) pairs per distinct recipe slug
    slug_ing_keys: dict[str, list[tuple[str | None, list]]] = {}
    for m in upcoming:
        slug = str(m["recipe_slug"])
        if slug in slug_ing_keys:
            continue
        det = recipe_store.detail(db, slug)
        if not det:
            slug_ing_keys[slug] = []
            continue
        req_keys: list[tuple[str | None, list]] = []
        current_section = ""
        for ing in det.get("recipeIngredient") or []:
            if isinstance(ing, dict) and ing.get("title"):
                current_section = str(ing["title"]).strip()
            raw_text = recipe_match._ingredient_text(ing).strip()
            text = recipe_match.strip_consumes_marker(raw_text)
            toks = recipe_match._tokens(text)
            if not text or not toks or toks <= recipe_match._FREEBIE_TOKENS:
                continue
            if recipe_match.is_optional_ingredient(text, current_section, ing):
                continue
            if recipe_match._is_staple_ingredient(toks):
                continue
            ik = recipe_match._ingredient_keys(text)
            if ik:
                req_keys.append((_clean_section(current_section), ik))
        slug_ing_keys[slug] = req_keys

    # Match each item against upcoming planned meals in chronological order
    out: dict[str, list[dict]] = {}
    for sid, ikeys in item_entries:
        matched: list[dict] = []
        for m in upcoming:
            slug = str(m["recipe_slug"])
            req_list = slug_ing_keys.get(slug) or []
            if not req_list:
                continue
            hit_sections: list[str] = []
            hit_any = False
            for rec_sec, rec_ing_keys in req_list:
                if any(recipe_match._owns(rec_ing_keys, item_key) for item_key in ikeys):
                    hit_any = True
                    if rec_sec and rec_sec not in hit_sections:
                        hit_sections.append(rec_sec)
            if hit_any:
                entry: dict = {
                    "title": str(m.get("title") or "").strip(),
                    "recipe_slug": slug,
                }
                if hit_sections:
                    entry["section"] = ", ".join(hit_sections)
                matched.append(entry)
        if matched:
            out[sid] = normalize_meals(matched)
    return out


def build_meals_map(
    db: Session,
    rows: list[dict],
    *,
    active_ids: set[str] | None = None,
    include_upcoming: bool = True,
    today: date | None = None,
) -> dict[str, list[dict]]:
    """Combine persisted shopping_item_meals and upcoming planned meal matches."""
    stored = get_meals_by_item_id(db, active_ids=active_ids)
    inferred: dict[str, list[dict]] = {}
    if include_upcoming:
        try:
            inferred = upcoming_meal_matches_for_items(db, rows, today=today)
        except Exception:  # noqa: BLE001 - fail-soft enrichment
            inferred = {}
    all_ids = set(stored.keys()) | set(inferred.keys())
    return {
        sid: merge_item_meals(stored.get(sid), inferred.get(sid))
        for sid in all_ids
    }
