"""Tests for PantryPal's clean Cook page and local + web category filtering."""
from __future__ import annotations

import os
import re
import sys
from pathlib import Path
from unittest.mock import AsyncMock, patch

SERVICE = Path(__file__).resolve().parents[1] / "service"
sys.path.insert(0, str(SERVICE))

from app import recipe_categories as rc  # noqa: E402
from app.config import settings  # noqa: E402


def test_external_category_filtering_separates_dinner_breakfast_baking_snacks():
    web = [
        {"name": "Beef Bourguignon", "description": "French, Beef", "categories": ["Beef"]},
        {"name": "Buttermilk Pancakes", "description": "American, Breakfast", "categories": ["Breakfast"]},
        {"name": "Chocolate Fudge Cake", "description": "British, Dessert", "categories": ["Dessert"]},
        {"name": "Crispy Spring Rolls", "description": "Chinese, Starter", "categories": ["Starter"]},
    ]
    dinner = [r["name"] for r in rc.filter_recipes_by_category(web, "Dinner", is_external=True)]
    assert dinner == ["Beef Bourguignon"]

    breakfast = [r["name"] for r in rc.filter_recipes_by_category(web, "Breakfast", is_external=True)]
    assert breakfast == ["Buttermilk Pancakes"]

    baking = [r["name"] for r in rc.filter_recipes_by_category(web, "Baking", is_external=True)]
    assert baking == ["Chocolate Fudge Cake"]

    snacks = [r["name"] for r in rc.filter_recipes_by_category(web, "Snacks", is_external=True)]
    assert snacks == ["Crispy Spring Rolls"]

    all_web = [r["name"] for r in rc.filter_recipes_by_category(web, "All", is_external=True)]
    assert len(all_web) == 4


def test_clean_cook_page_is_decluttered_and_collapses_shop_and_web(monkeypatch, tmp_path):
    cwd = os.getcwd()
    os.chdir(SERVICE)
    monkeypatch.setattr(settings, "data_dir", str(tmp_path), raising=False)
    monkeypatch.setattr(settings, "auth_required", False, raising=False)
    from fastapi.testclient import TestClient
    from app.main import app
    try:
        client = TestClient(app)
        with patch.object(type(settings), "is_configured", lambda self: True):
            r = client.get("/ui/cook")
        assert r.status_code == 200
        html = r.text
        assert "What Can I Cook?" not in html
        assert "Launch cook wizard" not in html
        assert "Tune My Suggestions" not in html
        assert 'id="cook-cat-tabs"' in html
        assert 'id="shop-run-toggle"' in html and 'aria-expanded="false"' in html
        assert 'id="shop-run-body"' in html
        assert 'id="ext-toggle"' in html
        assert 'id="ext-body"' in html
        assert "static/js/pages/cook-clean.js" in html

        tpl = (SERVICE / "app" / "templates" / "cook_clean.html").read_text()
        assert "<style" not in tpl
        assert not re.search(r"<script\b(?![^>]*\bsrc=)(?![^>]*application/json)", tpl)
    finally:
        os.chdir(cwd)


def test_suggest_endpoint_filters_both_local_and_web_by_category(monkeypatch, tmp_path):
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
        {"name": "Eggs", "amount": 6, "days_remaining": 5},
        {"name": "Ground Beef", "amount": 1, "days_remaining": 2},
        {"name": "Flour", "amount": 1, "days_remaining": 90},
    ]
    fake_web = [
        {
            "name": "Beef Stew", "slug": None, "external_id": "101", "source": "themealdb",
            "description": "British, Beef", "categories": ["Beef"],
            "ingredients": ["Ground Beef"], "recipeIngredient": [{"note": "Ground Beef"}],
        },
        {
            "name": "Fluffy Pancakes", "slug": None, "external_id": "102", "source": "themealdb",
            "description": "American, Breakfast", "categories": ["Breakfast"],
            "ingredients": ["Eggs", "Flour"], "recipeIngredient": [{"note": "Eggs"}, {"note": "Flour"}],
        },
    ]
    try:
        client = TestClient(app)
        with patch.object(type(settings), "is_configured", lambda self: True):
            client.post("/mealie/recipes/create", json={
                "name": "Test Burgers", "ingredients": ["Ground Beef"],
                "instructions": ["Grill"], "categories": ["Dinner"],
            })
            client.post("/mealie/recipes/create", json={
                "name": "Test Omelet", "ingredients": ["Eggs"],
                "instructions": ["Cook"], "categories": ["Breakfast"],
            })
            with patch.object(grocy_mod.GrocyClient, "get_full_stock", AsyncMock(return_value=fake_stock)), \
                 patch.object(mealie_router, "_unit_tables", AsyncMock(return_value=(None, None))), \
                 patch.object(recipes_external, "find_recipes_for_ingredients", AsyncMock(return_value=fake_web)):
                r_din = client.get("/mealie/suggest?category=Dinner")
                assert r_din.status_code == 200
                d_din = r_din.json()
                local_din = [x["name"] for tier in d_din["tiers"].values() for x in tier]
                web_din = [x["name"] for tier in d_din["external_tiers"].values() for x in tier]
                assert local_din == ["Test Burgers"]
                assert web_din == ["Beef Stew"]

                r_brk = client.get("/mealie/suggest?category=Breakfast")
                assert r_brk.status_code == 200
                d_brk = r_brk.json()
                local_brk = [x["name"] for tier in d_brk["tiers"].values() for x in tier]
                web_brk = [x["name"] for tier in d_brk["external_tiers"].values() for x in tier]
                assert local_brk == ["Test Omelet"]
                assert web_brk == ["Fluffy Pancakes"]
    finally:
        os.chdir(cwd)


def test_classify_recipes_reports_matched_stock_items():
    from app.services import recipe_match as rm

    stock = [
        {"name": "Rao's Marinara Sauce", "amount": 1, "days_remaining": 2, "storage_bucket": "refrigerated"},
        {"name": "Basil Pesto", "amount": 1, "days_remaining": 30},
        {"name": "Penne Pasta", "amount": 1, "days_remaining": 120},
        {"name": "Cremini Mushrooms", "amount": 1, "days_remaining": 10},
    ]
    recipes = [
        {
            "name": "Pasta",
            "slug": "pasta",
            "source": "mealie",
            "recipeIngredient": [
                {"display": "pasta", "note": "pasta"},
                {"display": "pasta sauce or pesto or marinara or alfredo", "note": "pasta sauce or pesto or marinara or alfredo"},
                {"display": "Mushrooms", "note": "Mushrooms", "title": "Optional"},
            ],
        },
    ]
    tiers = rm.classify_recipes(recipes, stock)
    assert len(tiers["ready"]) == 1
    item = tiers["ready"][0]
    assert item["matched_stock"]["pasta"] == ["Penne Pasta"]
    assert item["matched_stock"]["pasta sauce or pesto or marinara or alfredo"] == [
        "Rao's Marinara Sauce",
        "Basil Pesto",
    ]
    assert item["matched_stock"]["Mushrooms"] == ["Cremini Mushrooms"]
    assert item["expiring_items_used"] == ["Rao's Marinara Sauce"]
