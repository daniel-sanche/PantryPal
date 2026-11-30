"""Storage-category registry.

A single source of truth for the inventory dashboard buckets, the move-item
targets, and the Grocy-location classifier. There are four built-in categories
(any of which may be disabled via `disabled_storage_categories`) plus any
number of user-defined custom ones (e.g. "Deep Freeze", "Garage Fridge") stored
in settings.json under `custom_storage_categories`.

Each category is a dict with:
  key          dashboard bucket id (slug; stable identifier)
  label        display name shown on the panel header / move button
  icon         Bootstrap-icon class, e.g. "bi-snow"
  color        accent/text colour (hex)
  bg           panel-header background colour (hex)
  location     Grocy location name items in this bucket live in
  match        case-insensitive substrings used to classify a Grocy location
               name into this bucket
  storage_type optional shelf-life storage kind ("refrigerated", "frozen",
               "room_temp", "dry", or "" for generic/no date adjustment)
  custom       False for built-ins, True for user-defined
"""
import re

from .config import settings

# Valid shelf-life storage kinds (matching FoodItem / ExpiryDefault storage_type).
VALID_STORAGE_TYPES = ("refrigerated", "frozen", "room_temp", "dry")
_VALID_STORAGE_TYPE_SET = frozenset(VALID_STORAGE_TYPES)

# Built-in categories. Order is the dashboard display order. `match` keywords
# are mutually exclusive across the built-ins, so their relative order is safe.
BUILTIN_CATEGORIES = [
    {"key": "refrigerated", "label": "Fridge", "icon": "bi-thermometer-low",
     "color": "#74c0fc", "bg": "#0d3b5e", "location": "Refrigerator",
     "match": ["refriger", "fridge"], "storage_type": "refrigerated"},
    {"key": "frozen", "label": "Freezer", "icon": "bi-snow",
     "color": "#a5b4fc", "bg": "#1a1a4d", "location": "Freezer",
     "match": ["freezer", "frozen"], "storage_type": "frozen"},
    {"key": "room_temp", "label": "Room Temp / Counter", "icon": "bi-sun",
     "color": "#ffa94d", "bg": "#3b2100", "location": "Counter / Room Temp",
     "match": ["counter", "room"], "storage_type": "room_temp"},
    {"key": "pantry", "label": "Pantry / Dry Storage", "icon": "bi-box-seam",
     "color": "#69db7c", "bg": "#1a2e10", "location": "Pantry / Dry Storage",
     "match": ["pantry", "dry"], "storage_type": "dry"},
]

# Catch-all bucket for stock in Grocy locations that match no category.
OTHER = {"key": "other", "label": "Other / Unsorted", "icon": "bi-box",
         "color": "#adb5bd", "bg": "#2a2a33", "location": "", "match": [],
         "storage_type": ""}

_BUILTIN_ONLY_KEYS = {c["key"] for c in BUILTIN_CATEGORIES}
_BUILTIN_KEYS = _BUILTIN_ONLY_KEYS | {"other"}
_BUILTIN_BY_KEY = {c["key"]: c for c in BUILTIN_CATEGORIES}
_BUILTIN_STORAGE_TYPE = {c["key"]: c["storage_type"] for c in BUILTIN_CATEGORIES}
_DEFAULT_COLOR = "#adb5bd"
_DEFAULT_BG = "#2a2a33"
_DEFAULT_ICON = "bi-box"
_SLUG_RE = re.compile(r"[^a-z0-9]+")

_STORAGE_FALLBACK_ORDER: dict[str, tuple[str, ...]] = {
    "refrigerated": ("refrigerated", "dry", "room_temp", "frozen"),
    "frozen":       ("frozen", "refrigerated", "dry", "room_temp"),
    "room_temp":    ("room_temp", "dry", "refrigerated", "frozen"),
    "dry":          ("dry", "room_temp", "refrigerated", "frozen"),
}

_DEFAULT_LOCATIONS_BY_TYPE: dict[str, str] = {
    "refrigerated": "Refrigerator",
    "frozen":       "Freezer",
    "room_temp":    "Counter / Room Temp",
    "dry":          "Pantry / Dry Storage",
}


def _slug(name: str) -> str:
    return _SLUG_RE.sub("_", name.strip().lower()).strip("_")


def _normalize_storage_type(raw) -> str:
    val = str(raw or "").strip().lower()
    if val == "pantry":
        val = "dry"
    return val if val in _VALID_STORAGE_TYPE_SET else ""


def normalize_disabled_builtins(raw) -> list[str]:
    """Keep only valid built-in keys, de-duplicated in registry order."""
    if isinstance(raw, str):
        items = [s.strip().lower() for s in raw.split(",") if s.strip()]
    elif isinstance(raw, (list, tuple, set)):
        items = [str(s).strip().lower() for s in raw if str(s).strip()]
    else:
        items = []
    wanted = set(items) & _BUILTIN_ONLY_KEYS
    return [c["key"] for c in BUILTIN_CATEGORIES if c["key"] in wanted]


def disabled_builtins() -> set[str]:
    """Set of built-in category keys disabled in settings."""
    return set(normalize_disabled_builtins(
        getattr(settings, "disabled_storage_categories", None)))


def builtin_categories_for_editor() -> list[dict]:
    """All four built-in categories with their current disabled state for Settings."""
    disabled = disabled_builtins()
    return [{**c, "custom": False, "disabled": c["key"] in disabled}
            for c in BUILTIN_CATEGORIES]


def normalize_category_order(raw, valid_keys: set[str] | None = None) -> list[str]:
    """Normalize an ordered list of category keys (preserving order, deduplicated)."""
    if isinstance(raw, str):
        items = [s.strip() for s in raw.split(",") if s.strip()]
    elif isinstance(raw, (list, tuple)):
        items = [str(s).strip() for s in raw if str(s).strip()]
    else:
        items = []
    out: list[str] = []
    seen: set[str] = set()
    for k in items:
        if k in seen:
            continue
        if valid_keys is not None and k not in valid_keys:
            continue
        seen.add(k)
        out.append(k)
    return out


def _apply_order(items: list[dict]) -> list[dict]:
    """Sort ``items`` (each having a ``key``) by saved storage_category_order,
    appending any unlisted items in their incoming order."""
    saved = normalize_category_order(getattr(settings, "storage_category_order", None))
    if not saved:
        return items
    by_key = {c["key"]: c for c in items}
    ordered = [by_key[k] for k in saved if k in by_key]
    seen = {c["key"] for c in ordered}
    ordered.extend(c for c in items if c["key"] not in seen)
    return ordered


def normalize_unified_categories(raw) -> list[dict]:
    """Coerce a unified list of storage categories into clean category dicts.

    Every category (whether originally a starter built-in or user-added) is
    treated uniformly: it may be renamed, recolored, re-typed, reordered, or
    removed. Blank labels and reserved key ``other`` are skipped; duplicate
    keys are disambiguated with a numeric suffix so no row is silently lost.
    """
    out: list[dict] = []
    seen: set[str] = {"other"}
    for entry in raw or []:
        if not isinstance(entry, dict):
            continue
        label = str(entry.get("label") or entry.get("name") or "").strip()
        if not label:
            continue
        base_key = _slug(str(entry.get("key") or label))
        if not base_key or base_key == "other":
            base_key = _slug(label) or "area"
        key = base_key
        suffix = 2
        while key in seen:
            key = f"{base_key}_{suffix}"
            suffix += 1
        seen.add(key)

        starter = _BUILTIN_BY_KEY.get(key)
        location = str(entry.get("location") or label).strip() or label
        match = entry.get("match")
        if isinstance(match, str):
            match = [m.strip() for m in match.split(",")]
        match_list = [str(m).strip().lower() for m in (match or []) if str(m).strip()]
        if location.lower() not in match_list:
            match_list.insert(0, location.lower())
        if label.lower() not in match_list:
            match_list.append(label.lower())

        storage_type = _normalize_storage_type(entry.get("storage_type"))
        default_bg = starter["bg"] if starter else _DEFAULT_BG
        default_color = starter["color"] if starter else _DEFAULT_COLOR
        default_icon = starter["icon"] if starter else _DEFAULT_ICON
        out.append({
            "key": key,
            "label": label,
            "icon": str(entry.get("icon") or default_icon).strip() or default_icon,
            "color": str(entry.get("color") or default_color).strip() or default_color,
            "bg": str(entry.get("bg") or default_bg).strip() or default_bg,
            "location": location,
            "match": match_list,
            "storage_type": storage_type,
            "custom": key not in _BUILTIN_ONLY_KEYS,
        })
    return out


def default_categories() -> list[dict]:
    """The 4 starter storage categories (used for fresh installs and Reset)."""
    return [{**c, "match": list(c["match"]), "custom": False} for c in BUILTIN_CATEGORIES]


def editor_categories() -> list[dict]:
    """All storage categories in display order for the unified Settings editor."""
    return all_categories()


def _normalize_custom(raw) -> list[dict]:
    """Coerce stored custom-category entries into full category dicts.

    Tolerant of partial/hand-edited input: a bare {"label": "Wine Cellar"}
    becomes a usable category. Entries with no label, a blank key, or a key
    that collides with a built-in or an earlier custom one are skipped so a
    bad row can never shadow a built-in or crash the dashboard.
    """
    out: list[dict] = []
    seen = set(_BUILTIN_KEYS)
    for entry in raw or []:
        if not isinstance(entry, dict):
            continue
        label = str(entry.get("label") or entry.get("name") or "").strip()
        if not label:
            continue
        key = str(entry.get("key") or _slug(label)).strip()
        if not key or key in seen:
            continue
        seen.add(key)
        location = str(entry.get("location") or label).strip()
        match = entry.get("match")
        if isinstance(match, str):
            match = [m.strip() for m in match.split(",")]
        match = [str(m).strip().lower() for m in (match or []) if str(m).strip()]
        if not match:
            match = [location.lower()]
        storage_type = _normalize_storage_type(entry.get("storage_type"))
        out.append({
            "key": key,
            "label": label,
            "icon": str(entry.get("icon") or _DEFAULT_ICON).strip(),
            "color": str(entry.get("color") or _DEFAULT_COLOR).strip(),
            "bg": str(entry.get("bg") or _DEFAULT_BG).strip(),
            "location": location,
            "match": match,
            "storage_type": storage_type,
            "custom": True,
        })
    return out


def custom_categories() -> list[dict]:
    """User-defined categories from settings (validated/normalized)."""
    unified = getattr(settings, "storage_categories", None)
    if unified is not None:
        return [c for c in normalize_unified_categories(unified) if c["custom"]]
    return _normalize_custom(getattr(settings, "custom_storage_categories", None))


def all_categories() -> list[dict]:
    """Active storage categories in saved display order.

    Uses ``settings.storage_categories`` once saved from the unified editor;
    otherwise derives seamlessly from legacy built-ins + disabled + customs.
    """
    unified = getattr(settings, "storage_categories", None)
    if unified is not None:
        return normalize_unified_categories(unified)
    disabled = disabled_builtins()
    builtins = [{**c, "match": list(c["match"]), "custom": False} for c in BUILTIN_CATEGORIES
                if c["key"] not in disabled]
    return _apply_order(builtins + _normalize_custom(getattr(settings, "custom_storage_categories", None)))


def category_keys() -> list[str]:
    """Bucket keys for the dashboard, in display order (no 'other')."""
    return [c["key"] for c in all_categories()]


def storable(cat: dict) -> dict:
    """The user-facing subset of a category to persist in settings.json."""
    out = {k: cat[k] for k in ("key", "label", "icon", "color", "bg", "location", "match")}
    st = _normalize_storage_type(cat.get("storage_type"))
    if st:
        out["storage_type"] = st
    return out


def default_category_for_storage_type(storage_type: str | None) -> dict | None:
    """First active category in display order matching ``storage_type``.

    When no active category carries that exact storage type (e.g. Room Temp
    was removed), falls back along ``_STORAGE_FALLBACK_ORDER`` (Room Temp ->
    Dry) so newly added items still land in an active panel.
    """
    st = _normalize_storage_type(storage_type)
    cats = all_categories()
    if not cats:
        return None
    for candidate in _STORAGE_FALLBACK_ORDER.get(st, (st,)):
        if not candidate:
            continue
        for c in cats:
            if c.get("storage_type") == candidate:
                return c
    return cats[0]


def default_location_for_storage_type(storage_type: str | None) -> str:
    """Grocy location name for newly imported items of ``storage_type``."""
    cat = default_category_for_storage_type(storage_type)
    if cat and cat.get("location"):
        return cat["location"]
    st = _normalize_storage_type(storage_type)
    return _DEFAULT_LOCATIONS_BY_TYPE.get(st, "Pantry / Dry Storage")


def default_type_owners() -> dict[str, str]:
    """Map each storage_type to the key of the first active category with that
    exact storage_type (used to show 'Default for ...' badges in Settings)."""
    owners: dict[str, str] = {}
    for c in all_categories():
        st = c.get("storage_type")
        if st and st not in owners:
            owners[st] = c["key"]
    return owners


def location_for(key: str) -> str | None:
    """Grocy location name for a bucket key, or None if unknown.

    Falls back to BUILTIN_CATEGORIES even when a starter panel is absent, so
    internal freeze/thaw and Grocy location helpers stay safe.
    """
    for c in all_categories():
        if c["key"] == key:
            return c["location"]
    for c in BUILTIN_CATEGORIES:
        if c["key"] == key:
            return c["location"]
    return None


def storage_type_for_bucket(bucket: str | None) -> str | None:
    """Shelf-life storage kind for a bucket key, or None."""
    key = (bucket or "").strip()
    if not key or key == "other":
        return None
    for c in all_categories():
        if c["key"] == key:
            return c["storage_type"] or None
    if key in _BUILTIN_STORAGE_TYPE:
        return _BUILTIN_STORAGE_TYPE[key]
    return None


def is_freezer_location_name(name: str) -> bool:
    """True when ``name`` matches any category configured with
    ``storage_type == 'frozen'`` or Grocy's built-in freezer location."""
    low = (name or "").strip().lower()
    if not low:
        return False
    for c in all_categories():
        if c.get("storage_type") == "frozen":
            if c["location"].strip().lower() == low or c["label"].strip().lower() == low:
                return True
    frozen_loc = (location_for("frozen") or "").strip().lower()
    if frozen_loc and low == frozen_loc:
        return True
    return False


def classify_location(loc_name: str) -> str:
    """Map a Grocy location name to an active bucket key, falling back to 'other'.

    1. Exact match on ``location`` or ``label`` wins first (in display order).
    2. Otherwise substring keyword match, preferring longer/more-specific
       keywords first (so "deep freeze" beats "freeze" regardless of order),
       with display order breaking ties.
    """
    low = (loc_name or "").strip().lower()
    if not low:
        return "other"
    cats = all_categories()
    for c in cats:
        if c["location"].lower() == low or c["label"].lower() == low:
            return c["key"]
    best_key = None
    best_rank = None
    for idx, c in enumerate(cats):
        for kw in c["match"]:
            if kw and kw in low:
                rank = (-len(kw), 0 if c.get("custom") else 1, idx)
                if best_rank is None or rank < best_rank:
                    best_rank = rank
                    best_key = c["key"]
    return best_key or "other"
