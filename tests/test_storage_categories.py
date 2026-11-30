"""Tests for disabling built-in storage categories and custom category storage types."""
from __future__ import annotations

import asyncio
import datetime
import os
import sys
from pathlib import Path
from unittest.mock import AsyncMock, patch

import pytest

SERVICE = Path(__file__).resolve().parents[1] / "service"
sys.path.insert(0, str(SERVICE))

from app import storage_categories as sc  # noqa: E402
from app.config import settings  # noqa: E402
from app.services import defaults as defaults_svc  # noqa: E402
from app.services import kitchen_history  # noqa: E402


def test_disabling_builtin_hides_panel_but_preserves_location_fallback(monkeypatch):
    monkeypatch.setattr(settings, "disabled_storage_categories", ["room_temp"], raising=False)
    monkeypatch.setattr(settings, "custom_storage_categories", [], raising=False)

    keys = sc.category_keys()
    assert "room_temp" not in keys
    assert keys == ["refrigerated", "frozen", "pantry"]

    # Unmatched Counter items fall safely into "other" when room_temp is disabled.
    assert sc.classify_location("Counter / Room Temp") == "other"
    # Internal helpers still resolve built-in location names even if disabled.
    assert sc.location_for("room_temp") == "Counter / Room Temp"
    assert sc.location_for("frozen") == "Freezer"

    # A custom category can claim the disabled built-in's keywords.
    monkeypatch.setattr(
        settings,
        "custom_storage_categories",
        [{"label": "Kitchen Pantry", "location": "Kitchen Pantry", "match": ["counter", "room", "pantry"]}],
        raising=False,
    )
    assert sc.classify_location("Counter / Room Temp") == "kitchen_pantry"


def test_custom_category_storage_type_drives_transfer_and_freezer_behavior(monkeypatch):
    monkeypatch.setattr(settings, "disabled_storage_categories", [], raising=False)
    monkeypatch.setattr(
        settings,
        "custom_storage_categories",
        [
            {"label": "Deep Freeze", "location": "Deep Freeze", "match": ["deep freeze"], "storage_type": "frozen"},
            {"label": "Wine Cellar", "location": "Wine Cellar", "match": ["wine"]},
        ],
        raising=False,
    )

    assert defaults_svc.storage_kind_for_bucket("deep_freeze") == "frozen"
    assert defaults_svc.storage_kind_for_bucket("wine_cellar") is None

    # Moving Fridge -> Deep Freeze extends expiry like a real freezer.
    today = datetime.date(2026, 11, 29)
    proposed = defaults_svc.propose_transfer_best_by(
        today + datetime.timedelta(days=3),
        defaults_svc.storage_kind_for_bucket("refrigerated"),
        defaults_svc.storage_kind_for_bucket("deep_freeze"),
        180,
        today=today,
    )
    assert proposed == today + datetime.timedelta(days=180)

    # Freezer location detection & waste history both recognize Deep Freeze.
    assert sc.is_freezer_location_name("Deep Freeze") is True
    assert sc.is_freezer_location_name("Wine Cellar") is False
    assert kitchen_history._is_freezer({"id": 9, "name": "Deep Freeze", "is_freezer": 0}) is True
    assert kitchen_history._is_freezer({"id": 10, "name": "Wine Cellar", "is_freezer": 0}) is False


def test_grocy_ensure_location_marks_custom_frozen_category_as_freezer(monkeypatch):
    monkeypatch.setattr(
        settings,
        "custom_storage_categories",
        [{"label": "Deep Freeze", "location": "Deep Freeze", "storage_type": "frozen"}],
        raising=False,
    )
    from app.services.grocy import GrocyClient

    client = GrocyClient()
    captured = {}

    async def fake_ensure(endpoint, name, extra=None):
        captured["endpoint"] = endpoint
        captured["name"] = name
        captured["extra"] = extra
        return 42

    with patch.object(client, "_cached_list", AsyncMock(return_value=[])), \
         patch.object(client, "_ensure_object", fake_ensure):
        loc_id = asyncio.run(client.ensure_location("Deep Freeze"))

    assert loc_id == 42
    assert captured["extra"] == {"is_freezer": 1}


def test_save_storage_categories_endpoint_persists_types_order_and_disabled_builtins(monkeypatch, tmp_path):
    cwd = os.getcwd()
    os.chdir(SERVICE)
    monkeypatch.setattr(settings, "data_dir", str(tmp_path), raising=False)
    monkeypatch.setattr(settings, "auth_required", False, raising=False)
    monkeypatch.setattr(settings, "custom_storage_categories", [], raising=False)
    monkeypatch.setattr(settings, "disabled_storage_categories", [], raising=False)
    monkeypatch.setattr(settings, "storage_category_order", [], raising=False)
    from fastapi.testclient import TestClient
    from app.main import app
    try:
        client = TestClient(app)
        with patch.object(type(settings), "is_configured", lambda self: True):
            r = client.post(
                "/setup/storage-categories",
                json={
                    "categories": [
                        {
                            "label": "Deep Freeze",
                            "icon": "bi-snow",
                            "color": "#a5b4fc",
                            "location": "Deep Freeze",
                            "match": ["deep freeze"],
                            "storage_type": "frozen",
                        }
                    ],
                    "disabled_builtins": ["room_temp", "invalid_key"],
                    "order": ["refrigerated", "frozen", "deep_freeze", "pantry", "room_temp"],
                },
            )
            assert r.status_code == 200
            data = r.json()
            assert data["ok"] is True
            assert data["disabled_builtins"] == ["room_temp"]
            assert data["categories"][0]["storage_type"] == "frozen"
            assert data["order"] == ["refrigerated", "frozen", "deep_freeze", "pantry", "room_temp"]
            assert settings.disabled_storage_categories == ["room_temp"]
            assert settings.storage_category_order == ["refrigerated", "frozen", "deep_freeze", "pantry", "room_temp"]

            # Enabled dashboard keys follow the saved interleaved order.
            assert sc.category_keys() == ["refrigerated", "frozen", "deep_freeze", "pantry"]

            # Setup page renders unified editable rows with reorder, Type select, and Default badges.
            setup_html = client.get("/setup").text
            assert "moveCatRow(this, -1)" in setup_html
            assert "cat-default-badge" in setup_html
            assert "cat-storage-type" in setup_html
            assert "removeCatRow(this)" in setup_html

            # Inventory page omits disabled Room Temp and orders Deep Freeze before Pantry.
            inv_html = client.get("/ui/inventory").text
            assert "panel-deep_freeze" in inv_html
            assert "panel-room_temp" not in inv_html
            assert inv_html.index('id="panel-deep_freeze"') < inv_html.index('id="panel-pantry"')
    finally:
        os.chdir(cwd)


def test_unified_storage_categories_order_based_defaults_and_grocy_rename(monkeypatch, tmp_path):
    cwd = os.getcwd()
    os.chdir(SERVICE)
    monkeypatch.setattr(settings, "data_dir", str(tmp_path), raising=False)
    monkeypatch.setattr(settings, "auth_required", False, raising=False)
    monkeypatch.setattr(settings, "storage_categories", None, raising=False)
    monkeypatch.setattr(settings, "custom_storage_categories", [], raising=False)
    monkeypatch.setattr(settings, "disabled_storage_categories", [], raising=False)
    monkeypatch.setattr(settings, "storage_category_order", [], raising=False)

    from fastapi.testclient import TestClient
    from app.main import app
    from app.services.grocy import GrocyClient

    rename_calls: list[tuple[str, str]] = []

    async def fake_rename(self, old_name: str, new_name: str) -> bool:
        rename_calls.append((old_name, new_name))
        return True

    try:
        client = TestClient(app)
        with patch.object(type(settings), "is_configured", lambda self: True), \
             patch.object(GrocyClient, "rename_location", fake_rename):
            r = client.post(
                "/setup/storage-categories",
                json={
                    "unified": True,
                    "categories": [
                        {"key": "refrigerated", "label": "Kitchen Fridge", "location": "Kitchen Fridge",
                         "orig_location": "Refrigerator", "storage_type": "refrigerated",
                         "icon": "bi-thermometer-low", "color": "#74c0fc", "bg": "#0d3b5e"},
                        {"key": "deep_freeze", "label": "Deep Freeze", "location": "Deep Freeze",
                         "orig_location": "Deep Freeze", "storage_type": "frozen",
                         "icon": "bi-snow", "color": "#8ac4ff", "bg": "#2a2a33"},
                        {"key": "frozen", "label": "Freezer", "location": "Freezer",
                         "orig_location": "Freezer", "storage_type": "frozen",
                         "icon": "bi-snow", "color": "#a5b4fc", "bg": "#1a1a4d"},
                        {"key": "pantry", "label": "Pantry", "location": "Pantry",
                         "orig_location": "Pantry / Dry Storage", "storage_type": "dry",
                         "icon": "bi-box-seam", "color": "#69db7c", "bg": "#1a2e10"},
                    ],
                },
            )
        assert r.status_code == 200
        body = r.json()
        assert body["ok"] is True
        assert body["unified"] is True
        assert rename_calls == [
            ("Refrigerator", "Kitchen Fridge"),
            ("Pantry / Dry Storage", "Pantry"),
        ]
        assert len(body["renamed"]) == 2

        # First location in display order for each storage_type becomes the default!
        assert sc.default_location_for_storage_type("refrigerated") == "Kitchen Fridge"
        assert sc.default_location_for_storage_type("frozen") == "Deep Freeze"
        assert sc.default_location_for_storage_type("dry") == "Pantry"
        # No room_temp location configured -> falls back cleanly to default dry (Pantry).
        assert sc.default_location_for_storage_type("room_temp") == "Pantry"
        assert sc.default_type_owners() == {
            "refrigerated": "refrigerated",
            "frozen": "deep_freeze",
            "dry": "pantry",
        }
        # Specific keyword "deep freeze" classifies properly even with Freezer present.
        assert sc.classify_location("Deep Freeze") == "deep_freeze"
        assert sc.classify_location("Pantry") == "pantry"
    finally:
        os.chdir(cwd)


def test_grocy_rename_location_handles_aliases_and_collisions():
    from app.services.grocy import GrocyClient

    g = GrocyClient()
    puts: list[tuple[str, dict]] = []
    fake_locs = [
        {"id": 2, "name": "Fridge"},
        {"id": 3, "name": "Freezer"},
        {"id": 5, "name": "Pantry / Dry Storage"},
    ]

    async def fake_request(method, path, body=None):
        if method == "PUT":
            puts.append((path, dict(body or {})))
        return {}

    with patch.object(g, "_cached_list", AsyncMock(return_value=fake_locs)), \
         patch.object(g, "_request", fake_request):
        # Alias match: Refrigerator -> finds Fridge (id 2) and renames it.
        assert asyncio.run(g.rename_location("Refrigerator", "Kitchen Fridge")) is True
        # Exact match: Pantry / Dry Storage -> Pantry (id 5).
        assert asyncio.run(g.rename_location("Pantry / Dry Storage", "Pantry")) is True
        # Collision: target name "Freezer" already exists -> no-op.
        assert asyncio.run(g.rename_location("Fridge", "Freezer")) is False
        # Missing source -> no-op.
        assert asyncio.run(g.rename_location("Nonexistent", "Cellar")) is False

    assert puts == [
        ("/objects/locations/2", {"name": "Kitchen Fridge"}),
        ("/objects/locations/5", {"name": "Pantry"}),
    ]

