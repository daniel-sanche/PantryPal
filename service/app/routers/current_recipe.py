"""REST for the active recipe and the shared timer registry (main server).

Both features are server-side foundation for the Current Recipe epic: the active
recipe and the timers live in process memory on the main server so the future
web UI tab, Stream Deck, and satellites consume the same state. These routes sit
behind the app's normal require_auth middleware, so they need no extra auth.

Two APIRouters share this module: one under /current-recipe, one under /timers.
"""
from __future__ import annotations

from datetime import date, timedelta

import httpx
from fastapi import APIRouter, Body, Depends, Request
from fastapi.concurrency import run_in_threadpool
from fastapi.responses import JSONResponse, Response
from pydantic import BaseModel
from sqlalchemy.orm import Session

from ..config import settings
from ..database import get_db
from ..services import (action_items, cook_counts, current_recipe, recipe_timers, timers,
                        upstream)
from ..services.ttl_cache import TTLCache

recipe_router = APIRouter(prefix="/current-recipe", tags=["current-recipe"])
timers_router = APIRouter(prefix="/timers", tags=["timers"])

# Forwarding client for the satellite -> main server case (see _upstream).
# The tight connect timeout matters on a kiosk LAN: a button press should fail
# fast and report that the main server is not reachable rather than hang the
# tap.
_fwd_client = httpx.AsyncClient(timeout=httpx.Timeout(15.0, connect=5.0))

# Satellite-only micro-cache for GET /timers. Several surfaces poll it in the
# same second (Timers page, Start Page faces, screensaver pills, the deck via
# the app); holding the last upstream body briefly turns that burst into one
# round trip to the main server. Any mutation forwarded through this satellite
# invalidates it so a just-started or just-cancelled timer shows immediately.
_TIMERS_CACHE_TTL = 2.0
_timers_cache = TTLCache(_TIMERS_CACHE_TTL)


def _upstream() -> str | None:
    """The main server's base URL if this device is a satellite, else None.

    Timers live on the MAIN server so every surface agrees on the same running
    countdowns (see services/timers.py). A satellite keeps no timer registry of
    its own: it forwards every /timers call to the server and shows what the
    server returns. That way a timer started on a Pi Remote kiosk or deck is
    immediately visible on the server and every other device, and vice versa.
    """
    if settings.is_satellite() and settings.upstream_linked():
        return settings.remote_server_url.rstrip("/")
    return None


async def _forward(request: Request, path: str) -> Response:
    """Proxy this timer request to the main server, preserving method/body.

    Authenticated with the satellite's upstream API key, the same key the
    pending and Grocy/Mealie proxies use. Returns the server's response
    verbatim (status included) so the caller sees exactly what it would see
    talking to the server directly.
    """
    if request.method != "GET":
        # A mutation is about to land upstream: the cached timer list is stale
        # the moment it succeeds, so drop it before AND regardless of outcome
        # (a failed forward just means the next GET refetches, which is fine).
        _timers_cache.invalidate()
    return await upstream.forward(_fwd_client, request, f"{_upstream()}{path}")


async def _create_timer_upstream(label: str, seconds: float, note: str = "") -> Response:
    """Create a timer on the main server from an already-resolved label and
    duration. The recipe-suggestion start needs this seam: the suggestion is
    matched against THIS device's active recipe (recipe state is local to each
    device), but the timer itself must land in the server registry, so we post
    the resolved values to the shared POST /timers endpoint."""
    _timers_cache.invalidate()
    return await upstream.send(_fwd_client, "POST", f"{_upstream()}/timers",
                               json={"label": label, "seconds": seconds,
                                     **({"note": note} if note else {})})


class IngredientIn(BaseModel):
    name: str
    quantity: float | None = None
    unit: str | None = None
    consumes: bool = False


class RecipeIn(BaseModel):
    title: str = ""
    source: str = ""
    id: str | None = None
    servings: int = 1
    servings_scale: float = 1.0
    ingredients: list[IngredientIn] = []
    steps: list[str] = []
    notes: str = ""


class ScaleIn(BaseModel):
    factor: float


class TimerIn(BaseModel):
    label: str = ""
    seconds: float
    # Who set it (a screen id or a Home Assistant satellite), and a screen
    # that should jump to its timers. Both optional.
    origin: str = ""
    screen: str = ""
    # What to do once it rings, shown on the "Time is up" screen.
    note: str = ""


class DismissIn(BaseModel):
    origin: str = ""


class ExtendIn(BaseModel):
    """Add time to a running timer; 60 seconds is the on-screen "+1 min"."""
    seconds: float = 60


class StartSuggestionIn(BaseModel):
    """Start a real timer from a suggestion. Identify the suggestion by
    step_index OR label; seconds is optional and, when omitted, is filled from
    the matching suggestion so a surface can fire one without re-deriving it."""
    step_index: int | None = None
    label: str | None = None
    seconds: float | None = None
    slot: int | None = None


class CookedIn(BaseModel):
    """Optional overrides when marking a recipe finished from the Cook Guide.
    When omitted entirely, legacy behavior applies (consume [consumes] items
    and create a leftover prompt)."""
    skip_inventory: bool = False
    product_ids: list[int] | None = None
    skip_leftover_prompt: bool = False


# --- Active recipe -------------------------------------------------------


def _also_for_this_tablet(request: Request, recipe_dict: dict) -> None:
    """A recipe picked to cook on a tablet in Pantry Raider mode becomes
    that tablet's own as well (services/screen_recipes.py), so its On the
    Line page, its cook mode and voice there all have the dish just picked.
    The same dish picked again keeps the step the tablet is on."""
    from ..services import screen_recipes, screens
    sid = screens.app_session_screen(request.session)
    if not sid or settings.is_satellite() or screens.owner_of(sid) is None:
        return
    screen_recipes.set_recipe(sid, recipe_dict, keep_step=True)


@recipe_router.get("")
def get_current_recipe():
    """Return the active recipe, or {"recipe": null} when none is loaded."""
    return {"recipe": current_recipe.get_active()}


@recipe_router.post("")
def set_current_recipe(payload: RecipeIn, request: Request):
    """Replace the active recipe and return the normalized form."""
    data = payload.model_dump()
    recipe = current_recipe.set_active(data)
    _also_for_this_tablet(request, data)
    return {"recipe": recipe}


class FromMealieIn(BaseModel):
    slug: str
    # When true, add this recipe as another concurrent course rather than
    # replacing the primary recipe (FoodAssistant-dbgx).
    as_course: bool = False


@recipe_router.post("/from-mealie")
async def set_current_from_mealie(payload: FromMealieIn, request: Request,
                                  db: Session = Depends(get_db)):
    """Load a saved recipe (by slug) as the active recipe (FoodAssistant-1g4l).

    Fetches the full recipe from the recipe library (the native store, or
    Mealie on the Mealie backend), normalizes its ingredients/steps/yield into
    the active-recipe shape, and makes it current. This is what the Recipes
    and Cook page 'Cook this' buttons call so a recipe can be launched without
    leaving the app. The route keeps its /from-mealie name for compatibility
    with existing pages and satellites."""
    slug = (payload.slug or "").strip()
    if not slug:
        return JSONResponse({"detail": "A recipe slug is required."}, status_code=400)
    from ..services import recipe_source, recipe_store
    if recipe_source.active_backend() == recipe_source.BACKEND_NATIVE:
        detail = await run_in_threadpool(recipe_store.detail, db, slug)
        if not detail:
            return JSONResponse({"detail": "Recipe not found in your library."},
                                status_code=404)
    else:
        from ..services.mealie import MealieClient, MealieError
        try:
            detail = await MealieClient().get_recipe(slug)
        except MealieError as e:
            return JSONResponse({"detail": f"Could not load the recipe from Mealie: {e}"},
                                status_code=502)
        if not detail:
            return JSONResponse({"detail": "Recipe not found in Mealie."}, status_code=404)
    normalized = current_recipe.from_mealie_detail(detail, slug)
    # The active recipe is a locked state file; write it from a worker.
    recipe = await run_in_threadpool(
        current_recipe.add_recipe if payload.as_course else current_recipe.set_active,
        normalized)
    if not payload.as_course:
        await run_in_threadpool(_also_for_this_tablet, request, normalized)
    return {"recipe": recipe}


@recipe_router.delete("")
def clear_current_recipe():
    """Clear the active recipe."""
    current_recipe.clear_active()
    return {"ok": True, "recipe": None}


@recipe_router.post("/scale")
def scale_current_recipe(payload: ScaleIn):
    """Set the servings-scale multiplier on the active recipe."""
    recipe = current_recipe.scale_servings(payload.factor)
    if recipe is None:
        return JSONResponse({"detail": "No active recipe"}, status_code=404)
    return {"recipe": recipe}


# How many days a saved leftover keeps before it counts as expiring. A sensible
# fridge default; the user can edit the date in Grocy after it is created.
_LEFTOVER_DEFAULT_DAYS = 4


async def _match_recipe_ingredients_to_stock(recipe: dict) -> tuple[list[dict], bool]:
    """Match a recipe's ingredients against live Grocy stock for preview or
    selective consumption. Returns ``(matches, grocy_available)`` with
    ``[consumes]`` items sorted first and pre-checked by default."""
    from ..services.grocy import GrocyClient
    from ..services.recipe_match import (
        _food_key,
        _ingredient_keys,
        _owns,
        _tokens,
        is_consumed_ingredient,
    )

    ingredients = list(recipe.get("ingredients") or [])
    if not ingredients:
        return [], True

    try:
        stock = await GrocyClient().get_full_stock()
    except Exception:
        return [], False

    inv = [
        {
            "product_id": int(s["product_id"]),
            "name": s["name"],
            "amount": float(s.get("product_amount", s.get("amount", 0)) or 0),
            "key": _food_key(s["name"]),
            "tokens": _tokens(s["name"]),
        }
        for s in stock
        if s.get("product_id") and _tokens(s["name"]) and float(s.get("product_amount", s.get("amount", 0)) or 0) > 0
    ]

    # Process explicitly marked [consumes] ingredients first so a product matched
    # by both a marked and unmarked line keeps consumes=True.
    ordered = sorted(
        ingredients,
        key=lambda ing: 0 if is_consumed_ingredient(str(ing.get("name") or ""), ing) else 1,
    )
    matches: list[dict] = []
    seen: set[int] = set()
    for ing in ordered:
        name = str(ing.get("name") or "").strip()
        if not name:
            continue
        marked = is_consumed_ingredient(name, ing)
        ing_keys = _ingredient_keys(name)
        toks = _tokens(name)
        if not ing_keys and not toks:
            continue
        hit = next(
            (s for s in inv if ing_keys and s["key"] and _owns(ing_keys, s["key"])),
            None,
        )
        if hit is None and toks:
            hit = next((s for s in inv if toks & s["tokens"]), None)
        if not hit or hit["product_id"] in seen:
            continue
        seen.add(hit["product_id"])
        matches.append({
            "product_id": hit["product_id"],
            "product_name": hit["name"],
            "amount_in_stock": hit["amount"],
            "ingredient_name": name,
            "consumes": marked,
            "default_checked": marked,
        })
    return matches, True


async def _consume_active_recipe(recipe: dict, product_ids: list[int] | None = None) -> list[str]:
    """Consume one unit of matched Grocy stock items for ``recipe``.

    When ``product_ids`` is ``None`` (legacy behavior), consumes only
    ingredients explicitly marked ``[consumes]``. When ``product_ids`` is a
    list (possibly empty), consumes ONLY those exact product IDs.
    """
    from ..services.grocy import GrocyClient

    if product_ids is not None:
        wanted = {int(pid) for pid in product_ids}
        if not wanted:
            return []
        try:
            stock = await GrocyClient().get_full_stock()
        except Exception:
            return []
        by_id = {}
        for s in stock:
            pid = s.get("product_id")
            if pid and int(pid) in wanted and int(pid) not in by_id:
                by_id[int(pid)] = {
                    "name": s["name"],
                    "amount": float(s.get("product_amount", s.get("amount", 0)) or 0),
                }
        consumed: list[str] = []
        grocy = GrocyClient()
        for pid in product_ids:
            info = by_id.pop(int(pid), None)
            if not info or info["amount"] <= 0:
                continue
            try:
                await grocy.consume_stock(int(pid), min(1.0, info["amount"]))
                consumed.append(info["name"])
            except Exception:
                pass
        return consumed

    matches, ok = await _match_recipe_ingredients_to_stock(recipe)
    if not ok:
        return []
    marked = [m for m in matches if m["consumes"]]
    if not marked:
        return []
    consumed = []
    grocy = GrocyClient()
    for hit in marked:
        try:
            await grocy.consume_stock(hit["product_id"], min(1.0, hit["amount_in_stock"]))
            consumed.append(hit["product_name"])
        except Exception:
            pass
    return consumed


async def _cook_recipe(
    recipe: dict,
    slot: int | None,
    db: Session,
    clear=None,
    payload: CookedIn | None = None,
) -> dict:
    """Shared cook flow for a recipe (primary or a course): consume matched
    inventory (or only user-selected items), optionally raise a 'save to
    leftovers?' action item, and clear that slot."""
    title = recipe.get("title") or "the recipe"
    # Bump the made-before count for this recipe before consuming, so any cook
    # path (primary or a course) feeds the same tally (FoodAssistant-bjps). The
    # id is the Mealie slug for a saved recipe; fails soft to no-op.
    await run_in_threadpool(lambda: cook_counts.record_cook(
        db, recipe.get("source"), slug=recipe.get("id"), title=recipe.get("title")))
    if payload is not None and payload.skip_inventory:
        consumed: list[str] = []
    elif payload is not None and payload.product_ids is not None:
        consumed = await _consume_active_recipe(recipe, product_ids=payload.product_ids)
    else:
        consumed = await _consume_active_recipe(recipe)
    servings = recipe.get("scaled_servings") or recipe.get("servings") or 1
    skip_prompt = bool(payload and payload.skip_leftover_prompt)

    def _record() -> dict | None:
        item = None
        if not skip_prompt:
            item = action_items.create(
                db, action_items.KIND_LEFTOVER_PROMPT,
                f"Save {title} to leftovers?",
                body="Cooked just now. Save the extra portions to your inventory so they "
                     "show up in Expiring Soon.",
                dedupe_key=None, level="success",
                payload={"title": title, "servings": servings, "days": _LEFTOVER_DEFAULT_DAYS},
            )
        if clear is not None:
            clear()           # a screen's own recipe, not one of the courses
        else:
            current_recipe.clear_recipe(slot)
            if slot == current_recipe.PRIMARY_SLOT:
                # Where the cook was up to goes with the recipe, so cooking
                # it again starts at step 1.
                from ..services import screen_recipes
                screen_recipes.forget_step(screen_recipes.SERVER_KEY)
        return item

    item = await run_in_threadpool(_record)
    return {"ok": True, "consumed": consumed, "action_item": item}


@recipe_router.post("/cooked")
async def cook_current_recipe(
    payload: CookedIn | None = Body(default=None),
    db: Session = Depends(get_db),
):
    """Mark the primary recipe cooked (FoodAssistant-yurm)."""
    recipe = current_recipe.get_active()
    if recipe is None:
        return JSONResponse({"detail": "No active recipe"}, status_code=404)
    return await _cook_recipe(recipe, current_recipe.PRIMARY_SLOT, db, payload=payload)


# --- Multiple concurrent recipes (FoodAssistant-dbgx) --------------------

@recipe_router.get("/all")
def list_all_recipes(db: Session = Depends(get_db)):
    """Every recipe currently in progress (primary first), each with its slot,
    annotated with how many times it has been cooked (FoodAssistant-bjps)."""
    recipes = current_recipe.list_all()
    cook_counts.annotate(db, recipes)
    return {"recipes": recipes}


@recipe_router.get("/equipment")
def recipe_equipment(slot: int = 0):
    """Cookware and utensils a recipe likely needs, plus any appliances the user
    has not marked as owned (FoodAssistant-ooq3)."""
    from ..services import utensils
    recipe = current_recipe.get_recipe(slot)
    if recipe is None:
        return JSONResponse({"detail": "No recipe in that slot"}, status_code=404)
    equipment = utensils.detect_equipment(recipe)
    return {
        "equipment": equipment,
        "missing_appliances": utensils.missing_appliances(
            equipment, settings.kitchen_appliances),
    }


@recipe_router.post("/courses")
def add_course(payload: RecipeIn):
    """Add another concurrent recipe (a course) without clearing the others."""
    return {"recipe": current_recipe.add_recipe(payload.model_dump())}


@recipe_router.post("/{slot}/scale")
def scale_one(slot: int, payload: ScaleIn):
    recipe = current_recipe.scale_recipe(slot, payload.factor)
    if recipe is None:
        return JSONResponse({"detail": "No recipe in that slot"}, status_code=404)
    return {"recipe": recipe}


@recipe_router.delete("/{slot}")
def clear_one(slot: int):
    return {"ok": current_recipe.clear_recipe(slot)}


@recipe_router.get("/{slot}/finish-preview")
async def finish_preview(slot: int):
    """Preview which pantry items match the recipe in ``slot`` so the Cook Guide
    can let the user explicitly pick what (if anything) to deduct."""
    recipe = current_recipe.get_recipe(slot)
    if recipe is None:
        return JSONResponse({"detail": "No recipe in that slot"}, status_code=404)
    items, grocy_available = await _match_recipe_ingredients_to_stock(recipe)
    return {
        "slot": slot,
        "title": recipe.get("title") or "",
        "items": items,
        "grocy_available": grocy_available,
    }


@recipe_router.post("/{slot}/cooked")
async def cook_one(
    slot: int,
    payload: CookedIn | None = Body(default=None),
    db: Session = Depends(get_db),
):
    recipe = current_recipe.get_recipe(slot)
    if recipe is None:
        return JSONResponse({"detail": "No recipe in that slot"}, status_code=404)
    return await _cook_recipe(recipe, slot, db, payload=payload)


class LeftoverIn(BaseModel):
    title: str = ""
    servings: float = 1.0
    days: int = _LEFTOVER_DEFAULT_DAYS
    action_item_id: int | None = None


@recipe_router.post("/leftover")
async def save_leftover(payload: LeftoverIn, db: Session = Depends(get_db)):
    """Save a cooked meal to Grocy as a short-expiry leftover so it appears in
    inventory and Expiring Soon like any other item (FoodAssistant-fu1u). Then
    resolve the originating action item, if one was given."""
    if not settings.mealie_configured() and not settings.grocy_base_url:
        return JSONResponse({"detail": "Grocy is not configured."}, status_code=400)
    name = (payload.title or "Leftovers").strip()
    if not name.lower().startswith("leftover"):
        name = f"Leftovers: {name}"
    from ..models.food import FoodItem, FoodCategory, StorageType
    from ..services.grocy import GrocyClient
    days = max(0, int(payload.days or _LEFTOVER_DEFAULT_DAYS))
    item = FoodItem(
        name=name,
        quantity=max(1.0, float(payload.servings or 1)),
        category=FoodCategory.other,
        storage_type=StorageType.refrigerated,
        best_by_date=date.today() + timedelta(days=days),
    )
    try:
        result = await GrocyClient().import_item(item)
    except Exception as e:  # noqa: BLE001
        return JSONResponse({"detail": f"Could not save the leftover: {e}"}, status_code=502)
    if payload.action_item_id is not None:
        await run_in_threadpool(action_items.resolve, db, payload.action_item_id)
    return {"ok": True, "product_id": result.get("product_id"), "name": name}


@recipe_router.get("/timer-suggestions")
def get_timer_suggestions(slot: int | None = None):
    """Return ordered timer suggestions parsed from the active recipe's steps
    (or a specific concurrent course ``slot``), each {label, seconds, step_index}.
    Empty list when no recipe is active."""
    recipe = current_recipe.get_active() if slot is None else current_recipe.get_recipe(slot)
    suggestions = recipe_timers.suggestions_for_recipe(recipe)
    return {"suggestions": suggestions}


@recipe_router.post("/timers/start")
async def start_suggested_timer(payload: StartSuggestionIn = Body(...)):
    """Create a real timer from a suggestion. Pick the suggestion by step_index
    or label; seconds is taken from the payload when given, otherwise from the
    matching suggestion. Reuses the shared timer service so the countdown shows
    up on every surface.

    On a satellite the suggestion is still resolved here, against this device's
    own active recipe (recipe state is per-device), but the resulting timer is
    created on the main server, where all timers live."""
    active = (current_recipe.get_active() if payload.slot is None
              else current_recipe.get_recipe(payload.slot))
    suggestions = recipe_timers.suggestions_for_recipe(active)

    match = None
    for s in suggestions:
        if payload.step_index is not None and s["step_index"] != payload.step_index:
            continue
        if payload.label is not None and s["label"] != payload.label:
            continue
        match = s
        break

    seconds = payload.seconds if payload.seconds is not None else (match or {}).get("seconds")
    if seconds is None:
        return JSONResponse({"detail": "No matching suggestion"}, status_code=404)

    label = payload.label or (match or {}).get("label") or ""
    note = recipe_timers.next_note((active or {}).get("steps"), match["step_index"]) \
        if match else ""
    if _upstream():
        return await _create_timer_upstream(label, float(seconds), note)
    try:
        timer = timers.create_timer(label, seconds, note=note)
    except ValueError as exc:
        return JSONResponse({"detail": str(exc)}, status_code=400)
    return {"timer": timer}


# --- Timers --------------------------------------------------------------


@timers_router.get("")
async def get_timers(request: Request):
    """List every timer with a fresh server-computed remaining/state."""
    if _upstream():
        hit = _timers_cache.get()
        if hit is not None:
            content, status, media = hit
            return Response(content=content, status_code=status, media_type=media)
        resp = await _forward(request, "/timers")
        if resp.status_code == 200:
            _timers_cache.set((resp.body, resp.status_code, resp.media_type))
        return resp
    return {"timers": timers.list_timers()}


@timers_router.post("")
async def post_timer(request: Request, payload: TimerIn = Body(...)):
    """Create and start a timer for `seconds`. ``origin`` records who set it
    (a screen id, a Home Assistant satellite), and ``screen`` names a screen
    that should jump to its timers."""
    if _upstream():
        return await _forward(request, "/timers")
    try:
        timer = timers.create_timer(payload.label, payload.seconds, payload.origin,
                                    payload.note)
    except ValueError as exc:
        return JSONResponse({"detail": str(exc)}, status_code=400)
    out = {"timer": timer}
    if payload.screen.strip():
        from ..services import screens
        out["screen"] = await run_in_threadpool(
            lambda: screens.send_navigate(payload.screen.strip(), page="timers"))
    return out


@timers_router.get("/events")
async def timer_events(request: Request, since: int = 0, wait: float = 0):
    """What happened to timers since ``since`` (started, extended, finished,
    cancelled, dismissed), with the list as it stands. With ``wait`` the
    request is held until something happens, so whoever rings for a finished
    timer hears about it within a moment of the deadline."""
    if _upstream():
        # A Bandit keeps no timers: answer with the main server's, unheld, so
        # a forward never ties up the short-lived client.
        return await upstream.forward(_fwd_client, request, f"{_upstream()}/timers/events",
                                      params={"since": since})
    if wait and wait > 0:
        return await timers.wait_for_events(since, timeout=min(float(wait), 30.0),
                                            is_gone=request.is_disconnected)
    return timers.poll_events(since)


@timers_router.post("/dismiss")
async def dismiss_ringing_timers(request: Request, payload: DismissIn = Body(default=None)):
    """Dismiss every finished timer (or only those one origin set)."""
    if _upstream():
        return await _forward(request, "/timers/dismiss")
    origin = payload.origin.strip() if payload and payload.origin else None
    return {"ok": True, "dismissed": timers.dismiss_ringing(origin or None)}


@timers_router.post("/{timer_id}/dismiss")
async def dismiss_timer(timer_id: int, request: Request):
    """Dismiss one finished timer. A timer that is still counting is left
    alone (409): cancel it with DELETE instead."""
    if _upstream():
        return await _forward(request, f"/timers/{timer_id}/dismiss")
    result = timers.dismiss_timer(timer_id)
    if result == "missing":
        return JSONResponse({"ok": False, "detail": "Timer not found"}, status_code=404)
    if result == "running":
        return JSONResponse({"ok": False, "detail": "That timer is still running"},
                            status_code=409)
    return {"ok": True}


@timers_router.get("/{timer_id}")
async def show_timer(timer_id: int, request: Request):
    """Return one timer's current state."""
    if _upstream():
        return await _forward(request, f"/timers/{timer_id}")
    timer = timers.get_timer(timer_id)
    if timer is None:
        return JSONResponse({"detail": "Timer not found"}, status_code=404)
    return {"timer": timer}


@timers_router.post("/{timer_id}/extend")
async def extend_timer(timer_id: int, request: Request, payload: ExtendIn = Body(...)):
    """Add seconds to a running timer. An expired timer cannot be extended
    (dismiss it and start a new one), so it 404s like a missing id."""
    if _upstream():
        return await _forward(request, f"/timers/{timer_id}/extend")
    try:
        timer = timers.extend_timer(timer_id, payload.seconds)
    except ValueError as exc:
        return JSONResponse({"detail": str(exc)}, status_code=400)
    if timer is None:
        return JSONResponse({"detail": "Timer not found or already done"}, status_code=404)
    return {"timer": timer}


@timers_router.delete("/{timer_id}")
async def delete_timer(timer_id: int, request: Request):
    """Cancel and remove a timer."""
    if _upstream():
        return await _forward(request, f"/timers/{timer_id}")
    if not timers.cancel_timer(timer_id):
        return JSONResponse({"detail": "Timer not found"}, status_code=404)
    return {"ok": True}


@timers_router.delete("")
async def delete_all_timers(request: Request):
    """Cancel and remove every timer at once (the Timers page Clear all).
    Clearing an already-empty registry succeeds with cleared 0."""
    if _upstream():
        return await _forward(request, "/timers")
    return {"ok": True, "cleared": timers.clear_all()}
