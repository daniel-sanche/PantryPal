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


def test_perishable_shelf_life_timing_and_one_shot_resolution():
    """Perishable items shouldn't be added to today's list when an earlier trip would spoil them."""
    from app.services import mealplan_missing, shopping_automations, shopping_trips

    today = date(2026, 11, 30)
    recipes = {
        "chicken-bake": {
            "slug": "chicken-bake",
            "name": "Chicken Bake",
            "recipeIngredient": [
                {"display": "1 lb chicken breast", "food": {"name": "Chicken Breast"}},
                {"display": "1 cup heavy cream", "food": {"name": "Heavy Cream"}},
                {"display": "1 lb rotini pasta", "food": {"name": "Rotini Pasta"}},
            ],
        },
    }
    meals = [{"id": 1, "date": "2026-12-22", "title": "Chicken Bake", "recipe_slug": "chicken-bake"}]
    stores = [{"id": "1", "name": "Fred Meyer"}, {"id": "2", "name": "Amazon Fresh"}]
    products = [
        {"id": 10, "name": "Chicken Breast"},
        {"id": 12, "name": "Heavy Cream"},
        {"id": 11, "name": "Rotini Pasta"},
    ]

    def resolver(name, pid, td):
        if "chicken" in name.lower():
            return {
                "name": "Chicken Breast",
                "product_id": 10,
                "best_before_date": (td + timedelta(days=4)).isoformat(),
                "shelf_life_days": 4,
                "storage_bucket": "refrigerated",
            }
        if "cream" in name.lower():
            return {
                "name": "Heavy Cream",
                "product_id": 12,
                "best_before_date": (td + timedelta(days=14)).isoformat(),
                "shelf_life_days": 14,
                "storage_bucket": "refrigerated",
            }
        return {
            "name": "Rotini Pasta",
            "product_id": 11,
            "best_before_date": (td + timedelta(days=365)).isoformat(),
            "shelf_life_days": 365,
            "storage_bucket": "pantry",
        }

    # Case 1: Weekly Fred Meyer trips on Dec 6, Dec 13, Dec 20.
    # Chicken Breast (4d shelf life) for Dec 22 -> too perishable for Dec 6 & Dec 13,
    # so add_mode == 'schedule_add' on Dec 14 for the Dec 20 trip.
    # Rotini Pasta (365d shelf life) -> safe to add_now immediately!
    weekly_trips = [
        {"id": 1, "date": "2026-12-06", "list_id": "1", "store_name": "Fred Meyer"},
        {"id": 2, "date": "2026-12-13", "list_id": "1", "store_name": "Fred Meyer"},
        {"id": 3, "date": "2026-12-20", "list_id": "1", "store_name": "Fred Meyer"},
    ]
    res = mealplan_missing.compute_missing_for_meals_pure(
        today=today,
        meals=meals,
        recipes_by_slug=recipes,
        stock_lots=[],
        products=products,
        shopping_lists=stores,
        shopping_items=[],
        automations=[],
        trips=weekly_trips,
        future_trips_all=weekly_trips,
        default_list_id="1",
        item_resolver=resolver,
        interval_days_fn=shopping_automations.interval_days,
    )
    by_name = {m["name"]: m for m in res["missing"]}
    cb = by_name["Chicken Breast"]
    assert cb["reason"] == "not_on_list"
    assert cb["add_mode"] == "schedule_add"
    assert cb["schedule_date"] == "2026-12-14"
    assert cb["target_trip_date"] == "2026-12-20"
    assert cb["too_early_trip_date"] == "2026-12-13"
    assert cb["shelf_life_days"] == 4
    assert cb["store_plans"]["1"]["add_mode"] == "schedule_add"
    assert cb["store_plans"]["2"]["add_mode"] == "need_trip"

    pasta = by_name["Rotini Pasta"]
    assert pasta["add_mode"] == "add_now"

    # Heavy Cream (14d shelf life): Dec 6 is too early, both Dec 13 and Dec 20 are fresh ->
    # schedules for Dec 14 (day after Dec 13) so it lands on the Dec 20 trip, not Dec 13!
    hc = by_name["Heavy Cream"]
    assert hc["add_mode"] == "schedule_add"
    assert hc["too_early_trip_date"] == "2026-12-06"
    assert hc["target_trip_date"] == "2026-12-20"
    assert hc["schedule_date"] == "2026-12-14"

    # Case 2: Queuing that one-shot rule on Dec 14 clears Chicken Breast from Missing Ingredients
    # and projects it ONLY on Dec 20 (not Dec 6, Dec 13, or Dec 27)!
    one_shot_rule = {
        "id": 99,
        "item_name": "Chicken Breast",
        "list_id": "1",
        "quantity": 1.0,
        "interval_value": 1,
        "interval_unit": "once",
        "one_shot": True,
        "enabled": True,
        "next_run_date": "2026-12-14",
    }
    res_resolved = mealplan_missing.compute_missing_for_meals_pure(
        today=today,
        meals=meals,
        recipes_by_slug=recipes,
        stock_lots=[],
        products=products,
        shopping_lists=stores,
        shopping_items=[],
        automations=[one_shot_rule],
        trips=weekly_trips,
        future_trips_all=weekly_trips,
        default_list_id="1",
        item_resolver=resolver,
        interval_days_fn=shopping_automations.interval_days,
    )
    assert [m["name"] for m in res_resolved["missing"]] == ["Heavy Cream", "Rotini Pasta"]

    # Projected preview check: Dec 13 -> empty; Dec 20 -> includes Chicken Breast; Dec 27 -> empty
    assert shopping_trips.projected_automations_for_date(
        [one_shot_rule], "1", "2026-12-13", set(), prev_trip_date="2026-12-06", today_iso="2026-11-30"
    ) == []
    proj_20 = shopping_trips.projected_automations_for_date(
        [one_shot_rule], "1", "2026-12-20", set(), prev_trip_date="2026-12-13", today_iso="2026-11-30"
    )
    assert [p["note"] for p in proj_20] == ["Chicken Breast"]
    assert proj_20[0]["one_shot"] is True
    assert shopping_trips.projected_automations_for_date(
        [one_shot_rule], "1", "2026-12-27", set(), prev_trip_date="2026-12-20", today_iso="2026-11-30"
    ) == []

    # Case 3: Only an early trip (Dec 6) exists -> trip_too_early / need_fresh_trip (no premature add!)
    early_only = [{"id": 1, "date": "2026-12-06", "list_id": "1", "store_name": "Fred Meyer"}]
    res_early = mealplan_missing.compute_missing_for_meals_pure(
        today=today,
        meals=meals,
        recipes_by_slug=recipes,
        stock_lots=[],
        products=products,
        shopping_lists=stores,
        shopping_items=[],
        automations=[],
        trips=early_only,
        future_trips_all=early_only,
        default_list_id="1",
        item_resolver=resolver,
        interval_days_fn=shopping_automations.interval_days,
    )
    by_name_early = {m["name"]: m for m in res_early["missing"]}
    assert by_name_early["Chicken Breast"]["reason"] == "trip_too_early"
    assert by_name_early["Chicken Breast"]["add_mode"] == "need_fresh_trip"
    assert by_name_early["Chicken Breast"]["earliest_fresh_date"] == "2026-12-18"
    assert by_name_early["Rotini Pasta"]["add_mode"] == "add_now"


def test_missing_product_match_never_substitutes_flavored_or_branded_variant():
    """'plain Greek yogurt' must NOT map to Grocy's 'Strawberry Yogurt' or
    'Chobani Flip Key Lime Yogurt' on the shopping list; it should fall back to
    the clean recipe label instead (while still linking to 'Greek Yogurt')."""
    from app.services import recipe_match

    # Only flavored/branded yogurts in Grocy -> no match -> falls back to recipe text
    flavored_only = [
        {"id": 1, "name": "Strawberry Yogurt"},
        {"id": 2, "name": "Chobani Flip Key Lime Yogurt"},
        {"id": 3, "name": "Yoplait Vanilla Yogurt"},
    ]
    idx = mm._index_items(flavored_only)
    keys = recipe_match._ingredient_keys("1 cup plain Greek yogurt")
    assert mm._best_product_match(keys, idx) is None

    # Adding a clean generic "Greek Yogurt" -> matches cleanly
    with_clean = flavored_only + [{"id": 4, "name": "Greek Yogurt"}]
    idx2 = mm._index_items(with_clean)
    hit = mm._best_product_match(keys, idx2)
    assert hit is not None and hit["name"] == "Greek Yogurt"

    # End-to-end through compute_missing_for_meals_pure: suggests "plain Greek yogurt"
    today = date(2026, 12, 1)
    res = mm.compute_missing_for_meals_pure(
        today=today,
        meals=[{"id": 1, "date": "2026-12-03", "title": "Gyros", "recipe_slug": "gyros"}],
        recipes_by_slug={
            "gyros": {
                "name": "Gyros",
                "slug": "gyros",
                "recipeIngredient": [{"display": "1 cup plain Greek yogurt"}],
            }
        },
        stock_lots=[
            {"name": "Strawberry Yogurt", "product_id": 1, "amount": 2.0,
             "best_before_date": "2026-12-20", "storage_bucket": "refrigerated"},
        ],
        products=flavored_only,
        shopping_lists=[{"id": "1", "name": "Grocery"}],
        shopping_items=[],
        automations=[],
        trips=[{"id": 1, "date": "2026-12-02", "list_id": "1", "store_name": "Grocery"}],
        future_trips_all=[{"id": 1, "date": "2026-12-02", "list_id": "1", "store_name": "Grocery"}],
        default_list_id="1",
        item_resolver=lambda name, pid, pd: {
            "name": name, "product_id": pid,
            "best_before_date": (pd + timedelta(days=14)).isoformat(),
            "shelf_life_days": 14, "storage_bucket": "refrigerated",
        },
        interval_days_fn=sa.interval_days,
    )
    assert len(res["missing"]) == 1
    assert res["missing"][0]["add_name"].lower() == "plain greek yogurt"
    assert res["missing"][0]["in_db"] is False


def test_structured_parsed_optional_and_consumes_markers_are_preserved():
    """When AI ingredient parsing puts bare food name into ``food.name`` (e.g.
    ``sesame seeds``) while ``display`` carries ``sesame seeds [optional]``,
    optional and consumes markers must still be detected everywhere."""
    from app.services import recipe_match

    parsed_opt = {
        "display": "sesame seeds [optional]",
        "originalText": "sesame seeds [optional]",
        "note": "[optional]",
        "food": {"name": "sesame seeds"},
        "title": "Toppings",
    }
    parsed_cons = {
        "display": "1 box mole sauce [consumes]",
        "originalText": "1 box mole sauce [consumes]",
        "note": "[consumes]",
        "food": {"name": "mole sauce"},
    }
    raw_opt = {
        "display": "Mushrooms [optional]",
        "originalText": "Mushrooms [optional]",
        "note": "Mushrooms [optional]",
        "food": None,
    }

    assert recipe_match.is_optional_ingredient("sesame seeds", "Toppings", parsed_opt) is True
    assert recipe_match.is_consumed_ingredient("mole sauce", parsed_cons) is True
    assert mm._clean_ingredient_label(raw_opt, "Mushrooms [optional]") == "Mushrooms"

    ann = recipe_match.annotate_ingredient_statuses(
        [parsed_opt, parsed_cons], stock=[], shopping_items=[]
    )
    assert ann["ingredient_statuses"][0]["optional"] is True
    assert ann["ingredient_statuses"][1]["optional"] is False

    today = date(2026, 12, 30)
    res = mm.compute_missing_for_meals_pure(
        today=today,
        meals=[{"id": 30, "date": "2027-01-04", "title": "Mole Enchiladas", "recipe_slug": "mole-enchiladas"}],
        recipes_by_slug={
            "mole-enchiladas": {
                "name": "Mole Enchiladas",
                "slug": "mole-enchiladas",
                "recipeIngredient": [parsed_opt, raw_opt],
            }
        },
        stock_lots=[],
        products=[],
        shopping_lists=[{"id": "1", "name": "Fred Meyer"}],
        shopping_items=[],
        automations=[],
        trips=[{"id": 1, "date": "2027-01-03", "list_id": "1", "store_name": "Fred Meyer"}],
        future_trips_all=[{"id": 1, "date": "2027-01-03", "list_id": "1", "store_name": "Fred Meyer"}],
        default_list_id="1",
        item_resolver=lambda name, pid, pd: {
            "name": name, "product_id": pid,
            "best_before_date": (pd + timedelta(days=14)).isoformat(),
            "shelf_life_days": 14, "storage_bucket": "pantry",
        },
        interval_days_fn=sa.interval_days,
    )
    by_name = {m["name"]: m for m in res["missing"]}
    assert by_name["sesame seeds"]["optional"] is True
    assert by_name["Mushrooms"]["optional"] is True
    assert by_name["Mushrooms"]["add_name"] == "Mushrooms"
