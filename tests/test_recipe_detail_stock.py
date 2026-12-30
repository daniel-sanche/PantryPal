"""Tests for unified recipe detail modals (Cook & Recipes) with Cook-tab stock indicators."""
from __future__ import annotations

import os
import sys
from pathlib import Path
from unittest.mock import AsyncMock, patch

SERVICE = Path(__file__).resolve().parents[1] / "service"
sys.path.insert(0, str(SERVICE))

from app.config import settings  # noqa: E402
from app.services import recipe_match  # noqa: E402


def test_annotate_ingredient_statuses_preserves_order_and_sections():
    raw = [
        {"display": "1 lb salmon fillet", "title": "Main"},
        {"display": "2 cloves garlic", "title": ""},
        {"display": "1 bunch asparagus", "title": ""},
        {"display": "1 cup water", "title": "Sauce"},
        {"display": "fresh cilantro [optional]", "title": ""},
        {"display": "1 tbsp sesame seeds [optional]", "title": ""},
    ]
    stock = [
        {"name": "Salmon Fillet", "amount": 1, "days_remaining": 2},
        {"name": "Cilantro", "amount": 1, "days_remaining": 10},
    ]
    ann = recipe_match.annotate_ingredient_statuses(
        raw,
        stock,
        sections=["Main", "Main", "Main", "Sauce", "Sauce", "Sauce"],
    )
    sts = ann["ingredient_statuses"]
    assert len(sts) == len(raw)
    assert sts[0] == {"status": "expiring", "optional": False, "matched_stock": ["Salmon Fillet"]}
    assert sts[1] == {"status": "staple", "optional": False, "matched_stock": []}
    assert sts[2] == {"status": "missing", "optional": False, "matched_stock": []}
    assert sts[3] == {"status": "freebie", "optional": False, "matched_stock": []}
    assert sts[4] == {"status": "in_stock", "optional": True, "matched_stock": ["Cilantro"]}
    assert sts[5] == {"status": "missing", "optional": True, "matched_stock": []}
    assert ann["expiring_items_used"] == ["Salmon Fillet"]
    assert ann["missing_count"] == 2
    assert ann["coverage"] == round(1 / 3, 2)

    # Items currently on an unchecked shopping list get 'on_shopping_list' status,
    # while STILL counting as NOT in stock for coverage (checked items are ignored).
    ann_shop = recipe_match.annotate_ingredient_statuses(
        raw,
        stock,
        sections=["Main", "Main", "Main", "Sauce", "Sauce", "Sauce"],
        shopping_items=[
            {"note": "Asparagus", "product_name": "Asparagus", "done": 0},
            {"note": "Sesame Seeds", "product_name": "", "done": 1},  # checked -> ignored
        ],
    )
    sts_shop = ann_shop["ingredient_statuses"]
    assert sts_shop[2] == {"status": "on_shopping_list", "optional": False, "matched_stock": []}
    assert sts_shop[5] == {"status": "missing", "optional": True, "matched_stock": []}
    assert ann_shop["coverage"] == round(1 / 3, 2)  # NOT inflated by shopping list!
    assert ann_shop["missing_count"] == 1  # only sesame seeds still needs adding

    # classify_recipes and match_recipe_ingredients also surface on_shopping_list
    rec_obj = {"name": "Salmon", "slug": "salmon", "recipeIngredient": raw}
    matched = recipe_match.match_recipe_ingredients(
        rec_obj, stock,
        shopping_items=[{"note": "Asparagus", "product_name": "Asparagus", "done": 0}],
    )
    assert matched["on_shopping_list"] == ["1 bunch asparagus"]
    assert "1 bunch asparagus" in matched["unmatched_ingredients"]
    assert matched["coverage"] == round(1 / 3, 2)

    tiers = recipe_match.classify_recipes(
        [rec_obj], stock,
        shopping_items=[{"note": "Asparagus", "product_name": "Asparagus", "done": 0}],
    )
    assert len(tiers["shopping"]) == 1
    assert tiers["shopping"][0]["on_shopping_list"] == ["1 bunch asparagus"]


def test_recipe_detail_and_external_detail_include_stock_status_and_unified_ui(monkeypatch, tmp_path):
    cwd = os.getcwd()
    os.chdir(SERVICE)
    monkeypatch.setattr(settings, "data_dir", str(tmp_path), raising=False)
    monkeypatch.setattr(settings, "auth_required", False, raising=False)
    monkeypatch.setattr(settings, "recipes_backend", "native", raising=False)
    monkeypatch.setattr(settings, "shopping_backend", "grocy", raising=False)
    monkeypatch.setattr(settings, "grocy_base_url", "http://grocy.test", raising=False)
    monkeypatch.setattr(settings, "grocy_api_key", "test-key", raising=False)

    from fastapi.testclient import TestClient
    from app.database import SessionLocal
    from app.main import app
    from app.models.db_models import Recipe, RecipeIngredient, RecipeStep
    from app.services import grocy as grocy_mod
    from app.services import recipes_external

    fake_stock = [
        {"product_id": 1, "name": "Chicken Breast", "amount": 2.0, "days_remaining": 1},
    ]

    try:
        client = TestClient(app)

        # 1. Both Cook and Recipes pages render the unified modal structure
        with patch.object(type(settings), "is_configured", lambda self: True):
            cook_html = client.get("/ui/cook").text
            recipes_html = client.get("/ui/recipes").text
            assert 'id="cpv-ing-badges"' in cook_html
            assert 'class="pr-ing-list small" id="cpv-ingredients"' in cook_html
            assert 'id="cpv-edit"' in cook_html
            assert 'id="pv-ing-badges"' in recipes_html
            assert 'class="pr-ing-list small" id="pv-ingredients"' in recipes_html
            assert 'id="pv-cart"' in recipes_html

        # 2. Saved recipe detail includes position-aligned stock statuses
        with patch.object(type(settings), "is_configured", lambda self: True), \
             patch.object(grocy_mod.GrocyClient, "get_full_stock", AsyncMock(return_value=fake_stock)), \
             patch.object(grocy_mod.GrocyClient, "_cached_list", AsyncMock(return_value=[])):
            cr = client.post("/mealie/recipes/create", json={
                "name": "Herb Chicken",
                "ingredients": [
                    "1 lb chicken breast",
                    "2 tbsp olive oil",
                    "1 bunch asparagus",
                ],
                "ingredient_sections": ["Main", "Main", "Main"],
                "instructions": ["Roast."],
            })
            assert cr.status_code == 200
            slug = cr.json()["slug"]

            det = client.get("/mealie/recipes/detail", params={"slug": slug})
            assert det.status_code == 200
            d = det.json()
            assert d["stock_checked"] is True
            assert len(d["ingredient_statuses"]) == len(d["ingredients"]) == 3
            assert d["ingredient_statuses"][0]["status"] == "expiring"
            assert d["ingredient_statuses"][0]["matched_stock"] == ["Chicken Breast"]
            assert d["ingredient_statuses"][1]["status"] == "staple"
            assert d["ingredient_statuses"][2]["status"] == "missing"
            assert d["missing_count"] == 1
            assert d["expiring_items_used"] == ["Chicken Breast"]

            # 3. External recipe detail also includes position-aligned stock statuses
            fake_ext = {
                "name": "External Chicken",
                "ingredients": ["1 lb chicken breast", "2 avocados"],
                "instructions": ["Cook."],
                "source_url": "https://example.com/r",
            }
            with patch.object(recipes_external, "get_external_recipe", AsyncMock(return_value=fake_ext)):
                ext = client.get("/mealie/recipes/external-detail", params={"external_id": "42", "source": "themealdb"})
                assert ext.status_code == 200
                ed = ext.json()
                assert ed["stock_checked"] is True
                assert [s["status"] for s in ed["ingredient_statuses"]] == ["expiring", "missing"]
                assert ed["missing_count"] == 1

        # 4. Grocy outage fails soft (recipe detail still returns 200 with stock_checked=False)
        with patch.object(type(settings), "is_configured", lambda self: True), \
             patch.object(grocy_mod.GrocyClient, "get_full_stock", AsyncMock(side_effect=RuntimeError("down"))):
            det_down = client.get("/mealie/recipes/detail", params={"slug": slug})
            assert det_down.status_code == 200
            dd = det_down.json()
            assert dd["stock_checked"] is False
            assert dd["ingredient_statuses"] == []
            assert len(dd["ingredients"]) == 3

        with SessionLocal() as db:
            rec = db.query(Recipe).filter(Recipe.slug == slug).one_or_none()
            if rec:
                db.query(RecipeIngredient).filter(RecipeIngredient.recipe_id == rec.id).delete()
                db.query(RecipeStep).filter(RecipeStep.recipe_id == rec.id).delete()
                db.delete(rec)
                db.commit()
    finally:
        os.chdir(cwd)
