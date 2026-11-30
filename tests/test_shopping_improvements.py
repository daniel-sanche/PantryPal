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
        assert 'id="new-item-dropdown"' in html
        assert 'id="record-done-btn"' in html
        assert 'id="clear-done-btn"' in html
        assert 'id="freeform-legend"' in html
        assert "static/css/shopping.css" in html

        tpl = (SERVICE / "app" / "templates" / "shopping.html").read_text()
        assert "<style" not in tpl
        assert not re.search(r"<script\b(?![^>]*\bsrc=)(?![^>]*application/json)", tpl)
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
