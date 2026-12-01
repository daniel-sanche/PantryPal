"""Tests for the rewritten On the Line (Cook Guide) API and page."""
from __future__ import annotations

import os
from pathlib import Path
from unittest.mock import AsyncMock, patch

import pytest
from fastapi.testclient import TestClient
from page_scripts import with_page_scripts  # noqa: E402

_SERVICE_DIR = Path(__file__).parent.parent / "service"


@pytest.fixture(scope="module")
def client(tmp_path_factory):
    cwd = os.getcwd()
    os.chdir(_SERVICE_DIR)
    try:
        from app.config import settings
        settings.data_dir = str(tmp_path_factory.mktemp("data"))
        from app.main import app
        settings.grocy_base_url = "http://grocy.test"
        settings.grocy_api_key = "test-grocy-key"
        settings.auth_required = False
        settings.auth_password = ""
        with TestClient(app) as c:
            yield c
    finally:
        os.chdir(cwd)


@pytest.fixture(autouse=True)
def _clean_state():
    from app.services import current_recipe, timers
    current_recipe.clear_active()
    timers.clear_all()
    yield
    current_recipe.clear_active()
    timers.clear_all()


_SAMPLE_STOCK = [
    {"product_id": 10, "name": "Ground Beef", "amount": 2.0, "product_amount": 2.0},
    {"product_id": 11, "name": "Marinara Sauce", "amount": 1.0, "product_amount": 1.0},
    {"product_id": 12, "name": "Olive Oil", "amount": 1.0, "product_amount": 1.0},
    {"product_id": 13, "name": "Parmesan", "amount": 0.0, "product_amount": 0.0},
]

_SAMPLE_RECIPE = {
    "title": "Weeknight Bolognese",
    "source": "mealie",
    "id": "weeknight-bolognese",
    "servings": 4,
    "ingredients": [
        {"name": "Ground Beef", "quantity": 1, "unit": "lb", "consumes": True, "section": "Sauce"},
        {"name": "Marinara Sauce", "quantity": 1, "unit": "jar", "consumes": True, "section": "Sauce"},
        {"name": "Olive Oil", "quantity": 2, "unit": "tbsp", "consumes": False, "section": "Sauce"},
        {"name": "Parmesan", "quantity": 0.5, "unit": "cup", "consumes": False, "section": "Topping"},
    ],
    "steps": [
        "Heat olive oil in a Dutch oven.",
        "Brown ground beef for 8 minutes.",
        "Simmer sauce for 20 minutes.",
    ],
}


def test_finish_preview_splits_marked_and_optional_stock(client):
    from app.services import current_recipe
    current_recipe.set_active(_SAMPLE_RECIPE)

    with patch("app.services.grocy.GrocyClient.get_full_stock",
               new=AsyncMock(return_value=_SAMPLE_STOCK)):
        r = client.get("/current-recipe/0/finish-preview")

    assert r.status_code == 200, r.text
    data = r.json()
    assert data["grocy_available"] is True
    assert data["title"] == "Weeknight Bolognese"
    by_id = {i["product_id"]: i for i in data["items"]}
    # Zero-stock Parmesan excluded
    assert 13 not in by_id
    # [consumes] items are default_checked=True and ordered first
    assert by_id[10]["consumes"] is True and by_id[10]["default_checked"] is True
    assert by_id[11]["consumes"] is True and by_id[11]["default_checked"] is True
    # Non-[consumes] in-stock match is default_checked=False
    assert by_id[12]["consumes"] is False and by_id[12]["default_checked"] is False
    assert [i["product_id"] for i in data["items"][:2]] == [10, 11]


def test_finish_preview_404_when_slot_empty(client):
    r = client.get("/current-recipe/0/finish-preview")
    assert r.status_code == 404


def test_cooked_skip_inventory_touches_nothing(client):
    from app.services import current_recipe
    current_recipe.set_active(_SAMPLE_RECIPE)
    consume_mock = AsyncMock()

    with patch("app.services.grocy.GrocyClient.get_full_stock",
               new=AsyncMock(return_value=_SAMPLE_STOCK)), \
         patch("app.services.grocy.GrocyClient.consume_stock", new=consume_mock):
        r = client.post("/current-recipe/0/cooked", json={
            "skip_inventory": True,
            "product_ids": [],
            "skip_leftover_prompt": True,
        })

    assert r.status_code == 200, r.text
    data = r.json()
    assert data["ok"] is True
    assert data["consumed"] == []
    assert data["action_item"] is None
    assert consume_mock.await_count == 0
    assert current_recipe.get_active() is None


def test_cooked_selective_product_ids_only_consumes_checked(client):
    from app.services import current_recipe
    current_recipe.set_active(_SAMPLE_RECIPE)
    consume_mock = AsyncMock()

    with patch("app.services.grocy.GrocyClient.get_full_stock",
               new=AsyncMock(return_value=_SAMPLE_STOCK)), \
         patch("app.services.grocy.GrocyClient.consume_stock", new=consume_mock):
        # User unchecked Marinara (11) and checked Ground Beef (10) + Olive Oil (12)
        r = client.post("/current-recipe/0/cooked", json={
            "skip_inventory": False,
            "product_ids": [10, 12],
            "skip_leftover_prompt": True,
        })

    assert r.status_code == 200, r.text
    data = r.json()
    assert data["consumed"] == ["Ground Beef", "Olive Oil"]
    called_ids = [call.args[0] for call in consume_mock.await_args_list]
    assert called_ids == [10, 12]


def test_cooked_legacy_empty_body_keeps_consumes_only_behavior(client):
    from app.services import current_recipe
    current_recipe.set_active(_SAMPLE_RECIPE)
    consume_mock = AsyncMock()

    with patch("app.services.grocy.GrocyClient.get_full_stock",
               new=AsyncMock(return_value=_SAMPLE_STOCK)), \
         patch("app.services.grocy.GrocyClient.consume_stock", new=consume_mock):
        r = client.post("/current-recipe/0/cooked")

    assert r.status_code == 200, r.text
    data = r.json()
    assert data["consumed"] == ["Ground Beef", "Marinara Sauce"]
    assert data["action_item"] is not None


def test_timer_suggestions_supports_course_slot(client):
    from app.services import current_recipe
    current_recipe.set_active(_SAMPLE_RECIPE)
    side = current_recipe.add_recipe({
        "title": "Garlic Bread",
        "steps": ["Toast in oven for 6 minutes."],
    })
    slot = side["slot"]

    r = client.get(f"/current-recipe/timer-suggestions?slot={slot}")
    assert r.status_code == 200
    sugs = r.json()["suggestions"]
    assert any(s["seconds"] == 360 for s in sugs)

    start = client.post("/current-recipe/timers/start", json={
        "step_index": 0,
        "slot": slot,
    })
    assert start.status_code == 200
    assert start.json()["timer"]["total_seconds"] == 360


def test_cook_guide_page_renders_new_controls(client):
    r = client.get("/ui/current-recipe")
    assert r.status_code == 200
    html = with_page_scripts(r.text)
    for marker in (
        'id="crTimersDrawer"',
        'id="crFinishModal"',
        'id="crAddRecipeModal"',
        'id="cr-timers-strip"',
        'id="cr-empty-search"',
        'id="cr-today-card"',
        'toggleStep(',
        'toggleIngredient(',
        'openTimersDrawer()',
        'openFinishModal()',
        'openAddRecipeModal()',
        'if (Array.isArray(data)) return data;',
    ):
        assert marker in html, f"missing {marker}"
    for removed in ('id="cr-wake-btn"', 'id="cr-font-dec"', 'id="cr-font-inc"'):
        assert removed not in html, f"unexpected clutter {removed}"
    assert "cr-step-section" in html


def test_step_sections_roundtrip_into_current_recipe(client):
    from app.database import SessionLocal
    from app.services import current_recipe, recipe_store

    with SessionLocal() as db:
        saved = recipe_store.create_from_parsed(db, {
            "name": "Grouped Casserole",
            "servings": "4",
            "ingredients": ["2 chicken breasts", "1 cup heavy cream"],
            "ingredient_sections": ["For the casserole", "For the sauce"],
            "instructions": ["Preheat oven.", "Whisk cream.", "Bake 20 minutes."],
            "instruction_sections": ["Prep", "Sauce", "Bake"],
        })
        assert saved["recipeInstructions"][0]["title"] == "Prep"
        assert saved["recipeInstructions"][1]["title"] == "Sauce"
        assert saved["recipeInstructions"][2]["title"] == "Bake"

        normalized = current_recipe.from_mealie_detail(saved, saved["slug"])
        active = current_recipe.set_active(normalized)
        assert active["step_sections"] == ["Prep", "Sauce", "Bake"]
        assert [i["section"] for i in active["ingredients"]] == [
            "For the casserole", "For the sauce",
        ]
        recipe_store.delete_recipe(db, saved["slug"])
