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
    """PR.timerAudio unlocks on gesture, routes via iPad-safe HTML <audio> blob
    WAV + audioSession playback mode (with Web Audio fallback including WebKit
    'interrupted' state), deduplicates across surfaces, stops on dismiss, and
    stays silent in Quiet mode."""
    import json
    import subprocess

    static_js = SERVICE / "app" / "static" / "js"
    for rel in (
        "timers-page.js",
        "timer-chips.js",
        "timer-bar.js",
        "pages/current-recipe.js",
        "screen/screen.js",
    ):
        src = (static_js / rel).read_text(encoding="utf-8")
        assert "timerAudio" in src, f"{rel} does not wire PR.timerAudio"

    timers_tpl = (SERVICE / "app" / "templates" / "timers.html").read_text(encoding="utf-8")
    assert 'id="timerTestSound"' in timers_tpl
    screen_tpl = (SERVICE / "app" / "templates" / "screen.html").read_text(encoding="utf-8")
    assert "static/js/lib/dom.js?v=" in screen_tpl
    assert "data-quiet-mode=" in screen_tpl

    script = r"""
let quietAttr = 'false';
let oscStarts = 0;
let bufferStarts = 0;
let resumeCalls = 0;
let ctxCreations = 0;
let htmlPlays = 0;
let htmlMutedPlays = 0;
let htmlAudiblePlays = 0;
let blobUrls = [];

class FakeAudioContext {
  constructor() {
    ctxCreations++;
    this.state = 'interrupted';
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

class FakeAudio {
  constructor(url) {
    this.src = url;
    this.muted = false;
    this.volume = 1;
    this.currentTime = 0;
  }
  setAttribute() {}
  pause() {}
  play() {
    htmlPlays++;
    if (this.muted) htmlMutedPlays++;
    else htmlAudiblePlays++;
    return Promise.resolve();
  }
}

global.URL = {
  createObjectURL(blob) {
    blobUrls.push(blob.type);
    return 'blob:fake-chime-wav';
  },
};
Object.defineProperty(global, 'navigator', {
  value: { audioSession: { type: 'auto' } },
  configurable: true,
});
global.window = { AudioContext: FakeAudioContext, Audio: FakeAudio };
global.document = {
  documentElement: {
    getAttribute(k) { return k === 'data-quiet-mode' ? quietAttr : null; },
  },
  addEventListener() {},
  removeEventListener() {},
};

const PR = require(process.argv[1]);
const unlockedBefore = PR.timerAudio.isUnlocked();
let stateChanges = 0;
PR.timerAudio.onStateChange(() => { stateChanges++; });
PR.timerAudio.unlock();
const afterUnlock = {
  sessionType: navigator.audioSession.type,
  blobUrls: blobUrls.slice(),
  htmlMutedPlays,
  htmlAudiblePlays,
  resumeCalls,
  bufferStarts,
  unlockedBefore,
  unlockedAfter: PR.timerAudio.isUnlocked(),
};

// First expiry plays audible HTML <audio> WAV chime on iPad media channel.
PR.timerAudio.syncExpired(['t1'], 'page');
const afterExpire = { htmlAudiblePlays };

// Another surface reporting empty does not silence 'page'.
PR.timerAudio.syncExpired([], 'bar');
PR.timerAudio.dismiss('t1');

// Stale poll for dismissed 't1' must not re-ring.
const beforeStale = htmlAudiblePlays;
PR.timerAudio.syncExpired(['t1'], 'chips');
const afterStale = htmlAudiblePlays;

// Quiet mode suppresses automatic expiry chimes, but explicit chime() (Test sound) still plays.
quietAttr = 'true';
const beforeQuiet = htmlAudiblePlays;
PR.timerAudio.syncExpired(['t2'], 'screen');
const afterQuietExpire = htmlAudiblePlays;
PR.timerAudio.chime();
const afterManualTest = htmlAudiblePlays;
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
    assert out["afterUnlock"] == {
        "sessionType": "playback",
        "blobUrls": ["audio/wav"],
        "htmlMutedPlays": 1,
        "htmlAudiblePlays": 0,
        "resumeCalls": 1,
        "bufferStarts": 1,
        "unlockedBefore": False,
        "unlockedAfter": True,
    }
    assert "MAX_RING_MS" not in (static_js / "lib" / "dom.js").read_text(encoding="utf-8")
    assert 'id="timerAudioWarn"' in timers_tpl
    assert out["afterExpire"] == {"htmlAudiblePlays": 1}
    assert out["afterStale"] == out["beforeStale"]
    assert out["afterQuietExpire"] == out["beforeQuiet"]
    assert out["afterManualTest"] == out["beforeQuiet"] + 1


def test_timer_audio_probe_and_nav_badge():
    """probe() detects genuine unmuted autoplay support without false positives,
    and updateTimersNavBadge toggles running vs flashing-expired badge state."""
    import json
    import subprocess

    dom_js = str(SERVICE / "app" / "static" / "js" / "lib" / "dom.js")
    script = r"""
const mode = process.argv[2]; // 'allowed' | 'blocked'
const badgeClasses = new Set(['badge', 'rounded-pill', 'd-none', 'pr-timers-nav-badge']);
const fakeBadge = {
  textContent: '0',
  title: '',
  classList: {
    add(...cs) { cs.forEach(c => badgeClasses.add(c)); },
    remove(...cs) { cs.forEach(c => badgeClasses.delete(c)); },
    contains(c) { return badgeClasses.has(c); },
  },
};

class FakeAudioContext {
  constructor() { this.state = 'suspended'; this.currentTime = 0; this.destination = {}; }
  resume() { this.state = 'running'; return Promise.resolve(); }
  createBuffer() { return {}; }
  createBufferSource() { return { connect() {}, start() {} }; }
}
class FakeAudio {
  constructor(url) { this.src = url; this.muted = false; this.volume = 1; }
  setAttribute() {}
  pause() {}
  play() {
    if (!this.muted && mode === 'blocked') {
      return Promise.reject(new Error('NotAllowedError'));
    }
    return Promise.resolve();
  }
}

global.URL = { createObjectURL() { return 'blob:fake-wav'; } };
global.window = { AudioContext: FakeAudioContext, Audio: FakeAudio };
global.document = {
  documentElement: { getAttribute() { return 'false'; } },
  addEventListener() {},
  removeEventListener() {},
  querySelectorAll(sel) { return sel === '[data-timers-nav-badge]' ? [fakeBadge] : []; },
};

const PR = require(process.argv[1]);
(async () => {
  const beforeProbe = { blocked: PR.timerAudio.isBlocked(), unlocked: PR.timerAudio.isUnlocked() };
  PR.timerAudio.probe();
  await new Promise(r => setImmediate(r));
  const afterProbe = { blocked: PR.timerAudio.isBlocked(), unlocked: PR.timerAudio.isUnlocked() };

  // Calling unlock clears blocked state.
  PR.timerAudio.unlock();
  await new Promise(r => setImmediate(r));
  const afterUnlock = { blocked: PR.timerAudio.isBlocked(), unlocked: PR.timerAudio.isUnlocked() };

  // Nav badge transitions: running -> expired -> empty
  PR.updateTimersNavBadge(2, 0);
  const badgeRunning = { text: fakeBadge.textContent, classes: Array.from(badgeClasses).sort() };
  PR.updateTimersNavBadge(2, 1);
  const badgeExpired = { text: fakeBadge.textContent, classes: Array.from(badgeClasses).sort() };
  PR.updateTimersNavBadge(0, 0);
  const badgeEmpty = { text: fakeBadge.textContent, classes: Array.from(badgeClasses).sort() };

  console.log(JSON.stringify({
    beforeProbe, afterProbe, afterUnlock, badgeRunning, badgeExpired, badgeEmpty,
  }));
})();
"""
    allowed = json.loads(subprocess.run(
        ["node", "-e", script, dom_js, "allowed"],
        check=True, capture_output=True, text=True, timeout=10,
    ).stdout)
    assert allowed["beforeProbe"] == {"blocked": False, "unlocked": False}
    assert allowed["afterProbe"] == {"blocked": False, "unlocked": True}

    blocked = json.loads(subprocess.run(
        ["node", "-e", script, dom_js, "blocked"],
        check=True, capture_output=True, text=True, timeout=10,
    ).stdout)
    assert blocked["beforeProbe"] == {"blocked": False, "unlocked": False}
    assert blocked["afterProbe"] == {"blocked": True, "unlocked": False}
    assert blocked["afterUnlock"] == {"blocked": False, "unlocked": True}

    assert blocked["badgeRunning"]["text"] == "2"
    assert "d-none" not in blocked["badgeRunning"]["classes"]
    assert "text-bg-primary" in blocked["badgeRunning"]["classes"]
    assert "pr-timers-nav-badge-expired" not in blocked["badgeRunning"]["classes"]

    assert blocked["badgeExpired"]["text"] == "2"
    assert "text-bg-danger" in blocked["badgeExpired"]["classes"]
    assert "pr-timers-nav-badge-expired" in blocked["badgeExpired"]["classes"]

    assert blocked["badgeEmpty"]["text"] == "0"
    assert "d-none" in blocked["badgeEmpty"]["classes"]
