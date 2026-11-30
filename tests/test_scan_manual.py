"""Tests for Scan page manual product-name entry and mode-aware autocomplete."""
from __future__ import annotations

import os
import sys
from pathlib import Path
from unittest.mock import AsyncMock, patch

import pytest

SERVICE = Path(__file__).resolve().parents[1] / "service"
sys.path.insert(0, str(SERVICE))

from app.config import settings  # noqa: E402
from app.services import audit, scanner_mode  # noqa: E402


class _FakeGrocy:
    def __init__(self, *, products=None, stock=None, consume_err=None):
        self._products = products if products is not None else [
            {"id": 18, "name": "Butter", "qu_id_stock": 4, "location_id": 2,
             "product_group_id": 1, "default_best_before_days": -1},
            {"id": 19, "name": "Peanut Butter", "qu_id_stock": 2, "location_id": 3,
             "product_group_id": 5, "default_best_before_days": 180},
            {"id": 20, "name": "Buttermilk", "qu_id_stock": 2, "location_id": 2,
             "product_group_id": 1, "default_best_before_days": 14},
        ]
        self._stock = stock if stock is not None else [
            {"product_id": 18, "amount": 2.0, "product": {"name": "Butter"}},
            {"product_id": 19, "amount": 1.0, "product": {"name": "Peanut Butter"}},
        ]
        self._consume_err = consume_err
        self.consumed: list[tuple[int, float, dict]] = []
        self.undone: list[str] = []

    async def get_products(self):
        return list(self._products)

    async def get_stock(self):
        return list(self._stock)

    async def get_full_stock(self):
        return [
            {"product_id": 18, "name": "Butter", "amount": 2.0, "location": "Fridge"},
            {"product_id": 19, "name": "Peanut Butter", "amount": 1.0, "location": "Pantry"},
        ]

    async def has_in_stock(self, name: str):
        key = name.strip().lower()
        return any((s.get("product") or {}).get("name", "").lower() == key for s in self._stock)

    async def _cached_list(self, path: str):
        if path == "/objects/quantity_units":
            return [
                {"id": 2, "name": "Unit", "name_plural": "Units"},
                {"id": 4, "name": "Stick", "name_plural": "Sticks"},
            ]
        if path == "/objects/locations":
            return [
                {"id": 2, "name": "Fridge"},
                {"id": 3, "name": "Pantry"},
            ]
        if path == "/objects/product_groups":
            return [
                {"id": 1, "name": "Dairy"},
                {"id": 5, "name": "Pantry Staples"},
            ]
        return []

    async def consume_stock(self, product_id: int, amount: float = 1.0, **kwargs):
        if self._consume_err is not None:
            raise self._consume_err
        self.consumed.append((product_id, amount, dict(kwargs)))
        return [{"best_before_date": "2026-12-20", "transaction_id": "tx-abc-123", "product_id": product_id, "stock_id": "stk-1"}]

    async def consume_stock_entry(self, product_id: int, stock_entry_id: str, amount: float = 1.0, **kwargs):
        self.consumed.append((product_id, amount, {"stock_entry_id": stock_entry_id, **kwargs}))
        return [{"best_before_date": "2026-12-20", "transaction_id": "tx-new-456", "product_id": product_id, "stock_id": stock_entry_id}]

    async def undo_transaction(self, transaction_id: str):
        self.undone.append(transaction_id)
        return {}


@pytest.fixture
def client(monkeypatch, tmp_path):
    cwd = os.getcwd()
    os.chdir(SERVICE)
    monkeypatch.setattr(settings, "data_dir", str(tmp_path), raising=False)
    monkeypatch.setattr(settings, "auth_required", False, raising=False)
    scanner_mode.reset()
    audit.stop()

    from sqlalchemy import create_engine
    from sqlalchemy.orm import sessionmaker
    from app.database import Base, get_db
    from app.main import app

    db_path = tmp_path / "scan_manual.db"
    engine = create_engine(f"sqlite:///{db_path}", connect_args={"check_same_thread": False})
    Base.metadata.create_all(bind=engine)
    SessionLocal = sessionmaker(autocommit=False, autoflush=False, bind=engine)

    def _override_db():
        db = SessionLocal()
        try:
            yield db
        finally:
            db.close()

    app.dependency_overrides[get_db] = _override_db
    from fastapi.testclient import TestClient
    try:
        with patch.object(type(settings), "is_configured", lambda self: True):
            yield TestClient(app)
    finally:
        app.dependency_overrides.pop(get_db, None)
        audit.stop()
        scanner_mode.reset()
        os.chdir(cwd)


def test_suggest_products_inventory_orders_prefix_then_contains(client):
    fake = _FakeGrocy()
    from app.routers import pending as pending_router
    with patch.object(pending_router, "GrocyClient", return_value=fake):
        r = client.get("/pending/products/suggest?q=but&mode=inventory")
    assert r.status_code == 200
    items = r.json()["items"]
    assert [it["name"] for it in items] == ["Butter", "Buttermilk", "Peanut Butter"]
    assert items[0]["in_stock"] is True
    assert items[0]["amount"] == 2.0
    assert items[0]["unit"] == "Stick"
    assert items[0]["unit_plural"] == "Sticks"
    assert items[1]["in_stock"] is False


def test_suggest_products_consume_only_returns_in_stock(client):
    fake = _FakeGrocy()
    from app.routers import pending as pending_router
    with patch.object(pending_router, "GrocyClient", return_value=fake):
        r = client.get("/pending/products/suggest?q=but&mode=consume")
    assert r.status_code == 200
    items = r.json()["items"]
    assert [it["name"] for it in items] == ["Butter", "Peanut Butter"]
    assert all(it["in_stock"] for it in items)


def test_suggest_products_empty_query_and_fail_soft(client):
    r = client.get("/pending/products/suggest?q=&mode=inventory")
    assert r.status_code == 200
    assert r.json() == {"items": []}

    class _DownGrocy:
        async def get_products(self):
            raise RuntimeError("offline")

    from app.routers import pending as pending_router
    with patch.object(pending_router, "GrocyClient", return_value=_DownGrocy()):
        r2 = client.get("/pending/products/suggest?q=milk&mode=inventory")
    assert r2.status_code == 200
    assert r2.json() == {"items": []}


def test_manual_add_existing_grocy_product_inherits_metadata(client):
    fake = _FakeGrocy()
    from app.routers import pending as pending_router
    with patch.object(pending_router, "GrocyClient", return_value=fake):
        r = client.post("/pending/manual", json={"name": "butter", "mode": "inventory"})
    assert r.status_code == 200
    body = r.json()
    assert body["status"] == "queued"
    assert body["enriching"] is False
    item = body["item"]
    assert item["name"] == "Butter"
    assert item["unit"] == "Stick"
    assert item["category"] == "Dairy"
    assert item["grocy_location"] == "Fridge"
    assert item["storage_type"] == "refrigerated"
    assert item["best_by_date"]  # -1 falls back to apply_defaults
    assert item["duplicate"] is True
    assert item["lookup_failed"] is False


def test_manual_add_new_product_applies_defaults(client):
    fake = _FakeGrocy()
    from app.routers import pending as pending_router
    with patch.object(pending_router, "GrocyClient", return_value=fake):
        r = client.post("/pending/manual", json={"name": "Organic Strawberries", "mode": "inventory"})
    assert r.status_code == 200
    body = r.json()
    assert body["status"] == "queued"
    item = body["item"]
    assert item["name"] == "Organic Strawberries"
    assert item["unit"] == "Unit"
    assert item["enriching"] is False
    assert item["lookup_failed"] is False


def test_manual_consume_success_and_reasons_and_undo(client):
    fake = _FakeGrocy()
    from app.routers import pending as pending_router
    with patch.object(pending_router, "GrocyClient", return_value=fake):
        ok = client.post("/pending/manual", json={"name": "Butter", "mode": "consume", "product_id": 18})
        sp = client.post("/pending/manual", json={"name": "Butter", "mode": "consume", "product_id": 18, "reason": "spoiled"})
        dl = client.post("/pending/manual", json={"name": "Butter", "mode": "consume", "product_id": 18, "reason": "deleted"})
        un = client.post("/pending/undo-transaction", json={"transaction_id": "tx-abc-123"})
    assert ok.status_code == 200
    assert ok.json()["status"] == "consumed"
    assert ok.json()["reason"] == "consumed"
    assert ok.json()["transaction_id"] == "tx-abc-123"
    assert sp.json()["reason"] == "spoiled"
    assert sp.json()["message"] == "Threw away Butter"
    assert dl.json()["reason"] == "deleted"
    assert dl.json()["message"] == "Deleted Butter"
    assert fake.consumed == [
        (18, 1.0, {}),
        (18, 1.0, {"spoiled": True}),
        (18, 1.0, {"transaction_type": "inventory-correction"}),
    ]
    assert un.status_code == 200
    assert un.json() == {"status": "undone", "transaction_id": "tx-abc-123"}
    assert fake.undone == ["tx-abc-123"]

    with patch.object(pending_router, "GrocyClient", return_value=fake):
        missing = client.post("/pending/manual", json={"name": "Dragonfruit", "mode": "consume"})
    assert missing.status_code == 200
    assert missing.json()["status"] == "consume_failed"
    assert "No product named" in missing.json()["error"]

    empty_fake = _FakeGrocy(consume_err=RuntimeError("Amount to be consumed cannot be > current stock"))
    with patch.object(pending_router, "GrocyClient", return_value=empty_fake):
        oos = client.post("/pending/manual", json={"name": "Buttermilk", "mode": "consume"})
    assert oos.status_code == 200
    assert oos.json()["status"] == "consume_failed"
    assert "not currently in stock" in oos.json()["error"]


def test_manual_shopping_adds_via_shopping_source(client):
    from app.routers import pending as pending_router
    mock_add = AsyncMock(return_value="Fred Meyer")
    with patch.object(pending_router.shopping_source, "quick_add", mock_add):
        r = client.post("/pending/manual", json={"name": "Sourdough Bread", "mode": "shopping"})
    assert r.status_code == 200
    assert r.json() == {"status": "shopping_added", "name": "Sourdough Bread", "mode": "shopping"}
    mock_add.assert_awaited_once_with("Sourdough Bread", 1.0)


def test_manual_audit_starts_session_and_matches_product(client):
    fake = _FakeGrocy()
    from app.routers import pending as pending_router
    with patch.object(pending_router, "GrocyClient", return_value=fake):
        r = client.post("/pending/manual", json={"name": "butter", "mode": "audit"})
    assert r.status_code == 200
    body = r.json()
    assert body["mode"] == "audit"
    assert body["status"] == "matched"
    assert body["name"] == "Butter"
    assert body["count"] == 1


def test_change_remove_reason_undoes_and_reapplies(client):
    fake = _FakeGrocy()
    from app.routers import pending as pending_router
    with patch.object(pending_router, "GrocyClient", return_value=fake):
        r = client.post("/pending/change-remove-reason", json={
            "transaction_id": "tx-abc-123",
            "product_id": 18,
            "quantity": 1,
            "stock_id": "stk-1",
            "reason": "spoiled",
        })
    assert r.status_code == 200
    body = r.json()
    assert body == {
        "status": "updated",
        "reason": "spoiled",
        "product_id": 18,
        "transaction_id": "tx-new-456",
        "stock_id": "stk-1",
    }
    assert fake.undone == ["tx-abc-123"]
    assert fake.consumed == [(18, 1.0, {"stock_entry_id": "stk-1", "spoiled": True})]


def test_scan_template_has_autocomplete_listbox(client):
    with patch.object(type(settings), "is_configured", lambda self: True):
        r = client.get("/ui/scan")
    assert r.status_code == 200
    assert 'id="scanSuggestMenu"' in r.text
    assert 'aria-controls="scanSuggestMenu"' in r.text
    assert 'id="removeReasonBar"' not in r.text
    assert 'shoppingNameSuggestions' not in r.text
    scan_js = (SERVICE / "app" / "static" / "js" / "pages" / "scan.js").read_text()
    assert "changeRecentRemoveReason(" in scan_js
