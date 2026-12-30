"""Tests for upgraded Inventory Edit modal: name, unit, and per-entry expiry editing/splitting."""
from __future__ import annotations

import os
import sys
from pathlib import Path
from unittest.mock import AsyncMock, patch

SERVICE = Path(__file__).resolve().parents[1] / "service"
sys.path.insert(0, str(SERVICE))

from app.config import settings  # noqa: E402


def test_inventory_product_details_and_full_edit_endpoints(monkeypatch, tmp_path):
    cwd = os.getcwd()
    os.chdir(SERVICE)
    monkeypatch.setattr(settings, "data_dir", str(tmp_path), raising=False)
    monkeypatch.setattr(settings, "auth_required", False, raising=False)

    from fastapi.testclient import TestClient
    from app.main import app
    from app.services import grocy as grocy_mod

    fake_products = [
        {"id": 10, "name": "Butter", "qu_id_stock": 2, "product_group_id": 1},
        {"id": 11, "name": "Milk", "qu_id_stock": 2, "product_group_id": 1},
    ]
    fake_units = [
        {"id": 2, "name": "Unit", "name_plural": "Units"},
        {"id": 4, "name": "Stick", "name_plural": "Sticks"},
    ]
    fake_groups = [{"id": 1, "name": "Dairy"}]
    fake_locs = [{"id": 1, "name": "Refrigerator"}, {"id": 2, "name": "Freezer"}]
    fake_entries = [
        {"id": 101, "stock_id": "s-101", "product_id": 10, "amount": 2.0, "best_before_date": "2027-01-26", "location_id": 1, "open": 0, "purchased_date": "2026-11-28"},
        {"id": 102, "stock_id": "s-102", "product_id": 10, "amount": 1.0, "best_before_date": "2999-12-31", "location_id": 2, "open": 0, "purchased_date": "2026-11-20"},
    ]

    put_calls: list[tuple[str, dict]] = []
    post_calls: list[tuple[str, dict]] = []

    async def fake_get(self, path):
        if path == "/objects/products/10":
            return dict(fake_products[0])
        if path == "/stock/products/10/entries":
            return [dict(e) for e in fake_entries]
        if path == "/objects/products":
            return [dict(p) for p in fake_products]
        return []

    async def fake_cached_list(self, path):
        if path == "/objects/quantity_units":
            return [dict(u) for u in fake_units]
        if path == "/objects/product_groups":
            return [dict(g) for g in fake_groups]
        if path == "/objects/locations":
            return [dict(l) for l in fake_locs]
        if path == "/objects/products":
            return [dict(p) for p in fake_products]
        return []

    async def fake_request(self, method, path, body=None):
        if method == "PUT":
            put_calls.append((path, dict(body or {})))
            return {}
        return {}

    async def fake_post(self, path, body=None):
        post_calls.append((path, dict(body or {})))
        return {"created_object_id": 99}

    try:
        client = TestClient(app)
        with patch.object(type(settings), "is_configured", lambda self: True), \
             patch.object(grocy_mod.GrocyClient, "_get", fake_get), \
             patch.object(grocy_mod.GrocyClient, "_cached_list", fake_cached_list), \
             patch.object(grocy_mod.GrocyClient, "get_products", AsyncMock(return_value=fake_products)), \
             patch.object(grocy_mod.GrocyClient, "_request", fake_request), \
             patch.object(grocy_mod.GrocyClient, "_post", fake_post):

            # 1. Inventory page renders upgraded Edit modal controls (including Location, Move some, Also in, & Remove)
            page = client.get("/ui/inventory")
            assert page.status_code == 200
            for el_id in ("editName", "editLocation", "editMoveSomeBtn", "editAlsoIn", "editUnit", "editUnitCustom",
                          "editEntriesSection", "editEntriesList", "editRemoveAllBtn", "moveModal"):
                assert f'id="{el_id}"' in page.text
            assert ".item-also-in" in page.text

            inv_js = (SERVICE / "app" / "static" / "js" / "pages" / "inventory.js").read_text()
            assert "inv-row-tappable" in inv_js
            assert "inv-edit-del-btn" in inv_js
            assert "editEntryRemove(" in inv_js
            assert "openMoveFromEditModal(" in inv_js
            assert "from_location_id" in inv_js
            assert "otherLocationsFor(" in inv_js
            assert "still have" in inv_js

            # 2. GET /inventory/product/10/details returns product, units, and sorted open entries
            det = client.get("/inventory/product/10/details")
            assert det.status_code == 200
            d = det.json()
            assert d["name"] == "Butter"
            assert d["category"] == "Dairy"
            assert d["unit"] == "Unit"
            assert d["default_new_best_before_date"]  # auto-calculated from shelf-life defaults for today
            assert [u["name"] for u in d["units"]] == ["Stick", "Unit"]
            assert len(d["entries"]) == 2
            assert d["entries"][0]["id"] == 101
            assert d["entries"][0]["best_before_date"] == "2027-01-26"
            assert d["entries"][0]["location_name"] == "Refrigerator"
            assert d["entries"][1]["id"] == 102
            assert d["entries"][1]["best_before_date"] == ""  # 2999-12-31 normalized to empty

            # 3. PATCH /inventory/edit/10 updates name + unit + edits entry 101 + splits 1 unit onto new date!
            upd = client.patch("/inventory/edit/10", json={
                "name": "Unsalted Butter",
                "unit": "Stick",
                "category": "Dairy",
                "entries": [
                    {"id": 101, "amount": 1.0, "best_before_date": "2027-01-26", "location_id": 1},
                    {"id": None, "amount": 1.0, "best_before_date": "2027-02-10", "location_id": 1, "purchased_date": "2026-11-28"},
                    {"id": 102, "amount": 1.0, "best_before_date": "", "location_id": 2},  # unchanged -> skipped
                ],
            })
            assert upd.status_code == 200
            assert upd.json()["updated"] == 2

            # Verify product PUT had name + Stick unit (id 4) + Dairy group (id 1)
            prod_puts = [b for p, b in put_calls if p == "/objects/products/10"]
            assert len(prod_puts) == 1
            assert prod_puts[0]["name"] == "Unsalted Butter"
            assert prod_puts[0]["qu_id_stock"] == 4
            assert prod_puts[0]["qu_id_purchase"] == 4

            # Verify entry 101 updated to amount 1.0, entry 102 untouched, and split entry posted to /add
            entry_puts = [(p, b) for p, b in put_calls if p.startswith("/stock/entry/")]
            assert len(entry_puts) == 1
            assert entry_puts[0][0] == "/stock/entry/101"
            assert entry_puts[0][1]["amount"] == 1.0
            assert entry_puts[0][1]["best_before_date"] == "2027-01-26"

            assert len(post_calls) == 1
            assert post_calls[0][0] == "/stock/products/10/add"
            assert post_calls[0][1]["amount"] == 1.0
            assert post_calls[0][1]["best_before_date"] == "2027-02-10"
            assert post_calls[0][1]["location_id"] == 1

            # 4. Duplicate product name -> 409 conflict
            dup = client.patch("/inventory/edit/10", json={"name": "Milk"})
            assert dup.status_code == 409

            # 5. Deleting an existing stock entry (amount=0) respects remove_reason
            post_calls.clear()
            rem = client.patch("/inventory/edit/10", json={
                "entries": [
                    {"id": 101, "amount": 0, "best_before_date": "2027-01-26", "location_id": 1, "remove_reason": "spoiled"},
                    {"id": 102, "amount": 0, "best_before_date": "", "location_id": 2, "remove_reason": "deleted"},
                ],
            })
            assert rem.status_code == 200
            assert rem.json()["updated"] == 2
            assert post_calls == [
                ("/stock/products/10/consume", {"amount": 2.0, "stock_entry_id": "s-101", "spoiled": True}),
                ("/stock/products/10/consume", {"amount": 1.0, "stock_entry_id": "s-102", "transaction_type": "inventory-correction"}),
            ]
            assert 'id="editRemoveConfirm"' in page.text

            # 6. Empty name -> 400; negative amount or 0-amount new entry -> 422
            assert client.patch("/inventory/edit/10", json={"name": "   "}).status_code == 400
            assert client.patch("/inventory/edit/10", json={
                "entries": [{"id": 101, "amount": -1, "best_before_date": "2027-01-26"}]
            }).status_code == 422
            assert client.patch("/inventory/edit/10", json={
                "entries": [{"id": None, "amount": 0, "best_before_date": "2027-01-26"}]
            }).status_code == 422

            # 7. _remaining_stock_by_location aggregates remaining entries by friendly location
            import asyncio
            from app.routers.pending import _remaining_stock_by_location
            rem_locs = asyncio.run(_remaining_stock_by_location(grocy_mod.GrocyClient(), 10))
            assert rem_locs == [
                {"location": "Freezer", "amount": 1.0},
                {"location": "Fridge", "amount": 2.0},
            ]
    finally:
        os.chdir(cwd)
