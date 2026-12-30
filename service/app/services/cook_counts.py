"""Per-recipe cook counts (FoodAssistant-bjps).

A tiny durable "made-before" tally. Every time a recipe is cooked (the Recipes
page Cook button, the Current Recipe "Mark cooked", cooking a course) the count
for that recipe's identity goes up by one and its last-cooked time is refreshed.
The browse and detail surfaces then show a quiet "Made N times" note so a user
can tell a tried-and-true recipe from one they have never made.

Identity is the load-bearing part: the SAME recipe from the SAME source must map
to the SAME counter no matter which surface cooked it. ``cook_identity`` keys off
the source plus the recipe's upstream id (a Mealie slug, or a TheMealDB /
Spoonacular / Forager external id); when there is no id it falls back to a
normalized title. The source is part of the key, so the same title from two
different sources stays two separate counters. The helper is pure so it unit
tests without a database.

The store takes a SQLAlchemy session so it composes with the request-scoped
``get_db`` dependency, exactly like the action-items and pending stores. Every
read and write is wrapped by callers (or degrades here) so a bookkeeping failure
never blocks a cook or breaks the recipe list.
"""
from __future__ import annotations

import json
import logging
import re
from datetime import date, datetime, timedelta, timezone

from sqlalchemy.orm import Session

from ..models.db_models import MealPlanEntry, RecipeCookCount

logger = logging.getLogger("foodassistant.cook_counts")


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def _norm_title(title) -> str:
    """Lowercase, drop punctuation, collapse whitespace. Pure. So 'Chicken
    Soup!' and 'chicken  soup' resolve to the same fallback identity."""
    t = str(title or "").strip().lower()
    t = re.sub(r"[^\w\s]", "", t)
    t = re.sub(r"\s+", " ", t).strip()
    return t


def cook_identity(source, external_id=None, slug=None, title=None) -> str:
    """Stable identity for a recipe. Pure and total.

    ``"{source}:{id}"`` when an upstream id is known (slug preferred for Mealie,
    else external id), otherwise ``"{source}:t:{normalized-title}"``. Returns ""
    only when there is neither an id nor a usable title, which the store treats
    as "nothing to record"."""
    src = (str(source or "").strip().lower()) or "unknown"
    ident = ""
    for candidate in (slug, external_id):
        c = str(candidate).strip() if candidate is not None else ""
        if c:
            ident = c
            break
    if ident:
        return f"{src}:{ident}"
    t = _norm_title(title)
    return f"{src}:t:{t}" if t else ""


def key_for_recipe(recipe: dict) -> str:
    """Identity for a browse/suggestion recipe dict (has source + slug/external_id
    + name), or a Current Recipe dict (has source + id + title)."""
    return cook_identity(
        recipe.get("source"),
        external_id=recipe.get("external_id"),
        slug=recipe.get("slug") or recipe.get("id"),
        title=recipe.get("name") or recipe.get("title"),
    )


def _parse_dates_json(raw) -> list[str]:
    try:
        vals = json.loads(raw or "[]")
        if isinstance(vals, list):
            return [str(v)[:10] for v in vals if str(v or "").strip()]
    except (TypeError, ValueError):
        pass
    return []


def record_cook(db: Session, source, *, external_id=None, slug=None,
                title=None) -> dict | None:
    """Bump the cook count for a recipe and stamp last_cooked_at. Returns the
    row dict, or None when there is nothing to key on. Fails soft: any database
    error is swallowed so cooking is never blocked by this tally."""
    key = cook_identity(source, external_id=external_id, slug=slug, title=title)
    if not key:
        return None
    try:
        row = (db.query(RecipeCookCount)
               .filter(RecipeCookCount.recipe_key == key)
               .one_or_none())
        now = _now_iso()
        today_iso = date.today().isoformat()
        clean_title = (str(title).strip()[:200] if title else None)
        if row is None:
            row = RecipeCookCount(
                recipe_key=key, title=clean_title,
                source=(str(source or "").strip().lower() or None),
                count=1, last_cooked_at=now,
                dates_json=json.dumps([today_iso]))
            db.add(row)
        else:
            row.count = (row.count or 0) + 1
            row.last_cooked_at = now
            dates = _parse_dates_json(getattr(row, "dates_json", None))
            dates.append(today_iso)
            row.dates_json = json.dumps(dates)
            if clean_title and not row.title:
                row.title = clean_title
        db.commit()
        db.refresh(row)
        # Auto-clear "To Try" on native recipes once cooked.
        if slug and str(source or "").strip().lower() in ("mealie", "native", ""):
            try:
                from . import recipe_store
                recipe_store.clear_to_try_for_slug(db, str(slug))
            except Exception:  # noqa: BLE001
                pass
        return {"recipe_key": row.recipe_key, "count": row.count or 0,
                "last_cooked_at": row.last_cooked_at}
    except Exception as exc:  # noqa: BLE001
        logger.info("cook count: record failed for %s: %s", key, exc)
        try:
            db.rollback()
        except Exception:  # noqa: BLE001
            pass
        return None


def _date_in_spans(d_iso: str, spans: list[tuple[str, str]]) -> bool:
    for start_s, end_s in spans:
        if start_s <= d_iso <= end_s:
            return True
    return False


def _span_bounds(start_iso: str, span_days: int | None) -> tuple[str, str]:
    days = max(1, int(span_days or 1))
    try:
        sd = date.fromisoformat(start_iso[:10])
        ed = sd + timedelta(days=days - 1)
        return sd.isoformat(), ed.isoformat()
    except ValueError:
        return start_iso[:10], start_iso[:10]


def counts_for(db: Session, keys: list[str], *, today: date | None = None) -> dict[str, dict]:
    """Batch lookup combining On-the-Line ``recipe_cook_counts`` with strictly
    past ``meal_plan_entries`` (``date < today``; deleted meal plans
    automatically stop counting, and finishing a recipe on On the Line during
    an already-planned meal span does not double-count). Returns
    ``{key: {"count", "last_cooked_at", "dates"}}`` for recipes cooked at least
    once; never-cooked keys are omitted."""
    wanted = sorted({k for k in keys if k})
    if not wanted:
        return {}
    today_iso = (today or date.today()).isoformat()

    manual_by_key: dict[str, RecipeCookCount] = {}
    try:
        rows = (db.query(RecipeCookCount)
                .filter(RecipeCookCount.recipe_key.in_(wanted))
                .all())
        manual_by_key = {r.recipe_key: r for r in rows}
    except Exception as exc:  # noqa: BLE001
        logger.info("cook count: batch lookup failed: %s", exc)

    # Pull strictly past meal-plan entries (date < today) so a meal planned for
    # today doesn't claim to be made before the day has passed.
    slug_to_key = {
        k[len("mealie:"):]: k
        for k in wanted
        if k.startswith("mealie:") and not k.startswith("mealie:t:")
    }
    plans_by_key: dict[str, list[tuple[str, int]]] = {}
    if slug_to_key:
        try:
            mp_rows = (
                db.query(MealPlanEntry)
                .filter(
                    MealPlanEntry.recipe_slug.in_(list(slug_to_key.keys())),
                    MealPlanEntry.date < today_iso,
                )
                .order_by(MealPlanEntry.date.desc(), MealPlanEntry.id.desc())
                .all()
            )
            for mp in mp_rows:
                k = slug_to_key.get(mp.recipe_slug or "")
                if k and mp.date:
                    plans_by_key.setdefault(k, []).append((mp.date[:10], int(mp.span_days or 1)))
        except Exception as exc:  # noqa: BLE001
            logger.info("cook count: meal plan lookup failed: %s", exc)

    out: dict[str, dict] = {}
    for k in wanted:
        mp_list = plans_by_key.get(k) or []
        row = manual_by_key.get(k)
        if not mp_list and (row is None or not (row.count or 0)):
            continue

        plan_dates = [d for d, _ in mp_list]
        plan_spans = [_span_bounds(d, sp) for d, sp in mp_list]

        extra_manual_dates: list[str] = []
        extra_manual_count = 0
        manual_stamp = None
        if row is not None and (row.count or 0) > 0:
            manual_stamp = row.last_cooked_at
            recorded = _parse_dates_json(getattr(row, "dates_json", None))
            if recorded:
                for d in recorded:
                    if not _date_in_spans(d, plan_spans):
                        extra_manual_dates.append(d)
                # Preserve any legacy count above len(recorded)
                untracked = max(0, (row.count or 0) - len(recorded))
                extra_manual_count = len(extra_manual_dates) + untracked
            else:
                # Legacy row without dates_json
                last_d = (row.last_cooked_at or "")[:10]
                overlapped = 1 if (last_d and _date_in_spans(last_d, plan_spans)) else 0
                extra_manual_count = max(0, (row.count or 0) - overlapped)
                if extra_manual_count > 0 and last_d:
                    extra_manual_dates.append(last_d)

        total = len(plan_dates) + extra_manual_count
        if total <= 0:
            continue

        all_dates = sorted(plan_dates + extra_manual_dates, reverse=True)
        newest_date = all_dates[0] if all_dates else ""
        # Keep full ISO timestamp if manual stamp is at least as recent as newest date
        if manual_stamp and (not newest_date or manual_stamp[:10] >= newest_date):
            last_cooked = manual_stamp
        else:
            last_cooked = newest_date or manual_stamp

        out[k] = {
            "count": total,
            "last_cooked_at": last_cooked,
            "dates": all_dates,
        }
    return out


def top_counts(db: Session, min_count: int = 1, limit: int = 10) -> list[dict]:
    """The most-cooked recipes at or above ``min_count``, highest first.

    Backs the "frequently cooked recipes" signal for Suggested Custom Buttons
    (services/suggested_actions.py): a small ranked query rather than a full
    table scan, since the suggestions panel only ever needs the top few. Fails
    soft to [] so a database hiccup degrades to no suggestions rather than an
    error."""
    try:
        rows = (db.query(RecipeCookCount)
                .filter(RecipeCookCount.count >= min_count)
                .order_by(RecipeCookCount.count.desc())
                .limit(limit)
                .all())
    except Exception as exc:  # noqa: BLE001
        logger.info("cook count: top query failed: %s", exc)
        return []
    return [{"recipe_key": r.recipe_key, "title": r.title or r.recipe_key,
             "count": r.count or 0, "source": r.source} for r in rows]


def annotate(db: Session, recipes: list[dict]) -> list[dict]:
    """Attach ``cook_count`` (and ``last_cooked_at`` when cooked) to each recipe
    dict in a list, using a single batch query. Mutates and returns the list.
    Fails soft: on any error the recipes are returned untouched, so a missing
    store or lookup failure degrades to no count rather than an error."""
    try:
        keys = [key_for_recipe(r) for r in recipes]
        counts = counts_for(db, keys)
    except Exception as exc:  # noqa: BLE001
        logger.info("cook count: annotate failed: %s", exc)
        return recipes
    for r, key in zip(recipes, keys):
        info = counts.get(key)
        r["cook_count"] = info["count"] if info else 0
        if info and info.get("last_cooked_at"):
            r["last_cooked_at"] = info["last_cooked_at"]
        if info and info.get("dates"):
            r["cook_dates"] = info["dates"]
    return recipes
