"""Tests for Pantry Pal's monthly meal plan calendar (spans, estimation, CRUD, UI)."""
from __future__ import annotations

import os
import re
import sys
from pathlib import Path
from unittest.mock import patch

SERVICE = Path(__file__).resolve().parents[1] / "service"
sys.path.insert(0, str(SERVICE))

from app.config import settings  # noqa: E402
from app.services import meal_plan as mp  # noqa: E402


def test_estimate_span_days_from_servings_and_serving_size():
    assert mp.estimate_span_days("4 SERVINGS", "1 plate") == 4
    assert mp.estimate_span_days("8 servings", "1 slice") == 7  # capped at 7
    assert mp.estimate_span_days("2", "") == 2
    assert mp.estimate_span_days("36cookies", "2 cookies") == 7  # 18 servings capped at 7
    assert mp.estimate_span_days("6 cookies", "2 cookies") == 3
    assert mp.estimate_span_days("", "") == 1
    assert mp.estimate_span_days("serves a crowd", "") == 1


def test_monthly_mealplan_api_spans_estimation_overlap_and_edit(monkeypatch, tmp_path):
    cwd = os.getcwd()
    os.chdir(SERVICE)
    monkeypatch.setattr(settings, "data_dir", str(tmp_path), raising=False)
    monkeypatch.setattr(settings, "auth_required", False, raising=False)
    monkeypatch.setattr(settings, "recipes_backend", "native", raising=False)

    from fastapi.testclient import TestClient
    from app.main import app

    try:
        client = TestClient(app)
        with patch.object(type(settings), "is_configured", lambda self: True):
            # 1. Page renders custom monthly calendar cleanly (CSP-safe)
            page = client.get("/ui/mealplan")
            assert page.status_code == 200
            html = page.text
            assert 'id="mp-calendar"' in html
            assert 'id="mp-prev"' in html
            assert 'id="mp-next"' in html
            assert 'id="mp-days"' in html
            assert "static/js/pages/mealplan-month.js" in html

            tpl = (SERVICE / "app" / "templates" / "mealplan_month.html").read_text()
            assert "<style" not in tpl
            assert not re.search(r"<script\b(?![^>]*\bsrc=)(?![^>]*application/json)", tpl)

            # 2. Create a recipe with 4 servings; planning it without span_days auto-estimates 4 days
            cr = client.post("/mealie/recipes/create", json={
                "name": "Lasagna",
                "servings": "4 servings",
                "serving_size": "1 plate",
                "ingredients": ["Pasta"],
                "instructions": ["Bake."],
            })
            assert cr.status_code == 200
            slug = cr.json()["slug"]
            listing = client.get("/mealie/recipes").json()
            rec = next(r for r in listing if r["slug"] == slug)
            assert rec["servings"] == "4 servings"

            p1 = client.post("/mealie/mealplan", json={
                "date": "2026-11-30",
                "entry_type": "dinner",
                "recipe_id": str(rec["id"]),
            })
            assert p1.status_code == 200
            e1 = p1.json()["entry"]
            assert e1["span_days"] == 4
            assert e1["recipe_slug"] == slug

            # 3. Free-form "Eat Out" entry with explicit 1-day span
            p2 = client.post("/mealie/mealplan", json={
                "date": "2026-12-05",
                "entry_type": "dinner",
                "title": "Eat Out - Sushi",
                "span_days": 1,
            })
            assert p2.status_code == 200
            e2 = p2.json()["entry"]
            assert e2["span_days"] == 1
            assert e2["title"] == "Eat Out - Sushi"

            # 4. Query December range — Lasagna starting Nov 30 (4 days: Nov 30..Dec 3) MUST overlap!
            dec = client.get("/mealie/mealplan", params={"start": "2026-12-01", "end": "2026-12-31"})
            assert dec.status_code == 200
            dec_entries = {e["id"]: e for e in dec.json()["entries"]}
            assert e1["id"] in dec_entries
            assert dec_entries[e1["id"]]["date"] == "2026-11-30"
            assert dec_entries[e1["id"]]["span_days"] == 4
            assert e2["id"] in dec_entries

            # 5. Move & resize Lasagna via PUT /mealie/mealplan/{id}
            upd = client.put(f"/mealie/mealplan/{e1['id']}", json={
                "date": "2026-12-02",
                "span_days": 5,
            })
            assert upd.status_code == 200
            assert upd.json()["entry"]["date"] == "2026-12-02"
            assert upd.json()["entry"]["span_days"] == 5

            # 5b. Integer recipe_id (as sent by Cook's Plan modal) + explicit span_days works without 422
            p3 = client.post("/mealie/mealplan", json={
                "date": "2026-12-09",
                "entry_type": "dinner",
                "recipe_id": int(rec["id"]),
                "span_days": 3,
            })
            assert p3.status_code == 200
            e3 = p3.json()["entry"]
            assert e3["span_days"] == 3
            assert e3["recipe_slug"] == slug
            cook_tpl = (SERVICE / "app" / "templates" / "cook_clean.html").read_text()
            assert 'id="plan-days"' in cook_tpl

            # 6. Clean up
            assert client.delete(f"/mealie/mealplan/{e1['id']}").status_code == 200
            assert client.delete(f"/mealie/mealplan/{e2['id']}").status_code == 200
            assert client.delete(f"/mealie/mealplan/{e3['id']}").status_code == 200
    finally:
        os.chdir(cwd)


def test_mealplan_date_aware_recipe_suggestions(monkeypatch, tmp_path):
    """GET /mealie/mealplan/suggest ranks recipes using simulated inventory on the target date."""
    from datetime import date, timedelta
    from unittest.mock import AsyncMock, patch

    cwd = os.getcwd()
    os.chdir(SERVICE)
    monkeypatch.setattr(settings, "data_dir", str(tmp_path), raising=False)
    monkeypatch.setattr(settings, "auth_required", False, raising=False)
    monkeypatch.setattr(settings, "recipes_backend", "native", raising=False)
    monkeypatch.setattr(settings, "shopping_backend", "grocy", raising=False)

    from fastapi.testclient import TestClient
    from app.database import SessionLocal
    from app.main import app
    from app.models.db_models import Recipe, ShoppingTrip
    from app.services import grocy as grocy_mod

    today = date.today()
    d_near = (today + timedelta(days=1)).isoformat()
    d_exp = (today + timedelta(days=2)).isoformat()
    d_trip = (today + timedelta(days=4)).isoformat()
    d_later = (today + timedelta(days=5)).isoformat()

    fake_stock = [
        {"product_id": 1, "name": "Salmon Fillet", "amount": 1.0, "best_before_date": d_exp, "days_remaining": 2, "urgency": "3d", "storage_bucket": "refrigerated"},
    ]
    fake_products = [
        {"id": 1, "name": "Salmon Fillet", "default_best_before_days": 3},
        {"id": 2, "name": "Black Beans", "default_best_before_days": 365},
    ]
    fake_lists = [{"id": 1, "name": "Fred Meyer"}]
    fake_shop_items = [
        {"id": 50, "shopping_list_id": 1, "note": "Black Beans", "product_id": 2, "product_name": "Black Beans", "amount": 2, "done": 0},
    ]

    try:
        client = TestClient(app)
        with SessionLocal() as db:
            db.query(ShoppingTrip).delete()
            db.add(ShoppingTrip(date=d_trip, list_id="1", store_name="Fred Meyer"))
            db.commit()

        with patch.object(type(settings), "is_configured", lambda self: True), \
             patch.object(grocy_mod.GrocyClient, "get_full_stock", AsyncMock(return_value=fake_stock)), \
             patch.object(grocy_mod.GrocyClient, "get_products", AsyncMock(return_value=fake_products)), \
             patch.object(grocy_mod.GrocyClient, "_cached_list", AsyncMock(return_value=[])), \
             patch.object(grocy_mod.GrocyClient, "get_shopping_lists", AsyncMock(return_value=fake_lists)), \
             patch.object(grocy_mod.GrocyClient, "get_all_shopping_items", AsyncMock(return_value=fake_shop_items)):

            # Create two Dinner recipes (one with an image path) + one Breakfast recipe
            r1 = client.post("/mealie/recipes/create", json={
                "name": "Pan Seared Salmon",
                "servings": "2 servings",
                "categories": ["Dinner"],
                "ingredients": ["1 lb salmon fillet"],
                "instructions": ["Sear."],
            }).json()
            r2 = client.post("/mealie/recipes/create", json={
                "name": "Black Bean Bowl",
                "servings": "4 servings",
                "categories": ["Dinner"],
                "ingredients": ["1 can black beans"],
                "instructions": ["Heat."],
            }).json()
            client.post("/mealie/recipes/create", json={
                "name": "Oatmeal",
                "servings": "1 serving",
                "categories": ["Breakfast"],
                "ingredients": ["1 cup oats"],
                "instructions": ["Boil."],
            })
            with SessionLocal() as db:
                row = db.query(Recipe).filter(Recipe.slug == r1["slug"]).one()
                row.image_path = f"{row.id}.jpg"
                db.commit()

            # Modal template renders suggestion container
            page = client.get("/ui/mealplan")
            assert page.status_code == 200
            assert 'id="mp-suggest-section"' in page.text
            assert 'id="mp-suggest-body"' in page.text

            # Near date (+1d, before trip +4d and before salmon expires +2d):
            # Pan Seared Salmon is ready + expiring + carries image URL; Black Bean Bowl is not yet bought!
            near = client.get(f"/mealie/mealplan/suggest?date={d_near}&category=Dinner")
            assert near.status_code == 200
            nd = near.json()
            assert nd["is_projected"] is True
            by_name_near = {s["name"]: s for s in nd["suggestions"]}
            assert "Oatmeal" not in by_name_near  # filtered by Dinner
            assert by_name_near["Pan Seared Salmon"]["tier"] == "ready"
            assert by_name_near["Pan Seared Salmon"]["expiring_items_used"] == ["Salmon Fillet"]
            assert by_name_near["Pan Seared Salmon"]["image"].startswith("/recipes/images/")
            assert by_name_near["Pan Seared Salmon"]["estimated_days"] == 2
            assert by_name_near["Black Bean Bowl"]["tier"] == "other"

            # Later date (+5d, after trip +4d buys Black Beans and after Salmon expires +2d):
            # Black Bean Bowl jumps to ready (4d estimated), Salmon drops to other!
            later = client.get(f"/mealie/mealplan/suggest?date={d_later}&category=Dinner")
            assert later.status_code == 200
            by_name_later = {s["name"]: s for s in later.json()["suggestions"]}
            assert by_name_later["Black Bean Bowl"]["tier"] == "ready"
            assert by_name_later["Black Bean Bowl"]["estimated_days"] == 4
            assert by_name_later["Pan Seared Salmon"]["tier"] == "other"

            # category=All includes Oatmeal too
            all_res = client.get(f"/mealie/mealplan/suggest?date={d_near}&category=All").json()
            assert any(s["name"] == "Oatmeal" for s in all_res["suggestions"])

            # Recipes already made/planned within the last 14 days are excluded from suggestions
            from app.models.db_models import MealPlanEntry, RecipeCookCount
            with SessionLocal() as db:
                # 1) Plan Black Bean Bowl 3 days before d_later -> blocked on d_later, allowed 15+ days later
                db.add(MealPlanEntry(
                    date=(today + timedelta(days=2)).isoformat(),
                    entry_type="dinner",
                    title="Black Bean Bowl",
                    recipe_slug=r2["slug"],
                    span_days=1,
                ))
                # 2) Mark Oatmeal cooked today -> blocked on d_near (1 day after today)
                db.add(RecipeCookCount(
                    recipe_key=f"mealie:oatmeal",
                    title="Oatmeal",
                    source="mealie",
                    count=1,
                    last_cooked_at=today.isoformat() + "T18:00:00+00:00",
                ))
                db.commit()

            blocked_later = client.get(f"/mealie/mealplan/suggest?date={d_later}&category=Dinner").json()
            assert all(s["name"] != "Black Bean Bowl" for s in blocked_later["suggestions"])
            assert blocked_later["excluded_recent_count"] == 1

            # 16 days after Black Bean Bowl (today + 18d) -> eligible again!
            d_far = (today + timedelta(days=18)).isoformat()
            far_res = client.get(f"/mealie/mealplan/suggest?date={d_far}&category=Dinner").json()
            assert any(s["name"] == "Black Bean Bowl" for s in far_res["suggestions"])

            blocked_cook = client.get(f"/mealie/mealplan/suggest?date={d_near}&category=All").json()
            assert all(s["name"] != "Oatmeal" for s in blocked_cook["suggestions"])

            # Invalid date -> 400
            assert client.get("/mealie/mealplan/suggest?date=bad-date").status_code == 400

        with SessionLocal() as db:
            db.query(MealPlanEntry).delete()
            db.query(RecipeCookCount).delete()
            db.query(ShoppingTrip).delete()
            db.commit()
    finally:
        os.chdir(cwd)
