"""Tests for Shopping List autocomplete, free-form indicators, and Record Checked."""
from __future__ import annotations

import os
import re
import sys
from pathlib import Path
from unittest.mock import AsyncMock, patch

SERVICE = Path(__file__).resolve().parents[1] / "service"
sys.path.insert(0, str(SERVICE))

from app.config import settings  # noqa: E402
from app.services import shopping_source as ss  # noqa: E402


def test_grocy_item_wire_marks_in_db_vs_freeform():
    known = {"whole milk", "cheddar cheese"}
    linked = ss.grocy_item_wire({"id": 1, "note": "Whole Milk", "product_id": 10, "product_name": "Whole Milk", "amount": 1, "done": 0}, known_names=known)
    assert linked["in_db"] is True

    by_name = ss.grocy_item_wire({"id": 2, "note": "cheddar cheese", "product_id": None, "product_name": "", "amount": 2, "done": 0}, known_names=known)
    assert by_name["in_db"] is True

    freeform = ss.grocy_item_wire({"id": 3, "note": "Fancy Truffle Salt", "product_id": None, "product_name": "", "amount": 1, "done": 0}, known_names=known)
    assert freeform["in_db"] is False


def test_shopping_page_renders_autocomplete_record_checked_and_legend(monkeypatch, tmp_path):
    cwd = os.getcwd()
    os.chdir(SERVICE)
    monkeypatch.setattr(settings, "data_dir", str(tmp_path), raising=False)
    monkeypatch.setattr(settings, "auth_required", False, raising=False)
    monkeypatch.setattr(settings, "shopping_backend", "grocy", raising=False)

    from fastapi.testclient import TestClient
    from app.main import app

    try:
        client = TestClient(app)
        with patch.object(type(settings), "is_configured", lambda self: True):
            r = client.get("/ui/shopping")
        assert r.status_code == 200
        html = r.text
        assert 'id="store-tabs"' in html
        assert 'id="shopping-offline-banner"' in html
        assert 'retryOfflineSync()' in html
        assert 'id="edit-mode-btn"' in html
        assert 'id="shopping-board"' in html
        assert 'id="add-store-btn"' in html
        assert 'id="storeModal"' in html
        assert 'id="freeform-legend"' in html
        assert "static/css/shopping.css" in html

        tpl = (SERVICE / "app" / "templates" / "shopping.html").read_text()
        assert "<style" not in tpl
        assert not re.search(r"<script\b(?![^>]*\bsrc=)(?![^>]*application/json)", tpl)
    finally:
        os.chdir(cwd)


def test_order_lists_and_multi_store_api_crud_reorder_and_move(monkeypatch, tmp_path):
    assert [l["id"] for l in ss.order_lists(
        [{"id": "1", "name": "General"}, {"id": "2", "name": "Costco"}, {"id": "3", "name": "Trader Joe's"}],
        order=["3", "1"],
    )] == ["3", "1", "2"]

    cwd = os.getcwd()
    os.chdir(SERVICE)
    monkeypatch.setattr(settings, "data_dir", str(tmp_path), raising=False)
    monkeypatch.setattr(settings, "auth_required", False, raising=False)
    monkeypatch.setattr(settings, "shopping_backend", "grocy", raising=False)
    monkeypatch.setattr(settings, "shopping_list_order", [], raising=False)

    from fastapi.testclient import TestClient
    from app.main import app
    from app.services import grocy as grocy_mod

    fake_lists = [{"id": 1, "name": "Costco"}, {"id": 2, "name": "Trader Joe's"}]
    fake_items = [
        {"id": 10, "shopping_list_id": 1, "note": "Whole Milk", "product_id": 7, "product_name": "Whole Milk", "amount": 1, "done": 0},
        {"id": 11, "shopping_list_id": 2, "note": "Mystery Snack", "product_id": None, "product_name": "", "amount": 1, "done": 0},
    ]
    fake_products = [{"id": 7, "name": "Whole Milk"}]
    moves: list[tuple[int, int]] = []
    renames: list[tuple[int, str]] = []
    deleted_lists: list[int] = []

    async def fake_create(self, name):
        fake_lists.append({"id": 3, "name": name})
        return {"id": "3", "name": name}

    async def fake_rename(self, lid, name):
        renames.append((int(lid), name))

    async def fake_delete_list(self, lid):
        deleted_lists.append(int(lid))
        fake_lists[:] = [x for x in fake_lists if int(x["id"]) != int(lid)]

    async def fake_move(self, item_id, target_list_id):
        moves.append((int(item_id), int(target_list_id)))

    try:
        client = TestClient(app)
        with patch.object(type(settings), "is_configured", lambda self: True), \
             patch.object(grocy_mod.GrocyClient, "ensure_shopping_list", AsyncMock(return_value=1)), \
             patch.object(grocy_mod.GrocyClient, "get_shopping_lists", AsyncMock(side_effect=lambda: list(fake_lists))), \
             patch.object(grocy_mod.GrocyClient, "get_all_shopping_items", AsyncMock(return_value=fake_items)), \
             patch.object(grocy_mod.GrocyClient, "get_products", AsyncMock(return_value=fake_products)), \
             patch.object(grocy_mod.GrocyClient, "create_shopping_list", fake_create), \
             patch.object(grocy_mod.GrocyClient, "rename_shopping_list", fake_rename), \
             patch.object(grocy_mod.GrocyClient, "delete_shopping_list", fake_delete_list), \
             patch.object(grocy_mod.GrocyClient, "move_shopping_item", fake_move):
            # Reorder stores so Trader Joe's (2) is first
            ro = client.put("/mealie/shopping/lists/order", json={"order": ["2", "1"]})
            assert ro.status_code == 200
            assert ro.json()["order"] == ["2", "1"]

            # GET /mealie/shopping/all returns ordered stores with items & in_db flags
            ra = client.get("/mealie/shopping/all")
            assert ra.status_code == 200
            lists_resp = ra.json()["lists"]
            assert [l["name"] for l in lists_resp] == ["Trader Joe's", "Costco"]
            assert lists_resp[0]["items"][0]["in_db"] is False
            assert lists_resp[1]["items"][0]["in_db"] is True

            # Create a third store
            rc = client.post("/mealie/shopping/lists", json={"name": "Safeway"})
            assert rc.status_code == 200
            assert rc.json()["list"] == {"id": "3", "name": "Safeway"}

            # Rename store
            rr = client.put("/mealie/shopping/lists/3", json={"name": "Safeway Market"})
            assert rr.status_code == 200
            assert renames == [(3, "Safeway Market")]

            # Move item between stores
            rm = client.post("/mealie/shopping/items/11/move", json={"list_id": "1"})
            assert rm.status_code == 200
            assert moves == [(11, 1)]

            # Reorder items within a store and verify sort_items_wire honors it
            ri = client.put("/mealie/shopping/items/order", json={"list_id": "1", "order": ["12", "10"]})
            assert ri.status_code == 200
            assert ri.json()["order"] == ["12", "10"]
            ordered = ss.sort_items_wire(
                [
                    {"id": 10, "note": "Apples", "checked": False},
                    {"id": 11, "note": "Bananas", "checked": True},
                    {"id": 12, "note": "Zucchini", "checked": False},
                ],
                item_order=["12", "10"],
            )
            assert [x["id"] for x in ordered] == [12, 10, 11]

            # Rename item inline and verify product_id re-links when it matches DB
            item_updates: list[dict] = []

            async def fake_update_item(self, item_id, **kwargs):
                item_updates.append({"id": int(item_id), **kwargs})

            with patch.object(grocy_mod.GrocyClient, "product_id_by_name", AsyncMock(return_value=7)), \
                 patch.object(grocy_mod.GrocyClient, "update_shopping_item", fake_update_item):
                ru = client.put("/mealie/shopping/items/11", json={"note": "Whole Milk"})
                assert ru.status_code == 200
                assert item_updates == [{
                    "id": 11,
                    "done": None,
                    "note": "Whole Milk",
                    "product_id": 7,
                    "update_product": True,
                }]

            # Delete store 3 succeeds; deleting down to 0 is refused
            assert client.delete("/mealie/shopping/lists/3").status_code == 200
            assert deleted_lists == [3]
            assert client.delete("/mealie/shopping/lists/2").status_code == 200
            assert client.delete("/mealie/shopping/lists/1").status_code == 400
    finally:
        os.chdir(cwd)


def test_record_done_moves_checked_items_to_pending_and_clears_them(monkeypatch, tmp_path):
    cwd = os.getcwd()
    os.chdir(SERVICE)
    monkeypatch.setattr(settings, "data_dir", str(tmp_path), raising=False)
    monkeypatch.setattr(settings, "auth_required", False, raising=False)
    monkeypatch.setattr(settings, "shopping_backend", "grocy", raising=False)

    from fastapi.testclient import TestClient
    from app.database import SessionLocal
    from app.main import app
    from app.models.db_models import PendingItem
    from app.services import grocy as grocy_mod

    fake_items = [
        {"id": 101, "note": "Whole Milk", "product_id": 7, "product_name": "Whole Milk", "amount": 2, "done": 1},
        {"id": 102, "note": "Dragonfruit Jam", "product_id": None, "product_name": "", "amount": 1, "done": 1},
        {"id": 103, "note": "Eggs", "product_id": 8, "product_name": "Eggs", "amount": 1, "done": 0},
    ]
    fake_products = [
        {"id": 7, "name": "Whole Milk", "qu_id_stock": 2, "location_id": 3, "product_group_id": 4, "default_best_before_days": 10},
        {"id": 8, "name": "Eggs", "qu_id_stock": 1, "location_id": 3, "product_group_id": 4, "default_best_before_days": 21},
    ]

    async def fake_cached_list(self, path):
        if path == "/objects/quantity_units":
            return [{"id": 1, "name": "item"}, {"id": 2, "name": "carton"}]
        if path == "/objects/locations":
            return [{"id": 3, "name": "Refrigerator"}]
        if path == "/objects/product_groups":
            return [{"id": 4, "name": "Dairy"}]
        return []

    deleted_ids: list[int] = []

    async def fake_delete(self, item_id):
        deleted_ids.append(int(item_id))

    try:
        client = TestClient(app)
        # Clear any pre-existing pending rows from the shared test DB session
        with SessionLocal() as db:
            db.query(PendingItem).filter(PendingItem.source == "shopping").delete()
            db.commit()

        with patch.object(type(settings), "is_configured", lambda self: True), \
             patch.object(grocy_mod.GrocyClient, "ensure_shopping_list", AsyncMock(return_value=1)), \
             patch.object(grocy_mod.GrocyClient, "get_shopping_items", AsyncMock(return_value=fake_items)), \
             patch.object(grocy_mod.GrocyClient, "get_products", AsyncMock(return_value=fake_products)), \
             patch.object(grocy_mod.GrocyClient, "_cached_list", fake_cached_list), \
             patch.object(grocy_mod.GrocyClient, "delete_shopping_item", fake_delete):
            r = client.post("/mealie/shopping/record-done", json={"list_id": "1"})
            assert r.status_code == 200
            data = r.json()
            assert data["ok"] is True
            assert data["recorded"] == 2
            assert data["cleared"] == 2
            assert data["items"] == ["Whole Milk", "Dragonfruit Jam"]
            assert deleted_ids == [101, 102]

        with SessionLocal() as db:
            rows = db.query(PendingItem).filter(PendingItem.source == "shopping").order_by(PendingItem.id).all()
            assert len(rows) == 2

            milk, jam = rows[0], rows[1]
            assert milk.name == "Whole Milk"
            assert milk.quantity == 2.0
            assert milk.unit == "carton"
            assert milk.grocy_product_id == 7
            assert milk.grocy_location_id == 3
            assert milk.grocy_location == "Refrigerator"
            assert milk.category == "Dairy"
            assert milk.storage_type == "refrigerated"
            assert milk.best_by_date is not None

            assert jam.name == "Dragonfruit Jam"
            assert jam.quantity == 1.0
            assert jam.grocy_product_id is None
            assert jam.source == "shopping"

            # Clean up test rows from shared DB
            for row in rows:
                db.delete(row)
            db.commit()
    finally:
        os.chdir(cwd)


def test_default_shopping_list_setting_api_and_fallbacks(monkeypatch, tmp_path):
    lists = [
        {"id": "1", "name": "Fred Meyer"},
        {"id": "2", "name": "Costco"},
        {"id": "3", "name": "Amazon Fresh"},
    ]
    assert ss.resolve_default_list_id(lists, preferred_id="3", order=["2", "1", "3"]) == "3"
    assert ss.resolve_default_list_id(lists, preferred_id="999", order=["2", "1", "3"]) == "2"
    assert ss.resolve_default_list_id(lists, preferred_id="", order=["2", "1", "3"]) == "2"

    cwd = os.getcwd()
    os.chdir(SERVICE)
    monkeypatch.setattr(settings, "data_dir", str(tmp_path), raising=False)
    monkeypatch.setattr(settings, "auth_required", False, raising=False)
    monkeypatch.setattr(settings, "shopping_backend", "grocy", raising=False)
    monkeypatch.setattr(settings, "shopping_list_order", [], raising=False)
    monkeypatch.setattr(settings, "default_shopping_list_id", "", raising=False)

    from fastapi.testclient import TestClient
    from app.main import app
    from app.services import grocy as grocy_mod

    fake_lists = [{"id": 1, "name": "Fred Meyer"}, {"id": 2, "name": "Costco"}, {"id": 3, "name": "Amazon Fresh"}]
    added_calls: list[tuple[str, str]] = []

    async def fake_add_item(list_id, note, quantity=1.0):
        added_calls.append((str(list_id), note))
        return {"id": 900}

    async def fake_delete_list(self, lid):
        fake_lists[:] = [x for x in fake_lists if int(x["id"]) != int(lid)]

    try:
        client = TestClient(app)
        with patch.object(type(settings), "is_configured", lambda self: True), \
             patch.object(grocy_mod.GrocyClient, "get_shopping_lists", AsyncMock(side_effect=lambda: list(fake_lists))), \
             patch.object(grocy_mod.GrocyClient, "get_all_shopping_items", AsyncMock(return_value=[])), \
             patch.object(grocy_mod.GrocyClient, "get_shopping_items", AsyncMock(return_value=[])), \
             patch.object(grocy_mod.GrocyClient, "get_products", AsyncMock(return_value=[])), \
             patch.object(grocy_mod.GrocyClient, "delete_shopping_list", fake_delete_list), \
             patch.object(ss, "grocy_add_item", side_effect=fake_add_item):

            # Set Amazon Fresh (3) as default
            r = client.put("/mealie/shopping/lists/default", json={"list_id": "3"})
            assert r.status_code == 200
            assert r.json()["default_list_id"] == "3"

            # Unknown list ID rejected
            assert client.put("/mealie/shopping/lists/default", json={"list_id": "999"}).status_code == 404

            # GET /mealie/shopping/all and GET /mealie/shopping both honor default_list_id = "3"
            assert client.get("/mealie/shopping/all").json()["default_list_id"] == "3"
            assert client.get("/mealie/shopping").json()["list"]["id"] == "3"

            # Adding missing recipe ingredients without list_id lands on Amazon Fresh (3)
            add_r = client.post("/mealie/shopping/add-items", json={"items": ["Avocado"]})
            assert add_r.status_code == 200
            assert add_r.json()["list_name"] == "Amazon Fresh"
            assert added_calls == [("3", "Avocado")]

            # Deleting the default store clears default_shopping_list_id and falls back cleanly
            assert client.delete("/mealie/shopping/lists/3").status_code == 200
            assert settings.default_shopping_list_id == ""
            assert client.get("/mealie/shopping/all").json()["default_list_id"] == "1"
    finally:
        os.chdir(cwd)
