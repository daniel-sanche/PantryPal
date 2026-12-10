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


def test_simplify_product_name():
    from app.services.product_match import simplify_product_name

    assert simplify_product_name("Kirkland Signature Organic Whole Milk", "Kirkland Signature") == "Organic Whole Milk"
    assert simplify_product_name("Hellmann's Real Mayonnaise", "Hellmann's") == "Real Mayonnaise"
    assert simplify_product_name("Heinz - Tomato Ketchup", "Heinz") == "Tomato Ketchup"
    # Guard: never strip when only generic modifiers remain.
    assert simplify_product_name("Philadelphia Original", "Philadelphia") == "Philadelphia Original"
    assert simplify_product_name("Dr Pepper Zero", "Dr Pepper") == "Dr Pepper Zero"
    assert simplify_product_name("Whole Milk", "") == "Whole Milk"


def test_shopping_scan_manual_and_suggest_matching(monkeypatch, tmp_path):
    """Shopping mode on /ui/scan uses Grocy barcode lookup, brand stripping,
    existing-product matching chips, and synonym autocomplete."""
    import os
    from unittest.mock import AsyncMock, patch
    from fastapi.testclient import TestClient
    from sqlalchemy import create_engine
    from sqlalchemy.orm import sessionmaker
    from sqlalchemy.pool import StaticPool

    from app.config import settings
    from app.database import Base, get_db
    from app.integrations.shopping import QuickAddResult
    from app.main import app
    from app.models.food import FoodItem
    from app.routers import pending as pending_router
    from app.services import grocy as grocy_mod

    cwd = os.getcwd()
    os.chdir(SERVICE)

    engine = create_engine(
        "sqlite://",
        connect_args={"check_same_thread": False},
        poolclass=StaticPool,
    )
    Base.metadata.create_all(bind=engine)
    SessionLocal = sessionmaker(bind=engine)

    def _override_db():
        db = SessionLocal()
        try:
            yield db
        finally:
            db.close()

    monkeypatch.setattr(settings, "data_dir", str(tmp_path), raising=False)
    monkeypatch.setattr(settings, "auth_password", "", raising=False)
    monkeypatch.setattr(settings, "auth_required", False, raising=False)
    monkeypatch.setattr(settings, "grocy_base_url", "http://g", raising=False)
    monkeypatch.setattr(settings, "grocy_api_key", "k", raising=False)
    monkeypatch.setattr(settings, "shopping_backend", "grocy", raising=False)

    catalog = [
        {"id": 1, "name": "Whole Milk"},
        {"id": 2, "name": "Mayonnaise"},
        {"id": 3, "name": "Cream Cheese"},
        {"id": 4, "name": "Ketchup"},
    ]

    added_calls: list[tuple[str, float]] = []

    async def fake_quick_add(item: str, quantity: float = 1.0):
        added_calls.append((item, quantity))
        return QuickAddResult("Groceries", item_id=str(100 + len(added_calls)), list_id="1")

    app.dependency_overrides[get_db] = _override_db
    try:
        client = TestClient(app)
        with patch.object(type(settings), "is_configured", lambda self: True), \
             patch.object(pending_router.scanner_mode, "get_mode", return_value="shopping"), \
             patch.object(grocy_mod.GrocyClient, "get_products", AsyncMock(return_value=catalog)), \
             patch.object(grocy_mod.GrocyClient, "get_stock", AsyncMock(return_value=[])), \
             patch.object(grocy_mod.GrocyClient, "_cached_list", AsyncMock(return_value=[])), \
             patch.object(pending_router.shopping_source, "quick_add", fake_quick_add):

            # 1. Known Grocy barcode wins immediately without hitting Open Food Facts.
            known_item = (FoodItem(name="Whole Milk"), {"product_id": 1, "amount": 1.0})
            with patch.object(pending_router, "grocy_barcode_item", AsyncMock(return_value=known_item)), \
                 patch.object(pending_router, "lookup_barcode", AsyncMock(side_effect=AssertionError("should not call OFF"))):
                r_known = client.post("/pending/scan", json={"barcode": "0096619123456", "mode": "shopping"})
            assert r_known.status_code == 200
            body = r_known.json()
            assert body["status"] == "shopping_added"
            assert body["name"] == "Whole Milk"
            assert body["item_id"] == "101"
            assert "similar_products" not in body

            # 2. Unlinked branded OFF barcode strips brand & returns existing-product match.
            off_milk = FoodItem(
                name="Kirkland Signature Organic Whole Milk",
                brand="Kirkland Signature",
                lookup_hints="Whole milk",
            )
            with patch.object(pending_router, "grocy_barcode_item", AsyncMock(return_value=None)), \
                 patch.object(pending_router, "lookup_barcode", AsyncMock(return_value=off_milk)):
                r_brand = client.post("/pending/scan", json={"barcode": "0096619999999", "mode": "shopping"})
            assert r_brand.status_code == 200
            b2 = r_brand.json()
            assert b2["status"] == "shopping_added"
            assert b2["name"] == "Organic Whole Milk"
            assert b2["raw_name"] == "Kirkland Signature Organic Whole Milk"
            assert b2["item_id"] == "102"
            assert [s["name"] for s in b2["similar_products"]] == ["Whole Milk"]

            # 3. Brand-only OFF title stays intact (guard) and suggests Cream Cheese via hints.
            off_philly = FoodItem(
                name="Philadelphia Original",
                brand="Philadelphia",
                lookup_hints="Cream cheese",
            )
            with patch.object(pending_router, "grocy_barcode_item", AsyncMock(return_value=None)), \
                 patch.object(pending_router, "lookup_barcode", AsyncMock(return_value=off_philly)):
                r_philly = client.post("/pending/scan", json={"barcode": "0021000612239", "mode": "shopping"})
            assert r_philly.status_code == 200
            b3 = r_philly.json()
            assert b3["name"] == "Philadelphia Original"
            assert "raw_name" not in b3
            assert [s["name"] for s in b3["similar_products"]] == ["Cream Cheese"]

            # 4. Manual shopping submit returns item_id + existing-product match chips.
            r_man = client.post("/pending/manual", json={"name": "Heinz Tomato Ketchup", "mode": "shopping"})
            assert r_man.status_code == 200
            b4 = r_man.json()
            assert b4["status"] == "shopping_added"
            assert b4["name"] == "Heinz Tomato Ketchup"
            assert b4["item_id"] == "104"
            assert [s["name"] for s in b4["similar_products"]] == ["Ketchup"]

            # 5. Shopping autocomplete surfaces synonym & brand-stripped hits.
            r_s1 = client.get("/pending/products/suggest", params={"q": "mayo", "mode": "shopping"})
            assert r_s1.status_code == 200
            assert "Mayonnaise" in [it["name"] for it in r_s1.json()["items"]]

            r_s2 = client.get("/pending/products/suggest", params={"q": "kirkland whole milk", "mode": "shopping"})
            assert r_s2.status_code == 200
            assert "Whole Milk" in [it["name"] for it in r_s2.json()["items"]]

            r_s3 = client.get("/pending/products/suggest", params={"q": "heinz ketchup", "mode": "shopping"})
            assert r_s3.status_code == 200
            assert "Ketchup" in [it["name"] for it in r_s3.json()["items"]]
    finally:
        app.dependency_overrides.pop(get_db, None)
        os.chdir(cwd)
