"""Tests for Meal Plan improvements:
- Eat Out third mode selector on the add-meal modal
- View Recipe link & Recipes page deep-linking (?recipe=<slug>)
- Single-recipe ingredient stock breakdown endpoint (Cook-tab UI)
- Meal/recipe tags on shopping list items (immediate adds, scheduled adds, multi-meal, cleanup)
"""
from __future__ import annotations

import os
import re
import sys
from datetime import date, timedelta
from pathlib import Path
from unittest.mock import AsyncMock, patch

SERVICE = Path(__file__).resolve().parents[1] / "service"
sys.path.insert(0, str(SERVICE))

from app.config import settings  # noqa: E402
from app.services import recipe_match, shopping_item_meals  # noqa: E402


def test_match_recipe_ingredients_pure_single_recipe():
    recipe = {
        "name": "Chicken Tacos",
        "slug": "chicken-tacos",
        "recipeIngredient": [
            {"display": "1 lb chicken breast"},
            {"display": "2 avocados"},
            {"display": "1 tsp kosher salt"},
            {"display": "2 tbsp olive oil"},
            {"display": "1 lime (optional)"},
            {"display": "fresh cilantro [optional]"},
        ],
    }
    stock = [
        {"name": "Chicken Breast", "amount": 2, "days_remaining": 2},
        {"name": "Cilantro", "amount": 1, "days_remaining": 10},
    ]
    res = recipe_match.match_recipe_ingredients(recipe, stock)
    assert res["matched_ingredients"] == ["1 lb chicken breast"]
    assert res["staple_ingredients"] == ["1 tsp kosher salt", "2 tbsp olive oil"]
    assert res["unmatched_ingredients"] == ["2 avocados"]
    assert any("lime" in x.lower() for x in res["optional_staple_ingredients"])
    assert res["optional_matched_ingredients"] == ["fresh cilantro [optional]"]
    assert res["matched_stock"]["1 lb chicken breast"] == ["Chicken Breast"]
    assert res["expiring_items_used"] == ["Chicken Breast"]
    assert res["coverage"] == 0.25

    # Even with zero stock, recipe is still returned with all required items unmatched
    empty_res = recipe_match.match_recipe_ingredients(recipe, [])
    assert empty_res["matched_ingredients"] == []
    assert len(empty_res["unmatched_ingredients"]) == 2
    assert empty_res["coverage"] == 0.0


def test_normalize_and_merge_item_meals():
    m1 = shopping_item_meals.normalize_meals([
        {"title": "Chicken Tacos", "recipe_slug": "chicken-tacos"},
        {"title": "Chicken Tacos", "recipe_slug": "chicken-tacos"},
        {"title": "", "recipe_slug": "blank"},
        {"title": "Guacamole", "recipe_slug": "guacamole"},
    ])
    assert m1 == [
        {"title": "Chicken Tacos", "recipe_slug": "chicken-tacos"},
        {"title": "Guacamole", "recipe_slug": "guacamole"},
    ]

    merged = shopping_item_meals.merge_item_meals(
        [{"title": "Chicken Tacos", "recipe_slug": "chicken-tacos"}],
        [
            {"title": "Chicken Tacos", "recipe_slug": "chicken-tacos"},
            {"title": "Avocado Toast", "recipe_slug": "avocado-toast"},
        ],
    )
    assert [m["recipe_slug"] for m in merged] == ["chicken-tacos", "avocado-toast"]


def test_mealplan_modal_ui_and_recipe_ingredients_endpoint(monkeypatch, tmp_path):
    cwd = os.getcwd()
    os.chdir(SERVICE)
    monkeypatch.setattr(settings, "data_dir", str(tmp_path), raising=False)
    monkeypatch.setattr(settings, "auth_required", False, raising=False)
    monkeypatch.setattr(settings, "recipes_backend", "native", raising=False)
    monkeypatch.setattr(settings, "shopping_backend", "grocy", raising=False)

    from fastapi.testclient import TestClient
    from app.database import SessionLocal
    from app.main import app
    from app.models.db_models import Recipe, RecipeIngredient, RecipeStep
    from app.services import grocy as grocy_mod

    fake_stock = [
        {"product_id": 1, "name": "Salmon Fillet", "amount": 1.0, "days_remaining": 1},
    ]

    try:
        client = TestClient(app)
        with patch.object(type(settings), "is_configured", lambda self: True), \
             patch.object(grocy_mod.GrocyClient, "get_full_stock", AsyncMock(return_value=fake_stock)), \
             patch.object(grocy_mod.GrocyClient, "_cached_list", AsyncMock(return_value=[])):

            # 1. Meal Plan page renders Eat Out mode button, View Recipe link, and Ingredients section (CSP-safe)
            page = client.get("/ui/mealplan")
            assert page.status_code == 200
            html = page.text
            assert 'id="mp-mode-meal-btn"' in html
            assert 'id="mp-mode-eatout-btn"' in html
            assert 'id="mp-mode-trip-btn"' in html
            assert 'id="mp-view-recipe-btn"' in html
            assert 'id="mp-ingredients-section"' in html
            assert "mpSwitchToEatOutModal()" in html

            tpl = (SERVICE / "app" / "templates" / "mealplan_month.html").read_text()
            assert "<style" not in tpl
            assert not re.search(r"<script\b(?![^>]*\bsrc=)(?![^>]*application/json)", tpl)

            # 2. Recipes page JS supports ?recipe= deep-link
            recipes_js = (SERVICE / "app" / "static" / "js" / "pages" / "recipes.js").read_text()
            assert "params.get('recipe')" in recipes_js
            assert "openMealiePreview(linkedSlug" in recipes_js

            # 3. Create a recipe and fetch its stock-matched ingredients breakdown
            cr = client.post("/mealie/recipes/create", json={
                "name": "Garlic Salmon",
                "servings": "2 servings",
                "ingredients": [
                    "1 lb salmon fillet",
                    "2 cloves garlic",
                    "1 bunch asparagus",
                    "1 tsp sesame seeds [optional]",
                ],
                "instructions": ["Roast."],
            })
            assert cr.status_code == 200
            slug = cr.json()["slug"]

            r = client.get("/mealie/mealplan/recipe-ingredients", params={"slug": slug})
            assert r.status_code == 200
            d = r.json()
            assert d["slug"] == slug
            assert d["name"] == "Garlic Salmon"
            assert d["grocy_error"] is None
            assert d["matched_ingredients"] == ["1 lb salmon fillet"]
            assert d["staple_ingredients"] == ["2 cloves garlic"]
            assert d["unmatched_ingredients"] == ["1 bunch asparagus"]
            assert d["optional_unmatched_ingredients"] == ["1 tsp sesame seeds [optional]"]
            assert d["expiring_items_used"] == ["Salmon Fillet"]
            assert d["matched_stock"]["1 lb salmon fillet"] == ["Salmon Fillet"]

            # 4. Validation errors
            assert client.get("/mealie/mealplan/recipe-ingredients").status_code == 400
            assert client.get("/mealie/mealplan/recipe-ingredients?slug=does-not-exist").status_code == 404

        # 5. Grocy outage degrades softly while still returning ingredients
        with patch.object(type(settings), "is_configured", lambda self: True), \
             patch.object(grocy_mod.GrocyClient, "get_full_stock", AsyncMock(side_effect=RuntimeError("Grocy offline"))):
            r_down = client.get("/mealie/mealplan/recipe-ingredients", params={"slug": slug})
            assert r_down.status_code == 200
            dd = r_down.json()
            assert dd["grocy_error"]
            assert "1 lb salmon fillet" in dd["unmatched_ingredients"]

        with SessionLocal() as db:
            rec = db.query(Recipe).filter(Recipe.slug == slug).one_or_none()
            if rec:
                db.query(RecipeIngredient).filter(RecipeIngredient.recipe_id == rec.id).delete()
                db.query(RecipeStep).filter(RecipeStep.recipe_id == rec.id).delete()
                db.delete(rec)
                db.commit()
    finally:
        os.chdir(cwd)


def test_shopping_item_meal_tags_immediate_multi_scheduled_and_cleanup(monkeypatch, tmp_path):
    cwd = os.getcwd()
    os.chdir(SERVICE)
    monkeypatch.setattr(settings, "data_dir", str(tmp_path), raising=False)
    monkeypatch.setattr(settings, "auth_required", False, raising=False)
    monkeypatch.setattr(settings, "recipes_backend", "native", raising=False)
    monkeypatch.setattr(settings, "shopping_backend", "grocy", raising=False)

    from fastapi.testclient import TestClient
    from app.database import SessionLocal
    from app.main import app
    from app.models.db_models import (
        AutomatedShoppingEntry,
        MealPlanEntry,
        Recipe,
        RecipeIngredient,
        RecipeStep,
        ShoppingAutomation,
        ShoppingItemMeal,
        ShoppingTrip,
    )
    from app.services import grocy as grocy_mod

    today = date.today()
    d_meal1 = (today + timedelta(days=2)).isoformat()
    d_meal2 = (today + timedelta(days=4)).isoformat()
    d_trip = (today + timedelta(days=1)).isoformat()

    fake_lists = [{"id": 1, "name": "Costco"}]
    fake_products = [
        {"id": 10, "name": "Avocados"},
        {"id": 11, "name": "Asparagus"},
    ]
    fake_items: list[dict] = []
    next_item_id = [900]

    async def fake_add_item(self, list_id, note, amount=1.0, product_id=None):
        next_item_id[0] += 1
        iid = next_item_id[0]
        fake_items.append({
            "id": iid,
            "shopping_list_id": int(list_id),
            "note": note,
            "product_id": product_id,
            "product_name": note if product_id else "",
            "amount": amount,
            "done": 0,
        })
        return {"created_object_id": iid}

    async def fake_delete_item(self, item_id):
        fake_items[:] = [x for x in fake_items if int(x["id"]) != int(item_id)]

    async def fake_get_items(self, list_id):
        return [x for x in fake_items if int(x["shopping_list_id"]) == int(list_id)]

    try:
        client = TestClient(app)
        with SessionLocal() as db:
            db.query(ShoppingItemMeal).delete()
            db.query(AutomatedShoppingEntry).delete()
            db.query(ShoppingAutomation).delete()
            db.query(MealPlanEntry).delete()
            db.query(ShoppingTrip).delete()
            db.commit()

        with patch.object(type(settings), "is_configured", lambda self: True), \
             patch.object(grocy_mod.GrocyClient, "ensure_shopping_list", AsyncMock(return_value=1)), \
             patch.object(grocy_mod.GrocyClient, "get_shopping_lists", AsyncMock(side_effect=lambda: list(fake_lists))), \
             patch.object(grocy_mod.GrocyClient, "get_all_shopping_items", AsyncMock(side_effect=lambda: list(fake_items))), \
             patch.object(grocy_mod.GrocyClient, "get_shopping_items", fake_get_items), \
             patch.object(grocy_mod.GrocyClient, "get_products", AsyncMock(return_value=fake_products)), \
             patch.object(grocy_mod.GrocyClient, "product_id_by_name", AsyncMock(return_value=None)), \
             patch.object(grocy_mod.GrocyClient, "add_shopping_item", fake_add_item), \
             patch.object(grocy_mod.GrocyClient, "delete_shopping_item", fake_delete_item):

            # 1. Create two recipes that share Avocados (second in a named section)
            r1 = client.post("/mealie/recipes/create", json={
                "name": "Chicken Tacos",
                "ingredients": ["2 avocados", "1 lb chicken breast"],
                "instructions": ["Assemble."],
            }).json()
            r2 = client.post("/mealie/recipes/create", json={
                "name": "Guacamole Bowl",
                "ingredients": ["3 avocados", "1 bunch asparagus"],
                "ingredient_sections": ["For the guacamole", "For the topping"],
                "instructions": ["Mash."],
            }).json()

            # 2. Add Avocados to shopping list with Chicken Tacos meal tag + section
            add_r = client.post("/mealie/shopping/items", json={
                "list_id": "1",
                "note": "Avocados",
                "meals": [{"title": "Chicken Tacos", "recipe_slug": r1["slug"], "section": "Filling:"}],
            })
            assert add_r.status_code == 200
            avo_id = add_r.json()["id"]

            # 3. Plan Guacamole Bowl upcoming -> Avocados should now show BOTH Chicken Tacos & Guacamole Bowl with sections!
            p2 = client.post("/mealie/mealplan", json={
                "date": d_meal2,
                "entry_type": "dinner",
                "recipe_id": r2["slug"],
            })
            assert p2.status_code == 200

            all_shop = client.get("/mealie/shopping/all").json()
            costco_items = {it["id"]: it for it in all_shop["lists"][0]["items"]}
            avo_meals = costco_items[avo_id]["meals"]
            assert [m["recipe_slug"] for m in avo_meals] == [r1["slug"], r2["slug"]]
            assert avo_meals[0]["section"] == "Filling"
            assert avo_meals[1]["section"] == "For the guacamole"

            # 4. Schedule a one-shot automation with meal tags (perishable flow)
            auto_r = client.post("/mealie/shopping/automations", json={
                "item_name": "Asparagus",
                "list_id": "1",
                "interval_value": 1,
                "interval_unit": "once",
                "next_run_date": d_trip,
                "meals": [{"title": "Guacamole Bowl", "recipe_slug": r2["slug"], "section": "For the topping"}],
            })
            assert auto_r.status_code == 200
            rule_id = auto_r.json()["rule"]["id"]
            assert auto_r.json()["rule"]["meals"] == [
                {"title": "Guacamole Bowl", "recipe_slug": r2["slug"], "section": "For the topping"}
            ]

            # Preview on d_trip shows live item meals AND projected automation meals
            prev = client.get("/mealie/mealplan/shopping-trips/preview", params={"list_id": "1", "date": d_trip}).json()
            prev_live = {it["id"]: it for it in prev["items"]}
            assert len(prev_live[avo_id]["meals"]) == 2
            prev_proj = {p["note"]: p for p in prev["projected"]}
            assert prev_proj["Asparagus"]["meals"] == [
                {"title": "Guacamole Bowl", "recipe_slug": r2["slug"], "section": "For the topping"}
            ]

            # Running the due automation transfers its meal tags onto the created shopping item
            run_r = client.post("/mealie/shopping/automations/run", json={"ids": [rule_id]})
            assert run_r.status_code == 200
            asp_id = int(run_r.json()["added"][0]["shopping_item_id"])
            all_shop2 = client.get("/mealie/shopping/all").json()
            costco_items2 = {it["id"]: it for it in all_shop2["lists"][0]["items"]}
            assert costco_items2[asp_id]["meals"] == [
                {"title": "Guacamole Bowl", "recipe_slug": r2["slug"], "section": "For the topping"}
            ]

            # 5. Deleting an item removes its persisted ShoppingItemMeal rows
            del_r = client.delete(f"/mealie/shopping/items/{avo_id}")
            assert del_r.status_code == 200
            with SessionLocal() as db:
                rem = db.query(ShoppingItemMeal).filter(ShoppingItemMeal.shopping_item_id == str(avo_id)).all()
                assert rem == []

        with SessionLocal() as db:
            db.query(ShoppingItemMeal).delete()
            db.query(AutomatedShoppingEntry).delete()
            db.query(ShoppingAutomation).delete()
            db.query(MealPlanEntry).delete()
            for slug in (r1["slug"], r2["slug"]):
                rec = db.query(Recipe).filter(Recipe.slug == slug).one_or_none()
                if rec:
                    db.query(RecipeIngredient).filter(RecipeIngredient.recipe_id == rec.id).delete()
                    db.query(RecipeStep).filter(RecipeStep.recipe_id == rec.id).delete()
                    db.delete(rec)
            db.commit()
    finally:
        os.chdir(cwd)


def test_mealplan_missing_optional_items_and_dismiss_undo(monkeypatch, tmp_path):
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
    from app.models.db_models import (
        MealPlanDismissedIngredient,
        MealPlanEntry,
        Recipe,
        RecipeIngredient,
        RecipeStep,
    )
    from app.services import grocy as grocy_mod

    today = date.today()
    d_meal = (today + timedelta(days=2)).isoformat()
    d_end = (today + timedelta(days=7)).isoformat()

    fake_lists = [{"id": 1, "name": "Costco"}]

    try:
        client = TestClient(app)
        with SessionLocal() as db:
            db.query(MealPlanDismissedIngredient).delete()
            db.query(MealPlanEntry).delete()
            db.commit()

        with patch.object(type(settings), "is_configured", lambda self: True), \
             patch.object(grocy_mod.GrocyClient, "get_full_stock", AsyncMock(return_value=[])), \
             patch.object(grocy_mod.GrocyClient, "get_products", AsyncMock(return_value=[])), \
             patch.object(grocy_mod.GrocyClient, "_cached_list", AsyncMock(return_value=[])), \
             patch.object(grocy_mod.GrocyClient, "get_shopping_lists", AsyncMock(return_value=fake_lists)), \
             patch.object(grocy_mod.GrocyClient, "get_all_shopping_items", AsyncMock(return_value=[])):

            cr = client.post("/mealie/recipes/create", json={
                "name": "Taco Night",
                "ingredients": [
                    "1 lb chicken breast",
                    "1 cup heavy cream",
                    "1 bunch fresh cilantro [optional]",
                ],
                "ingredient_sections": ["", "For the alfredo sauce", ""],
                "instructions": ["Cook."],
            })
            assert cr.status_code == 200
            slug = cr.json()["slug"]

            mp_r = client.post("/mealie/mealplan", json={
                "date": d_meal,
                "entry_type": "dinner",
                "recipe_id": slug,
            })
            assert mp_r.status_code == 200
            meal_id = mp_r.json()["entry"]["id"]

            # 1. Both required and optional items appear, with required first, sections carried, and optional flagged
            miss1 = client.get("/mealie/mealplan/missing", params={"start": today.isoformat(), "end": d_end}).json()
            assert len(miss1["missing"]) == 3
            assert miss1["missing"][0]["optional"] is False
            assert miss1["missing"][1]["optional"] is False
            by_low = {m["name"].lower(): m for m in miss1["missing"]}
            cream_row = next(v for k, v in by_low.items() if "cream" in k)
            assert cream_row["meals"][0]["section"] == "For the alfredo sauce"
            assert cream_row["meals"][0]["sections"] == ["For the alfredo sauce"]
            chicken_row = next(v for k, v in by_low.items() if "chicken" in k)
            assert chicken_row["meals"][0]["section"] == ""
            opt_row = miss1["missing"][2]
            assert opt_row["optional"] is True
            assert "cilantro" in opt_row["name"].lower()

            # 2. Dismiss the optional item for this meal -> disappears from missing
            dis = client.post("/mealie/mealplan/missing/dismiss", json={
                "ingredient_key": opt_row["key"],
                "meal_ids": [meal_id],
            })
            assert dis.status_code == 200
            assert dis.json()["dismissed"] == 1

            miss2 = client.get("/mealie/mealplan/missing", params={"start": today.isoformat(), "end": d_end}).json()
            assert len(miss2["missing"]) == 2
            assert all(m["optional"] is False for m in miss2["missing"])

            # 3. Undismiss restores the optional item cleanly
            undis = client.post("/mealie/mealplan/missing/undismiss", json={
                "ingredient_key": opt_row["key"],
                "meal_ids": [meal_id],
            })
            assert undis.status_code == 200
            assert undis.json()["restored"] == 1

            miss3 = client.get("/mealie/mealplan/missing", params={"start": today.isoformat(), "end": d_end}).json()
            assert len(miss3["missing"]) == 3

            # 4. Dismiss again, then delete the meal -> dismissal row is pruned automatically
            client.post("/mealie/mealplan/missing/dismiss", json={
                "ingredient_key": opt_row["key"],
                "meal_ids": [meal_id],
            })
            assert client.delete(f"/mealie/mealplan/{meal_id}").status_code == 200
            with SessionLocal() as db:
                rem = db.query(MealPlanDismissedIngredient).filter(
                    MealPlanDismissedIngredient.meal_plan_entry_id == meal_id
                ).all()
                assert rem == []
                rec = db.query(Recipe).filter(Recipe.slug == slug).one_or_none()
                if rec:
                    db.query(RecipeIngredient).filter(RecipeIngredient.recipe_id == rec.id).delete()
                    db.query(RecipeStep).filter(RecipeStep.recipe_id == rec.id).delete()
                    db.delete(rec)
                    db.commit()
    finally:
        os.chdir(cwd)
