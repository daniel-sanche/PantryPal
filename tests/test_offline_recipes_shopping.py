"""Tests for offline support on Shopping Lists, Recipes, and On the Line."""
from __future__ import annotations

import os
import sys
from pathlib import Path
from unittest.mock import patch

import pytest

SERVICE = Path(__file__).resolve().parents[1] / "service"
sys.path.insert(0, str(SERVICE))

from app.config import settings  # noqa: E402


@pytest.fixture
def client(monkeypatch, tmp_path):
    cwd = os.getcwd()
    os.chdir(SERVICE)
    monkeypatch.setattr(settings, "data_dir", str(tmp_path), raising=False)
    monkeypatch.setattr(settings, "auth_required", False, raising=False)
    monkeypatch.setattr(settings, "recipe_source", "native", raising=False)
    monkeypatch.setattr(settings, "shopping_backend", "grocy", raising=False)

    from fastapi.testclient import TestClient
    from app.main import app

    try:
        yield TestClient(app)
    finally:
        os.chdir(cwd)


def test_sw_caches_shopping_recipes_current_recipe_and_images(client):
    r = client.get("/sw.js")
    assert r.status_code == 200
    body = r.text
    assert "/ui/shopping" in body
    assert "/ui/recipes" in body
    assert "/ui/current-recipe" in body
    assert "/recipes/images/" in body


def test_recipes_and_current_recipe_pages_render_offline_banners(client):
    with patch.object(type(settings), "is_configured", lambda self: True):
        r_rec = client.get("/ui/recipes")
        r_cr = client.get("/ui/current-recipe")
    assert r_rec.status_code == 200
    assert 'id="recipes-offline-banner"' in r_rec.text
    assert 'retryRecipesOnline()' in r_rec.text
    assert '"shopping_backend": "grocy"' in r_rec.text

    assert r_cr.status_code == 200
    assert 'id="cr-offline-banner"' in r_cr.text
    assert 'retryCurrentRecipeOnline()' in r_cr.text


def test_mealie_recipes_include_details_bundles_native_recipes(client, monkeypatch, tmp_path):
    from sqlalchemy import create_engine
    from sqlalchemy.orm import sessionmaker
    from app.database import Base, get_db
    from app.main import app
    from app.services import recipe_store

    db_path = tmp_path / "offline_recipes.db"
    engine = create_engine(f"sqlite:///{db_path}", connect_args={"check_same_thread": False})
    Base.metadata.create_all(bind=engine)
    SessionLocal = sessionmaker(autocommit=False, autoflush=False, bind=engine)

    with SessionLocal() as db:
        recipe_store.create_from_parsed(db, {
            "name": "Trail Tacos",
            "description": "Quick camp tacos",
            "servings": "4",
            "total_time": "20 min",
            "ingredients": ["1 lb ground beef", "8 corn tortillas", "1 cup salsa"],
            "instructions": ["Brown the beef.", "Warm tortillas and serve with salsa."],
            "categories": ["Dinner"],
        })

    def _override_db():
        db = SessionLocal()
        try:
            yield db
        finally:
            db.close()

    app.dependency_overrides[get_db] = _override_db
    try:
        with patch.object(type(settings), "is_configured", lambda self: True):
            r_plain = client.get("/mealie/recipes?mine=true&external=false")
            assert r_plain.status_code == 200
            plain_items = r_plain.json()
            assert len(plain_items) == 1
            assert "detail" not in plain_items[0]

            r_bundle = client.get("/mealie/recipes?mine=true&external=false&include_details=1")
            assert r_bundle.status_code == 200
            bundle_items = r_bundle.json()
            assert len(bundle_items) == 1
            det = bundle_items[0]["detail"]
            assert det["name"] == "Trail Tacos"
            assert "1 lb ground beef" in det["ingredients"]
            assert det["instructions"] == ["Brown the beef.", "Warm tortillas and serve with salsa."]
    finally:
        app.dependency_overrides.pop(get_db, None)
