"""Tests for configurable iframe embedding (allowed_frame_ancestors + HA auto-allow)."""
from __future__ import annotations

import os
import sys
from pathlib import Path
from unittest.mock import patch

SERVICE = Path(__file__).resolve().parents[1] / "service"
sys.path.insert(0, str(SERVICE))

from app.config import settings  # noqa: E402
from app.main import app, parse_frame_ancestors  # noqa: E402


def test_parse_frame_ancestors_normalizes_and_blocks_injection():
    assert parse_frame_ancestors("", "") == []
    assert parse_frame_ancestors("http://homeassistant.local:8123/lovelace, https://ha.example.com/") == [
        "http://homeassistant.local:8123",
        "https://ha.example.com",
    ]
    assert parse_frame_ancestors("", "http://192.168.0.10:8123/api") == [
        "http://192.168.0.10:8123",
    ]
    assert parse_frame_ancestors("*") == ["*"]
    assert parse_frame_ancestors("  *  ") == ["*"]
    assert parse_frame_ancestors("https://*.home.example") == ["https://*.home.example"]

    # Reject invalid schemes and CSP directive injection attempts; newline-separated
    # junk is dropped while clean origins remain safe (no CR/LF or injected headers)
    assert parse_frame_ancestors("javascript:alert(1) data:text/html http://ok.local:8123;script-src *") == []
    assert parse_frame_ancestors("http://ok.local:8123\r\nX-Evil: 1") == ["http://ok.local:8123"]


def test_security_headers_respect_allowed_frame_ancestors(monkeypatch, tmp_path):
    cwd = os.getcwd()
    os.chdir(SERVICE)
    monkeypatch.setattr(settings, "data_dir", str(tmp_path), raising=False)
    monkeypatch.setattr(settings, "auth_required", False, raising=False)
    from fastapi.testclient import TestClient

    try:
        client = TestClient(app)
        with patch.object(type(settings), "is_configured", lambda self: True):
            # 1. Default: strict same-origin
            monkeypatch.setattr(settings, "allowed_frame_ancestors", "", raising=False)
            monkeypatch.setattr(settings, "streamdeck_ha_base_url", "", raising=False)
            r0 = client.get("/ui/cook")
            assert r0.status_code == 200
            assert r0.headers.get("x-frame-options") == "SAMEORIGIN"
            assert "frame-ancestors 'self'" in r0.headers.get("content-security-policy", "")

            # 2. Explicit origins: omits X-Frame-Options and allows listed origins
            monkeypatch.setattr(
                settings,
                "allowed_frame_ancestors",
                "http://homeassistant.local:8123, https://ha.example.com",
                raising=False,
            )
            r1 = client.get("/ui/cook")
            assert r1.status_code == 200
            assert "x-frame-options" not in r1.headers
            csp1 = r1.headers.get("content-security-policy", "")
            assert "frame-ancestors 'self' http://homeassistant.local:8123 https://ha.example.com" in csp1

            # 3. Auto-allows configured Home Assistant URL
            monkeypatch.setattr(settings, "allowed_frame_ancestors", "", raising=False)
            monkeypatch.setattr(settings, "streamdeck_ha_base_url", "http://192.168.0.10:8123", raising=False)
            r2 = client.get("/ui/cook")
            assert "x-frame-options" not in r2.headers
            assert "frame-ancestors 'self' http://192.168.0.10:8123" in r2.headers.get("content-security-policy", "")

            # 4. Wildcard *
            monkeypatch.setattr(settings, "allowed_frame_ancestors", "*", raising=False)
            r3 = client.get("/ui/cook")
            assert "x-frame-options" not in r3.headers
            assert "frame-ancestors *" in r3.headers.get("content-security-policy", "")

            # 5. Settings UI renders the field
            setup_page = client.get("/setup")
            assert setup_page.status_code == 200
            assert 'id="allowed_frame_ancestors"' in setup_page.text
    finally:
        os.chdir(cwd)
