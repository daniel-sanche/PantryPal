"""Tests for Meal Plan Shopping Trips and projected automations."""
from __future__ import annotations

import os
import re
import sys
from pathlib import Path
from unittest.mock import AsyncMock, patch

SERVICE = Path(__file__).resolve().parents[1] / "service"
sys.path.insert(0, str(SERVICE))

from app.config import settings  # noqa: E402
from app.services import shopping_trips as st  # noqa: E402


def test_projected_automations_for_date_filters_and_deduplicates():
    rules = [
        {"id": 1, "item_name": "Whole Milk", "list_id": "2", "quantity": 1.0, "interval_value": 1, "interval_unit": "weeks", "enabled": True, "next_run_date": "2026-12-05"},
        {"id": 2, "item_name": "Eggs", "list_id": "2", "quantity": 2.0, "interval_value": 1, "interval_unit": "weeks", "enabled": True, "next_run_date": "2026-12-10"},
        {"id": 3, "item_name": "Bread", "list_id": "2", "quantity": 1.0, "interval_value": 1, "interval_unit": "weeks", "enabled": False, "next_run_date": "2026-12-01"},
        {"id": 4, "item_name": "Paper Towels", "list_id": "1", "quantity": 1.0, "interval_value": 3, "interval_unit": "weeks", "enabled": True, "next_run_date": "2026-12-01"},
        {"id": 5, "item_name": "Romaine Lettuce", "list_id": "2", "quantity": 1.0, "interval_value": 1, "interval_unit": "weeks", "enabled": True, "next_run_date": "2026-12-03"},
    ]

    # Before Dec 5: only Romaine Lettuce is due, and if it's already on the list it's skipped
    early = st.projected_automations_for_date(rules, "2", "2026-12-04", {"romaine lettuce"})
    assert early == []

    # On Dec 7: Whole Milk is due (Dec 5 <= Dec 7), Eggs (Dec 10) is not, Bread is disabled, Paper Towels is another store
    mid = st.projected_automations_for_date(rules, "2", "2026-12-07", {"romaine lettuce"}, known_names={"whole milk"})
    assert [p["note"] for p in mid] == ["Whole Milk"]
    assert mid[0]["in_db"] is True
    assert mid[0]["projected"] is True
    assert mid[0]["automated"] is True

    # On Dec 12: both Whole Milk and Eggs are due
    late = st.projected_automations_for_date(rules, "2", "2026-12-12", {"romaine lettuce"})
    assert [p["note"] for p in late] == ["Whole Milk", "Eggs"]
    assert late[1]["display"] == "2 x Eggs"


def test_mealplan_shopping_trips_crud_preview_and_calendar_ui(monkeypatch, tmp_path):
    cwd = os.getcwd()
    os.chdir(SERVICE)
    monkeypatch.setattr(settings, "data_dir", str(tmp_path), raising=False)
    monkeypatch.setattr(settings, "auth_required", False, raising=False)
    monkeypatch.setattr(settings, "shopping_backend", "grocy", raising=False)
    monkeypatch.setattr(settings, "recipes_backend", "native", raising=False)
    monkeypatch.setattr(settings, "shopping_list_order", [], raising=False)
    monkeypatch.setattr(settings, "default_shopping_list_id", "", raising=False)

    from fastapi.testclient import TestClient
    from app.database import SessionLocal
    from app.main import app
    from app.models.db_models import AutomatedShoppingEntry, ShoppingAutomation, ShoppingTrip
    from app.services import grocy as grocy_mod

    fake_lists = [{"id": 1, "name": "Costco"}, {"id": 2, "name": "Trader Joe's"}]
    fake_items = [
        {"id": 701, "shopping_list_id": 2, "note": "Bananas", "product_id": 11, "product_name": "Bananas", "amount": 1, "done": 0},
        {"id": 702, "shopping_list_id": 2, "note": "Mystery Sauce", "product_id": None, "product_name": "", "amount": 1, "done": 0},
        {"id": 703, "shopping_list_id": 1, "note": "Paper Towels", "product_id": None, "product_name": "", "amount": 1, "done": 0},
    ]
    fake_products = [{"id": 11, "name": "Bananas"}, {"id": 12, "name": "Oat Milk"}]

    async def fake_get_items(self, lid):
        return [r for r in fake_items if int(r["shopping_list_id"]) == int(lid)]

    try:
        client = TestClient(app)
        with SessionLocal() as db:
            db.query(ShoppingTrip).delete()
            db.query(AutomatedShoppingEntry).delete()
            db.query(ShoppingAutomation).delete()
            db.commit()

        with patch.object(type(settings), "is_configured", lambda self: True), \
             patch.object(grocy_mod.GrocyClient, "ensure_shopping_list", AsyncMock(return_value=1)), \
             patch.object(grocy_mod.GrocyClient, "get_shopping_lists", AsyncMock(side_effect=lambda: list(fake_lists))), \
             patch.object(grocy_mod.GrocyClient, "get_all_shopping_items", AsyncMock(side_effect=lambda: list(fake_items))), \
             patch.object(grocy_mod.GrocyClient, "get_shopping_items", fake_get_items), \
             patch.object(grocy_mod.GrocyClient, "get_products", AsyncMock(return_value=fake_products)):

            # 1. Meal Plan page renders shopping trip modal & CSP-safe template
            page = client.get("/ui/mealplan")
            assert page.status_code == 200
            assert 'id="mpTripModal"' in page.text
            assert 'id="mp-add-trip-btn"' in page.text
            tpl = (SERVICE / "app" / "templates" / "mealplan_month.html").read_text()
            assert "<style" not in tpl
            assert not re.search(r"<script\b(?![^>]*\bsrc=)(?![^>]*application/json)", tpl)

            # 2. Seed an enabled automation for Trader Joe's (2) due Dec 7 and an automated item marker on 701
            r_auto = client.post("/mealie/shopping/automations", json={
                "item_name": "Oat Milk",
                "list_id": "2",
                "interval_value": 1,
                "interval_unit": "weeks",
                "next_run_date": "2026-12-07",
            })
            assert r_auto.status_code == 200
            with SessionLocal() as db:
                db.add(AutomatedShoppingEntry(shopping_item_id="701", automation_id=None))
                db.commit()

            # 3. Create a shopping trip on Dec 5 (before automation) and one on Dec 10 (after automation)
            t1 = client.post("/mealie/mealplan/shopping-trips", json={"date": "2026-12-05", "list_id": "2"}).json()["trip"]
            t2 = client.post("/mealie/mealplan/shopping-trips", json={"date": "2026-12-10", "list_id": "2"}).json()["trip"]
            assert t1["store_name"] == "Trader Joe's"

            # 4. Range query: first trip (Dec 5) gets current list; later trip (Dec 10)
            #    assumes Dec 5 cleared the current list and only counts newly scheduled items!
            rng = client.get("/mealie/mealplan/shopping-trips?start=2026-12-01&end=2026-12-31").json()
            by_id = {x["id"]: x for x in rng["trips"]}
            assert by_id[t1["id"]]["has_earlier_trip"] is False
            assert by_id[t1["id"]]["current_count"] == 2
            assert by_id[t1["id"]]["projected_count"] == 0
            assert by_id[t1["id"]]["total_count"] == 2

            assert by_id[t2["id"]]["has_earlier_trip"] is True
            assert by_id[t2["id"]]["prev_trip_date"] == "2026-12-05"
            assert by_id[t2["id"]]["current_count"] == 0
            assert by_id[t2["id"]]["projected_count"] == 1
            assert by_id[t2["id"]]["total_count"] == 1

            # 5. Preview endpoint:
            #    - First trip (Dec 5): live current items (with automated/in_db)
            #    - Later trip (Dec 10): omits current list, shows only new scheduled items (Oat Milk due Dec 7)
            prev1 = client.get("/mealie/mealplan/shopping-trips/preview?list_id=2&date=2026-12-05").json()
            assert prev1["store_name"] == "Trader Joe's"
            assert prev1["has_earlier_trip"] is False
            items_by_note = {i["note"]: i for i in prev1["items"]}
            assert items_by_note["Bananas"]["automated"] is True
            assert items_by_note["Bananas"]["in_db"] is True
            assert items_by_note["Mystery Sauce"]["in_db"] is False
            assert prev1["projected"] == []

            prev2 = client.get("/mealie/mealplan/shopping-trips/preview?list_id=2&date=2026-12-10").json()
            assert prev2["has_earlier_trip"] is True
            assert prev2["prev_trip_date"] == "2026-12-05"
            assert prev2["items"] == []
            assert [p["note"] for p in prev2["projected"]] == ["Oat Milk"]
            assert prev2["projected"][0]["in_db"] is True
            assert prev2["projected"][0]["due_date"] == "2026-12-07"

            # 6. Move trip t1 to Dec 8 (now t1 picks up Oat Milk due Dec 7, and t2 on Dec 10 has 0 new items!)
            upd = client.put(f"/mealie/mealplan/shopping-trips/{t1['id']}", json={"date": "2026-12-08"})
            assert upd.status_code == 200
            assert upd.json()["trip"]["date"] == "2026-12-08"

            rng2 = client.get("/mealie/mealplan/shopping-trips?start=2026-12-01&end=2026-12-31").json()
            moved = next(x for x in rng2["trips"] if x["id"] == t1["id"])
            assert moved["projected_count"] == 1
            assert moved["total_count"] == 3
            later_t2 = next(x for x in rng2["trips"] if x["id"] == t2["id"])
            assert later_t2["current_count"] == 0
            assert later_t2["projected_count"] == 0
            assert later_t2["total_count"] == 0

            # 6b. Past shopping trip omits current list and shows inventory purchases from that day
            fake_log = [
                {"id": 1, "timestamp": "2025-01-10 14:20:00", "product_name": "Bananas", "transaction_type": "purchase", "amount": 2.0, "note": "", "location_id": 1},
                {"id": 2, "timestamp": "2025-01-10 14:25:00", "product_name": "Bananas", "transaction_type": "purchase", "amount": 1.0, "note": "", "location_id": 1},
                {"id": 3, "timestamp": "2025-01-10 15:00:00", "product_name": "Milk", "transaction_type": "consume", "amount": -1.0, "note": "", "location_id": 1},
                {"id": 4, "timestamp": "2025-01-11 09:00:00", "product_name": "Other Day", "transaction_type": "purchase", "amount": 1.0, "note": "", "location_id": 1},
            ]
            t_past = client.post("/mealie/mealplan/shopping-trips", json={"date": "2025-01-10", "list_id": "2"}).json()["trip"]
            with patch.object(grocy_mod.GrocyClient, "get_stock_log", AsyncMock(return_value=fake_log)):
                past_rng = client.get("/mealie/mealplan/shopping-trips?start=2025-01-01&end=2025-01-31").json()
                past_entry = next(x for x in past_rng["trips"] if x["id"] == t_past["id"])
                assert past_entry["is_past"] is True
                assert past_entry["total_count"] == 0

                past_prev = client.get("/mealie/mealplan/shopping-trips/preview?list_id=2&date=2025-01-10").json()
                assert past_prev["is_past"] is True
                assert past_prev["items"] == []
                assert past_prev["projected"] == []
                assert past_prev["added_to_inventory"] == [{"name": "Bananas", "amount": 3.0, "display": "3 x Bananas"}]

            assert client.delete(f"/mealie/mealplan/shopping-trips/{t_past['id']}").status_code == 200
            assert client.delete(f"/mealie/mealplan/shopping-trips/{t1['id']}").status_code == 200
            assert client.delete(f"/mealie/mealplan/shopping-trips/{t2['id']}").status_code == 200

        with SessionLocal() as db:
            db.query(ShoppingTrip).delete()
            db.query(AutomatedShoppingEntry).delete()
            db.query(ShoppingAutomation).delete()
            db.commit()
    finally:
        os.chdir(cwd)


def test_repeating_shopping_trips_overrides_skip_reset_and_labels(monkeypatch, tmp_path):
    assert st.format_repeat_label("2026-12-05", 1, "weeks") == "Every Saturday"
    assert st.format_repeat_label("2026-12-05", 2, "weeks") == "Every 2 weeks on Saturday"
    assert st.format_repeat_label("2026-12-05", 10, "days") == "Every 10 days"
    assert st.format_repeat_label("2026-12-05", 0, "weeks") == "Does not repeat"

    cwd = os.getcwd()
    os.chdir(SERVICE)
    monkeypatch.setattr(settings, "data_dir", str(tmp_path), raising=False)
    monkeypatch.setattr(settings, "auth_required", False, raising=False)
    monkeypatch.setattr(settings, "shopping_backend", "grocy", raising=False)
    monkeypatch.setattr(settings, "recipes_backend", "native", raising=False)

    from fastapi.testclient import TestClient
    from app.database import SessionLocal
    from app.main import app
    from app.models.db_models import ShoppingTrip
    from app.services import grocy as grocy_mod

    fake_lists = [{"id": 1, "name": "Fred Meyer"}, {"id": 2, "name": "Costco"}]

    try:
        client = TestClient(app)
        with SessionLocal() as db:
            db.query(ShoppingTrip).delete()
            db.commit()

        with patch.object(type(settings), "is_configured", lambda self: True), \
             patch.object(grocy_mod.GrocyClient, "ensure_shopping_list", AsyncMock(return_value=1)), \
             patch.object(grocy_mod.GrocyClient, "get_shopping_lists", AsyncMock(return_value=fake_lists)), \
             patch.object(grocy_mod.GrocyClient, "get_all_shopping_items", AsyncMock(return_value=[])):

            # 1. Create a weekly Saturday trip starting Dec 5, 2026
            cr = client.post("/mealie/mealplan/shopping-trips", json={
                "date": "2026-12-05",
                "list_id": "1",
                "repeat_interval": 1,
                "repeat_unit": "weeks",
            })
            assert cr.status_code == 200
            master_id = cr.json()["trip"]["id"]
            assert cr.json()["trip"]["repeat_label"] == "Every Saturday"

            # 2. Range Dec 1..Dec 31 expands to all 4 Saturdays (5, 12, 19, 26)
            rng = client.get("/mealie/mealplan/shopping-trips?start=2026-12-01&end=2026-12-31").json()["trips"]
            assert [t["date"] for t in rng] == ["2026-12-05", "2026-12-12", "2026-12-19", "2026-12-26"]
            assert all(t["repeat_label"] == "Every Saturday" for t in rng)

            # 3. Drag ONLY Dec 12 (Sat) -> Dec 11 (Fri): other Saturdays stay on Saturday!
            mv = client.put(f"/mealie/mealplan/shopping-trips/{master_id}", json={
                "date": "2026-12-11",
                "occurrence_date": "2026-12-12",
                "scope": "single",
            })
            assert mv.status_code == 200
            moved = mv.json()["trip"]
            assert moved["date"] == "2026-12-11"
            assert moved["occurrence_date"] == "2026-12-12"
            assert moved["is_override"] is True
            assert moved["repeat_label"] == "Every Saturday"  # still anchored to Saturday!

            rng2 = client.get("/mealie/mealplan/shopping-trips?start=2026-12-01&end=2026-12-31").json()["trips"]
            assert [t["date"] for t in rng2] == ["2026-12-05", "2026-12-11", "2026-12-19", "2026-12-26"]

            # 4. Resetting the override snaps Dec 11 right back to Dec 12
            rst = client.put(f"/mealie/mealplan/shopping-trips/{master_id}", json={
                "occurrence_date": "2026-12-12",
                "reset_override": True,
            })
            assert rst.status_code == 200
            assert rst.json()["trip"]["date"] == "2026-12-12"
            assert rst.json()["trip"]["is_override"] is False

            # 5. Skip ONLY Dec 19 without breaking the series
            sk = client.delete(f"/mealie/mealplan/shopping-trips/{master_id}?scope=single&occurrence_date=2026-12-19")
            assert sk.status_code == 200
            rng3 = client.get("/mealie/mealplan/shopping-trips?start=2026-12-01&end=2026-12-31").json()["trips"]
            assert [t["date"] for t in rng3] == ["2026-12-05", "2026-12-12", "2026-12-26"]

            # 5b. Turn off repeat on Dec 26 ("This & following") -> keeps Dec 5 & Dec 12 intact,
            #     Dec 26 becomes standalone, and Jan 2+ stops repeating!
            stop = client.put(f"/mealie/mealplan/shopping-trips/{master_id}", json={
                "date": "2026-12-26",
                "list_id": "1",
                "repeat_interval": 0,
                "repeat_unit": "weeks",
                "occurrence_date": "2026-12-26",
                "scope": "following",
            })
            assert stop.status_code == 200
            standalone_id = stop.json()["trip"]["id"]
            assert stop.json()["trip"]["is_recurring"] is False
            rng4 = client.get("/mealie/mealplan/shopping-trips?start=2026-12-01&end=2027-01-15").json()["trips"]
            assert [t["date"] for t in rng4] == ["2026-12-05", "2026-12-12", "2026-12-26"]

            # 5c. Delete "this & following" on Dec 12 keeps Dec 5 intact and removes Dec 12!
            df = client.delete(f"/mealie/mealplan/shopping-trips/{master_id}?scope=following&occurrence_date=2026-12-12")
            assert df.status_code == 200
            rng5 = client.get("/mealie/mealplan/shopping-trips?start=2026-12-01&end=2027-01-15").json()["trips"]
            assert [t["date"] for t in rng5] == ["2026-12-05", "2026-12-26"]

            # 6. Clean up remaining series + standalone trip
            assert client.delete(f"/mealie/mealplan/shopping-trips/{master_id}?scope=series").status_code == 200
            assert client.delete(f"/mealie/mealplan/shopping-trips/{standalone_id}").status_code == 200
            assert client.get("/mealie/mealplan/shopping-trips?start=2026-12-01&end=2027-01-15").json()["trips"] == []
    finally:
        os.chdir(cwd)
