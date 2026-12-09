"""Tests for existing-product rename suggestions on scanned pending items."""
from __future__ import annotations

import os
import sys
from pathlib import Path
from unittest.mock import AsyncMock, patch

SERVICE = Path(__file__).resolve().parents[1] / "service"
sys.path.insert(0, str(SERVICE))

from app.config import settings  # noqa: E402
from app.services.product_match import suggest_existing_products  # noqa: E402


CATALOG = [
    {"id": 1, "name": "Whole Milk"},
    {"id": 2, "name": "Skim Milk"},
    {"id": 3, "name": "Almond Milk"},
    {"id": 4, "name": "Milk"},
    {"id": 5, "name": "Milk Chocolate Chips"},
    {"id": 6, "name": "Chocolate Chips"},
    {"id": 7, "name": "Peanut Butter"},
    {"id": 8, "name": "Butter"},
    {"id": 9, "name": "Unsalted Butter"},
    {"id": 10, "name": "Ketchup"},
    {"id": 11, "name": "Diced Tomatoes"},
    {"id": 12, "name": "Tomato Paste"},
    {"id": 13, "name": "Black Beans"},
    {"id": 14, "name": "Refried Beans"},
    {"id": 15, "name": "Spaghetti"},
    {"id": 16, "name": "Extra Virgin Olive Oil"},
    {"id": 17, "name": "Cream Cheese"},
    {"id": 18, "name": "Mayo"},
    {"id": 19, "name": "2% Milk"},
    {"id": 20, "name": "Chickpeas"},
    {"id": 21, "name": "Hot Sauce"},
    {"id": 22, "name": "Mac and Cheese"},
    {"id": 23, "name": "Cheddar Cheese"},
    {"id": 24, "name": "Yeast Extract"},
]


def _names(suggestions: list[dict]) -> list[str]:
    return [s["name"] for s in suggestions]


def test_branded_milk_ranks_whole_milk_first_without_false_positives():
    res = suggest_existing_products(
        "Kirkland Signature Organic Whole Milk 1 Gallon",
        CATALOG,
        brand="Kirkland Signature",
    )
    names = _names(res)
    assert names[0] == "Whole Milk"
    assert "Skim Milk" not in names
    assert "Almond Milk" not in names
    assert "Milk Chocolate Chips" not in names


def test_branded_peanut_butter_prefers_specific_two_word_match():
    res = suggest_existing_products(
        "Skippy Creamy Peanut Butter, 40 oz",
        CATALOG,
        brand="Skippy",
    )
    names = _names(res)
    assert names[0] == "Peanut Butter"
    assert "Unsalted Butter" not in names


def test_milk_chocolate_chips_does_not_falsely_suggest_plain_milk():
    res = suggest_existing_products(
        "Nestle Toll House Milk Chocolate Chips 12oz",
        CATALOG,
        brand="Nestle",
    )
    names = _names(res)
    assert "Milk Chocolate Chips" in names
    assert "Chocolate Chips" in names
    assert "Milk" not in names
    assert "Whole Milk" not in names


def test_single_word_head_noun_and_plural_matching():
    assert _names(suggest_existing_products("Heinz Tomato Ketchup 38 oz", CATALOG, brand="Heinz")) == ["Ketchup"]
    assert _names(suggest_existing_products("Barilla Classic Spaghetti Pasta 16oz", CATALOG, brand="Barilla")) == ["Spaghetti"]
    assert _names(suggest_existing_products("Hunt's Petite Diced Tomato 14.5oz", CATALOG, brand="Hunt's")) == ["Diced Tomatoes"]
    assert _names(suggest_existing_products("Bush's Best Original Black Beans 15 oz", CATALOG)) == ["Black Beans"]


def test_off_generic_name_and_category_hints_match_brand_only_titles():
    assert _names(suggest_existing_products(
        "Philadelphia Original",
        CATALOG,
        brand="Philadelphia",
        extra_text="Cream cheese, cream cheeses",
    ))[0] == "Cream Cheese"

    assert _names(suggest_existing_products(
        "Jif Creamy",
        CATALOG,
        brand="Jif",
        extra_text="peanut butters, nut butters",
    ))[0] == "Peanut Butter"


def test_grocery_synonyms_and_implied_cheese_matching():
    assert _names(suggest_existing_products("Hellmann's Real Mayonnaise 30oz", CATALOG, brand="Hellmann's"))[0] == "Mayo"
    assert _names(suggest_existing_products("Lucerne Reduced Fat Milk 1 Gal", CATALOG, brand="Lucerne"))[0] == "2% Milk"
    assert _names(suggest_existing_products("Goya Garbanzo Beans 15.5 oz", CATALOG, brand="Goya"))[0] == "Chickpeas"
    assert _names(suggest_existing_products("Frank's RedHot Original 12 oz", CATALOG))[0] == "Hot Sauce"
    assert _names(suggest_existing_products("Huy Fong Sriracha 17 oz", CATALOG))[0] == "Hot Sauce"
    assert _names(suggest_existing_products("Kraft Dinner Original", CATALOG, brand="Kraft"))[0] == "Mac and Cheese"
    assert _names(suggest_existing_products("Bertolli EVOO 500ml", CATALOG, brand="Bertolli"))[0] == "Extra Virgin Olive Oil"
    assert _names(suggest_existing_products("Tillamook Sharp Cheddar 8 oz", CATALOG, brand="Tillamook"))[0] == "Cheddar Cheese"


def test_llm_semantic_matcher_respects_ai_gate_and_rejects_hallucinations(monkeypatch):
    import asyncio
    from app.services.product_match import llm_match_existing_products

    # Disabled when AI is off
    monkeypatch.setattr(settings, "vision_provider", "none", raising=False)
    assert asyncio.run(llm_match_existing_products("Vegemite", CATALOG)) == []

    # Enabled: validates against catalog and ignores invented names
    class FakeProvider:
        async def match_existing_products(self, item, candidates):
            assert item["name"] == "Vegemite"
            assert "Yeast Extract" in candidates
            return ["Yeast Extract", "Totally Invented Spread"]

    with patch.object(type(settings), "ai_configured", lambda self: True), \
         patch("app.dependencies.get_enrich_provider", return_value=FakeProvider()):
        hits = asyncio.run(llm_match_existing_products("Vegemite", CATALOG, brand="Bega"))
    assert hits == [{"product_id": 24, "name": "Yeast Extract"}]


def test_exact_match_and_placeholders_return_empty():
    assert suggest_existing_products("Whole Milk", CATALOG) == []
    assert suggest_existing_products("whole milk", CATALOG) == []
    assert suggest_existing_products("Unknown (012345678905)", CATALOG) == []
    assert suggest_existing_products("Store barcode (20012345) - take a photo instead", CATALOG) == []
    assert suggest_existing_products("", CATALOG) == []


def test_pending_api_returns_and_clears_similar_products(monkeypatch, tmp_path):
    cwd = os.getcwd()
    os.chdir(SERVICE)
    monkeypatch.setattr(settings, "data_dir", str(tmp_path), raising=False)
    monkeypatch.setattr(settings, "auth_required", False, raising=False)

    from sqlalchemy import create_engine
    from sqlalchemy.orm import sessionmaker
    from fastapi.testclient import TestClient
    from app.database import Base, get_db
    from app.main import app
    from app.models.db_models import PendingItem
    from app.services import grocy as grocy_mod

    db_path = tmp_path / "pending_match.db"
    engine = create_engine(f"sqlite:///{db_path}", connect_args={"check_same_thread": False})
    Base.metadata.create_all(bind=engine)
    SessionLocal = sessionmaker(autocommit=False, autoflush=False, bind=engine)

    with SessionLocal() as db:
        row = PendingItem(
            barcode="096619123456",
            name="Kirkland Signature Organic Whole Milk 1 Gal",
            brand="Kirkland Signature",
            quantity=1.0,
            unit="gallon",
            category="Dairy",
            storage_type="refrigerated",
            lookup_failed=0,
            enriching=0,
        )
        db.add(row)
        db.commit()
        item_id = row.id

    def _override_db():
        db = SessionLocal()
        try:
            yield db
        finally:
            db.close()

    app.dependency_overrides[get_db] = _override_db
    try:
        client = TestClient(app)
        with patch.object(type(settings), "is_configured", lambda self: True), \
             patch.object(grocy_mod.GrocyClient, "get_stock", AsyncMock(return_value=[])), \
             patch.object(grocy_mod.GrocyClient, "get_products", AsyncMock(return_value=CATALOG)):
            r = client.get("/pending/")
            assert r.status_code == 200
            items = r.json()["items"]
            assert len(items) == 1
            assert items[0]["similar_products"][0]["name"] == "Whole Milk"

            # Clicking the chip sends PATCH /pending/{id} with the generic name.
            rp = client.patch(f"/pending/{item_id}", json={"name": "Whole Milk"})
            assert rp.status_code == 200
            updated = rp.json()
            assert updated["name"] == "Whole Milk"
            assert updated["similar_products"] == []
            assert updated["barcode"] == "096619123456"
    finally:
        app.dependency_overrides.pop(get_db, None)
        os.chdir(cwd)


def test_per_item_expiry_saved_on_commit_and_reused_on_rename(monkeypatch, tmp_path):
    from datetime import date, timedelta

    cwd = os.getcwd()
    os.chdir(SERVICE)
    monkeypatch.setattr(settings, "data_dir", str(tmp_path), raising=False)
    monkeypatch.setattr(settings, "auth_required", False, raising=False)

    from sqlalchemy import create_engine
    from sqlalchemy.orm import sessionmaker
    from fastapi.testclient import TestClient
    from app.database import Base, get_db
    from app.main import app
    from app.models.db_models import PendingItem
    from app.services import grocy as grocy_mod

    db_path = tmp_path / "per_item_expiry.db"
    engine = create_engine(f"sqlite:///{db_path}", connect_args={"check_same_thread": False})
    Base.metadata.create_all(bind=engine)
    SessionLocal = sessionmaker(autocommit=False, autoflush=False, bind=engine)

    today = date.today()
    manual_iso = (today + timedelta(days=21)).isoformat()
    default_iso = (today + timedelta(days=10)).isoformat()

    with SessionLocal() as db:
        # Row 1: user manually adjusted expiry to +21 days (best_by_source=None)
        r_manual = PendingItem(
            barcode="011111111111",
            name="Whole Milk",
            quantity=1.0,
            unit="gallon",
            category="Dairy",
            storage_type="refrigerated",
            best_by_date=manual_iso,
            best_by_source=None,
            lookup_failed=0,
            enriching=0,
        )
        # Row 2: untouched app default (best_by_source="default")
        r_default = PendingItem(
            barcode="022222222222",
            name="Eggs",
            quantity=1.0,
            unit="dozen",
            category="Dairy",
            storage_type="refrigerated",
            best_by_date=default_iso,
            best_by_source="default",
            lookup_failed=0,
            enriching=0,
        )
        # Row 3: branded scan not manually dated yet -> rename to "Whole Milk" should adopt 21d
        r_rename = PendingItem(
            barcode="033333333333",
            name="Kirkland Organic Whole Milk",
            quantity=1.0,
            unit="gallon",
            category="Dairy",
            storage_type="refrigerated",
            best_by_date=default_iso,
            best_by_source="default",
            lookup_failed=0,
            enriching=0,
        )
        db.add_all([r_manual, r_default, r_rename])
        db.commit()
        id_manual, id_default, id_rename = r_manual.id, r_default.id, r_rename.id

    def _override_db():
        db = SessionLocal()
        try:
            yield db
        finally:
            db.close()

    saved_defaults: list[tuple[int, int]] = []

    async def fake_import_item(self, item):
        pid = 1 if item.name == "Whole Milk" else 2
        return {"product_id": pid, "name": item.name}

    async def fake_set_default_days(self, product_id: int, days: int):
        saved_defaults.append((int(product_id), int(days)))

    app.dependency_overrides[get_db] = _override_db
    try:
        client = TestClient(app)
        with patch.object(type(settings), "is_configured", lambda self: True), \
             patch.object(grocy_mod.GrocyClient, "import_item", fake_import_item), \
             patch.object(grocy_mod.GrocyClient, "set_product_default_best_before_days", fake_set_default_days):
            rc = client.post("/pending/commit", json={"ids": [id_manual, id_default]})
            assert rc.status_code == 200
            assert rc.json()["imported"] == 2
            # Only the manually dated item updates default_best_before_days (to 21).
            assert saved_defaults == [(1, 21)]

        # Now Grocy's Whole Milk has default_best_before_days=21: renaming a
        # freshly scanned branded milk to "Whole Milk" adopts +21d immediately.
        catalog_with_21 = [{"id": 1, "name": "Whole Milk", "default_best_before_days": 21}]
        with patch.object(type(settings), "is_configured", lambda self: True), \
             patch.object(grocy_mod.GrocyClient, "get_products", AsyncMock(return_value=catalog_with_21)):
            rp = client.patch(f"/pending/{id_rename}", json={"name": "Whole Milk"})
            assert rp.status_code == 200
            assert rp.json()["best_by_date"] == manual_iso
            assert rp.json()["best_by_source"] == "default"

            # If the user manually sets a different date, renaming again won't clobber it.
            custom_iso = (today + timedelta(days=5)).isoformat()
            rp2 = client.patch(f"/pending/{id_rename}", json={"best_by_date": custom_iso})
            assert rp2.status_code == 200
            assert rp2.json()["best_by_date"] == custom_iso
            rp3 = client.patch(f"/pending/{id_rename}", json={"name": "Whole Milk"})
            assert rp3.status_code == 200
            assert rp3.json()["best_by_date"] == custom_iso
    finally:
        app.dependency_overrides.pop(get_db, None)
        os.chdir(cwd)
