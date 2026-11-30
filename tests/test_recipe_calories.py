"""Tests for per-serving recipe nutrition (serving size, calories, protein, carbs, fat)."""
from __future__ import annotations

import os
import sys
from pathlib import Path
from unittest.mock import AsyncMock, patch

SERVICE = Path(__file__).resolve().parents[1] / "service"
sys.path.insert(0, str(SERVICE))

from app.config import settings  # noqa: E402
from app.services import recipe_store as rs  # noqa: E402


def test_parse_calories_and_macros_accept_numbers_units_and_reject_junk():
    assert rs._parse_calories(450) == 450
    assert rs._parse_calories(450.6) == 451
    assert rs._parse_calories("520") == 520
    assert rs._parse_calories("380 kcal") == 380
    assert rs._parse_calories("600 cal") == 600
    assert rs._parse_calories("0") == 0
    assert rs._parse_calories("") is None
    assert rs._parse_calories(None) is None
    assert rs._parse_calories(True) is None
    assert rs._parse_calories("-10") is None
    assert rs._parse_calories("lots") is None

    assert rs._parse_macro(32) == 32.0
    assert rs._parse_macro(4.56) == 4.6
    assert rs._parse_macro("28g") == 28.0
    assert rs._parse_macro("9.5 grams") == 9.5
    assert rs._parse_macro("0") == 0.0
    assert rs._parse_macro("") is None
    assert rs._parse_macro(None) is None
    assert rs._parse_macro(False) is None
    assert rs._parse_macro("-2") is None
    assert rs._parse_macro("high") is None


def test_nutrition_per_serving_round_trip_create_edit_suggest_and_ui(monkeypatch, tmp_path):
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

    fake_stock = [{"name": "Flour", "amount": 2, "days_remaining": 60}]

    try:
        client = TestClient(app)
        with patch.object(type(settings), "is_configured", lambda self: True):
            # 1. Recipes UI includes serving size & all macro inputs
            page = client.get("/ui/recipes")
            assert page.status_code == 200
            for field_id in ("ed-serving-size", "ed-calories", "ed-protein", "ed-carbs", "ed-fat"):
                assert f'id="{field_id}"' in page.text

            # 2. Create with serving_size and all 4 macros
            cr = client.post("/mealie/recipes/create", json={
                "name": "Chocolate Chip Cookies",
                "servings": "12",
                "serving_size": "2 cookies",
                "calories_per_serving": 210,
                "protein_per_serving": 3.5,
                "carbs_per_serving": "28g",
                "fat_per_serving": "9.2 grams",
                "ingredients": ["Flour"],
                "instructions": ["Bake."],
                "categories": ["Baking"],
            })
            assert cr.status_code == 200
            slug = cr.json()["slug"]

            # 3. Appears in list & detail
            lst = client.get("/mealie/recipes")
            assert lst.status_code == 200
            match = [r for r in lst.json() if r["slug"] == slug]
            assert len(match) == 1
            assert match[0]["serving_size"] == "2 cookies"
            assert match[0]["calories_per_serving"] == 210
            assert match[0]["protein_per_serving"] == 3.5
            assert match[0]["carbs_per_serving"] == 28.0
            assert match[0]["fat_per_serving"] == 9.2

            det = client.get("/mealie/recipes/detail", params={"slug": slug}).json()
            assert det["serving_size"] == "2 cookies"
            assert det["calories_per_serving"] == 210
            assert det["protein_per_serving"] == 3.5
            assert det["carbs_per_serving"] == 28.0
            assert det["fat_per_serving"] == 9.2

            # 4. Appears in /mealie/suggest for Cook cards
            with patch.object(grocy_mod.GrocyClient, "get_full_stock", AsyncMock(return_value=fake_stock)), \
                 patch.object(mealie_router, "_unit_tables", AsyncMock(return_value=(None, None))), \
                 patch.object(recipes_external, "find_recipes_for_ingredients", AsyncMock(return_value=[])):
                sug = client.get("/mealie/suggest?category=Baking&external=false")
                assert sug.status_code == 200
                ready = sug.json()["tiers"]["ready"]
                assert len(ready) == 1
                assert ready[0]["serving_size"] == "2 cookies"
                assert ready[0]["calories_per_serving"] == 210
                assert ready[0]["protein_per_serving"] == 3.5
                assert ready[0]["carbs_per_serving"] == 28.0
                assert ready[0]["fat_per_serving"] == 9.2

            # 5. Partial PUT without nutrition fields preserves existing values
            upd1 = client.put(f"/mealie/recipes/{slug}", json={
                "name": "Chocolate Chip Cookies",
                "ingredients": ["Flour"],
                "instructions": ["Bake until golden."],
            })
            assert upd1.status_code == 200
            det1 = client.get("/mealie/recipes/detail", params={"slug": slug}).json()
            assert det1["serving_size"] == "2 cookies"
            assert det1["calories_per_serving"] == 210
            assert det1["protein_per_serving"] == 3.5
            assert det1["carbs_per_serving"] == 28.0
            assert det1["fat_per_serving"] == 9.2

            # 6. Explicit update and explicit clear
            upd2 = client.put(f"/mealie/recipes/{slug}", json={
                "name": "Chocolate Chip Cookies",
                "serving_size": "1 cookie",
                "calories_per_serving": "105 kcal",
                "protein_per_serving": "2g",
                "carbs_per_serving": 14,
                "fat_per_serving": 4.5,
                "ingredients": ["Flour"],
                "instructions": ["Bake until golden."],
            })
            assert upd2.status_code == 200
            det2 = client.get("/mealie/recipes/detail", params={"slug": slug}).json()
            assert det2["serving_size"] == "1 cookie"
            assert det2["calories_per_serving"] == 105
            assert det2["protein_per_serving"] == 2.0
            assert det2["carbs_per_serving"] == 14.0
            assert det2["fat_per_serving"] == 4.5

            upd3 = client.put(f"/mealie/recipes/{slug}", json={
                "name": "Chocolate Chip Cookies",
                "serving_size": "",
                "calories_per_serving": None,
                "protein_per_serving": None,
                "carbs_per_serving": None,
                "fat_per_serving": None,
                "ingredients": ["Flour"],
                "instructions": ["Bake until golden."],
            })
            assert upd3.status_code == 200
            det3 = client.get("/mealie/recipes/detail", params={"slug": slug}).json()
            assert det3["serving_size"] == ""
            assert det3["calories_per_serving"] is None
            assert det3["protein_per_serving"] is None
            assert det3["carbs_per_serving"] is None
            assert det3["fat_per_serving"] is None
    finally:
        os.chdir(cwd)
