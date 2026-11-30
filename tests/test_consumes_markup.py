"""Tests for inline [consumes] recipe ingredient markup (Pantry Pal)."""
from __future__ import annotations

import os
import sys
from datetime import date, timedelta
from pathlib import Path
from unittest.mock import AsyncMock, patch

SERVICE = Path(__file__).resolve().parents[1] / "service"
sys.path.insert(0, str(SERVICE))

from app.config import settings  # noqa: E402
from app.services import inventory_sim, mealplan_missing, recipe_match, shopping_automations  # noqa: E402


def test_consumes_marker_parsing_and_clean_matching():
    assert recipe_match.is_consumed_ingredient("Frozen Pizza [consumes]") is True
    assert recipe_match.is_consumed_ingredient("1.5 lbs ground beef [CONSUMES]") is True
    assert recipe_match.is_consumed_ingredient("1 can pumpkin puree [uses up]") is True
    assert recipe_match.is_consumed_ingredient("2 tbsp olive oil") is False

    assert recipe_match.strip_consumes_marker("Frozen Pizza [consumes]") == "Frozen Pizza"
    assert recipe_match.strip_consumes_marker("1.5 lbs ground beef [consumes], thawed") == "1.5 lbs ground beef, thawed"

    # Food key & token matching ignore [consumes] cleanly
    ing_keys = recipe_match._ingredient_keys("Frozen Pizza [consumes]")
    stock_key = recipe_match._food_key("Frozen Pizza")
    assert recipe_match._owns(ing_keys, stock_key) is True
    assert "consume" not in recipe_match._tokens("Frozen Pizza [consumes]")

    # classify_recipes strips [consumes] from displayed ingredient lists
    tiers = recipe_match.classify_recipes(
        [{
            "id": 1,
            "slug": "frozen-pizza",
            "name": "Frozen Pizza",
            "recipeIngredient": [{"display": "Frozen Pizza [consumes]"}],
        }],
        [{"product_id": 1, "name": "Frozen Pizza", "amount": 1.0, "storage_bucket": "frozen"}],
    )
    assert len(tiers["ready"]) == 1
    assert tiers["ready"][0]["matched_ingredients"] == ["Frozen Pizza"]


def test_planned_meal_consumes_deducts_in_simulation_and_missing():
    today = date(2026, 11, 30)
    recipes = {
        "frozen-pizza": {
            "slug": "frozen-pizza",
            "name": "Frozen Pizza",
            "recipeIngredient": [
                {"display": "Frozen Pizza [consumes]"},
                {"display": "Shredded Cheese"},  # unmarked -> multi-use (not deducted)
            ],
        },
    }
    stock_lots = [
        {"product_id": 1, "name": "Frozen Pizza", "amount": 1.0, "product_amount": 1.0, "best_before_date": "2027-06-01", "storage_bucket": "frozen"},
        {"product_id": 2, "name": "Shredded Cheese", "amount": 1.0, "product_amount": 1.0, "best_before_date": "2027-03-01", "storage_bucket": "refrigerated"},
    ]
    products = [
        {"id": 1, "name": "Frozen Pizza"},
        {"id": 2, "name": "Shredded Cheese"},
    ]
    stores = [{"id": "1", "name": "Fred Meyer"}]
    trips = [{"id": 10, "date": "2026-12-06", "list_id": "1", "store_name": "Fred Meyer"}]
    meals = [
        {"id": 1, "date": "2026-12-03", "entry_type": "dinner", "title": "Frozen Pizza", "recipe_slug": "frozen-pizza"},
        {"id": 2, "date": "2026-12-10", "entry_type": "dinner", "title": "Frozen Pizza", "recipe_slug": "frozen-pizza"},
    ]

    def resolver(name, pid, td):
        return {
            "name": name,
            "product_id": pid or 1,
            "best_before_date": (td + timedelta(days=180)).isoformat(),
            "shelf_life_days": 180,
            "storage_bucket": "frozen",
        }

    # 1. With only 1 Frozen Pizza in stock and none on shopping list:
    #    Dec 3 uses up the 1 Frozen Pizza, so Dec 10 flags ONLY Frozen Pizza (not Shredded Cheese!).
    res = mealplan_missing.compute_missing_for_meals_pure(
        today=today,
        meals=meals,
        recipes_by_slug=recipes,
        stock_lots=stock_lots,
        products=products,
        shopping_lists=stores,
        shopping_items=[],
        automations=[],
        trips=trips,
        future_trips_all=trips,
        default_list_id="1",
        item_resolver=resolver,
        interval_days_fn=shopping_automations.interval_days,
    )
    assert [m["name"] for m in res["missing"]] == ["Frozen Pizza"]
    assert res["missing"][0]["add_name"] == "Frozen Pizza"
    assert res["missing"][0]["earliest_date"] == "2026-12-10"
    assert [x["date"] for x in res["missing"][0]["meals"]] == ["2026-12-10"]

    # 2. Putting Frozen Pizza on Fred Meyer's list (bought on Dec 6) covers BOTH Dec 3 and Dec 10!
    res_covered = mealplan_missing.compute_missing_for_meals_pure(
        today=today,
        meals=meals,
        recipes_by_slug=recipes,
        stock_lots=stock_lots,
        products=products,
        shopping_lists=stores,
        shopping_items=[
            {"id": 5, "shopping_list_id": 1, "note": "Frozen Pizza", "product_id": 1, "product_name": "Frozen Pizza", "amount": 1, "done": 0}
        ],
        automations=[],
        trips=trips,
        future_trips_all=trips,
        default_list_id="1",
        item_resolver=resolver,
        interval_days_fn=shopping_automations.interval_days,
    )
    assert res_covered["missing"] == []

    # 3. Direct Look Ahead simulation on Dec 4 shows Frozen Pizza gone (consumed Dec 3), Shredded Cheese still there
    sim_dec4 = inventory_sim.simulate_inventory_pure(
        today=today,
        target_date=date(2026, 12, 4),
        stock_lots=stock_lots,
        shopping_lists=stores,
        shopping_items=[],
        automations=[],
        trips=trips,
        item_resolver=resolver,
        interval_days_fn=shopping_automations.interval_days,
        planned_meals=[{
            "id": 1,
            "date": "2026-12-03",
            "title": "Frozen Pizza",
            "recipe_slug": "frozen-pizza",
            "consumed_ingredients": ["Frozen Pizza"],
        }],
    )
    assert [i["name"] for i in sim_dec4["items"]] == ["Shredded Cheese"]
    assert len(sim_dec4["meals_consumed"]) == 1
    assert sim_dec4["meals_consumed"][0]["items_consumed"] == ["Frozen Pizza"]


def test_mark_cooked_only_consumes_tagged_ingredients_and_editor_hint(monkeypatch, tmp_path):
    cwd = os.getcwd()
    os.chdir(SERVICE)
    monkeypatch.setattr(settings, "data_dir", str(tmp_path), raising=False)
    monkeypatch.setattr(settings, "auth_required", False, raising=False)
    monkeypatch.setattr(settings, "recipes_backend", "native", raising=False)
    monkeypatch.setattr(settings, "shopping_backend", "grocy", raising=False)

    from fastapi.testclient import TestClient
    from app.main import app
    from app.services import current_recipe as cr_svc
    from app.services import grocy as grocy_mod

    cr_svc._active = None
    cr_svc._loaded = False

    # Recipes editor helper text documents [consumes]
    tpl = (SERVICE / "app" / "templates" / "recipes.html").read_text()
    assert "[consumes]" in tpl

    fake_stock = [
        {"product_id": 10, "name": "Ground Beef", "amount": 2.0, "product_amount": 2.0},
        {"product_id": 11, "name": "Ketchup", "amount": 1.0, "product_amount": 1.0},
        {"product_id": 12, "name": "Bread", "amount": 1.0, "product_amount": 1.0},
    ]
    consumed_calls: list[tuple[int, float]] = []

    async def fake_consume(self, product_id, amount):
        consumed_calls.append((int(product_id), float(amount)))
        return {"ok": True}

    try:
        client = TestClient(app)
        with patch.object(type(settings), "is_configured", lambda self: True), \
             patch.object(grocy_mod.GrocyClient, "get_full_stock", AsyncMock(return_value=fake_stock)), \
             patch.object(grocy_mod.GrocyClient, "consume_stock", fake_consume):

            # 1. Recipe with ONE [consumes] ingredient and ONE unmarked ingredient
            r1 = client.post("/mealie/recipes/create", json={
                "name": "Meatloaf",
                "servings": "4 servings",
                "ingredients": ["1.5 lbs ground beef [consumes]", "2 tbsp ketchup"],
                "instructions": ["Bake."],
            }).json()

            # 2. Recipe with NO [consumes] ingredients
            r2 = client.post("/mealie/recipes/create", json={
                "name": "Toast",
                "servings": "1 serving",
                "ingredients": ["2 slices bread"],
                "instructions": ["Toast."],
            }).json()

            # POST /mealie/cooked on Meatloaf -> ONLY consumes Ground Beef (10), NOT Ketchup (11)!
            res1 = client.post("/mealie/cooked", json={"slug": r1["slug"]})
            assert res1.status_code == 200
            assert res1.json()["consumed"] == ["Ground Beef"]
            assert consumed_calls == [(10, 1.0)]

            # POST /mealie/cooked on Toast (no [consumes]) -> consumes NOTHING!
            consumed_calls.clear()
            res2 = client.post("/mealie/cooked", json={"slug": r2["slug"]})
            assert res2.status_code == 200
            assert res2.json()["consumed"] == []
            assert consumed_calls == []

            # Current Recipe flow (from-mealie -> /current-recipe/cooked) strips display tag & consumes ONLY Ground Beef!
            consumed_calls.clear()
            loaded = client.post("/current-recipe/from-mealie", json={"slug": r1["slug"]})
            assert loaded.status_code == 200
            ings = loaded.json()["recipe"]["ingredients"]
            assert "[consumes]" not in ings[0]["name"]
            assert ings[0]["consumes"] is True
            assert ings[1]["consumes"] is False

            cooked = client.post("/current-recipe/cooked")
            assert cooked.status_code == 200
            assert cooked.json()["consumed"] == ["Ground Beef"]
            assert consumed_calls == [(10, 1.0)]
    finally:
        cr_svc._active = None
        cr_svc._loaded = False
        os.chdir(cwd)
