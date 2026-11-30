"""Tests for the chronological Inventory Simulation engine and API."""
from __future__ import annotations

import os
import sys
from datetime import date, timedelta
from pathlib import Path
from unittest.mock import AsyncMock, patch

SERVICE = Path(__file__).resolve().parents[1] / "service"
sys.path.insert(0, str(SERVICE))

from app.config import settings  # noqa: E402
from app.services import inventory_sim as sim  # noqa: E402
from app.services import shopping_automations as sa  # noqa: E402


def test_chronological_avocado_automation_buy_and_expire_month_out():
    """Exact multi-week lifecycle:
    - Today: Nov 30 (existing Milk expires Dec 3; Frozen Peas expire Jan 15)
    - Weekly automation adds Avocado to Fred Meyer starting Dec 7 (shelf life: 7 days)
    - Shopping trip #1 to Fred Meyer on Dec 8 buys Avocado -> expires Dec 15
    - Weekly automation fires again Dec 14 & Dec 21 (deduped until bought)
    - Shopping trip #2 to Fred Meyer on Dec 26 buys fresh Avocado -> expires Jan 2
    Verify snapshots on Dec 10, Dec 20, and Dec 30!
    """
    today = date(2026, 11, 30)
    stock_lots = [
        {"name": "Whole Milk", "product_id": 1, "amount": 1.0, "best_before_date": "2026-12-03", "storage_bucket": "refrigerated"},
        {"name": "Frozen Peas", "product_id": 2, "amount": 2.0, "best_before_date": "2027-01-15", "storage_bucket": "frozen"},
        {"name": "Salt", "product_id": 3, "amount": 1.0, "best_before_date": "2999-12-31", "storage_bucket": "pantry"},
    ]
    shopping_lists = [{"id": 1, "name": "Fred Meyer"}]
    shopping_items = [
        {"id": 10, "shopping_list_id": 1, "note": "Eggs", "product_id": 4, "product_name": "Eggs", "amount": 1, "done": 0},
    ]
    automations = [
        {
            "id": 1,
            "item_name": "Avocado",
            "list_id": "1",
            "quantity": 2.0,
            "interval_value": 1,
            "interval_unit": "weeks",
            "enabled": True,
            "next_run_date": "2026-12-07",
        },
    ]
    trips = [
        {"id": 101, "date": "2026-12-08", "list_id": "1", "store_name": "Fred Meyer"},
        {"id": 102, "date": "2026-12-26", "list_id": "1", "store_name": "Fred Meyer"},
    ]

    shelf_lives = {"avocado": (7, "room_temp"), "eggs": (21, "refrigerated")}

    def resolver(name: str, product_id: int | None, purchase_date: date) -> dict:
        days, bucket = shelf_lives.get(name.lower(), (14, "pantry"))
        return {
            "name": name,
            "product_id": product_id,
            "best_before_date": (purchase_date + timedelta(days=days)).isoformat(),
            "shelf_life_days": days,
            "location_id": None,
            "location_name": "",
            "storage_bucket": bucket,
            "product_group_id": None,
            "product_group_name": "",
            "unit": "item",
            "unit_plural": "items",
        }

    def run_for(target: date) -> dict:
        return sim.simulate_inventory_pure(
            today=today,
            target_date=target,
            stock_lots=stock_lots,
            shopping_lists=shopping_lists,
            shopping_items=shopping_items,
            automations=automations,
            trips=trips,
            item_resolver=resolver,
            interval_days_fn=sa.interval_days,
        )

    # 1. Dec 10: Milk expired Dec 3; Trip #1 on Dec 8 bought Eggs (expires Dec 29) & Avocado (expires Dec 15)
    s10 = run_for(date(2026, 12, 10))
    active10 = {i["name"]: i for i in s10["items"]}
    expired10 = {i["name"]: i for i in s10["expired_items"]}
    assert "Whole Milk" in expired10
    assert "Frozen Peas" in active10
    assert "Salt" in active10
    assert "Eggs" in active10 and active10["Eggs"]["sim_source"] == "shopping_trip"
    assert "Avocado" in active10
    assert active10["Avocado"]["sim_source"] == "automation"
    assert active10["Avocado"]["best_before_date"] == "2026-12-15"
    assert active10["Avocado"]["days_remaining"] == 5
    assert active10["Avocado"]["urgency"] == "7d"

    # 2. Dec 20: Dec 8 Avocado ALREADY expired on Dec 15! Next trip isn't until Dec 26!
    s20 = run_for(date(2026, 12, 20))
    active20_names = {i["name"] for i in s20["items"]}
    expired20_names = {i["name"] for i in s20["expired_items"]}
    assert "Avocado" not in active20_names
    assert "Avocado" in expired20_names
    assert "Eggs" in active20_names  # still good until Dec 29!

    # 3. Dec 30 (a full month out!):
    #    - Dec 8 Eggs expired Dec 29
    #    - Dec 8 Avocado expired Dec 15
    #    - Dec 26 Trip #2 bought a FRESH Avocado (from Dec 14/21 automation) -> expires Jan 2 -> ALIVE with 3d left!
    s30 = run_for(date(2026, 12, 30))
    active30 = {i["name"]: i for i in s30["items"]}
    expired30_names = [i["name"] for i in s30["expired_items"]]
    assert "Whole Milk" in expired30_names
    assert "Eggs" in expired30_names
    assert "Avocado" in expired30_names  # the old Dec 8 batch expired Dec 15
    assert "Avocado" in active30         # the fresh Dec 26 batch is alive!
    assert active30["Avocado"]["sim_trip_date"] == "2026-12-26"
    assert active30["Avocado"]["best_before_date"] == "2027-01-02"
    assert active30["Avocado"]["days_remaining"] == 3
    assert active30["Avocado"]["urgency"] == "3d"
    assert len(s30["trips_applied"]) == 2


def test_inventory_simulate_endpoint_and_ui(monkeypatch, tmp_path):
    cwd = os.getcwd()
    os.chdir(SERVICE)
    monkeypatch.setattr(settings, "data_dir", str(tmp_path), raising=False)
    monkeypatch.setattr(settings, "auth_required", False, raising=False)
    monkeypatch.setattr(settings, "shopping_backend", "grocy", raising=False)

    from fastapi.testclient import TestClient
    from app.database import SessionLocal
    from app.main import app
    from app.models.db_models import ShoppingAutomation, ShoppingTrip
    from app.services import grocy as grocy_mod

    today = date.today()
    trip_d = (today + timedelta(days=3)).isoformat()
    target_d = (today + timedelta(days=5)).isoformat()
    soon_exp = (today + timedelta(days=2)).isoformat()  # expires before target_d!
    far_exp = (today + timedelta(days=20)).isoformat()

    fake_stock = [
        {
            "product_id": 1, "name": "Old Yogurt", "amount": 1.0, "product_amount": 1.0, "amount_opened": 0.0,
            "unit": "cup", "unit_plural": "cups", "best_before_date": soon_exp,
            "location_id": 1, "location_name": "Refrigerator", "storage_bucket": "refrigerated",
            "product_group_id": 1, "product_group_name": "Dairy", "added_date": today.isoformat(),
            "days_remaining": 2, "urgency": "3d",
        },
        {
            "product_id": 2, "name": "Frozen Berries", "amount": 1.0, "product_amount": 1.0, "amount_opened": 0.0,
            "unit": "bag", "unit_plural": "bags", "best_before_date": far_exp,
            "location_id": 2, "location_name": "Freezer", "storage_bucket": "frozen",
            "product_group_id": 2, "product_group_name": "Produce", "added_date": today.isoformat(),
            "days_remaining": 20, "urgency": "ok",
        },
    ]
    fake_products = [
        {"id": 1, "name": "Old Yogurt", "qu_id_stock": 1, "location_id": 1, "product_group_id": 1, "default_best_before_days": 14},
        {"id": 3, "name": "Avocado", "qu_id_stock": 1, "location_id": 3, "product_group_id": 2, "default_best_before_days": 7},
    ]
    fake_lists = [{"id": 1, "name": "Fred Meyer"}]
    fake_shop_items = [
        {"id": 50, "shopping_list_id": 1, "note": "Avocado", "product_id": 3, "product_name": "Avocado", "amount": 2, "done": 0},
        {"id": 51, "shopping_list_id": 1, "note": "egg", "product_id": None, "product_name": "", "amount": 1, "done": 0},
        {"id": 52, "shopping_list_id": 1, "note": "Mystery Relish", "product_id": None, "product_name": "", "amount": 1, "done": 0},
    ]

    async def fake_cached_list(self, path):
        if path == "/objects/quantity_units":
            return [{"id": 1, "name": "item", "name_plural": "items"}]
        if path == "/objects/locations":
            return [{"id": 1, "name": "Refrigerator"}, {"id": 2, "name": "Freezer"}, {"id": 3, "name": "Counter / Room Temp"}]
        if path == "/objects/product_groups":
            return [{"id": 1, "name": "Dairy"}, {"id": 2, "name": "Produce"}]
        return []

    try:
        client = TestClient(app)
        from app.services.defaults import seed_defaults
        with SessionLocal() as db:
            seed_defaults(db)
            db.query(ShoppingTrip).delete()
            db.query(ShoppingAutomation).delete()
            db.add(ShoppingTrip(date=trip_d, list_id="1", store_name="Fred Meyer"))
            db.commit()

        with patch.object(type(settings), "is_configured", lambda self: True), \
             patch.object(grocy_mod.GrocyClient, "get_full_stock", AsyncMock(return_value=fake_stock)), \
             patch.object(grocy_mod.GrocyClient, "get_products", AsyncMock(return_value=fake_products)), \
             patch.object(grocy_mod.GrocyClient, "_cached_list", fake_cached_list), \
             patch.object(grocy_mod.GrocyClient, "get_shopping_lists", AsyncMock(return_value=fake_lists)), \
             patch.object(grocy_mod.GrocyClient, "get_all_shopping_items", AsyncMock(return_value=fake_shop_items)), \
             patch.object(grocy_mod.GrocyClient, "dashboard_product_groups", lambda self: []):

            # 1. Inventory page renders Look Ahead toggle, date picker & banner
            page = client.get("/ui/inventory")
            assert page.status_code == 200
            assert 'id="invSimToggle"' in page.text
            assert 'Look Ahead' in page.text
            assert 'id="invSimDate"' in page.text
            assert 'id="invSimBanner"' in page.text
            assert "static/css/inventory-sim.css" in page.text

            # 2. GET /inventory/simulate returns bucketed projected items & expired items
            r = client.get(f"/inventory/simulate?date={target_d}")
            assert r.status_code == 200
            d = r.json()
            # 'egg' matches plural 'eggs' rule (Refrigerated, 35d -> bought +3d, target +5d => 33d left)
            assert [i["name"] for i in d["refrigerated"]] == ["egg"]
            assert d["refrigerated"][0]["days_remaining"] >= 20
            assert [i["name"] for i in d["frozen"]] == ["Frozen Berries"]
            assert [i["name"] for i in d["room_temp"]] == ["Avocado"]
            assert d["room_temp"][0]["sim_source"] == "shopping_trip"
            assert d["room_temp"][0]["days_remaining"] == 5  # bought +3d, shelf life 7d -> +10d - +5d = 5d!
            # Unrecognized non-DB custom item lands honestly in Other with No date (not Fridge + 7d)
            assert [i["name"] for i in d["other"]] == ["Mystery Relish"]
            assert d["other"][0]["best_before_date"] is None
            assert d["other"][0]["urgency"] == "unknown"

            meta = d["_simulation"]
            assert meta["is_projected"] is True
            assert [e["name"] for e in meta["expired_items"]] == ["Old Yogurt"]
            assert meta["summary"]["from_trips"] == 3
            assert meta["summary"]["expired_by_date"] == 1
            assert len(meta["trips_applied"]) == 1

            # Invalid date -> 400
            assert client.get("/inventory/simulate?date=not-a-date").status_code == 400

        with SessionLocal() as db:
            db.query(ShoppingTrip).delete()
            db.query(ShoppingAutomation).delete()
            db.commit()
    finally:
        os.chdir(cwd)


def test_one_shot_automation_fires_only_once_in_simulation():
    """A one-shot rule scheduled between two trips lands only on the second trip and never repeats."""
    from app.services import inventory_sim, shopping_automations

    today = date(2026, 11, 30)
    res = inventory_sim.simulate_inventory_pure(
        today=today,
        target_date=date(2026, 12, 22),
        stock_lots=[],
        shopping_lists=[{"id": "1", "name": "Fred Meyer"}],
        shopping_items=[],
        automations=[{
            "id": 10,
            "item_name": "Chicken Breast",
            "list_id": "1",
            "quantity": 1.0,
            "interval_value": 1,
            "interval_unit": "once",
            "one_shot": True,
            "enabled": True,
            "next_run_date": "2026-12-14",
        }],
        trips=[
            {"id": 1, "date": "2026-12-06", "list_id": "1", "store_name": "Fred Meyer"},
            {"id": 2, "date": "2026-12-13", "list_id": "1", "store_name": "Fred Meyer"},
            {"id": 3, "date": "2026-12-20", "list_id": "1", "store_name": "Fred Meyer"},
        ],
        item_resolver=lambda name, pid, td: {
            "name": name,
            "product_id": pid,
            "best_before_date": (td + timedelta(days=4)).isoformat(),
            "shelf_life_days": 4,
            "storage_bucket": "refrigerated",
        },
        interval_days_fn=shopping_automations.interval_days,
    )
    # Only bought on Dec 20 (active on Dec 22 with 2 days left), NOT on Dec 6 or Dec 13
    assert len(res["items"]) == 1
    assert res["items"][0]["sim_trip_date"] == "2026-12-20"
    assert res["items"][0]["days_remaining"] == 2
    assert res["expired_items"] == []

    # Projecting past Dec 27 trip: one-shot does NOT fire again!
    res_later = inventory_sim.simulate_inventory_pure(
        today=today,
        target_date=date(2026, 12, 29),
        stock_lots=[],
        shopping_lists=[{"id": "1", "name": "Fred Meyer"}],
        shopping_items=[],
        automations=[{
            "id": 10,
            "item_name": "Chicken Breast",
            "list_id": "1",
            "quantity": 1.0,
            "interval_value": 1,
            "interval_unit": "once",
            "one_shot": True,
            "enabled": True,
            "next_run_date": "2026-12-14",
        }],
        trips=[
            {"id": 1, "date": "2026-12-06", "list_id": "1", "store_name": "Fred Meyer"},
            {"id": 2, "date": "2026-12-13", "list_id": "1", "store_name": "Fred Meyer"},
            {"id": 3, "date": "2026-12-20", "list_id": "1", "store_name": "Fred Meyer"},
            {"id": 4, "date": "2026-12-27", "list_id": "1", "store_name": "Fred Meyer"},
        ],
        item_resolver=lambda name, pid, td: {
            "name": name,
            "product_id": pid,
            "best_before_date": (td + timedelta(days=4)).isoformat(),
            "shelf_life_days": 4,
            "storage_bucket": "refrigerated",
        },
        interval_days_fn=shopping_automations.interval_days,
    )
    assert res_later["items"] == []
    assert len(res_later["expired_items"]) == 1
    assert res_later["expired_items"][0]["sim_trip_date"] == "2026-12-20"
