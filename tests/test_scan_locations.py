"""Tests for pre-scan and per-item storage location selection (e.g. Freezer vs
Deep Freeze vs Pantry) on the Scan & Pending Review pages."""
from __future__ import annotations

import asyncio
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
from app.models.db_models import PendingItem  # noqa: E402
from app.models.food import FoodCategory, FoodItem, StorageType  # noqa: E402
from app.routers import pending as pending_router  # noqa: E402
from app.services import scanner_mode  # noqa: E402


_CUSTOM_DEEP_FREEZE = [
    {
        "key": "deep_freeze",
        "label": "Deep Freeze",
        "icon": "bi-box",
        "color": "#8ac4ff",
        "bg": "#2a2a33",
        "location": "Deep Freeze",
        "match": ["deep freeze"],
        "storage_type": "frozen",
    }
]


@pytest.fixture
def client(monkeypatch):
    cwd = os.getcwd()
    os.chdir(SERVICE)
    ensure_schema()
    monkeypatch.setattr(settings, "auth_required", False, raising=False)
    monkeypatch.setattr(settings, "storage_categories", None, raising=False)
    monkeypatch.setattr(settings, "custom_storage_categories", _CUSTOM_DEEP_FREEZE, raising=False)
    monkeypatch.setattr(settings, "disabled_storage_categories", ["room_temp"], raising=False)
    monkeypatch.setattr(type(settings), "is_configured", lambda self: True)
    scanner_mode.set_mode("inventory")

    db = SessionLocal()
    try:
        db.query(PendingItem).delete()
        db.commit()
    finally:
        db.close()

    from app.main import app
    try:
        with TestClient(app) as c:
            yield c
    finally:
        db = SessionLocal()
        try:
            db.query(PendingItem).delete()
            db.commit()
        finally:
            db.close()
        os.chdir(cwd)


def test_scan_and_pending_pages_expose_actual_locations(client):
    scan_html = client.get("/ui/scan").text
    assert 'id="scanLocationBar"' in scan_html
    assert 'id="scan-loc-deep_freeze"' in scan_html
    assert "Deep Freeze" in scan_html
    assert "Freezer" in scan_html
    assert "Fridge" in scan_html
    assert "Pantry / Dry Storage" in scan_html

    pending_html = client.get("/ui/pending").text
    assert 'id="pending-locations-data"' in pending_html
    assert "Deep Freeze" in pending_html


def test_prescan_location_preserved_through_enrichment_and_commit(client):
    # Prevent real background enrichment from firing automatically; we invoke it explicitly.
    spawned: list[tuple[int, str]] = []
    with patch.object(pending_router, "_spawn_enrichment", side_effect=lambda i, b: spawned.append((i, b))), \
         patch.object(pending_router, "_is_duplicate", new=AsyncMock(return_value=False)):
        # 1. Scan barcode with pre-scan location = Deep Freeze
        r1 = client.post("/pending/scan", json={
            "barcode": "0012345678905",
            "quantity": 1,
            "location_key": "deep_freeze",
        })
        assert r1.status_code == 200
        it1 = r1.json()["item"]
        assert it1["location_key"] == "deep_freeze"
        assert it1["location_label"] == "Deep Freeze"
        assert it1["storage_type"] == "frozen"

        # 2. Second scan of same barcode with Deep Freeze merges quantity -> 2
        r2 = client.post("/pending/scan", json={
            "barcode": "0012345678905",
            "quantity": 1,
            "location_key": "deep_freeze",
        })
        assert r2.json()["status"] == "merged"
        assert r2.json()["item"]["quantity"] == 2.0

        # 3. Scan of same barcode with Freezer creates a separate pending row
        r3 = client.post("/pending/scan", json={
            "barcode": "0012345678905",
            "quantity": 1,
            "location_key": "frozen",
        })
        assert r3.json()["status"] == "queued"
        assert r3.json()["item"]["id"] != it1["id"]
        assert r3.json()["item"]["location_key"] == "frozen"
        assert r3.json()["item"]["location_label"] == "Freezer"

    # 4. Run enrichment with a Grocy-known product normally stored in Refrigerator:
    #    the user's pre-scan Deep Freeze location MUST win and stay frozen!
    known_item = FoodItem(
        name="Chicken Breasts",
        unit="Pack",
        category=FoodCategory.poultry,
        storage_type=StorageType.refrigerated,
        best_by_date=date.today() + timedelta(days=3),
        best_by_source="default",
    )
    known_match = {
        "product_id": 42,
        "name": "Chicken Breasts",
        "unit": "Pack",
        "amount": 1.0,
        "location_id": 1,
        "location": "Refrigerator",
        "product_group": "Poultry",
        "default_best_before_days": 3,
    }
    with patch.object(pending_router, "grocy_barcode_item", new=AsyncMock(return_value=(known_item, known_match))):
        asyncio.run(pending_router.enrich_pending_item(it1["id"], "0012345678905"))

    db = SessionLocal()
    try:
        row = db.query(PendingItem).filter(PendingItem.id == it1["id"]).first()
        assert row is not None
        assert row.name == "Chicken Breasts"
        assert row.location_key == "deep_freeze"
        assert row.storage_type == "frozen"
        assert row.grocy_location_id is None
        # Frozen shelf life must be much longer than the 3-day refrigerated default
        assert row.best_by_date is not None
        assert (date.fromisoformat(row.best_by_date) - date.today()).days >= 30
    finally:
        db.close()

    # 5. Commit sends location_name="Deep Freeze" to Grocy add_to_product!
    mock_add = AsyncMock(return_value={"product_id": 42, "name": "Chicken Breasts", "amount": 2.0})
    with patch.object(pending_router.GrocyClient, "add_to_product", mock_add), \
         patch.object(pending_router, "_autocheck_shopping", new=AsyncMock()), \
         patch.object(pending_router, "_capture_learning", return_value=False), \
         patch.object(pending_router, "_capture_barcode_fix"):
        c_resp = client.post("/pending/commit", json={"ids": [it1["id"]]})
        assert c_resp.status_code == 200
        assert c_resp.json()["imported"] == 1
        mock_add.assert_awaited_once()
        _, kwargs = mock_add.call_args
        assert kwargs["location_name"] == "Deep Freeze"


def test_manual_add_and_patch_location_key_updates_expiry_and_commits_location(client):
    with patch.object(pending_router, "_find_grocy_product_meta", new=AsyncMock(return_value=None)), \
         patch.object(pending_router, "_is_duplicate", new=AsyncMock(return_value=False)):
        # Manual add into Fridge
        r = client.post("/pending/manual", json={
            "name": "Ground Beef",
            "mode": "inventory",
            "location_key": "refrigerated",
        })
        assert r.status_code == 200
        item = r.json()["item"]
        assert item["location_key"] == "refrigerated"
        assert item["location_label"] == "Fridge"
        assert item["storage_type"] == "refrigerated"
        fridge_date = item["best_by_date"]

    # Switch individual item from Fridge -> Deep Freeze via PATCH
    with patch.object(pending_router.GrocyClient, "get_products", new=AsyncMock(return_value=[])):
        p = client.patch(f"/pending/{item['id']}", json={"location_key": "deep_freeze"})
        assert p.status_code == 200
        updated = p.json()
        assert updated["location_key"] == "deep_freeze"
        assert updated["location_label"] == "Deep Freeze"
        assert updated["storage_type"] == "frozen"
        if fridge_date and updated["best_by_date"]:
            assert updated["best_by_date"] > fridge_date

    # Commit passes location_name="Deep Freeze" to Grocy import_item
    mock_import = AsyncMock(return_value={"product_id": 99, "name": "Ground Beef"})
    with patch.object(pending_router.GrocyClient, "import_item", mock_import), \
         patch.object(pending_router, "_autocheck_shopping", new=AsyncMock()), \
         patch.object(pending_router, "_capture_learning", return_value=False), \
         patch.object(pending_router, "_capture_barcode_fix"):
        c_resp = client.post("/pending/commit", json={"ids": [item["id"]]})
        assert c_resp.status_code == 200
        assert c_resp.json()["imported"] == 1
        mock_import.assert_awaited_once()
        _, kwargs = mock_import.call_args
        assert kwargs["location_name"] == "Deep Freeze"
