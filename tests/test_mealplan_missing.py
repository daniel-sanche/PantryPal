"""Tests for Meal Plan Missing Ingredients analysis and resolution metadata."""
from __future__ import annotations

import os
import sys
from datetime import date, timedelta
from pathlib import Path
from unittest.mock import AsyncMock, patch

SERVICE = Path(__file__).resolve().parents[1] / "service"
sys.path.insert(0, str(SERVICE))

from app.config import settings  # noqa: E402
from app.services import mealplan_missing as mm  # noqa: E402
from app.services import shopping_automations as sa  # noqa: E402


def test_missing_ingredients_pure_covers_all_four_cases_and_dedup():
    today = date(2026, 11, 30)
    stock_lots = [
        # Fresh Chicken expires Dec 4 -> expired before Dec 8 meal!
        {"name": "Chicken Breast", "product_id": 1, "amount": 1.0, "best_before_date": "2026-12-04", "storage_bucket": "refrigerated"},
        # Rice is good all month -> covered!
        {"name": "White Rice", "product_id": 2, "amount": 2.0, "best_before_date": "2027-06-01", "storage_bucket": "pantry"},
    ]
    products = [
        {"id": 1, "name": "Chicken Breast"},
        {"id": 2, "name": "White Rice"},
        {"id": 3, "name": "Romaine Lettuce"},
        {"id": 4, "name": "Avocado"},
        {"id": 5, "name": "Tortillas"},
    ]
    shopping_lists = [{"id": "1", "name": "Fred Meyer"}, {"id": "3", "name": "Amazon Fresh"}]
    shopping_items = [
        # Romaine Lettuce is on Amazon Fresh, which has NO trip by Dec 8 (only Dec 12)!
        {"id": 10, "shopping_list_id": 3, "note": "Romaine Lettuce", "product_id": 3, "product_name": "Romaine Lettuce", "amount": 1, "done": 0},
        # Tortillas are on Fred Meyer, which HAS a trip on Dec 5 -> covered on Dec 8!
        {"id": 11, "shopping_list_id": 1, "note": "Tortillas", "product_id": 5, "product_name": "Tortillas", "amount": 1, "done": 0},
    ]
    trips_in_window = [
        {"id": 100, "date": "2026-12-05", "list_id": "1", "store_name": "Fred Meyer"},
    ]
    future_trips_all = trips_in_window + [
        {"id": 101, "date": "2026-12-12", "list_id": "3", "store_name": "Amazon Fresh"},
    ]

    recipes = {
        "chicken-tacos": {
            "name": "Chicken Tacos",
            "slug": "chicken-tacos",
            "recipeIngredient": [
                {"display": "1 lb chicken breast"},       # expired before Dec 8!
                {"display": "8 tortillas"},               # bought on Dec 5 Fred Meyer trip -> COVERED!
                {"display": "2 cups romaine lettuce"},    # on Amazon Fresh, trip is Dec 12 -> on_list_no_trip!
                {"display": "2 avocados, diced"},         # not in stock or on any list -> not_on_list!
                {"display": "1 cup white rice"},          # in stock -> COVERED!
                {"display": "1 tsp salt"},                # staple -> COVERED!
                {"title": "Optional", "display": "1 lime"},  # optional -> skipped!
            ],
        },
        "avocado-salad": {
            "name": "Avocado Salad",
            "slug": "avocado-salad",
            "recipeIngredient": [
                {"display": "1 avocado, sliced"},         # deduplicates with Tacos -> ONE Avocado row!
                {"display": "1 cup romaine lettuce"},
            ],
        },
    }
    meals = [
        {"id": 1, "date": "2026-12-08", "title": "Chicken Tacos", "recipe_slug": "chicken-tacos"},
        {"id": 2, "date": "2026-12-10", "title": "Avocado Salad", "recipe_slug": "avocado-salad"},
        {"id": 3, "date": "2026-11-28", "title": "Past Tacos", "recipe_slug": "chicken-tacos"},  # past -> ignored
        {"id": 4, "date": "2026-12-09", "title": "Eat Out - Pizza", "recipe_slug": None},        # free-form -> ignored
    ]

    def resolver(name, product_id, purchase_date):
        return {
            "name": name,
            "product_id": product_id,
            "best_before_date": (purchase_date + timedelta(days=14)).isoformat(),
            "shelf_life_days": 14,
            "location_id": None,
            "location_name": "",
            "storage_bucket": "pantry",
            "product_group_id": None,
            "product_group_name": "",
            "unit": "item",
            "unit_plural": "items",
        }

    res = mm.compute_missing_for_meals_pure(
        today=today,
        meals=meals,
        recipes_by_slug=recipes,
        stock_lots=stock_lots,
        products=products,
        shopping_lists=shopping_lists,
        shopping_items=shopping_items,
        automations=[],
        trips=trips_in_window,
        future_trips_all=future_trips_all,
        default_list_id="1",
        item_resolver=resolver,
        interval_days_fn=sa.interval_days,
    )

    assert res["meals_checked"] == 2
    by_name = {m["name"]: m for m in res["missing"]}
    assert set(by_name.keys()) == {"Chicken Breast", "Romaine Lettuce", "Avocado"}

    # Romaine Lettuce: on Amazon Fresh, next trip is Dec 12 (after Dec 8)
    rom = by_name["Romaine Lettuce"]
    assert rom["reason"] == "on_list_no_trip"
    assert rom["list_id"] == "3"
    assert rom["store_name"] == "Amazon Fresh"
    assert rom["next_trip_after"] == "2026-12-12"
    assert len(rom["meals"]) == 2

    # Chicken Breast: expires Dec 4 before Dec 8 meal
    chk = by_name["Chicken Breast"]
    assert chk["reason"] == "expired_before_meal"
    assert chk["expired_date"] == "2026-12-04"
    assert chk["recommended_list_id"] == "1"  # Fred Meyer has trip Dec 5!
    assert chk["has_trip_before"] is True

    # Avocado: deduplicated across Tacos & Salad, canonical Grocy product name, not_on_list
    avo = by_name["Avocado"]
    assert avo["reason"] == "not_on_list"
    assert avo["add_name"] == "Avocado"
    assert avo["in_db"] is True
    assert [m["title"] for m in avo["meals"]] == ["Chicken Tacos", "Avocado Salad"]

    # Also verify not_on_list_no_trip when NO shopping trips exist at all
    res_no_trips = mm.compute_missing_for_meals_pure(
        today=today,
        meals=[meals[0]],
        recipes_by_slug=recipes,
        stock_lots=stock_lots,
        products=products,
        shopping_lists=shopping_lists,
        shopping_items=[],
        automations=[],
        trips=[],
        future_trips_all=[],
        default_list_id="1",
        item_resolver=resolver,
        interval_days_fn=sa.interval_days,
    )
    by_name2 = {m["name"]: m for m in res_no_trips["missing"]}
    assert by_name2["Avocado"]["reason"] == "not_on_list_no_trip"
    assert by_name2["Avocado"]["has_trip_before"] is False


def test_mealplan_missing_endpoint_and_ui(monkeypatch, tmp_path):
    cwd = os.getcwd()
    os.chdir(SERVICE)
    monkeypatch.setattr(settings, "data_dir", str(tmp_path), raising=False)
    monkeypatch.setattr(settings, "auth_required", False, raising=False)
    monkeypatch.setattr(settings, "shopping_backend", "grocy", raising=False)
    monkeypatch.setattr(settings, "recipes_backend", "native", raising=False)

    from fastapi.testclient import TestClient
    from app.database import SessionLocal
    from app.main import app
    from app.models.db_models import MealPlanEntry, ShoppingTrip
    from app.services import grocy as grocy_mod

    today = date.today()
    meal_d = (today + timedelta(days=4)).isoformat()
    start_s = today.isoformat()
    end_s = (today + timedelta(days=14)).isoformat()

    fake_lists = [{"id": 1, "name": "Fred Meyer"}]
    fake_products = [{"id": 9, "name": "Cheddar Cheese"}]

    try:
        client = TestClient(app)
        with SessionLocal() as db:
            db.query(MealPlanEntry).delete()
            db.query(ShoppingTrip).delete()
            db.commit()

        with patch.object(type(settings), "is_configured", lambda self: True), \
             patch.object(grocy_mod.GrocyClient, "get_full_stock", AsyncMock(return_value=[])), \
             patch.object(grocy_mod.GrocyClient, "get_products", AsyncMock(return_value=fake_products)), \
             patch.object(grocy_mod.GrocyClient, "_cached_list", AsyncMock(return_value=[])), \
             patch.object(grocy_mod.GrocyClient, "get_shopping_lists", AsyncMock(return_value=fake_lists)), \
             patch.object(grocy_mod.GrocyClient, "get_all_shopping_items", AsyncMock(return_value=[])):

            # 1. Meal Plan page renders missing ingredients container
            page = client.get("/ui/mealplan")
            assert page.status_code == 200
            assert 'id="mp-missing-section"' in page.text
            assert 'id="mp-missing-body"' in page.text

            # 2. Create a recipe & plan it 4 days out
            cr = client.post("/mealie/recipes/create", json={
                "name": "Grilled Cheese",
                "servings": "2 servings",
                "ingredients": ["2 slices sourdough bread", "2 oz cheddar cheese"],
                "instructions": ["Grill."],
            })
            assert cr.status_code == 200
            slug = cr.json()["slug"]
            p = client.post("/mealie/mealplan", json={
                "date": meal_d,
                "entry_type": "lunch",
                "recipe_id": slug,
                "span_days": 1,
            })
            assert p.status_code == 200

            # 3. GET /mealie/mealplan/missing flags both missing items with no trip
            r = client.get(f"/mealie/mealplan/missing?start={start_s}&end={end_s}")
            assert r.status_code == 200
            d = r.json()
            assert d["meals_checked"] == 1
            by_name = {m["name"]: m for m in d["missing"]}
            assert "Cheddar Cheese" in by_name
            assert by_name["Cheddar Cheese"]["reason"] == "not_on_list_no_trip"
            assert by_name["Cheddar Cheese"]["in_db"] is True

        with SessionLocal() as db:
            db.query(MealPlanEntry).delete()
            db.query(ShoppingTrip).delete()
            db.commit()
    finally:
        os.chdir(cwd)
