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
