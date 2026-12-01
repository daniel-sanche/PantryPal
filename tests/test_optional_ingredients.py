"""Tests for optional recipe ingredients (matching, >100% coverage, ranking, shopping)."""
from __future__ import annotations

import os
import sys
from pathlib import Path
from unittest.mock import AsyncMock, patch

SERVICE = Path(__file__).resolve().parents[1] / "service"
sys.path.insert(0, str(SERVICE))

from app.config import settings  # noqa: E402
from app.services import recipe_match as rm  # noqa: E402


def _ing(text: str, title: str | None = None, optional: bool = False) -> dict:
    d: dict = {"display": text, "originalText": text, "note": text, "food": {"name": text}}
    if title:
        d["title"] = title
    if optional:
        d["optional"] = True
    return d


def test_is_optional_ingredient_detection():
    assert rm.is_optional_ingredient("Tomato", section="Optional")
    assert rm.is_optional_ingredient("Avocado", section="Optional Toppings")
    assert rm.is_optional_ingredient("Cheese (optional)")
    assert rm.is_optional_ingredient("Mushrooms [optional]")
    assert rm.is_optional_ingredient("Jalapenos, optional")
    assert rm.is_optional_ingredient("Optional: sour cream")
    assert rm.is_optional_ingredient("Pickles", ing={"optional": True})

    assert not rm.is_optional_ingredient("Burger Patty")
    assert not rm.is_optional_ingredient("Lettuce", section="Main")
    assert not rm.is_optional_ingredient("Tomato", section="")


def test_missing_optionals_still_ready_and_present_optionals_exceed_100_percent():
    stock = [
        {"name": "Burger Patty", "amount": 2, "days_remaining": 10},
        {"name": "Bun", "amount": 4, "days_remaining": 10},
        {"name": "Tomato", "amount": 2, "days_remaining": 10},
        {"name": "Mushroom", "amount": 1, "days_remaining": 10},
    ]
    recipes = [
        {
            "name": "Plain Burger",
            "slug": "plain-burger",
            "source": "mealie",
            "recipeIngredient": [
                _ing("Burger Patty"),
                _ing("Bun"),
                _ing("Relish", title="Optional"),
                _ing("BBQ Sauce"),  # inherits Optional section
            ],
        },
        {
            "name": "Loaded Burger",
            "slug": "loaded-burger",
            "source": "mealie",
            "recipeIngredient": [
                _ing("Burger Patty"),
                _ing("Bun"),
                _ing("Tomato", title="Optional"),
                _ing("Mushroom"),   # inherits Optional section
                _ing("BBQ Sauce"),  # missing optional
            ],
        },
    ]

    tiers = rm.classify_recipes(recipes, stock)
    ready = tiers["ready"]
    assert [r["name"] for r in ready] == ["Loaded Burger", "Plain Burger"]

    loaded, plain = ready[0], ready[1]
    assert plain["coverage"] == 1.0
    assert plain["unmatched_ingredients"] == []
    assert plain["optional_matched_ingredients"] == []
    assert plain["optional_unmatched_ingredients"] == ["Relish", "BBQ Sauce"]

    assert loaded["coverage"] == 1.2
    assert loaded["score"] > plain["score"]
    assert loaded["unmatched_ingredients"] == []
    assert loaded["optional_matched_ingredients"] == ["Tomato", "Mushroom"]
    assert loaded["optional_unmatched_ingredients"] == ["BBQ Sauce"]


def test_inline_optional_and_expiring_optional_credit():
    stock = [
        {"name": "Pasta", "amount": 1, "days_remaining": 90},
        {"name": "Marinara Sauce", "amount": 1, "days_remaining": 90},
        {"name": "Mushrooms", "amount": 1, "days_remaining": 1, "storage_bucket": "refrigerated"},
    ]
    recipes = [
        {
            "name": "Quick Pasta",
            "slug": "quick-pasta",
            "source": "mealie",
            "recipeIngredient": [
                _ing("Pasta"),
                _ing("Marinara Sauce"),
                _ing("Mushrooms (optional)"),
                _ing("Parmesan (optional)"),
                _ing("Ricotta (optional)"),
            ],
        },
    ]

    tiers = rm.classify_recipes(recipes, stock)
    assert len(tiers["ready"]) == 1
    r = tiers["ready"][0]
    assert r["coverage"] == 1.1
    assert r["optional_matched_ingredients"] == ["Mushrooms (optional)"]
    assert r["optional_staple_ingredients"] == ["Parmesan (optional)"]
    assert r["optional_unmatched_ingredients"] == ["Ricotta (optional)"]
    assert r["expiring_items_used"] == ["Mushrooms"]


def test_partition_includes_missing_optionals_in_needed():
    stock = [
        {"name": "Burger Patty", "amount": 2},
        {"name": "Bun", "amount": 4},
        {"name": "Tomato", "amount": 1},
    ]
    ingredients = [
        _ing("Burger Patty"),
        _ing("Bun"),
        _ing("Tomato", title="Optional"),
        _ing("Mushroom"),
        _ing("BBQ Sauce"),
    ]
    part = rm.partition_recipe_ingredients(ingredients, stock)
    assert part["owned"] == ["Burger Patty", "Bun", "Tomato"]
    assert part["needed"] == ["Mushroom", "BBQ Sauce"]


def test_optional_ingredients_end_to_end_create_suggest_and_add_missing(monkeypatch, tmp_path):
    cwd = os.getcwd()
    os.chdir(SERVICE)
    monkeypatch.setattr(settings, "data_dir", str(tmp_path), raising=False)
    monkeypatch.setattr(settings, "auth_required", False, raising=False)
    monkeypatch.setattr(settings, "recipes_backend", "native", raising=False)

    from fastapi.testclient import TestClient
    from app.main import app
    from app.routers import mealie as mealie_router
    from app.services import grocy as grocy_mod
    from app.services import recipes_external

    fake_stock = [
        {"name": "Burger Patty", "amount": 2, "days_remaining": 10},
        {"name": "Bun", "amount": 4, "days_remaining": 10},
        {"name": "Tomato", "amount": 1, "days_remaining": 10},
    ]
    added_lines: list[str] = []

    async def fake_add_lines(lines, list_id=""):
        added_lines.extend(lines)
        return {"ok": True, "added": len(lines), "items": list(lines), "message": f"Added {len(lines)}"}

    try:
        client = TestClient(app)
        with patch.object(type(settings), "is_configured", lambda self: True):
            cr = client.post("/mealie/recipes/create", json={
                "name": "House Burgers",
                "ingredients": ["Burger Patty", "Bun", "Tomato", "Mushroom", "BBQ Sauce"],
                "ingredient_sections": ["", "", "Optional", "Optional", "Optional"],
                "instructions": ["Grill and serve."],
                "categories": ["Dinner"],
            })
            assert cr.status_code == 200
            slug = cr.json()["slug"]

            det = client.get("/mealie/recipes/detail", params={"slug": slug})
            assert det.status_code == 200
            dd = det.json()
            assert dd["ingredients"] == ["Burger Patty", "Bun", "Tomato", "Mushroom", "BBQ Sauce"]
            assert dd["ingredient_sections"] == ["", "", "Optional", "Optional", "Optional"]

            with patch.object(grocy_mod.GrocyClient, "get_full_stock", AsyncMock(return_value=fake_stock)), \
                 patch.object(mealie_router, "_unit_tables", AsyncMock(return_value=(None, None))), \
                 patch.object(recipes_external, "find_recipes_for_ingredients", AsyncMock(return_value=[])), \
                 patch.object(mealie_router, "_add_lines_to_list", side_effect=fake_add_lines):
                sug = client.get("/mealie/suggest?category=Dinner&external=false")
                assert sug.status_code == 200
                ready = sug.json()["tiers"]["ready"]
                assert len(ready) == 1
                item = ready[0]
                assert item["name"] == "House Burgers"
                assert item["coverage"] == 1.1
                assert item["optional_matched_ingredients"] == ["Tomato"]
                assert item["optional_unmatched_ingredients"] == ["Mushroom", "BBQ Sauce"]

                shop = client.post("/mealie/suggest/add-missing", json={"slug": slug})
                assert shop.status_code == 200
                assert shop.json()["added"] == 2
                assert added_lines == ["Mushroom", "BBQ Sauce"]
    finally:
        os.chdir(cwd)


def test_inline_optional_bracket_works_inside_ingredient_groups():
    from app.services import current_recipe
    stock = [
        {"name": "Chicken", "amount": 2, "days_remaining": 5},
        {"name": "Pasta", "amount": 1, "days_remaining": 90},
    ]
    detail = {
        "name": "Grouped Casserole",
        "slug": "grouped-casserole",
        "source": "mealie",
        "recipeIngredient": [
            _ing("Chicken", title="For the casserole"),
            _ing("Pasta"),
            _ing("Fresh parsley [optional]"),
        ],
    }
    tiers = rm.classify_recipes([detail], stock)
    assert len(tiers["ready"]) == 1
    assert tiers["ready"][0]["unmatched_ingredients"] == []
    assert tiers["ready"][0]["optional_unmatched_ingredients"] == ["Fresh parsley [optional]"]

    part = rm.partition_recipe_ingredients(detail["recipeIngredient"], stock)
    assert part["needed"] == ["Fresh parsley"]

    normalized = current_recipe.from_mealie_detail(detail, "grouped-casserole")
    active = current_recipe.set_active(normalized)
    parsley = active["ingredients"][2]
    assert parsley["section"] == "For the casserole"
    assert parsley["optional"] is True
    assert parsley["name"] == "Fresh parsley"
    current_recipe.clear_active()
