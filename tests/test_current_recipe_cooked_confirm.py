"""On the Line asks before Finish Cooking touches pantry stock.

Marking a recipe finished opens the transparent Finish Cooking modal showing
exactly which pantry items will be deducted (with checkboxes) plus an explicit
"Finish without changing pantry" option. Opening the modal never posts /cooked,
Cancel touches nothing, and only submitFinish() sends the POST.
"""
from __future__ import annotations

import importlib.util
import re
from pathlib import Path

from page_scripts import template_source  # noqa: E402

PAGE = (Path(__file__).resolve().parents[1] / "service" / "app" / "templates"
        / "current-recipe.html")
COOK_MODE = PAGE.parents[1] / "static" / "js" / "cook-mode.js"


def _src() -> str:
    return template_source(PAGE.name)


def _extract(name: str) -> str:
    spec = importlib.util.spec_from_file_location(
        "_recipe_output_escaping", Path(__file__).with_name("test_recipe_output_escaping.py"))
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod.extract_function(_src(), name)


def test_finish_button_only_opens_the_modal():
    src = _src()
    m = re.search(r'id="cr-finish-btn"[^>]*data-on-click="([^"]*)"', src)
    assert m, "the Finish cooking button is missing"
    assert m.group(1) == "openFinishModal()"
    fn = _extract("openFinishModal")
    assert "fetch(" not in fn and "/cooked" not in fn, fn
    assert "window.confirm" not in fn


def test_cook_mode_asks_before_it_uses_up_stock():
    """Cook mode's Mark as cooked still asks before sending /cooked."""
    js = COOK_MODE.read_text()
    assert js.count("cooked();") == 1
    yes = js.index("'Use them up'")
    assert js.index("cooked();") - yes < 200
    assert "This uses up the matching items in your pantry." in js


def test_only_submit_finish_posts_cooked():
    src = _src()
    assert "/cooked" in _extract("submitFinish")
    for name in ("openFinishModal", "loadFinishPreview", "renderRecipe", "loadCurrentRecipe"):
        assert "/cooked" not in _extract(name), name


def test_finish_modal_has_close_skip_and_confirm_controls():
    src = _src()
    m = re.search(r'<div class="modal fade" id="crFinishModal".*?<div class="modal fade" id="crAddRecipeModal"', src, re.S)
    assert m, "Finish Cooking modal is missing"
    html = m.group(0)
    assert 'class="btn-close"' in html
    assert 'id="cr-finish-skip-btn"' in html
    assert 'submitFinish(true, this)' in html
    assert 'id="cr-finish-confirm-btn"' in html
    assert 'submitFinish(false, this)' in html
    assert "Finish without changing pantry" in html
