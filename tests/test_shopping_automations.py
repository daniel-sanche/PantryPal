"""Tests for Shopping Automations (recurring rules, skip-if-present, automated icon)."""
from __future__ import annotations

import os
import re
import sys
from datetime import date
from pathlib import Path
from unittest.mock import AsyncMock, patch

SERVICE = Path(__file__).resolve().parents[1] / "service"
sys.path.insert(0, str(SERVICE))

from app.config import settings  # noqa: E402
from app.services import shopping_automations as sa  # noqa: E402


def test_interval_normalization_and_date_advance():
    assert sa.normalize_interval(2, "weeks") == (2, "weeks")
    assert sa.normalize_interval(5, "day") == (5, "days")
    assert sa.normalize_interval(0, "days") == (1, "days")
    assert sa.interval_days(2, "weeks") == 14
    assert sa.interval_days(3, "days") == 3
    assert sa.advance_next_date(date(2026, 11, 30), 2, "weeks") == "2026-12-14"
    assert sa.advance_next_date(date(2026, 11, 30), 5, "days") == "2026-12-05"


def test_shopping_automations_page_and_crud_and_run(monkeypatch, tmp_path):
    cwd = os.getcwd()
    os.chdir(SERVICE)
    monkeypatch.setattr(settings, "data_dir", str(tmp_path), raising=False)
    monkeypatch.setattr(settings, "auth_required", False, raising=False)
    monkeypatch.setattr(settings, "shopping_backend", "grocy", raising=False)

    from fastapi.testclient import TestClient
    from app.database import SessionLocal
    from app.main import app
    from app.models.db_models import AutomatedShoppingEntry, ShoppingAutomation
    from app.services import grocy as grocy_mod
    from app.services import shopping_source as ss

    fake_lists = [{"id": 1, "name": "Costco"}, {"id": 2, "name": "Trader Joe's"}]
    fake_items = [
        {"id": 501, "shopping_list_id": 1, "note": "Paper Towels", "product_id": None, "product_name": "", "amount": 1, "done": 0},
    ]
    next_item_id = 600

    async def fake_add_item(list_id, note, quantity=1.0):
        nonlocal next_item_id
        next_item_id += 1
        fake_items.append({
            "id": next_item_id,
            "shopping_list_id": int(list_id),
            "note": note,
            "product_id": None,
            "product_name": "",
            "amount": quantity,
            "done": 0,
        })
        return {"id": next_item_id}

    try:
        client = TestClient(app)
        with SessionLocal() as db:
            db.query(AutomatedShoppingEntry).delete()
            db.query(ShoppingAutomation).delete()
            db.commit()

        with patch.object(type(settings), "is_configured", lambda self: True), \
             patch.object(grocy_mod.GrocyClient, "ensure_shopping_list", AsyncMock(return_value=1)), \
             patch.object(grocy_mod.GrocyClient, "get_shopping_lists", AsyncMock(side_effect=lambda: list(fake_lists))), \
             patch.object(grocy_mod.GrocyClient, "get_all_shopping_items", AsyncMock(side_effect=lambda: list(fake_items))), \
             patch.object(grocy_mod.GrocyClient, "get_products", AsyncMock(return_value=[])), \
             patch.object(ss, "grocy_add_item", side_effect=fake_add_item):

            # 1. Page renders cleanly & CSP-safe (no manual "Run due now" or cross-page buttons)
            page = client.get("/ui/shopping-automations")
            assert page.status_code == 200
            assert 'id="sa-new-item"' in page.text
            assert 'id="sa-run-due-btn"' not in page.text
            tpl = (SERVICE / "app" / "templates" / "shopping_automations.html").read_text()
            assert 'href="ui/shopping"' not in tpl
            assert "<style" not in tpl
            assert not re.search(r"<script\b(?![^>]*\bsrc=)(?![^>]*application/json)", tpl)
            shop_tpl = (SERVICE / "app" / "templates" / "shopping.html").read_text()
            assert 'href="ui/shopping-automations"' not in shop_tpl
            sa_js = (SERVICE / "app" / "static" / "js" / "pages" / "shopping-automations.js").read_text()
            assert "saSuggestRow" in sa_js
            assert "saPickRowSuggestion" in sa_js

            # 2. Create 3 rules:
            #    - r1: due today, NOT on list -> should add and mark automated=True
            #    - r2: due today, ALREADY on list ("paper towels") -> should do nothing
            #    - r3: future date (2099-01-01) -> should not run
            today_str = date.today().isoformat()
            r1 = client.post("/mealie/shopping/automations", json={
                "item_name": "Whole Milk", "list_id": "2", "interval_value": 1, "interval_unit": "weeks", "next_run_date": today_str,
            }).json()["rule"]
            r2 = client.post("/mealie/shopping/automations", json={
                "item_name": "paper towels", "list_id": "1", "interval_value": 3, "interval_unit": "weeks", "next_run_date": today_str,
            }).json()["rule"]
            r3 = client.post("/mealie/shopping/automations", json={
                "item_name": "Coffee Beans", "list_id": "2", "interval_value": 2, "interval_unit": "weeks", "next_run_date": "2099-01-01",
            }).json()["rule"]

            # 3. Run due automations
            run = client.post("/mealie/shopping/automations/run", json={})
            assert run.status_code == 200
            rd = run.json()
            assert rd["checked"] == 2
            assert [a["item_name"] for a in rd["added"]] == ["Whole Milk"]
            assert [s["item_name"] for s in rd["skipped"]] == ["paper towels"]
            assert rd["skipped"][0]["reason"] == "already_on_list"

            # 4. GET /mealie/shopping/all marks ONLY Whole Milk as automated=True (not Paper Towels)
            all_res = client.get("/mealie/shopping/all").json()["lists"]
            by_name = {it["note"]: it for lst in all_res for it in lst["items"]}
            assert by_name["Whole Milk"]["automated"] is True
            assert by_name["Paper Towels"]["automated"] is False

            # 5. Update rule & delete rules cleanly
            upd = client.put(f"/mealie/shopping/automations/{r3['id']}", json={"enabled": False, "interval_value": 10, "interval_unit": "days"})
            assert upd.status_code == 200
            assert upd.json()["rule"]["enabled"] is False
            assert upd.json()["rule"]["interval_value"] == 10
            assert upd.json()["rule"]["interval_unit"] == "days"

            # 6. One-shot automation runs once and auto-disables (both when adding and when skipping)
            r_once = client.post("/mealie/shopping/automations", json={
                "item_name": "Fresh Basil", "list_id": "2", "interval_value": 1, "interval_unit": "once", "next_run_date": today_str,
            }).json()["rule"]
            assert r_once["interval_unit"] == "once"
            assert r_once["one_shot"] is True
            assert r_once["enabled"] is True

            run_once = client.post("/mealie/shopping/automations/run", json={}).json()
            assert [a["item_name"] for a in run_once["added"]] == ["Fresh Basil"]
            rules_after = {r["id"]: r for r in client.get("/mealie/shopping/automations").json()["rules"]}
            assert rules_after[r_once["id"]]["enabled"] is False
            assert rules_after[r_once["id"]]["last_added_at"] == today_str
            # Running again does NOT re-run the completed one-shot rule
            run_again = client.post("/mealie/shopping/automations/run", json={}).json()
            assert run_again["checked"] == 0

            # Switching a rule between recurring and once works cleanly
            sw = client.put(f"/mealie/shopping/automations/{r3['id']}", json={"interval_unit": "once"})
            assert sw.status_code == 200
            assert sw.json()["rule"]["interval_unit"] == "once"
            assert sw.json()["rule"]["one_shot"] is True

            for rid in (r1["id"], r2["id"], r3["id"], r_once["id"]):
                assert client.delete(f"/mealie/shopping/automations/{rid}").status_code == 200

        with SessionLocal() as db:
            db.query(AutomatedShoppingEntry).delete()
            db.query(ShoppingAutomation).delete()
            db.commit()
    finally:
        os.chdir(cwd)
