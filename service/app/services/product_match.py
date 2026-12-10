"""Match newly scanned branded product names against existing generic pantry products.

Combines three complementary signals so branded barcode lookups (e.g.
"Kirkland Signature Organic Whole Milk 1 Gallon", "Philadelphia Original",
"Hellmann's Real Mayonnaise", "Kraft Dinner") reliably suggest matching
generic items already in your Grocy database:

  1. Token & head-noun matching against both the product title and Open Food
     Facts ``generic_name`` / category tags (``extra_text``).
  2. Curated grocery synonyms & implied food-type tokens (e.g. mayo <->
     mayonnaise, reduced fat <-> 2%, garbanzo <-> chickpea, cheddar -> cheese).
  3. Optional LLM semantic matching (``llm_match_existing_products``) when an
     AI provider is configured and deterministic matching finds no exact hit.

Pure matching helpers never touch I/O and are straightforward to unit-test.
"""
from __future__ import annotations

import logging
import re
from typing import Iterable

logger = logging.getLogger(__name__)

# Size / packaging tokens like "16oz", "1.5l", "400g", "12-pack", "2lb", "100ml".
_SIZE_RE = re.compile(
    r"\b\d+(?:[.,/]\d+)?\s*(?:fl\.?\s*oz|oz|lb|lbs|kg|g|mg|ml|l|qt|pt|gal|ct|pk|pack|count|pc|pcs|ea|each|x)\b",
    re.IGNORECASE,
)
# Keep percent-fat tokens like "2%" and "1%" intact alongside normal words.
_WORD_RE = re.compile(r"\d+%|[a-z0-9]+")

# Packaging / filler words stripped from token matching.
_STOP_WORDS = frozenset({
    "a", "an", "and", "the", "of", "in", "with", "for", "by", "from", "to", "or",
    "oz", "fl", "lb", "lbs", "g", "kg", "ml", "l", "qt", "pt", "gal", "gallon",
    "quart", "pint", "liter", "litre", "ct", "pk", "pack", "count", "size",
    "can", "jar", "bottle", "box", "bag", "carton", "pouch", "tub", "cup",
    "cups", "tin", "container", "family", "value", "club", "bonus", "net", "wt",
})

# Generic adjectives/modifiers that must never stand alone as a 1-word match.
_MODIFIER_ONLY = frozenset({
    "organic", "natural", "fresh", "classic", "original", "traditional", "homestyle",
    "premium", "select", "choice", "best", "fine", "pure", "real", "grade",
    "sweet", "unsweetened", "sweetened", "salted", "unsalted", "lightly", "low",
    "reduced", "fat", "free", "zero", "diet", "lite", "light", "extra", "virgin",
    "rich", "creamy", "crunchy", "smooth", "chunky", "plain", "whole", "skim",
    "part", "half", "double", "triple", "mini", "small", "medium", "large", "jumbo",
    "giant", "petite", "baby", "thick", "thin", "cut", "sliced", "diced", "chopped",
    "minced", "crushed", "ground", "shredded", "grated", "halves", "pieces",
    "frozen", "dried", "canned", "roasted", "toasted", "smoked", "baked", "raw",
    "cooked", "instant", "quick", "ready", "hot", "mild", "spicy", "sharp", "aged",
    "white", "red", "green", "black", "brown", "yellow", "golden", "blue", "dark",
    "pink", "wild", "style", "brand", "signature", "great", "good", "1%", "2%",
})

# Phrase-level canonical rewrites applied before tokenization so regional names,
# abbreviations, and common grocery equivalents normalize to identical tokens.
_PHRASE_SYNONYMS: tuple[tuple[re.Pattern[str], str], ...] = tuple(
    (re.compile(rf"\b{pat}\b", re.IGNORECASE), repl)
    for pat, repl in (
        (r"extra\s+virgin\s+olive\s+oil", "evoo olive oil"),
        (r"evoo", "evoo olive oil"),
        (r"mac\s*(?:&|and|n)\s*cheese", "macaroni cheese"),
        (r"macaroni\s*(?:&|and)\s*cheese", "macaroni cheese"),
        (r"kraft\s+dinner", "macaroni cheese"),
        (r"half\s*(?:&|and)\s*half", "halfandhalf"),
        (r"heavy\s+whipping\s+cream", "heavy cream"),
        (r"whipping\s+cream", "heavy cream"),
        (r"all[\s-]+purpose\s+flour", "allpurpose flour"),
        (r"a\.?p\.?\s+flour", "allpurpose flour"),
        (r"confectioners?\s+sugar", "powdered sugar"),
        (r"icing\s+sugar", "powdered sugar"),
        (r"bicarbonate\s+of\s+soda", "baking soda"),
        (r"corn\s+starch", "cornstarch"),
        (r"garbanzo\s+beans?", "chickpea"),
        (r"green\s+onions?", "scallion"),
        (r"spring\s+onions?", "scallion"),
        (r"sweet\s+peppers?", "bell pepper"),
        (r"reduced[\s-]+fat", "2%"),
        (r"low[\s-]+fat", "1%"),
        (r"fat[\s-]+free", "skim"),
        (r"non[\s-]?fat", "skim"),
        (r"frank'?s\s+red\s*hot", "hot sauce"),
        (r"red\s*hot", "hot sauce"),
        (r"peanut\s+butters?", "peanut butter"),
        (r"vegetable\s+oil", "veg oil"),
        (r"canola\s+oil", "canola oil"),
        (r"rapeseed\s+oil", "canola oil"),
        (r"parmigiano[\s-]+reggiano", "parmesan"),
    )
)

# Single-word canonical equivalents applied after stemming.
_TOKEN_SYNONYMS: dict[str, str] = {
    "mayo": "mayonnaise",
    "catsup": "ketchup",
    "garbanzo": "chickpea",
    "coriander": "cilantro",
    "capsicum": "bellpepper",
    "courgette": "zucchini",
    "aubergine": "eggplant",
    "rocket": "arugula",
    "bbq": "barbecue",
    "parmigiano": "parmesan",
    "shoyu": "soy",
    "tamari": "soy",
    "stock": "broth",
    "rapeseed": "canola",
    "sriracha": "hotsauce",
    "tabasco": "hotsauce",
    "pb": "peanutbutter",
}

# Named cheese varieties that imply "cheese" even when the label omits it
# (e.g. "Tillamook Sharp Cheddar" -> matches "Cheddar Cheese").
_CHEESE_VARIETIES = frozenset({
    "cheddar", "mozzarella", "parmesan", "provolone", "gouda", "gruyere",
    "feta", "brie", "colby", "monterey", "swiss", "ricotta", "mascarpone",
    "havarti", "muenster", "asiago", "pecorino", "manchego", "gorgonzola",
})

# Phrase tokens that expand to compound tokens as well (e.g. "hot sauce" -> "hotsauce").
_COMPOUND_PAIRS: dict[tuple[str, str], str] = {
    ("hot", "sauce"): "hotsauce",
    ("bell", "pepper"): "bellpepper",
    ("peanut", "butter"): "peanutbutter",
    ("soy", "sauce"): "soysauce",
}


def _stem_token(tok: str) -> str:
    """Light, conservative singularization for grocery nouns."""
    if tok.endswith("%") or len(tok) <= 3:
        return tok
    if tok.endswith("ies") and len(tok) > 4:
        return tok[:-3] + "y"
    if tok.endswith("oes") and len(tok) > 4:
        return tok[:-2]
    if tok.endswith(("ches", "shes", "xes", "zes")) and len(tok) > 4:
        return tok[:-2]
    if tok.endswith("s") and not tok.endswith(("ss", "us", "is")):
        return tok[:-1]
    return tok


def normalize_tokens(text: str, *, expand_implied: bool = False) -> list[str]:
    """Extract normalized, synonym-canonicalized, size-stripped tokens in order."""
    s = (text or "").lower()
    s = s.replace("\u2019", "'")
    for pat, repl in _PHRASE_SYNONYMS:
        s = pat.sub(f" {repl} ", s)
    s = s.replace("'", "")
    s = _SIZE_RE.sub(" ", s)
    out: list[str] = []
    for raw in _WORD_RE.findall(s):
        if raw.isdigit() or (len(raw) <= 1 and not raw.endswith("%")) or raw in _STOP_WORDS:
            continue
        stemmed = _stem_token(raw)
        canon = _TOKEN_SYNONYMS.get(stemmed, stemmed)
        out.append(canon)

    # Collapse known adjacent pairs into canonical compound tokens when present
    # (so "Hot Sauce" and "Sriracha" both carry "hotsauce").
    if len(out) >= 2:
        merged: list[str] = []
        i = 0
        while i < len(out):
            if i + 1 < len(out) and (out[i], out[i + 1]) in _COMPOUND_PAIRS:
                merged.append(_COMPOUND_PAIRS[(out[i], out[i + 1])])
                i += 2
            else:
                merged.append(out[i])
                i += 1
        out = merged

    if expand_implied and out:
        out_set = set(out)
        if (out_set & _CHEESE_VARIETIES) and "cheese" not in out_set:
            out.append("cheese")
        if "soy" in out_set and "soysauce" not in out_set and any(
            w in (text or "").lower() for w in ("tamari", "shoyu")
        ):
            out.append("soysauce")
    return out


def simplify_product_name(name: str, brand: str = "") -> str:
    """Remove an explicit leading/matching brand from ``name`` when safe.

    Open Food Facts display names often prepend the brand (e.g.
    "Kirkland Signature Organic Whole Milk" with brand "Kirkland Signature").
    Stripping the brand produces a cleaner shopping-list entry while keeping
    brand-only titles intact when removal would leave only generic modifiers
    (e.g. "Philadelphia Original" -> "Original" or "Dr Pepper Zero" -> "Zero").
    """
    clean_name = (name or "").strip()
    clean_brand = (brand or "").strip()
    if not clean_name or not clean_brand:
        return clean_name

    low_name = clean_name.lower()
    if low_name.startswith("unknown (") or low_name.startswith("store barcode ("):
        return clean_name

    # Build a case-insensitive pattern matching the brand (allowing optional
    # possessive "'s" / "’s" and flexible whitespace/punctuation between words).
    brand_words = [re.escape(w) for w in re.split(r"[\s,]+", clean_brand.replace("\u2019", "'")) if w]
    if not brand_words:
        return clean_name
    brand_pat = r"[\s,]+".join(brand_words)
    pat = re.compile(
        rf"^\s*{brand_pat}(?:['\u2019]s)?(?:\s*[-–:,]\s*|\s+)(.+?)\s*$",
        re.IGNORECASE,
    )
    m = pat.match(clean_name)
    if not m:
        return clean_name

    remainder = m.group(1).strip(" \t-–:,")
    if not remainder:
        return clean_name

    # Only accept the stripped name when at least one substantive (non-modifier)
    # food token survives, so "Philadelphia Original" and "Dr Pepper Zero" stay intact.
    rem_tokens = normalize_tokens(remainder, expand_implied=False)
    if not any(t not in _MODIFIER_ONLY for t in rem_tokens):
        return clean_name

    if remainder[0].islower() and clean_name[0].isupper():
        remainder = remainder[0].upper() + remainder[1:]
    return remainder


def _contains_subsequence(haystack: list[str], needle: list[str]) -> bool:
    if not needle or len(needle) > len(haystack):
        return False
    n = len(needle)
    for i in range(len(haystack) - n + 1):
        if haystack[i:i + n] == needle:
            return True
    return False


def _score_candidate(
    cand_list: list[str],
    scan_list: list[str],
    scan_nobrand_list: list[str],
    *,
    is_primary: bool,
) -> tuple | None:
    """Return a comparable score tuple if ``cand_list`` matches ``scan_list``, else None."""
    if not cand_list or not scan_list:
        return None
    cand_set = set(cand_list)
    scan_set = set(scan_list)
    scan_nobrand_set = set(scan_nobrand_list)
    tail_tokens = set(scan_nobrand_list[-2:])

    overlap = cand_set & scan_set
    if not overlap:
        return None

    cand_cov = len(overlap) / len(cand_set)
    scan_cov = len(overlap) / max(1, len(scan_nobrand_set))
    full_cand = len(overlap) == len(cand_set)

    if len(cand_set) == 1:
        tok = next(iter(cand_set))
        if not full_cand or tok in _MODIFIER_ONLY:
            return None
        # Single-word generic match (e.g. "Ketchup" in "Heinz Tomato Ketchup",
        # "Mayo" in "Hellmann's Real Mayonnaise"): require head-noun position
        # (last 2 non-brand tokens) or >= 40% coverage on primary title (or
        # any direct hit in OFF generic/category hints).
        if is_primary and tok not in tail_tokens and scan_cov < 0.4:
            return None
    else:
        if not full_cand and not (len(overlap) >= 2 and cand_cov >= 0.66):
            return None

    contiguous = (
        _contains_subsequence(scan_nobrand_list, cand_list)
        or _contains_subsequence(scan_list, cand_list)
    )
    ends_with = scan_nobrand_list[-len(cand_list):] == cand_list
    head_hit = cand_list[-1] in tail_tokens

    return (
        1 if is_primary else 0,
        1 if full_cand else 0,
        len(overlap),
        1 if contiguous else 0,
        1 if ends_with else 0,
        1 if head_hit else 0,
        round(cand_cov, 3),
        round(scan_cov, 3),
    )


def suggest_existing_products(
    item_name: str,
    products: Iterable[dict],
    *,
    brand: str = "",
    extra_text: str = "",
    limit: int = 3,
) -> list[dict]:
    """Return up to ``limit`` existing Grocy products similar to ``item_name``.

    ``extra_text`` may carry Open Food Facts ``generic_name`` and English
    category tags so brand-only titles (e.g. "Philadelphia Original") still
    match generic pantry products ("Cream Cheese").

    Each suggestion is ``{"product_id": int, "name": str}`` ordered best-first.
    Returns ``[]`` if ``item_name`` is blank, a placeholder ("Unknown (...)"),
    or already matches an existing product's exact name (case-insensitive).
    """
    clean_name = (item_name or "").strip()
    if not clean_name:
        return []
    low_name = clean_name.lower()
    if low_name.startswith("unknown (") or low_name.startswith("store barcode ("):
        return []

    scan_list = normalize_tokens(clean_name, expand_implied=True)
    brand_set = set(normalize_tokens(brand)) if brand else set()
    scan_nobrand_list = [t for t in scan_list if t not in brand_set] or scan_list

    # Parse OFF generic_name / category tags as individual comma-separated phrases
    # so head-noun / coverage scoring stays sharp on each hint phrase.
    hint_phrases: list[list[str]] = []
    if extra_text:
        for chunk in re.split(r"[,;\n]+", str(extra_text)):
            toks = normalize_tokens(chunk, expand_implied=True)
            if toks:
                hint_phrases.append(toks)

    if not scan_list and not hint_phrases:
        return []

    # Collect valid products once and bail out immediately on exact name match.
    valid_products: list[tuple[int, str]] = []
    for p in products or ():
        if not isinstance(p, dict):
            continue
        pname = (p.get("name") or "").strip()
        pid = p.get("id")
        if not pname or pid is None:
            continue
        if pname.lower() == low_name:
            return []
        try:
            valid_products.append((int(pid), pname))
        except (TypeError, ValueError):
            continue

    scored: list[tuple[tuple, int, str]] = []
    for pid, pname in valid_products:
        cand_list = normalize_tokens(pname, expand_implied=False)
        if not cand_list:
            continue

        best_score = _score_candidate(
            cand_list, scan_list, scan_nobrand_list, is_primary=True,
        )
        for h_toks in hint_phrases:
            h_score = _score_candidate(cand_list, h_toks, h_toks, is_primary=False)
            if h_score is not None and (best_score is None or h_score > best_score):
                best_score = h_score

        if best_score is not None:
            scored.append((best_score, pid, pname))

    scored.sort(key=lambda row: (row[0], -len(row[2]), row[2].lower()), reverse=True)
    return [{"product_id": pid, "name": pname} for _, pid, pname in scored[:max(1, limit)]]


def merge_suggestions(
    primary: Iterable[dict],
    secondary: Iterable[dict],
    *,
    current_name: str = "",
    limit: int = 3,
) -> list[dict]:
    """Combine deterministic and optional LLM matches, deduped and capped."""
    cur_low = (current_name or "").strip().lower()
    seen_ids: set[int] = set()
    seen_names: set[str] = set()
    out: list[dict] = []
    for group in (primary or (), secondary or ()):
        for entry in group:
            if not isinstance(entry, dict):
                continue
            name = (entry.get("name") or "").strip()
            pid = entry.get("product_id")
            if not name or pid is None:
                continue
            low = name.lower()
            if cur_low and low == cur_low:
                continue
            try:
                pid_int = int(pid)
            except (TypeError, ValueError):
                continue
            if pid_int in seen_ids or low in seen_names:
                continue
            seen_ids.add(pid_int)
            seen_names.add(low)
            out.append({"product_id": pid_int, "name": name})
            if len(out) >= max(1, limit):
                return out
    return out


async def llm_match_existing_products(
    item_name: str,
    products: Iterable[dict],
    *,
    brand: str = "",
    extra_text: str = "",
    limit: int = 2,
) -> list[dict]:
    """Optional semantic match using the configured AI provider.

    Returns ``[]`` immediately when AI is not configured, over budget, or
    when the provider doesn't support text matching. Every returned name is
    strictly validated against ``products`` so the model can never invent a
    non-existent pantry product. Never raises.
    """
    from ..config import settings
    from . import usage

    if not settings.ai_configured() or usage.over_budget():
        return []
    clean_name = (item_name or "").strip()
    if not clean_name:
        return []
    low_name = clean_name.lower()
    if low_name.startswith("unknown (") or low_name.startswith("store barcode ("):
        return []

    by_lower: dict[str, tuple[int, str]] = {}
    candidate_names: list[str] = []
    for p in products or ():
        if not isinstance(p, dict):
            continue
        pname = (p.get("name") or "").strip()
        pid = p.get("id")
        if not pname or pid is None:
            continue
        if pname.lower() == low_name:
            return []
        try:
            pid_int = int(pid)
        except (TypeError, ValueError):
            continue
        if pname.lower() not in by_lower:
            by_lower[pname.lower()] = (pid_int, pname)
            candidate_names.append(pname)
        if len(candidate_names) >= 250:
            break

    if not candidate_names:
        return []

    try:
        from ..dependencies import get_enrich_provider
        provider = get_enrich_provider()
        item_info = {"name": clean_name}
        if brand:
            item_info["brand"] = brand
        if extra_text:
            item_info["hints"] = extra_text[:300]
        raw_matches = await provider.match_existing_products(item_info, candidate_names)
    except Exception as exc:  # noqa: BLE001 - optional hint must never break scans
        logger.debug("LLM product match skipped: %s", exc)
        return []

    if not isinstance(raw_matches, list):
        return []

    out: list[dict] = []
    seen: set[int] = set()
    for m in raw_matches:
        key = str(m or "").strip().lower()
        hit = by_lower.get(key)
        if not hit or hit[0] in seen:
            continue
        seen.add(hit[0])
        out.append({"product_id": hit[0], "name": hit[1]})
        if len(out) >= max(1, limit):
            break
    return out
