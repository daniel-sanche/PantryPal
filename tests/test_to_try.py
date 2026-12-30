"""Tests for the 'To Try' recipe flag: defaults, toggling, auto-clear on cook
or past meal plan, and API/UI propagation across Recipes, Cook, and Meal Plan."""
from __future__ import annotations

import os
import sys
from datetime import date, timedelta
from pathlib import Path
from unittest.mock import AsyncMock, patch

import pytest
from fastapi.testclient import TestClient

SERVICE = Path(__file__).resolve().parents[1] / "service"
sys.path.insert(0, str(SERVICE))

from app.config import settings  # noqa: E402
from app.database import SessionLocal, ensure_schema  # noqa: E402
from app.models.db_models import MealPlanEntry, Recipe, RecipeCookCount  # noqa: E402
from app.services import cook_counts, meal_plan, recipe_store  # noqa: E402


@pytest.fixture(autouse=True)
def _clean_db():
    ensure_schema()
    db = SessionLocal()
    try:
        db.query(MealPlanEntry).delete()
        db.query(RecipeCookCount).delete()
        db.query(Recipe).delete()
        db.commit()
    finally:
        db.close()
    yield
    db = SessionLocal()
    try:
        db.query(MealPlanEntry).delete()
        db.query(RecipeCookCount).delete()
        db.query(Recipe).delete()
        db.commit()
    finally:
        db.close()


@pytest.fixture
def client(monkeypatch, tmp_path):
    cwd = os.getcwd()
    os.chdir(SERVICE)
    monkeypatch.setattr(settings, "auth_required", False, raising=False)
    monkeypatch.setattr(settings, "mealie_base_url", "", raising=False)
    monkeypatch.setattr(type(settings), "is_configured", lambda self: True)
    from app.main import app
    try:
        with TestClient(app) as c:
            yield c
    finally:
        os.chdir(cwd)


def test_new_recipes_default_to_try_and_explicit_false_is_respected():
    db = SessionLocal()
    try:
        r1 = recipe_store.create_from_parsed(
            db, {"name": "New Thai Curry", "ingredients": ["1 can coconut milk"]},
            source="url",
        )
        assert r1["to_try"] is True

        r2 = recipe_store.create_from_parsed(
            db, {"name": "Old Family Chili", "ingredients": ["1 lb beef"], "to_try": False},
            source="manual",
        )
        assert r2["to_try"] is False

        listed = {r["slug"]: r for r in recipe_store.list_recipes(db)}
        assert listed[r1["slug"]]["to_try"] is True
        assert listed[r2["slug"]]["to_try"] is False
    finally:
        db.close()


def test_record_cook_auto_clears_to_try():
    db = SessionLocal()
    try:
        r = recipe_store.create_from_parsed(
            db, {"name": "Shakshuka", "ingredients": ["4 eggs", "1 can tomatoes"]},
            source="url",
        )
        assert recipe_store.detail(db, r["slug"])["to_try"] is True

        cook_counts.record_cook(db, "mealie", slug=r["slug"], title="Shakshuka")
        assert recipe_store.detail(db, r["slug"])["to_try"] is False
    finally:
        db.close()


def test_past_meal_plan_auto_clears_to_try_without_wiping_manual_remark():
    db = SessionLocal()
    try:
        r = recipe_store.create_from_parsed(
            db, {"name": "Bibimbap", "ingredients": ["2 cups rice"]},
            source="manual",
        )
        slug = r["slug"]
        today = date(2026, 5, 10)
        yesterday = (today - timedelta(days=1)).isoformat()
        tomorrow = (today + timedelta(days=1)).isoformat()
        month_ago = (today - timedelta(days=30)).isoformat()

        # Set to_try_at to two weeks ago so yesterday's meal plan is >= to_try_at
        row = recipe_store.get_by_slug(db, slug)
        row.to_try = True
        row.to_try_at = (today - timedelta(days=14)).isoformat()
        db.commit()

        # Future meal plan does NOT clear to_try
        mp_future = meal_plan.add_entry(
            db, date=tomorrow, entry_type="dinner", recipe_id=slug, title="Bibimbap",
        )
        assert recipe_store.sync_past_mealplan_to_try(db, today=today) == 0
        assert recipe_store.get_by_slug(db, slug).to_try is True
        meal_plan.delete_entry(db, mp_future["id"])

        # Past meal plan scheduled after to_try_at DOES clear to_try
        meal_plan.add_entry(
            db, date=yesterday, entry_type="dinner", recipe_id=slug, title="Bibimbap",
        )
        assert recipe_store.sync_past_mealplan_to_try(db, today=today) == 1
        assert recipe_store.get_by_slug(db, slug).to_try is False

        # Manually re-marking to_try today is NOT wiped by an older meal plan
        res = recipe_store.set_to_try(db, slug, True, today=today)
        assert res["to_try"] is True
        meal_plan.add_entry(
            db, date=month_ago, entry_type="dinner", recipe_id=slug, title="Bibimbap",
        )
        assert recipe_store.sync_past_mealplan_to_try(db, today=today) == 0
        assert recipe_store.get_by_slug(db, slug).to_try is True
    finally:
        db.close()


def test_to_try_api_toggle_and_propagation(client):
    # Create two recipes: one default (to_try=True), one explicit to_try=False
    r_new = client.post("/mealie/recipes/create", json={
        "name": "Miso Ramen",
        "ingredients": ["ramen noodles", "miso paste"],
        "instructions": ["Boil broth and serve."],
        "categories": ["Dinner"],
    })
    assert r_new.status_code == 200
    slug_new = r_new.json()["slug"]

    r_old = client.post("/mealie/recipes/create", json={
        "name": "Grilled Cheese",
        "ingredients": ["bread", "cheddar"],
        "instructions": ["Toast until golden."],
        "categories": ["Dinner"],
        "to_try": False,
    })
    assert r_old.status_code == 200
    slug_old = r_old.json()["slug"]

    # /mealie/recipes & /mealie/recipes/detail carry to_try
    items = {r["slug"]: r for r in client.get("/mealie/recipes?mine=true&external=false").json()}
    assert items[slug_new]["to_try"] is True
    assert items[slug_old]["to_try"] is False

    det = client.get(f"/mealie/recipes/detail?slug={slug_new}").json()
    assert det["to_try"] is True

    # Toggle endpoint flips False -> True and explicit False clears it
    t1 = client.post(f"/mealie/recipes/{slug_old}/to-try", json={})
    assert t1.status_code == 200 and t1.json()["to_try"] is True
    t2 = client.post(f"/mealie/recipes/{slug_old}/to-try", json={"to_try": False})
    assert t2.status_code == 200 and t2.json()["to_try"] is False

    # /mealie/suggest supports to_try=true filtering and carries to_try on cards
    fake_stock = [{"name": "ramen noodles"}, {"name": "miso paste"}, {"name": "bread"}, {"name": "cheddar"}]
    with patch("app.routers.mealie.GrocyClient") as mock_grocy, \
         patch("app.routers.mealie._unit_tables", new=AsyncMock(return_value=(None, None))), \
         patch("app.routers.mealie._active_shopping_items", new=AsyncMock(return_value=[])):
        mock_grocy.return_value.get_full_stock = AsyncMock(return_value=fake_stock)
        all_sug = client.get("/mealie/suggest?external=false").json()
        all_slugs = [r["slug"] for tier in all_sug["tiers"].values() for r in tier]
        assert slug_new in all_slugs and slug_old in all_slugs

        tt_sug = client.get("/mealie/suggest?external=false&to_try=true").json()
        tt_items = [r for tier in tt_sug["tiers"].values() for r in tier]
        assert [r["slug"] for r in tt_items] == [slug_new]
        assert tt_items[0]["to_try"] is True

        # /mealie/mealplan/suggest carries to_try
        tomorrow = (date.today() + timedelta(days=1)).isoformat()
        mp_sug = client.get(f"/mealie/mealplan/suggest?date={tomorrow}&category=All").json()
        by_slug = {r["slug"]: r for r in mp_sug["suggestions"]}
        assert by_slug[slug_new]["to_try"] is True
        assert by_slug[slug_old]["to_try"] is False

    # Upcoming mealplan entry carries recipe_to_try
    tomorrow = (date.today() + timedelta(days=1)).isoformat()
    add_mp = client.post("/mealie/mealplan", json={
        "date": tomorrow, "entry_type": "dinner", "recipe_id": slug_new, "title": "Miso Ramen",
    })
    assert add_mp.status_code == 200
    mp = client.get(f"/mealie/mealplan?start={tomorrow}&end={tomorrow}").json()
    assert mp["entries"][0]["recipe_to_try"] is True

    # Templates expose To Try & Delete UI controls (once per target modal)
    recipes_html = client.get("/ui/recipes").text
    assert 'id="pv-tags"' in recipes_html
    assert 'id="ed-categories"' in recipes_html
    assert recipes_html.count('id="pv-delete"') == 1
    assert recipes_html.count('id="editor-delete"') == 1
    cook_html = client.get("/ui/cook").text
    assert 'id="cpv-tags"' in cook_html
    assert cook_html.count('id="cpv-delete"') == 1
    assert 'id="mp-sug-filter-totry"' in client.get("/ui/mealplan").text

    # Deleting a native recipe via DELETE /recipes/{slug} removes it cleanly
    d_resp = client.delete(f"/recipes/{slug_old}")
    assert d_resp.status_code == 200 and d_resp.json()["ok"] is True
    assert client.get(f"/mealie/recipes/detail?slug={slug_old}").status_code == 404


def test_source_url_editable_for_manual_and_existing_recipes(client):
    assert 'id="ed-source-url"' in client.get("/ui/recipes").text

    # Manual create with source_url (auto-adds https:// for bare domain)
    c1 = client.post("/mealie/recipes/create", json={
        "name": "Manual Pasta",
        "source_url": "example.com/best-pasta",
        "ingredients": ["pasta"],
        "instructions": ["Boil."],
    })
    assert c1.status_code == 200
    slug = c1.json()["slug"]
    assert client.get(f"/mealie/recipes/detail?slug={slug}").json()["source_url"] == "https://example.com/best-pasta"

    # Update changes source_url
    u1 = client.put(f"/mealie/recipes/{slug}", json={
        "name": "Manual Pasta",
        "source_url": "https://cooking.example.org/pasta-v2",
        "ingredients": ["pasta"],
        "instructions": ["Boil."],
    })
    assert u1.status_code == 200
    assert client.get(f"/mealie/recipes/detail?slug={slug}").json()["source_url"] == "https://cooking.example.org/pasta-v2"

    # Unsafe scheme is refused
    u_bad = client.put(f"/mealie/recipes/{slug}", json={
        "name": "Manual Pasta",
        "source_url": "javascript:alert(1)",
        "ingredients": ["pasta"],
        "instructions": ["Boil."],
    })
    assert u_bad.status_code == 422

    # Blank string clears source_url
    u_clear = client.put(f"/mealie/recipes/{slug}", json={
        "name": "Manual Pasta",
        "source_url": "",
        "ingredients": ["pasta"],
        "instructions": ["Boil."],
    })
    assert u_clear.status_code == 200
    assert client.get(f"/mealie/recipes/detail?slug={slug}").json()["source_url"] == ""
