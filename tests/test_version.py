"""Guard the app version format.

APP_VERSION is the single source of truth for the app version (UI, update
checker, FastAPI, satellite heartbeat). It must stay valid major.minor.patch
semver so the bump tooling and the update checker can parse it.
"""
from __future__ import annotations

import re
import sys
from pathlib import Path

SERVICE = Path(__file__).resolve().parents[1] / "service"
sys.path.insert(0, str(SERVICE))

from app.config import APP_VERSION  # noqa: E402

_SEMVER = re.compile(r"^\d+\.\d+\.\d+$")


def test_app_version_is_semver():
    assert _SEMVER.match(APP_VERSION), f"APP_VERSION {APP_VERSION!r} is not X.Y.Z"


def test_app_version_is_pre_1_0():
    # The project reserves 1.0.0 for the first public release; everything to
    # date is pre-launch 0.x. Drop this assertion when 1.0.0 actually ships.
    major = int(APP_VERSION.split(".")[0])
    assert major == 0, f"APP_VERSION {APP_VERSION!r}: 1.0.0 is reserved for launch"


def test_git_commit_resolution_and_asset_version(monkeypatch):
    from app import config

    # Env var (baked into Docker image via --build-arg GIT_COMMIT=...) wins.
    monkeypatch.setenv("GIT_COMMIT", "abcdef1234567890abcdef1234567890abcdef12")
    assert config._resolve_git_commit() == "abcdef1234567890abcdef1234567890abcdef12"

    # Without env var, falls back to reading .git/HEAD from the repo checkout.
    monkeypatch.delenv("GIT_COMMIT", raising=False)
    monkeypatch.delenv("APP_GIT_COMMIT", raising=False)
    resolved = config._resolve_git_commit()
    assert re.match(r"^[0-9a-f]{7,40}$", resolved), f"unexpected git commit: {resolved!r}"
    assert config.GIT_COMMIT_SHORT == resolved[:7]
    assert config.ASSET_VERSION == f"{APP_VERSION}-{config.GIT_COMMIT_SHORT}"


def test_dockerfile_accepts_git_commit_build_arg():
    dockerfile = (SERVICE / "Dockerfile").read_text(encoding="utf-8")
    assert "ARG GIT_COMMIT=" in dockerfile
    assert "ENV GIT_COMMIT=${GIT_COMMIT}" in dockerfile


def test_about_page_and_version_endpoint_show_commit(monkeypatch, tmp_path):
    import os
    from fastapi.testclient import TestClient
    from app import config, main

    monkeypatch.setattr(config.settings, "data_dir", str(tmp_path), raising=False)
    monkeypatch.setattr(config.settings, "auth_password", "", raising=False)
    monkeypatch.setattr(config.settings, "auth_required", False, raising=False)
    monkeypatch.setattr(config.settings, "grocy_base_url", "http://g", raising=False)
    monkeypatch.setattr(config.settings, "grocy_api_key", "k", raising=False)

    cwd = os.getcwd()
    os.chdir(SERVICE)
    try:
        client = TestClient(main.app)

        r_about = client.get("/ui/about")
        assert r_about.status_code == 200
        assert "aboutVersionInfo" in r_about.text
        assert f"v{APP_VERSION}" in r_about.text
        assert config.GIT_COMMIT_SHORT in r_about.text
        assert f"?v={config.ASSET_VERSION}" in r_about.text

        r_ver = client.get("/admin/version")
        assert r_ver.status_code == 200
        data = r_ver.json()
        assert data["version"] == APP_VERSION
        assert data["commit"] == config.GIT_COMMIT_SHORT
        assert data["commit_full"] == config.GIT_COMMIT
    finally:
        os.chdir(cwd)
