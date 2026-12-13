"""Quiet mode toggle: silence the timer chime, visual-only (FoodAssistant-soj1)."""
from __future__ import annotations

import os
import sys
from pathlib import Path
from unittest.mock import patch

import pytest

SERVICE = Path(__file__).resolve().parents[1] / "service"
sys.path.insert(0, str(SERVICE))

from app.config import settings, _SAVEABLE, SATELLITE_PULL_FIELDS  # noqa: E402


def test_quiet_mode_is_device_local():
    assert settings.quiet_mode is False           # off by default
    assert "quiet_mode" in _SAVEABLE              # persisted
    assert "quiet_mode" not in SATELLITE_PULL_FIELDS  # each device decides


@pytest.fixture
def client(monkeypatch, tmp_path):
    cwd = os.getcwd()
    os.chdir(SERVICE)
    monkeypatch.setattr(settings, "data_dir", str(tmp_path), raising=False)
    monkeypatch.setattr(settings, "auth_required", False, raising=False)
    monkeypatch.setattr(settings, "quiet_mode", False, raising=False)
    from fastapi.testclient import TestClient
    from app.main import app
    try:
        yield TestClient(app)
    finally:
        os.chdir(cwd)


def test_quiet_flag_on_base_pages_and_toggle_on_settings(client, monkeypatch):
    with patch.object(type(settings), "is_configured", lambda self: True):
        # The Settings page carries the toggle control.
        assert 'id="quiet_mode"' in client.get("/setup").text
        # A base-extending page (where timer-chips.js runs) carries the flag on
        # the <html> element so the chime can read it.
        page = client.get("/ui/weather").text
        assert 'data-quiet-mode="false"' in page
        # Saving the toggle persists it and the next render reflects it.
        r = client.post("/setup/save", json={"quiet_mode": True})
        assert r.status_code == 200
        assert settings.quiet_mode is True
        assert 'data-quiet-mode="true"' in client.get("/ui/weather").text


def test_timer_audio_wired_across_all_surfaces_and_respects_quiet_mode():
    """PR.timerAudio unlocks on gesture, chimes on expiry, deduplicates across
    surfaces, stops on dismiss, and stays silent in Quiet mode."""
    import json
    import subprocess

    static_js = SERVICE / "app" / "static" / "js"
    for rel in ("timers-page.js", "timer-chips.js", "timer-bar.js", "pages/current-recipe.js"):
        src = (static_js / rel).read_text(encoding="utf-8")
        assert "timerAudio" in src, f"{rel} does not wire PR.timerAudio"

    timers_tpl = (SERVICE / "app" / "templates" / "timers.html").read_text(encoding="utf-8")
    assert 'id="timerTestSound"' in timers_tpl

    script = r"""
const path = require('path');
let quietAttr = 'false';
let oscStarts = 0;
let bufferStarts = 0;
let resumeCalls = 0;
let ctxCreations = 0;

class FakeAudioContext {
  constructor() {
    ctxCreations++;
    this.state = 'suspended';
    this.currentTime = 1.0;
    this.destination = {};
  }
  resume() {
    resumeCalls++;
    this.state = 'running';
    return Promise.resolve();
  }
  createBuffer() { return {}; }
  createBufferSource() {
    return {
      connect() {},
      start() { bufferStarts++; },
    };
  }
  createOscillator() {
    return {
      type: 'sine',
      frequency: { value: 0, setValueAtTime() {} },
      connect() {},
      start() { oscStarts++; },
      stop() {},
    };
  }
  createGain() {
    return {
      gain: { setValueAtTime() {}, exponentialRampToValueAtTime() {} },
      connect() {},
    };
  }
}

global.window = { AudioContext: FakeAudioContext };
global.document = {
  documentElement: {
    getAttribute(k) { return k === 'data-quiet-mode' ? quietAttr : null; },
  },
  addEventListener() {},
  removeEventListener() {},
};

const PR = require(process.argv[1]);
PR.timerAudio.unlock();
const afterUnlock = { ctxCreations, resumeCalls, bufferStarts };

// First expiry rings immediately (3 notes) and reuses the single unlocked context.
PR.timerAudio.syncExpired(['t1'], 'page');
const afterExpire = { ctxCreations, oscStarts };

// Another surface reporting empty does not silence 'page'.
PR.timerAudio.syncExpired([], 'bar');
PR.timerAudio.dismiss('t1');

// Stale poll for dismissed 't1' must not re-ring.
const beforeStale = oscStarts;
PR.timerAudio.syncExpired(['t1'], 'chips');
const afterStale = oscStarts;

// Quiet mode suppresses automatic expiry chimes, but explicit chime() (Test sound) still works.
quietAttr = 'true';
const beforeQuiet = oscStarts;
PR.timerAudio.syncExpired(['t2'], 'page');
const afterQuietExpire = oscStarts;
PR.timerAudio.chime();
const afterManualTest = oscStarts;
PR.timerAudio.stop();

console.log(JSON.stringify({
  afterUnlock, afterExpire, beforeStale, afterStale,
  beforeQuiet, afterQuietExpire, afterManualTest,
}));
"""
    dom_js = str(static_js / "lib" / "dom.js")
    res = subprocess.run(
        ["node", "-e", script, dom_js],
        check=True, capture_output=True, text=True, timeout=10,
    )
    out = json.loads(res.stdout)
    assert out["afterUnlock"] == {"ctxCreations": 1, "resumeCalls": 1, "bufferStarts": 1}
    assert out["afterExpire"] == {"ctxCreations": 1, "oscStarts": 3}
    assert out["afterStale"] == out["beforeStale"]
    assert out["afterQuietExpire"] == out["beforeQuiet"]
    assert out["afterManualTest"] == out["beforeQuiet"] + 3
