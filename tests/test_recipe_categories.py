"""Tests for customizable recipe categories, settings endpoint, and Recipes UI."""
from __future__ import annotations

import os
import sys
from pathlib import Path
from unittest.mock import patch

SERVICE = Path(__file__).resolve().parents[1] / "service"
sys.path.insert(0, str(SERVICE))

from app import recipe_categories as rc  # noqa: E402
from app.config import settings  # noqa: E402


def test_normalize_recipe_categories_drops_reserved_and_dedupes():
    assert rc.normalize_recipe_categories(
        [" Dinner ", "breakfast", "DINNER", "All", "Uncategorized", "", "Baking"]
    ) == ["Dinner", "breakfast", "Baking"]
    assert rc.normalize_default_category("dinner", ["Dinner", "Baking"]) == "Dinner"
    assert rc.normalize_default_category("all", ["Dinner", "Baking"]) == "All"
    assert rc.normalize_default_category("Missing", ["Dinner", "Baking"]) == "Dinner"


def test_recipe_categories_settings_and_crud_roundtrip(monkeypatch, tmp_path):
    cwd = os.getcwd()
    os.chdir(SERVICE)
    monkeypatch.setattr(settings, "data_dir", str(tmp_path), raising=False)
    monkeypatch.setattr(settings, "auth_required", False, raising=False)
    monkeypatch.setattr(settings, "recipes_backend", "native", raising=False)
    monkeypatch.setattr(
        settings,
        "recipe_categories",
        list(rc.DEFAULT_RECIPE_CATEGORIES),
        raising=False,
    )
    monkeypatch.setattr(settings, "recipe_default_category", "Dinner", raising=False)
    from fastapi.testclient import TestClient
    from app.main import app
    try:
        client = TestClient(app)
        with patch.object(type(settings), "is_configured", lambda self: True):
            # Customize categories & default tab via Settings API
            sr = client.post(
                "/setup/recipe-categories",
                json={
                    "categories": ["Dinner", "Baking", "Breakfast", "All", "dinner"],
                    "default_category": "Dinner",
                },
            )
            assert sr.status_code == 200
            sdata = sr.json()
            assert sdata["categories"] == ["Dinner", "Baking", "Breakfast"]
            assert sdata["default_category"] == "Dinner"

            # Create a recipe with categories
            cr = client.post(
                "/mealie/recipes/create",
                json={
                    "name": "Cinnamon Muffins",
                    "description": "Warm weekend muffins",
                    "ingredients": ["2 cups flour", "1 tsp cinnamon"],
                    "instructions": ["Mix and bake"],
                    "categories": ["Breakfast", "Baking"],
                },
            )
            assert cr.status_code == 200
            slug = cr.json()["slug"]

            # List & detail both return the saved categories
            lr = client.get("/mealie/recipes?mine=true&external=false")
            assert lr.status_code == 200
            found = next(x for x in lr.json() if x["slug"] == slug)
            assert found["categories"] == ["Breakfast", "Baking"]

            dr = client.get(f"/mealie/recipes/detail?slug={slug}")
            assert dr.status_code == 200
            assert dr.json()["categories"] == ["Breakfast", "Baking"]

            # Update categories via PUT
            ur = client.put(
                f"/mealie/recipes/{slug}",
                json={
                    "name": "Cinnamon Muffins",
                    "description": "Warm weekend muffins",
                    "ingredients": ["2 cups flour", "1 tsp cinnamon"],
                    "instructions": ["Mix and bake"],
                    "categories": ["Baking"],
                },
            )
            assert ur.status_code == 200
            dr2 = client.get(f"/mealie/recipes/detail?slug={slug}")
            assert dr2.json()["categories"] == ["Baking"]

            # Recipes page & Setup page render category controls
            recipes_html = client.get("/ui/recipes").text
            assert 'id="recipe-cat-tabs"' in recipes_html
            assert 'id="ed-categories"' in recipes_html
            assert '"recipe_default_category": "Dinner"' in recipes_html

            setup_html = client.get("/setup").text
            assert 'id="recipe-cat-editor"' in setup_html
            assert 'id="recipeDefaultCategory"' in setup_html
    finally:
        os.chdir(cwd)
