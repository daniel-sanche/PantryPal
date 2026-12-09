"""PantryPal Scan home screen (/ui/scan) and post-scan inline edit tests."""
from __future__ import annotations

import asyncio
import datetime
import os
import re
import sys
from pathlib import Path
from unittest.mock import AsyncMock, patch

import pytest

SERVICE = Path(__file__).resolve().parents[1] / "service"
sys.path.insert(0, str(SERVICE))

from app.config import settings  # noqa: E402
from app import navigation  # noqa: E402


@pytest.fixture
def client(monkeypatch, tmp_path):
    cwd = os.getcwd()
    os.chdir(SERVICE)
    monkeypatch.setattr(settings, "data_dir", str(tmp_path), raising=False)
    monkeypatch.setattr(settings, "auth_required", False, raising=False)
    monkeypatch.setattr(settings, "nav_order", "", raising=False)
    monkeypatch.setattr(settings, "nav_hidden", "", raising=False)
    monkeypatch.setattr(settings, "nav_parents", {}, raising=False)
    monkeypatch.setattr(settings, "custom_nav_tabs", [], raising=False)
    from fastapi.testclient import TestClient
    from app.main import app
    try:
        yield TestClient(app)
    finally:
        os.chdir(cwd)


def _get_scan(client):
    with patch.object(type(settings), "is_configured", lambda self: True):
        r = client.get("/ui/scan")
    assert r.status_code == 200
    return r.text


def test_scan_is_default_home_route(client, monkeypatch):
    monkeypatch.setattr(settings, "start_page_enabled", True, raising=False)
    assert navigation.first_visible_href() == "ui/scan"
    with patch.object(type(settings), "is_configured", lambda self: True):
        r = client.get("/ui/", follow_redirects=False)
    assert r.status_code in (302, 303, 307)
    assert r.headers["location"].endswith("/ui/scan")


def test_scan_page_renders_ready_to_scan_and_top_navbar(client):
    html = _get_scan(client)
    assert "Ready to scan" in html
    assert '<nav class="navbar' in html
    for mode in ("inventory", "consume", "shopping", "audit"):
        assert f'id="mode-tab-{mode}"' in html
    assert 'id="quickEditName"' in html
    assert 'id="quickEditNameMenu"' in html
    assert 'onQuickEditNameInput(' in html
    assert 'id="quickEditSimilar"' in html
    assert 'id="quickEditDate"' in html
    for unit in ("day", "week", "month", "year"):
        assert f"stepExpiry(-1, '{unit}')" in html
        assert f"stepExpiry(1, '{unit}')" in html
    assert 'setQuickEditDateToday()' in html
    assert 'commitQuickEditItem()' in html
    assert 'discardQuickEditItem()' in html
    assert 'commitAllScanPending()' in html


def test_scan_page_renders_current_server_scanner_mode(client):
    from app.services import scanner_mode
    scanner_mode.reset()
    try:
        scanner_mode.set_mode("shopping")
        html = _get_scan(client)
        assert 'id="scan-home-config" data-mode="shopping"' in html
        assert re.search(
            r'class="scan-mode-btn active" id="mode-tab-shopping"[^>]*aria-checked="true"',
            html,
            re.DOTALL,
        )
        assert re.search(
            r'class="scan-mode-btn" id="mode-tab-inventory"[^>]*aria-checked="false"',
            html,
            re.DOTALL,
        )
    finally:
        scanner_mode.reset()


def test_scan_page_loads_camera_before_deferred_scan_js_and_has_no_inline_assets(client):
    html = _get_scan(client)
    assert html.index("static/js/lib/camera-barcode-scanner.js") < html.index("static/js/pages/scan.js")
    tpl = (SERVICE / "app" / "templates" / "scan.html").read_text()
    tag = re.search(r"<script[^>]*pages/scan\.js[^>]*>", tpl)
    assert tag is not None and "defer" in tag.group(0)
    assert "<style" not in tpl
    assert not re.search(r"<script\b(?![^>]*\bsrc=)", tpl)


def test_enrich_pending_item_preserves_inline_user_rename_and_date(monkeypatch, tmp_path):
    """If the user renames or sets an expiration date on the Scan screen while
    background lookup is still in flight, enrichment must not clobber those
    fields."""
    cwd = os.getcwd()
    os.chdir(SERVICE)
    try:
        from sqlalchemy import create_engine
        from sqlalchemy.orm import sessionmaker
        from app.database import Base
        from app.models.db_models import PendingItem
        from app.models.food import FoodCategory, FoodItem, StorageType
        from app.routers import pending as pending_router

        db_path = tmp_path / "test_enrich.db"
        engine = create_engine(f"sqlite:///{db_path}", connect_args={"check_same_thread": False})
        Base.metadata.create_all(bind=engine)
        SessionLocal = sessionmaker(autocommit=False, autoflush=False, bind=engine)

        import app.database as db_mod
        monkeypatch.setattr(db_mod, "SessionLocal", SessionLocal)

        barcode = "012345678905"
        with SessionLocal() as db:
            row = PendingItem(
                barcode=barcode,
                name="My Custom Milk",
                quantity=1.0,
                unit="item",
                category="Other",
                storage_type="refrigerated",
                best_by_date="2027-01-15",
                best_by_source=None,
                suggested_best_by="2026-12-05",
                suggested_source="default",
                lookup_failed=0,
                enriching=1,
            )
            db.add(row)
            db.commit()
            item_id = row.id

        looked_up = FoodItem(
            name="Generic Store Brand Whole Milk 1 Gal",
            unit="gallon",
            category=FoodCategory.dairy,
            storage_type=StorageType.refrigerated,
            best_by_date=datetime.date(2026, 12, 10),
            best_by_source="default",
            brand="StoreBrand",
        )
        with patch.object(pending_router, "grocy_barcode_item", AsyncMock(return_value=None)), \
             patch.object(pending_router, "lookup_barcode", AsyncMock(return_value=looked_up)):
            asyncio.run(pending_router.enrich_pending_item(item_id, barcode))

        with SessionLocal() as db:
            refreshed = db.query(PendingItem).filter(PendingItem.id == item_id).first()
            assert refreshed is not None
            assert refreshed.name == "My Custom Milk"
            assert refreshed.best_by_date == "2027-01-15"
            assert refreshed.best_by_source is None
            assert refreshed.brand == "StoreBrand"
            assert refreshed.enriching == 0
            assert refreshed.lookup_failed == 0
    finally:
        os.chdir(cwd)
