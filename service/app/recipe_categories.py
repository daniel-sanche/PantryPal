"""Recipe-category registry and normalization helpers.

Drives the customizable category tabs on /ui/recipes and the category picker in
the recipe editor. Categories live in settings.json under `recipe_categories`
(ordered list of display names) and `recipe_default_category` (which tab opens
first, defaulting to "Dinner").
"""
import re

from .config import settings

DEFAULT_RECIPE_CATEGORIES = ["Dinner", "Breakfast", "Lunch", "Snacks", "Baking"]
_RESERVED_LOWER = {"all", "uncategorized"}


def normalize_recipe_categories(raw) -> list[str]:
    """Clean a list (or comma-separated string) of recipe category labels.

    Strips whitespace, drops blanks and reserved tab names ("All",
    "Uncategorized"), and de-duplicates case-insensitively while preserving
    order.
    """
    if isinstance(raw, str):
        items = [s.strip() for s in raw.split(",")]
    elif isinstance(raw, (list, tuple)):
        items = [str(s or "").strip() for s in raw]
    else:
        items = []
    out: list[str] = []
    seen: set[str] = set()
    for name in items:
        if not name:
            continue
        low = name.lower()
        if low in _RESERVED_LOWER or low in seen:
            continue
        seen.add(low)
        out.append(name[:40])
    return out


def configured_recipe_categories() -> list[str]:
    """User-configured recipe categories (ordered), falling back to defaults
    only when the setting itself is None."""
    raw = getattr(settings, "recipe_categories", None)
    if raw is None:
        return list(DEFAULT_RECIPE_CATEGORIES)
    return normalize_recipe_categories(raw)


def normalize_default_category(raw: str | None, categories: list[str]) -> str:
    """Resolve a requested default tab against ``categories`` (or "All")."""
    val = str(raw or "").strip()
    if val.lower() == "all":
        return "All"
    for c in categories:
        if c.lower() == val.lower():
            return c
    return categories[0] if categories else "All"


def default_recipe_category() -> str:
    """Which tab opens first on /ui/recipes and /ui/cook."""
    cats = configured_recipe_categories()
    return normalize_default_category(
        getattr(settings, "recipe_default_category", "Dinner"), cats
    )


# Keyword rules for matching external ("From the Web") recipes from TheMealDB,
# Spoonacular, or catalogs against common recipe categories.
_EXTERNAL_CATEGORY_KEYWORDS: dict[str, tuple[str, ...]] = {
    "breakfast": (
        "breakfast", "brunch", "pancake", "waffle", "omelet", "omelette",
        "muffin", "oatmeal", "frittata", "crepe", "french toast", "scrambled",
        "eggs benedict", "granola", "smoothie", "porridge", "hash brown",
    ),
    "baking": (
        "baking", "baked", "dessert", "cake", "cakes", "cookie", "cookies",
        "muffin", "muffins", "bread", "pie", "pies", "tart", "tarts", "pastry",
        "brownie", "brownies", "scone", "scones", "cupcake", "cupcakes",
        "biscuit", "biscuits", "loaf", "cobbler", "crumble", "brioche",
        "cinnamon roll", "dinner roll",
    ),
    "snacks": (
        "snack", "starter", "appetizer", "finger food", "dip", "nacho",
        "wings", "bruschetta", "hummus", "salsa", "guacamole", "popcorn",
        "chips", "bite", "trail mix", "quesadilla", "spring roll", "crostini",
    ),
    "lunch": (
        "lunch", "salad", "sandwich", "wrap", "soup", "burger", "taco",
        "burrito", "bowl", "pasta", "noodle", "quesadilla", "flatbread",
        "side", "starter", "vegetarian", "vegan", "chicken", "seafood",
        "panini", "melt", "chili", "ramen",
    ),
    "dinner": (
        "dinner", "main course", "main dish", "entree", "supper",
        "beef", "chicken", "pork", "lamb", "goat", "seafood", "pasta",
        "vegetarian", "vegan", "miscellaneous", "casserole", "curry",
        "stew", "roast", "stir-fry", "stir fry", "steak", "lasagna",
        "chili", "taco", "burrito", "burger", "pizza", "risotto",
    ),
}

# Pure non-dinner web categories excluded from "Dinner" unless the recipe also
# explicitly carries a dinner/main tag.
_DINNER_EXCLUDE_CATS = {"breakfast", "dessert", "starter", "side", "snack"}


def _recipe_cat_list(recipe: dict) -> list[str]:
    raw = recipe.get("categories") or recipe.get("recipeCategory") or []
    out: list[str] = []
    for c in raw:
        name = (c.get("name") if isinstance(c, dict) else str(c or "")).strip()
        if name:
            out.append(name)
    return out


def matches_category(recipe: dict, category: str, *, is_external: bool = False) -> bool:
    """Whether ``recipe`` matches ``category`` (or always True for All/blank)."""
    cat = str(category or "").strip()
    if not cat or cat.lower() == "all":
        return True
    low = cat.lower()
    cats = _recipe_cat_list(recipe)
    cats_lower = {c.lower() for c in cats}

    if not is_external:
        if low == "__uncategorized__":
            return len(cats) == 0
        return low in cats_lower

    # External ("From the Web") recipes: inspect structured categories, tags,
    # description (e.g. TheMealDB "Italian, Pasta"), cuisine, and name.
    if low == "__uncategorized__":
        return False
    if low in cats_lower:
        return True

    tags = [str(t or "").strip().lower() for t in (recipe.get("tags") or [])]
    hay = " ".join([
        str(recipe.get("name") or ""),
        str(recipe.get("description") or ""),
        str(recipe.get("cuisine") or ""),
        *cats,
        *tags,
    ]).lower()

    if low == "dinner":
        # Exclude pure breakfast/dessert/starter/side web items unless explicitly dinner/main.
        if (cats_lower & _DINNER_EXCLUDE_CATS) and not (cats_lower & {"dinner", "main course", "main dish"}):
            return False
        if any(f", {ex}" in hay or hay.startswith(ex) for ex in ("breakfast", "dessert")):
            if "dinner" not in hay and "main course" not in hay:
                return False

    keywords = _EXTERNAL_CATEGORY_KEYWORDS.get(low)
    if keywords:
        return any(re.search(r"\b" + re.escape(kw) + r"\b", hay) for kw in keywords)
    return bool(re.search(r"\b" + re.escape(low) + r"\b", hay))


def filter_recipes_by_category(
    recipes: list[dict], category: str, *, is_external: bool = False
) -> list[dict]:
    """Filter a list of local or external recipes to those matching ``category``."""
    cat = str(category or "").strip()
    if not cat or cat.lower() == "all":
        return list(recipes)
    return [r for r in recipes if matches_category(r, cat, is_external=is_external)]
