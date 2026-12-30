"""The shopping-list backend seam (FoodAssistant-g0fd).

The shopping list historically lived in Mealie. Grocy is the inventory
backbone of every install, and it carries a first-class shopping list of its
own, so the list moves there: "things you buy" stay next to "things you
stock", one backup covers both, and the Shopping page works with no Mealie
installed.

``active_backend`` decides which store holds the list:

  * An explicit ``shopping_backend`` setting ("grocy" or "mealie") always wins.
  * Auto (the default, empty): the list follows Grocy, EXCEPT on an install
    whose recipe library still runs in Mealie (recipe_source.active_backend()
    == "mealie"). Those installs have a Mealie shopping list they actively use,
    and yanking it out from under them on upgrade would violate the
    existing-installs-are-production rule. When they migrate their recipes,
    shopping follows automatically.

Every /mealie/shopping* endpoint consults this seam and keeps its existing
wire shapes (the Mealie ones the Shopping page, the Manage Pantry quick-add,
the scanner shopping mode, the Stream Deck quick-check page, and the Home
Assistant sensors already read), so switching backends changes where items
live, never what callers see.

The Grocy half of the seam lives here too: thin async functions over
GrocyClient's shopping endpoints that translate Grocy rows
(the shopping_list entity: id/note/amount/done/product_id) into the Mealie
listItems shape (id/note/display/quantity/checked/food). The pure row
translation is kept separate from the HTTP calls so it unit-tests without a
network.
"""
from __future__ import annotations

BACKEND_GROCY = "grocy"
BACKEND_MEALIE = "mealie"


def active_backend() -> str:
    """Which store holds the shopping list: "grocy" or "mealie".

    See the module docstring for the rule. Deliberately independent of whether
    the chosen backend is currently reachable: an outage degrades the page
    with an honest message rather than silently swapping the user's list.

    A thin shim over the integrations registry (FoodAssistant-pjtq): the
    rule lives in integrations.shopping.resolve_active, and both stores are
    registered ShoppingBackend inhabitants.
    """
    from ..integrations import registry
    return registry.active_name(registry.KIND_SHOPPING)


def shopping_available() -> bool:
    """True when this install has a shopping list to talk to.

    Grocy-backed shopping needs a configured Grocy (or a satellite's upstream
    link, which proxies to the server's Grocy); Mealie-backed shopping needs
    the Mealie connection. Each backend answers for itself (configured());
    this asks whichever one is active.
    """
    from ..integrations import registry
    backend = registry.active(registry.KIND_SHOPPING)
    return bool(backend.configured())


# ── Grocy rows in the Mealie wire shape ──────────────────────────────────────

def grocy_item_wire(
    row: dict,
    known_names: set[str] | None = None,
    automated_ids: set[str] | None = None,
    meals_by_id: dict[str, list[dict]] | None = None,
) -> dict:
    """One Grocy shopping_list row as a Mealie listItems entry. Pure.

    The Shopping page, the deck quick-check keys, and the HA summary all read
    the Mealie fields (id, note, display, quantity, checked, food.name), so a
    Grocy row is translated once here and every caller stays unchanged. A row
    linked to a Grocy product surfaces the product name as the food, exactly
    like a structured Mealie item.

    ``in_db`` reports whether the entry maps to an existing Grocy product
    (either via ``product_id`` or a case-insensitive match against
    ``known_names``), and ``automated`` reports whether a recurring automation
    rule added it.
    """
    note = str(row.get("note") or "").strip()
    product = str(row.get("product_name") or "").strip()
    try:
        quantity = float(row.get("amount") or 1)
    except (TypeError, ValueError):
        quantity = 1.0
    label = note or product
    if quantity and quantity != 1:
        # Mealie's display carries the amount; mirror that so "2 x Milk" reads
        # the same on either backend.
        int_qty = int(quantity) if float(quantity).is_integer() else quantity
        display = f"{int_qty} x {label}" if label else ""
    else:
        display = label
    has_pid = bool(row.get("product_id"))
    in_db = bool(has_pid or product or (known_names and label.lower() in known_names))
    list_id = row.get("shopping_list_id")
    item_id = row.get("id")
    out = {
        "id": item_id,
        "note": note or product,
        "display": display,
        "quantity": quantity,
        "checked": bool(int(row.get("done") or 0)),
        "food": {"name": product} if product else None,
        "in_db": in_db,
        "automated": bool(automated_ids and str(item_id) in automated_ids),
        "meals": list((meals_by_id or {}).get(str(item_id)) or []),
    }
    if list_id is not None:
        out["list_id"] = str(list_id)
    return out


def order_lists(lists: list[dict], order: list[str] | None = None) -> list[dict]:
    """Order wire shopping lists according to a saved list of string IDs. Pure.

    Lists present in ``order`` come first in that order; any newly created or
    unlisted lists follow in their original order.
    """
    if order is None:
        from ..config import settings
        order = list(settings.shopping_list_order or [])
    pos = {str(lid): idx for idx, lid in enumerate(order or []) if str(lid).strip()}
    return sorted(
        lists,
        key=lambda l: (0, pos[str(l["id"])]) if str(l["id"]) in pos else (1, int(l["id"]) if str(l["id"]).isdigit() else str(l["id"])),
    )


def resolve_default_list_id(
    lists: list[dict],
    preferred_id: str | None = None,
    order: list[str] | None = None,
) -> str:
    """Resolve the default store list ID from available lists. Pure.

    Honors ``preferred_id`` (or ``settings.default_shopping_list_id``) when it
    still matches an existing list; otherwise falls back to the first list in
    saved display order.
    """
    if not lists:
        return ""
    if preferred_id is None:
        from ..config import settings
        preferred_id = str(settings.default_shopping_list_id or "").strip()
    else:
        preferred_id = str(preferred_id or "").strip()
    if preferred_id:
        for lst in lists:
            if str(lst.get("id")) == preferred_id:
                return preferred_id
    ordered = order_lists(lists, order=order)
    return str(ordered[0]["id"])


def save_default_list_id(list_id: str) -> str:
    """Persist the default shopping list ID (empty string clears the override)."""
    from ..config import settings
    cleaned = str(list_id or "").strip()
    settings.save({"default_shopping_list_id": cleaned})
    return cleaned


def sort_items_wire(items: list[dict], item_order: list[str] | None = None) -> list[dict]:
    """Unchecked first, honoring saved per-list item order, then alphabetical."""
    pos = {str(iid): idx for idx, iid in enumerate(item_order or []) if str(iid).strip()}
    if not pos:
        return sorted(items, key=lambda i: (bool(i.get("checked")),
                                            str(i.get("note") or "").lower()))
    return sorted(
        items,
        key=lambda i: (
            bool(i.get("checked")),
            0 if str(i.get("id")) in pos else 1,
            pos.get(str(i.get("id")), 0),
            str(i.get("note") or "").lower(),
        ),
    )


def _saved_item_order(list_id: str) -> list[str]:
    from ..config import settings
    mapping = settings.shopping_item_order if isinstance(settings.shopping_item_order, dict) else {}
    raw = mapping.get(str(list_id))
    return [str(x) for x in raw] if isinstance(raw, list) else []


def save_item_order(list_id: str, order: list[str]) -> list[str]:
    """Persist the item order for one store list."""
    from ..config import settings
    lid = str(list_id or "").strip()
    cleaned: list[str] = []
    seen: set[str] = set()
    for raw in order or []:
        s = str(raw or "").strip()
        if s and s not in seen:
            seen.add(s)
            cleaned.append(s)
    mapping = dict(settings.shopping_item_order) if isinstance(settings.shopping_item_order, dict) else {}
    mapping[lid] = cleaned
    settings.save({"shopping_item_order": mapping})
    return cleaned


async def grocy_get_shopping(list_id: str = "", db=None) -> dict:
    """The GET /mealie/shopping payload from Grocy's list.

    Same shape as the Mealie branch: {lists, list, items}, items in the Mealie
    listItems form. A missing default list is created (Grocy installs start
    with one, but an empty database should still get a working page).
    """
    from fastapi.concurrency import run_in_threadpool
    from .grocy import GrocyClient
    from . import shopping_item_meals
    g = GrocyClient()
    default_id = await g.ensure_shopping_list()
    lists = await g.get_shopping_lists()
    wire_lists = order_lists([
        {"id": str(l["id"]), "name": l.get("name") or "Shopping list"}
        for l in lists
    ])
    selected = next((l for l in wire_lists if l["id"] == str(list_id)),
                    None) or next((l for l in wire_lists
                                   if l["id"] == str(default_id)), wire_lists[0])
    rows = await g.get_shopping_items(int(selected["id"]))
    known_names: set[str] = set()
    try:
        products = await g.get_products()
        known_names = {str(p.get("name") or "").strip().lower()
                       for p in products if p.get("name")}
    except Exception:  # noqa: BLE001 - best-effort DB flag
        known_names = set()
    meals_by_id: dict[str, list[dict]] = {}
    if db is not None:
        try:
            meals_by_id = await run_in_threadpool(
                shopping_item_meals.build_meals_map, db, rows, active_ids=None
            )
        except Exception:  # noqa: BLE001
            meals_by_id = {}
    items = sort_items_wire(
        [grocy_item_wire(r, known_names=known_names, meals_by_id=meals_by_id) for r in rows],
        item_order=_saved_item_order(selected["id"]),
    )
    return {"lists": wire_lists, "list": selected, "items": items}


async def grocy_get_all_shopping(db=None) -> dict:
    """All Grocy store shopping lists in saved order, each with its sorted items."""
    from fastapi.concurrency import run_in_threadpool
    from .grocy import GrocyClient
    from . import shopping_automations

    # Automatically apply any due shopping automations when opening the list
    if db is not None:
        try:
            if await run_in_threadpool(shopping_automations.has_due_rules, db):
                await shopping_automations.run_due_automations(db)
        except Exception:  # noqa: BLE001 - never block loading the shopping list
            pass

    g = GrocyClient()
    await g.ensure_shopping_list()
    lists = await g.get_shopping_lists()
    wire_lists = order_lists([
        {"id": str(l["id"]), "name": l.get("name") or "Shopping list"}
        for l in lists
    ])
    all_rows = await g.get_all_shopping_items()
    known_names: set[str] = set()
    try:
        products = await g.get_products()
        known_names = {str(p.get("name") or "").strip().lower()
                       for p in products if p.get("name")}
    except Exception:  # noqa: BLE001
        known_names = set()
    automated_ids: set[str] = set()
    meals_by_id: dict[str, list[dict]] = {}
    if db is not None:
        from . import shopping_item_meals
        active_ids = {str(r.get("id")) for r in all_rows if r.get("id") is not None}
        try:
            automated_ids = await run_in_threadpool(
                shopping_automations.get_automated_item_ids, db, active_ids
            )
        except Exception:  # noqa: BLE001
            automated_ids = set()
        try:
            meals_by_id = await run_in_threadpool(
                shopping_item_meals.build_meals_map, db, all_rows, active_ids=active_ids
            )
        except Exception:  # noqa: BLE001
            meals_by_id = {}
    by_list: dict[str, list[dict]] = {l["id"]: [] for l in wire_lists}
    for row in all_rows:
        lid = str(row.get("shopping_list_id") or "")
        if lid in by_list:
            by_list[lid].append(
                grocy_item_wire(
                    row,
                    known_names=known_names,
                    automated_ids=automated_ids,
                    meals_by_id=meals_by_id,
                )
            )
    result_lists = [
        {
            "id": l["id"],
            "name": l["name"],
            "items": sort_items_wire(by_list[l["id"]], item_order=_saved_item_order(l["id"])),
        }
        for l in wire_lists
    ]
    return {
        "lists": result_lists,
        "default_list_id": resolve_default_list_id(wire_lists),
    }


def save_list_order(order: list[str]) -> list[str]:
    """Persist the display order of shopping lists (store IDs as strings)."""
    from ..config import settings
    cleaned: list[str] = []
    seen: set[str] = set()
    for raw in order or []:
        s = str(raw or "").strip()
        if s and s not in seen:
            seen.add(s)
            cleaned.append(s)
    settings.save({"shopping_list_order": cleaned})
    return cleaned


async def grocy_record_done_to_pending(list_id: str, db) -> dict:
    """Move all checked-off Grocy shopping items into the Pending inbox and clear them.

    Items matching an existing Grocy product (by product_id or case-insensitive
    name) carry their Grocy product link, unit, default location, group category,
    and default best-by days into Pending — the same shape a barcode scan produces.
    Free-form items still land cleanly in Pending with category/expiry defaults so
    the user can review and commit them from Scan or Pending.
    """
    from datetime import date, timedelta
    from fastapi.concurrency import run_in_threadpool

    from ..models.db_models import PendingItem
    from ..models.food import FoodCategory, FoodItem, StorageType
    from ..storage_categories import classify_location
    from .defaults import apply_defaults
    from .grocy import GrocyClient

    g = GrocyClient()
    lid = int(list_id) if str(list_id or "").strip() else await g.ensure_shopping_list()
    rows = await g.get_shopping_items(lid)
    done_rows = [r for r in rows if r.get("done")]
    if not done_rows:
        return {"ok": True, "recorded": 0, "cleared": 0, "items": []}

    products = await g.get_products()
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

    async def _safe_map(path: str) -> dict[int, str]:
        try:
            entries = await g._cached_list(path)
        except Exception:  # noqa: BLE001
            return {}
        out: dict[int, str] = {}
        for e in entries or []:
            try:
                out[int(e["id"])] = str(e.get("name") or "").strip()
            except (KeyError, TypeError, ValueError):
                continue
        return out

    units_by_id = await _safe_map("/objects/quantity_units")
    locs_by_id = await _safe_map("/objects/locations")
    groups_by_id = await _safe_map("/objects/product_groups")

    prepared: list[tuple[int, dict]] = []
    for row in done_rows:
        row_id = int(row["id"])
        note = str(row.get("note") or "").strip()
        product_name = str(row.get("product_name") or "").strip()
        try:
            qty = float(row.get("amount") or 1.0)
            if qty <= 0:
                qty = 1.0
        except (TypeError, ValueError):
            qty = 1.0

        prod = None
        raw_pid = row.get("product_id")
        if raw_pid:
            try:
                prod = by_id.get(int(raw_pid))
            except (TypeError, ValueError):
                prod = None
        if prod is None:
            lookup_key = (note or product_name).lower()
            if lookup_key:
                prod = by_name.get(lookup_key)

        name = (str(prod.get("name") or "").strip() if prod else "") or note or product_name
        if not name:
            continue

        unit = "item"
        grocy_product_id = None
        grocy_location_id = None
        grocy_location = None
        cat = None
        storage = None
        best_by_date = None
        best_by_source = None

        if prod is not None:
            grocy_product_id = int(prod["id"])
            try:
                qu_id = int(prod["qu_id_stock"]) if prod.get("qu_id_stock") else None
            except (TypeError, ValueError):
                qu_id = None
            if qu_id and units_by_id.get(qu_id):
                unit = units_by_id[qu_id]
            try:
                loc_id = int(prod["location_id"]) if prod.get("location_id") else None
            except (TypeError, ValueError):
                loc_id = None
            if loc_id:
                grocy_location_id = loc_id
                loc_name = locs_by_id.get(loc_id) or ""
                if loc_name:
                    grocy_location = loc_name
                    bucket = classify_location(loc_name)
                    bucket = "dry" if bucket == "pantry" else bucket
                    if bucket in StorageType._value2member_map_:
                        storage = StorageType(bucket)
            try:
                grp_id = int(prod["product_group_id"]) if prod.get("product_group_id") else None
            except (TypeError, ValueError):
                grp_id = None
            if grp_id and groups_by_id.get(grp_id):
                gname = groups_by_id[grp_id].lower()
                for c in FoodCategory:
                    if c.value.lower() == gname:
                        cat = c
                        break
            try:
                days = int(prod.get("default_best_before_days") or 0)
            except (TypeError, ValueError):
                days = 0
            if days > 0:
                best_by_date = date.today() + timedelta(days=days)
                best_by_source = "default"

        prepared.append((row_id, {
            "name": name,
            "quantity": qty,
            "unit": unit,
            "category": cat,
            "storage_type": storage,
            "best_by_date": best_by_date,
            "best_by_source": best_by_source,
            "grocy_product_id": grocy_product_id,
            "grocy_location_id": grocy_location_id,
            "grocy_location": grocy_location,
        }))

    def _insert_pending() -> list[str]:
        names: list[str] = []
        for _row_id, info in prepared:
            fi_kwargs = {
                "name": info["name"],
                "quantity": info["quantity"],
                "unit": info["unit"],
            }
            if info["category"] is not None:
                fi_kwargs["category"] = info["category"]
            if info["storage_type"] is not None:
                fi_kwargs["storage_type"] = info["storage_type"]
            if info["best_by_date"] is not None:
                fi_kwargs["best_by_date"] = info["best_by_date"]
                fi_kwargs["best_by_source"] = info["best_by_source"]
            item = apply_defaults(
                FoodItem(**fi_kwargs),
                db,
                infer_storage=(info["storage_type"] is None),
                grocy_product_id=info["grocy_product_id"],
            )
            db.add(PendingItem(
                name=item.name,
                quantity=item.quantity or 1.0,
                unit=item.unit or "item",
                category=item.category.value,
                storage_type=item.storage_type.value,
                best_by_date=item.best_by_date.isoformat() if item.best_by_date else None,
                best_by_source=item.best_by_source,
                grocy_product_id=info["grocy_product_id"],
                grocy_location_id=info["grocy_location_id"],
                grocy_location=info["grocy_location"],
                lookup_failed=0,
                enriching=0,
                source="shopping",
            ))
            names.append(item.name)
        db.commit()
        return names

    recorded_names = await run_in_threadpool(_insert_pending)

    cleared = 0
    for row_id, _info in prepared:
        await g.delete_shopping_item(row_id)
        cleared += 1

    return {
        "ok": True,
        "recorded": len(recorded_names),
        "cleared": cleared,
        "items": recorded_names,
    }


async def grocy_add_item(list_id: str, note: str, quantity: float = 1.0) -> dict:
    """Add one line to the Grocy list, product-linked when the text names a
    product the inventory already knows (a nicety: Grocy then shows it as the
    real product). Returns {"id": ...} like the Mealie branch."""
    from .grocy import GrocyClient
    g = GrocyClient()
    lid = int(list_id) if str(list_id).strip() else await g.ensure_shopping_list()
    product_id = None
    try:
        product_id = await g.product_id_by_name(note)
    except Exception:  # noqa: BLE001 - linking is optional, adding is not
        product_id = None
    result = await g.add_shopping_item(lid, note, quantity, product_id=product_id)
    return {"id": result.get("created_object_id")}


async def grocy_unchecked_items() -> tuple[list[dict], str]:
    """(unchecked items in wire shape, list name) for the default Grocy list.

    Backs the HA summary and the deck count; raises GrocyError upward so each
    caller keeps its own degrade behavior.
    """
    from .grocy import GrocyClient
    g = GrocyClient()
    lists = await g.get_shopping_lists()
    if not lists:
        return [], ""
    default_id = resolve_default_list_id(lists)
    chosen = next((l for l in lists if str(l["id"]) == default_id), lists[0])
    rows = await g.get_shopping_items(int(chosen["id"]))
    items = [grocy_item_wire(r) for r in rows]
    return ([i for i in items if not i["checked"]],
            chosen.get("name") or "Shopping list")


async def grocy_suggest_products(prefix: str, limit: int = 8) -> list[str]:
    """Product names for the quick-add typeahead, from Grocy's catalog.

    Prefix hits first, then names that merely contain the text, each group
    alphabetical: the same ordering the Mealie foods typeahead uses.
    """
    key = (prefix or "").strip().lower()
    if not key:
        return []
    from .grocy import GrocyClient
    products = await GrocyClient().get_products()
    names = sorted({str(p.get("name") or "").strip()
                    for p in products if p.get("name")}, key=str.lower)
    starts = [n for n in names if n.lower().startswith(key)]
    contains = [n for n in names if key in n.lower()
                and not n.lower().startswith(key)]
    return (starts + contains)[: max(1, limit)]


# ── Backend-agnostic helpers shared by the quick-add surfaces ────────────────

async def quick_add(item: str, quantity: float = 1.0) -> str:
    """Add one item to the active shopping list, whichever backend holds it.

    Used by the scanner shopping mode and the Start Page / deck quick-add key.
    Returns the name of the list the item landed on. Raises the backend's own
    error (GrocyError / MealieError / ValueError) for the caller to report.
    A thin shim over the shopping seam (FoodAssistant-pjtq): the two branch
    bodies live on the ShoppingBackend inhabitants, unchanged.
    """
    from ..integrations import registry
    backend = registry.active(registry.KIND_SHOPPING)
    return await backend.quick_add(item, quantity)


async def autocheck(item_name: str) -> None:
    """Check off shopping items that token-match a just-stocked item name.

    Backs the barcode_autocheck_shopping setting: adding an item to inventory
    ticks it off the list, on whichever backend holds the list (a thin shim
    over the shopping seam, FoodAssistant-pjtq).
    """
    from ..integrations import registry
    backend = registry.active(registry.KIND_SHOPPING)
    await backend.autocheck(item_name)
