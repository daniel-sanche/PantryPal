// PantryPal Scan Home (/ui/scan) — minimal Barcode-Buddy-inspired scanner logic.
// Loaded with `defer` after kiosk-status.js and camera-barcode-scanner.js.
(function () {
  var cfgEl = document.getElementById('scan-home-config');
  var cfg = (cfgEl && cfgEl.dataset) || {};
  var DEMO_MODE = cfg.demo === '1';
  var cameraScanner = window.PR && window.PR.cameraBarcodeScanner;
  var hasLiveCamera = !!(navigator.mediaDevices && navigator.mediaDevices.getUserMedia);

  var MODES = ['inventory', 'consume', 'shopping', 'audit'];
  var MODE_META = {
    inventory: {
      sub: 'Adding to pending',
      icon: 'bi-plus-lg',
      placeholder: 'Scan barcode or type item to add...',
      inputMode: 'text',
      linkHref: 'ui/pending',
      linkLabel: 'Review',
    },
    consume: {
      sub: 'Removing from stock',
      icon: 'bi-dash-lg',
      placeholder: 'Scan barcode or type item to remove...',
      inputMode: 'text',
      linkHref: 'ui/inventory',
      linkLabel: 'Inventory',
    },
    shopping: {
      sub: 'Adding to shopping list',
      icon: 'bi-cart',
      placeholder: 'Scan barcode or type item to shop...',
      inputMode: 'text',
      linkHref: 'ui/shopping',
      linkLabel: 'Shopping list',
    },
    audit: {
      sub: 'Counting stock (read-only)',
      icon: 'bi-check2-square',
      placeholder: 'Scan barcode or type item to count...',
      inputMode: 'text',
      linkHref: 'ui/audit',
      linkLabel: 'Audit view',
    },
  };

  var STORAGES = {
    refrigerated: 'Refrigerated',
    frozen: 'Frozen',
    room_temp: 'Room Temp',
    dry: 'Dry',
  };

  var STORAGE_LOCATIONS = (function () {
    var el = document.getElementById('scan-locations-data');
    if (el) {
      try {
        var parsed = JSON.parse(el.textContent || '[]');
        if (Array.isArray(parsed) && parsed.length) return parsed;
      } catch (e) {}
    }
    return [
      { key: 'refrigerated', label: 'Fridge', location: 'Refrigerator', storage_type: 'refrigerated' },
      { key: 'frozen', label: 'Freezer', location: 'Freezer', storage_type: 'frozen' },
      { key: 'room_temp', label: 'Room Temp / Counter', location: 'Counter / Room Temp', storage_type: 'room_temp' },
      { key: 'pantry', label: 'Pantry / Dry Storage', location: 'Pantry / Dry Storage', storage_type: 'dry' },
    ];
  })();

  var selectedScanLocation = '';
  try {
    var savedLoc = window.sessionStorage.getItem('prScanLocation') || '';
    if (savedLoc && STORAGE_LOCATIONS.some(function (c) { return c.key === savedLoc; })) {
      selectedScanLocation = savedLoc;
    }
  } catch (e) {}

  function locationByKey(key) {
    if (!key) return null;
    for (var i = 0; i < STORAGE_LOCATIONS.length; i++) {
      if (STORAGE_LOCATIONS[i].key === key) return STORAGE_LOCATIONS[i];
    }
    return null;
  }

  function locationByName(name) {
    var low = String(name || '').trim().toLowerCase();
    if (!low) return null;
    for (var i = 0; i < STORAGE_LOCATIONS.length; i++) {
      var c = STORAGE_LOCATIONS[i];
      if (String(c.location || '').toLowerCase() === low || String(c.label || '').toLowerCase() === low) {
        return c;
      }
    }
    return null;
  }

  function defaultLocationForStorageType(st) {
    var norm = String(st || '').trim().toLowerCase();
    if (norm === 'pantry') norm = 'dry';
    for (var i = 0; i < STORAGE_LOCATIONS.length; i++) {
      if (STORAGE_LOCATIONS[i].storage_type === norm) return STORAGE_LOCATIONS[i];
    }
    return STORAGE_LOCATIONS[0] || null;
  }

  function syncScanLocationUI() {
    var bar = $('scanLocationBar');
    if (bar) {
      bar.classList.toggle('d-none', currentMode !== 'inventory');
      bar.querySelectorAll('.scan-loc-pill').forEach(function (btn) {
        var on = (btn.getAttribute('data-loc') || '') === selectedScanLocation;
        btn.classList.toggle('active', on);
        btn.setAttribute('aria-checked', on ? 'true' : 'false');
      });
    }
    if (currentMode === 'inventory') {
      var modeText = $('scanHeroModeText');
      if (modeText) {
        var cat = locationByKey(selectedScanLocation);
        modeText.textContent = cat ? ('Adding to ' + cat.label) : MODE_META.inventory.sub;
      }
    }
  }

  function selectScanLocation(key) {
    var next = (key && locationByKey(key)) ? String(key) : '';
    selectedScanLocation = next;
    try { window.sessionStorage.setItem('prScanLocation', next); } catch (e) {}
    syncScanLocationUI();
  }

  var currentMode = (cfg.mode && MODES.indexOf(cfg.mode) !== -1) ? cfg.mode : 'inventory';
  var _modeWriteInFlight = 0;
  var _modeWriteSeq = 0;
  var _modeWritePromise = Promise.resolve();
  var _ignorePollUntil = 0;
  var REASON_META = {
    consumed: { label: 'Consumed', icon: 'bi-check-circle text-success', btnIcon: 'bi-check2-circle', activeExtra: '', verb: 'Consumed' },
    spoiled:  { label: 'Thrown away', icon: 'bi-trash3 text-danger', btnIcon: 'bi-trash3', activeExtra: ' is-spoiled', verb: 'Threw away' },
    deleted:  { label: 'Deleted', icon: 'bi-x-circle text-secondary', btnIcon: 'bi-x-circle', activeExtra: ' is-deleted', verb: 'Deleted' },
  };
  var pendingItems = [];
  var pendingById = new Map();
  var activeEditId = null;
  var localDirty = new Set();
  var fieldSaveSeq = new Map();
  var pendingSavePromises = new Set();
  var _dateSaveTimer = null;
  var _dateSavePending = null;
  var recentByMode = { consume: [], shopping: [], audit: [] };
  var _enrichTimer = null;
  var _suggestTimer = null;
  var _suggestSeq = 0;
  var suggestItems = [];
  var suggestIdx = -1;
  var suggestOpen = false;
  var _qeSuggestTimer = null;
  var _qeSuggestSeq = 0;
  var qeSuggestItems = [];
  var qeSuggestIdx = -1;
  var qeSuggestOpen = false;

  function $(id) { return document.getElementById(id); }

  function updateShellSpacing() {
    if (!cfgEl) return;
    var hasPending = currentMode === 'inventory' && pendingItems.length > 0;
    var hasRecent = currentMode !== 'inventory' && (recentByMode[currentMode] || []).length > 0;
    var hasEditor = activeEditId != null && currentMode === 'inventory';
    cfgEl.classList.toggle('has-activity', hasPending || hasRecent || hasEditor);
  }

  function showToast(msg, isErr) {
    var toastEl = $('scanToast');
    var msgEl = $('scanToastMsg');
    if (!toastEl || !msgEl) return;
    toastEl.className = 'toast align-items-center border-0 ' + (isErr ? 'text-bg-danger' : 'text-bg-success');
    msgEl.textContent = msg;
    if (window.bootstrap && window.bootstrap.Toast) {
      window.bootstrap.Toast.getOrCreateInstance(toastEl, { delay: 2200 }).show();
    }
  }

  function flashHero() {
    var hero = $('scanHero');
    if (!hero) return;
    hero.classList.remove('hero-flash');
    void hero.offsetWidth;
    hero.classList.add('hero-flash');
    setTimeout(function () { hero.classList.remove('hero-flash'); }, 500);
  }

  function showStatus(html, type, cameraTitle) {
    var el = $('scanStatus');
    if (el) {
      if (!html) {
        el.innerHTML = '';
      } else {
        el.innerHTML = '<div class="alert alert-' + type + ' py-2 px-3 small mb-2 d-flex align-items-center justify-content-between gap-2">'
          + '<div>' + html + '</div>'
          + '<button type="button" class="btn-close btn-sm" aria-label="Dismiss" data-on-click="clearScanStatus()"></button>'
          + '</div>';
      }
    }
    if (cameraScanner && html && type !== 'info') {
      cameraScanner.showToast(html, type, cameraTitle);
    }
  }

  function clearScanStatus() {
    var el = $('scanStatus');
    if (el) el.innerHTML = '';
  }

  function refreshPendingBadge(count) {
    var b = $('pending-nav-badge');
    if (!b) return;
    if (typeof count === 'number') {
      b.textContent = count;
      b.classList.toggle('d-none', count <= 0);
      return;
    }
    fetch('pending/count').then(function (r) { return r.json(); }).then(function (d) {
      if (d && typeof d.count === 'number') {
        b.textContent = d.count;
        b.classList.toggle('d-none', d.count <= 0);
      }
    }).catch(function () {});
  }

  function formatLocalIso(d) {
    var y = d.getFullYear();
    var m = String(d.getMonth() + 1).padStart(2, '0');
    var day = String(d.getDate()).padStart(2, '0');
    return y + '-' + m + '-' + day;
  }

  function parseIsoDate(iso) {
    var m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(iso || '').trim());
    if (!m) return null;
    var y = Number(m[1]), mo = Number(m[2]) - 1, d = Number(m[3]);
    var dt = new Date(y, mo, d);
    if (dt.getFullYear() !== y || dt.getMonth() !== mo || dt.getDate() !== d) return null;
    return { y: y, m: mo, d: d };
  }

  function addMonthsClamped(y, m, day, deltaMonths) {
    var total = y * 12 + m + deltaMonths;
    var ny = Math.floor(total / 12);
    var nm = ((total % 12) + 12) % 12;
    var maxDay = new Date(ny, nm + 1, 0).getDate();
    return new Date(ny, nm, Math.min(day, maxDay));
  }

  function stepIsoDate(baseIso, amount, unit) {
    var parsed = parseIsoDate(baseIso);
    var base;
    if (parsed) {
      base = parsed;
    } else {
      var now = new Date();
      base = { y: now.getFullYear(), m: now.getMonth(), d: now.getDate() };
    }
    var n = Number(amount) || 0;
    var dt;
    if (unit === 'month') {
      dt = addMonthsClamped(base.y, base.m, base.d, n);
    } else if (unit === 'year') {
      dt = addMonthsClamped(base.y, base.m, base.d, n * 12);
    } else {
      dt = new Date(base.y, base.m, base.d);
      dt.setDate(dt.getDate() + n * (unit === 'week' ? 7 : 1));
    }
    return formatLocalIso(dt);
  }

  function localIsoOffset(days) {
    var d = new Date();
    d.setDate(d.getDate() + days);
    return formatLocalIso(d);
  }

  function formatShortDate(iso) {
    if (!iso) return '';
    var parts = String(iso).split('-');
    if (parts.length !== 3) return iso;
    var dt = new Date(Number(parts[0]), Number(parts[1]) - 1, Number(parts[2]));
    if (isNaN(dt.getTime())) return iso;
    return dt.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
  }

  function formatTimeNow() {
    return new Date().toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
  }

  // ---------------------------------------------------------------- modes --
  function applyScanMode(mode) {
    if (MODES.indexOf(mode) === -1) mode = 'inventory';
    var changed = mode !== currentMode;
    currentMode = mode;
    var meta = MODE_META[mode];

    if (cfgEl) cfgEl.setAttribute('data-mode', mode);
    MODES.forEach(function (m) {
      var btn = $('mode-tab-' + m);
      if (btn) {
        btn.classList.toggle('active', m === mode);
        btn.setAttribute('aria-checked', m === mode ? 'true' : 'false');
      }
    });

    var iconEl = $('scanHeroIcon');
    if (iconEl) iconEl.className = 'bi ' + meta.icon;
    var modeText = $('scanHeroModeText');
    if (modeText) modeText.textContent = meta.sub;
    syncScanLocationUI();

    var input = $('scanInput');
    if (input) {
      input.placeholder = meta.placeholder;
      input.setAttribute('inputmode', meta.inputMode);
    }

    var isAdd = mode === 'inventory';
    var auditBar = $('auditSummaryBar');
    var quickCard = $('justScannedCard');

    if (auditBar) auditBar.classList.toggle('d-none', mode !== 'audit');
    if (quickCard && !isAdd) quickCard.classList.add('d-none');
    if (quickCard && isAdd && activeEditId && pendingById.has(activeEditId)) {
      quickCard.classList.remove('d-none');
    }

    var recentLink = $('recentModeLink');
    if (recentLink && !isAdd) {
      recentLink.setAttribute('href', meta.linkHref);
      recentLink.textContent = meta.linkLabel;
    }

    if (changed) {
      clearScanStatus();
      closeSuggestions();
      if (cameraScanner) cameraScanner.stop();
    }

    if (isAdd) {
      var recentSec = $('recentActivitySection');
      if (recentSec) recentSec.classList.add('d-none');
      loadScanPending();
    } else {
      var pendingSec = $('pendingQueueSection');
      if (pendingSec) pendingSec.classList.add('d-none');
      renderRecentActivity();
      if (mode === 'audit') refreshAuditSummary();
    }
    updateShellSpacing();
  }

  function shouldAcceptPolledMode() {
    return _modeWriteInFlight === 0 && Date.now() >= _ignorePollUntil;
  }

  async function selectScanMode(mode) {
    applyScanMode(mode);
    var seq = ++_modeWriteSeq;
    _modeWriteInFlight += 1;
    var req = (async function () {
      try {
        var r = await fetch('pending/scanner-mode', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ mode: mode }),
        });
        if (r.ok && seq === _modeWriteSeq) {
          var state = await r.json();
          if (state && state.mode && state.mode !== currentMode) applyScanMode(state.mode);
        }
      } catch (e) { /* poll reconciles */ }
      finally {
        _modeWriteInFlight = Math.max(0, _modeWriteInFlight - 1);
        if (_modeWriteInFlight === 0) {
          // Ignore any kiosk/status poll that was already in flight before this write landed.
          _ignorePollUntil = Date.now() + 2000;
        }
      }
    })();
    _modeWritePromise = req;
    return req;
  }

  var _modeTick = null;
  function refreshMode() {
    if (!_modeTick) _modeTick = PR.poller(fetchMode);
    return _modeTick();
  }

  async function fetchMode(signal) {
    try {
      var r = await fetch('pending/scanner-mode', { signal: signal });
      if (!r.ok || !shouldAcceptPolledMode()) return;
      var state = await r.json();
      if (!shouldAcceptPolledMode()) return;
      if (state && state.mode && state.mode !== currentMode) applyScanMode(state.mode);
    } catch (e) { /* ignore */ }
  }

  window.addEventListener('pr-nav-signal', function () {
    _ignorePollUntil = 0;
    refreshMode();
  });

  if (window.PRKioskStatus) {
    window.PRKioskStatus.subscribe(function (s) {
      if (!shouldAcceptPolledMode()) return;
      if (s && s.scanner_mode && s.scanner_mode.mode && s.scanner_mode.mode !== currentMode) {
        applyScanMode(s.scanner_mode.mode);
      }
    }, { interval: 5000, wants: ['scanner_mode'] });
  } else {
    refreshMode();
    setInterval(function () { if (!document.hidden) refreshMode(); }, 5000);
    window.addEventListener('focus', refreshMode);
    document.addEventListener('visibilitychange', function () {
      if (!document.hidden) refreshMode();
    });
  }

  // --------------------------------------------------------- scan session --
  var scanPingStopped = DEMO_MODE || document.documentElement.dataset.demo === '1';
  var _pingTick = null;
  function pingScanSession() {
    if (!_pingTick) _pingTick = PR.poller(sendScanPing);
    return _pingTick();
  }

  async function sendScanPing(signal) {
    if (document.hidden || scanPingStopped) return;
    try {
      var r = await fetch('pending/scan-session/ping', { method: 'POST', signal: signal });
      if (!r.ok && r.status === 403) {
        var body = await r.json().catch(function () { return {}; });
        if (body && body.error === 'demo_read_only') scanPingStopped = true;
      }
    } catch (e) { /* transient */ }
  }

  pingScanSession();
  setInterval(pingScanSession, 10000);
  window.addEventListener('focus', pingScanSession);
  document.addEventListener('visibilitychange', function () {
    if (!document.hidden) pingScanSession();
  });

  // ---------------------------------------------------------- quick edit --
  function resolveSelectedLocationKey(item) {
    if (!item) return STORAGE_LOCATIONS[0] ? STORAGE_LOCATIONS[0].key : '';
    if (item.location_key && locationByKey(item.location_key)) return item.location_key;
    if (item.grocy_location) {
      var match = locationByName(item.grocy_location);
      if (match) return match.key;
      return 'grocy';
    }
    var fallback = defaultLocationForStorageType(item.storage_type);
    return fallback ? fallback.key : '';
  }

  function populateStorageSelect(item) {
    var sel = $('quickEditStorage');
    if (!sel) return;
    var selectedKey = resolveSelectedLocationKey(item);
    var html = '';
    if (selectedKey === 'grocy' && item && item.grocy_location) {
      html += '<option value="grocy" selected>' + PR.esc(item.grocy_location) + '</option>';
    }
    STORAGE_LOCATIONS.forEach(function (cat) {
      var selAttr = (cat.key === selectedKey) ? ' selected' : '';
      html += '<option value="' + PR.esc(cat.key) + '"' + selAttr + '>' + PR.esc(cat.label) + '</option>';
    });
    sel.innerHTML = html;
  }

  function renderQuickEdit(item, opts) {
    opts = opts || {};
    var card = $('justScannedCard');
    if (!card || !item || currentMode !== 'inventory') return;

    var isNewSelection = activeEditId !== item.id;
    if (isNewSelection && activeEditId != null) flushPendingDateSave();
    activeEditId = item.id;
    if (isNewSelection) localDirty.clear();

    card.classList.remove('d-none');
    var failed = !!item.lookup_failed && !item.enriching;
    card.classList.toggle('is-unknown', failed);

    var heading = $('quickEditHeading');
    if (heading) heading.textContent = opts.heading || 'Just scanned';

    var badge = $('quickEditStateBadge');
    if (badge) {
      if (item.enriching) {
        badge.className = 'badge text-bg-info';
        badge.innerHTML = '<span class="spinner-border spinner-border-sm me-1" aria-hidden="true"></span>Looking up…';
      } else if (failed) {
        badge.className = 'badge text-bg-warning';
        badge.textContent = 'Rename below';
      } else {
        badge.className = 'badge text-bg-success';
        badge.textContent = 'Pending';
      }
    }

    var nameEl = $('quickEditName');
    if (nameEl && document.activeElement !== nameEl && !localDirty.has('name')) {
      nameEl.value = item.name || '';
      nameEl.classList.toggle('border-warning', failed);
    }

    var simEl = $('quickEditSimilar');
    if (simEl) {
      var sims = (!item.enriching && !failed && Array.isArray(item.similar_products))
        ? item.similar_products
        : [];
      if (sims.length) {
        simEl.innerHTML = '<span class="quick-edit-similar-label"><i class="bi bi-stars me-1" aria-hidden="true"></i>Use existing:</span>'
          + sims.map(function (s) {
            return '<button type="button" class="btn btn-sm btn-outline-info quick-edit-similar-chip" '
              + 'title="Rename to match existing pantry product &amp; link barcode" '
              + 'data-on-click="applySuggestedName(' + PR.escAttrJs(s.name) + ')">'
              + PR.esc(s.name) + '</button>';
          }).join('');
        simEl.classList.remove('d-none');
      } else {
        simEl.innerHTML = '';
        simEl.classList.add('d-none');
      }
    }

    var dateEl = $('quickEditDate');
    if (dateEl && document.activeElement !== dateEl && !localDirty.has('best_by_date')) {
      dateEl.value = item.best_by_date || '';
    }

    var qtyEl = $('quickEditQty');
    if (qtyEl && document.activeElement !== qtyEl && !localDirty.has('quantity')) {
      qtyEl.value = item.quantity != null ? item.quantity : 1;
    }

    var storageEl = $('quickEditStorage');
    if (storageEl && document.activeElement !== storageEl && !localDirty.has('storage_type') && !localDirty.has('location_key')) {
      populateStorageSelect(item);
    }

    renderPendingList();
    updateShellSpacing();
  }

  function toggleQuickEditMore() {
    var box = $('quickEditMoreFields');
    if (!box) return;
    box.classList.toggle('d-none');
  }

  function flushPendingDateSave() {
    if (_dateSaveTimer) {
      clearTimeout(_dateSaveTimer);
      _dateSaveTimer = null;
    }
    if (_dateSavePending) {
      var pending = _dateSavePending;
      _dateSavePending = null;
      return saveQuickEditFieldForId(pending.id, 'best_by_date', pending.iso, pending.el);
    }
    return Promise.resolve();
  }

  function flushAllQuickEditSaves() {
    var dateFlush = flushPendingDateSave();
    var inFlight = Array.from(pendingSavePromises);
    inFlight.push(dateFlush);
    return Promise.all(inFlight);
  }

  function closeQuickEdit() {
    closeQuickEditSuggestions();
    flushPendingDateSave();
    activeEditId = null;
    localDirty.clear();
    var card = $('justScannedCard');
    if (card) card.classList.add('d-none');
    renderPendingList();
    updateShellSpacing();
  }

  function openPendingForEdit(id) {
    if (activeEditId != null && activeEditId !== id) {
      flushPendingDateSave();
    }
    var item = pendingById.get(id);
    if (!item) return;
    renderQuickEdit(item, { heading: 'Editing' });
    var card = $('justScannedCard');
    if (card && card.scrollIntoView) {
      card.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    }
  }

  function saveQuickEditField(field, value, el) {
    if (!activeEditId) return Promise.resolve();
    if (field === 'best_by_date') {
      if (_dateSaveTimer) { clearTimeout(_dateSaveTimer); _dateSaveTimer = null; }
      _dateSavePending = null;
    }
    return saveQuickEditFieldForId(activeEditId, field, value, el);
  }

  async function saveQuickEditFieldForId(id, field, value, el) {
    if (!id) return;
    if (field === 'quantity' && (!isFinite(value) || value <= 0)) return;
    if (field === 'name' && !String(value || '').trim()) return;
    var seqKey = id + ':' + field;
    var seq = (fieldSaveSeq.get(seqKey) || 0) + 1;
    fieldSaveSeq.set(seqKey, seq);
    if (activeEditId === id) localDirty.add(field);
    var p = (async function () {
      try {
        var payload = {};
        payload[field] = field === 'name' ? String(value).trim() : value;
        var r = await fetch('pending/' + id, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        });
        var updated = await r.json().catch(function () { return {}; });
        if (!r.ok) throw new Error(updated.detail || r.statusText);
        // If a newer edit for this field was triggered while this PATCH was in flight,
        // don't overwrite the newer UI value or clear its dirty flag.
        if (fieldSaveSeq.get(seqKey) !== seq) return;
        // Preserve existing rename suggestions when patching a non-name field (date/qty/storage).
        if (field !== 'name') {
          var prev = pendingById.get(id);
          if (prev && Array.isArray(prev.similar_products) && prev.similar_products.length &&
              (!Array.isArray(updated.similar_products) || !updated.similar_products.length)) {
            updated.similar_products = prev.similar_products;
          }
        }
        mergeItemIntoState(updated);
        if (el && activeEditId === id) {
          el.classList.add('field-saved');
          setTimeout(function () { el.classList.remove('field-saved'); }, 750);
        }
        if (activeEditId === id) {
          localDirty.delete(field);
          if (field === 'storage_type' || field === 'location_key') localDirty.delete('best_by_date');
          renderQuickEdit(updated, { heading: $('quickEditHeading') ? $('quickEditHeading').textContent : 'Just scanned' });
        } else {
          renderPendingList();
        }
      } catch (e) {
        if (fieldSaveSeq.get(seqKey) === seq && activeEditId === id) {
          localDirty.delete(field);
        }
        showToast('Save failed: ' + (e.message || e), true);
      }
    })();
    pendingSavePromises.add(p);
    p.finally(function () { pendingSavePromises.delete(p); });
    return p;
  }

  function scheduleQuickEditDateSave(iso, dateEl) {
    if (!activeEditId) return;
    var id = activeEditId;
    localDirty.add('best_by_date');
    var cur = pendingById.get(id);
    if (cur) {
      cur.best_by_date = iso || null;
      renderPendingList();
    }
    _dateSavePending = { id: id, iso: iso, el: dateEl };
    if (_dateSaveTimer) clearTimeout(_dateSaveTimer);
    _dateSaveTimer = setTimeout(function () {
      flushPendingDateSave();
    }, 200);
  }

  function closeQuickEditSuggestions() {
    qeSuggestItems = [];
    qeSuggestIdx = -1;
    qeSuggestOpen = false;
    if (_qeSuggestTimer) {
      clearTimeout(_qeSuggestTimer);
      _qeSuggestTimer = null;
    }
    var menu = $('quickEditNameMenu');
    if (menu) {
      menu.innerHTML = '';
      menu.classList.add('d-none');
    }
    var nameEl = $('quickEditName');
    if (nameEl) nameEl.setAttribute('aria-expanded', 'false');
  }

  function renderQuickEditSuggestions() {
    var menu = $('quickEditNameMenu');
    var nameEl = $('quickEditName');
    if (!menu) return;
    if (!qeSuggestItems.length) {
      closeQuickEditSuggestions();
      return;
    }
    qeSuggestOpen = true;
    menu.innerHTML = qeSuggestItems.map(function (it, idx) {
      var active = idx === qeSuggestIdx ? ' active' : '';
      var meta = formatSuggestMeta(it);
      var metaHtml = meta ? '<span class="scan-suggest-meta">' + PR.esc(meta) + '</span>' : '';
      return '<button type="button" class="list-group-item list-group-item-action scan-suggest-item' + active + '" '
        + 'role="option" aria-selected="' + (idx === qeSuggestIdx ? 'true' : 'false') + '" '
        + 'data-qe-suggest-idx="' + idx + '">'
        + '<span class="scan-suggest-name">' + PR.esc(it.name) + '</span>'
        + metaHtml
        + '</button>';
    }).join('');
    menu.classList.remove('d-none');
    if (nameEl) nameEl.setAttribute('aria-expanded', 'true');
  }

  function pickQuickEditSuggestion(idx) {
    var picked = qeSuggestItems[idx];
    if (!picked) return;
    closeQuickEditSuggestions();
    applySuggestedName(picked.name);
  }

  function onQuickEditNameInput(value) {
    var q = String(value || '').trim();
    if (_qeSuggestTimer) clearTimeout(_qeSuggestTimer);
    if (q.length < 2 || !activeEditId) {
      closeQuickEditSuggestions();
      return;
    }
    var reqSeq = ++_qeSuggestSeq;
    var reqEditId = activeEditId;
    _qeSuggestTimer = setTimeout(async function () {
      try {
        var url = 'pending/products/suggest?q=' + encodeURIComponent(q) + '&mode=inventory&limit=6';
        var r = await fetch(url);
        if (!r.ok || reqSeq !== _qeSuggestSeq || activeEditId !== reqEditId) return;
        var data = await r.json();
        var items = (data && data.items) || [];
        var curEl = $('quickEditName');
        if (!curEl || curEl.value.trim() !== q) return;
        // Hide if the only match is already identical to what's typed.
        var filtered = items.filter(function (it) {
          return String(it.name || '').trim().toLowerCase() !== q.toLowerCase();
        });
        qeSuggestItems = filtered;
        qeSuggestIdx = -1;
        renderQuickEditSuggestions();
      } catch (e) { /* ignore */ }
    }, 150);
  }

  function submitQuickEditName() {
    if (qeSuggestOpen && qeSuggestIdx >= 0 && qeSuggestItems[qeSuggestIdx]) {
      pickQuickEditSuggestion(qeSuggestIdx);
      return;
    }
    closeQuickEditSuggestions();
    var nameEl = $('quickEditName');
    if (nameEl) saveQuickEditField('name', nameEl.value, nameEl);
  }

  function applySuggestedName(name) {
    var clean = String(name || '').trim();
    if (!clean || !activeEditId) return;
    closeQuickEditSuggestions();
    var nameEl = $('quickEditName');
    if (nameEl) nameEl.value = clean;
    saveQuickEditField('name', clean, nameEl);
    showToast('Renamed to ' + clean);
  }

  function stepExpiry(amount, unit) {
    var dateEl = $('quickEditDate');
    if (!dateEl || !activeEditId) return;
    var nextIso = stepIsoDate(dateEl.value, amount, unit || 'day');
    dateEl.value = nextIso;
    scheduleQuickEditDateSave(nextIso, dateEl);
  }

  function applyExpiryOffset(days) {
    stepExpiry(days, 'day');
  }

  function setQuickEditDateToday() {
    var dateEl = $('quickEditDate');
    if (!dateEl || !activeEditId) return;
    var iso = localIsoOffset(0);
    dateEl.value = iso;
    saveQuickEditField('best_by_date', iso, dateEl);
  }

  function clearQuickEditDate() {
    var dateEl = $('quickEditDate');
    if (dateEl) dateEl.value = '';
    saveQuickEditField('best_by_date', '', dateEl);
  }

  function stepQuickEditQty(delta) {
    var qtyEl = $('quickEditQty');
    if (!qtyEl) return;
    var cur = parseFloat(qtyEl.value);
    if (!isFinite(cur)) cur = 1;
    var next = Math.max(1, Math.round((cur + delta) * 100) / 100);
    qtyEl.value = next;
    saveQuickEditField('quantity', next, qtyEl);
  }

  // ------------------------------------------------------- pending queue --
  function mergeItemIntoState(item) {
    if (!item || item.id == null) return;
    pendingById.set(item.id, item);
    var idx = pendingItems.findIndex(function (x) { return x.id === item.id; });
    if (idx === -1) {
      pendingItems.unshift(item);
    } else {
      pendingItems[idx] = item;
    }
  }

  function renderPendingList() {
    var sec = $('pendingQueueSection');
    var listEl = $('scanPendingList');
    var countEl = $('scanPendingCount');
    if (!listEl || !sec) return;

    var count = pendingItems.length;
    if (countEl) countEl.textContent = count;
    refreshPendingBadge(count);

    // Hide the entire Pending section when empty so the idle screen stays clean.
    sec.classList.toggle('d-none', currentMode !== 'inventory' || count === 0);
    if (count === 0) {
      listEl.innerHTML = '';
      updateShellSpacing();
      return;
    }

    listEl.innerHTML = pendingItems.map(function (item) {
      var selected = item.id === activeEditId ? ' is-selected' : '';
      var badgeHtml = '';
      if (item.enriching) {
        badgeHtml = '<span class="spinner-border spinner-border-sm text-info"></span>';
      } else if (item.lookup_failed) {
        badgeHtml = '<i class="bi bi-exclamation-triangle-fill text-warning" title="Needs name"></i>';
      }
      var metaParts = [];
      if (item.quantity && item.quantity !== 1) {
        metaParts.push('×' + item.quantity);
      }
      var locLabel = item.location_label || (function () {
        var k = resolveSelectedLocationKey(item);
        if (k === 'grocy') return item.grocy_location || '';
        var c = locationByKey(k);
        return c ? c.label : '';
      })();
      if (locLabel) {
        metaParts.push(locLabel);
      }
      if (item.best_by_date) {
        metaParts.push('Exp ' + formatShortDate(item.best_by_date));
      }
      var metaLine = metaParts.length
        ? '<div class="pending-row-meta">' + PR.esc(metaParts.join(' · ')) + '</div>'
        : '';

      var actionBtns = DEMO_MODE ? '' : (
        '<button type="button" class="btn btn-sm btn-outline-success" title="Add to pantry" '
        + 'aria-label="Add ' + PR.esc(item.name || 'item') + ' to pantry" '
        + 'data-on-click="commitPendingItem(' + item.id + ')">'
        + '<i class="bi bi-check2"></i></button>'
        + '<button type="button" class="btn btn-sm btn-outline-danger" title="Discard" '
        + 'aria-label="Discard ' + PR.esc(item.name || 'item') + '" '
        + 'data-on-click="discardPendingItem(' + item.id + ')">'
        + '<i class="bi bi-x-lg"></i></button>'
      );
      return '<div class="pending-row' + selected + '" id="scan-pending-row-' + item.id + '">'
        + '<div class="pending-row-main" role="button" tabindex="0" '
        + 'data-on-click="openPendingForEdit(' + item.id + ')" '
        + 'data-on-enter="openPendingForEdit(' + item.id + ')">'
        + '<div class="pending-row-title">' + badgeHtml + '<span>' + PR.esc(item.name || 'Unnamed item') + '</span></div>'
        + metaLine
        + '</div>'
        + '<div class="pending-row-actions">' + actionBtns + '</div>'
        + '</div>';
    }).join('');
    updateShellSpacing();
  }

  var _pendingTick = null;
  function loadScanPending() {
    if (!_pendingTick) _pendingTick = PR.poller(fetchScanPending);
    return _pendingTick();
  }

  async function fetchScanPending(signal) {
    try {
      var r = await fetch('pending/', { signal: signal });
      if (!r.ok) return;
      var data = await r.json();
      var prevEnriching = new Set(
        pendingItems.filter(function (x) { return x.enriching; }).map(function (x) { return x.id; })
      );
      var list = (data.items || []).slice();
      list.sort(function (a, b) { return (b.id || 0) - (a.id || 0); });
      pendingItems = list;
      pendingById = new Map(list.map(function (it) { return [it.id, it]; }));

      list.forEach(function (it) {
        if (prevEnriching.has(it.id) && !it.enriching && cameraScanner) {
          cameraScanner.queueResult(
            '<div>Barcode <strong>' + PR.esc(it.barcode || '') + '</strong></div>'
              + (it.lookup_failed ? 'Not recognized — rename on the Scan screen.'
                                  : '<strong>' + PR.esc(it.name || '') + '</strong>'),
            it.lookup_failed ? 'warning' : 'success',
            it.lookup_failed ? 'Lookup failed' : 'Product found'
          );
        }
      });

      if (activeEditId != null) {
        var cur = pendingById.get(activeEditId);
        if (cur && currentMode === 'inventory') {
          renderQuickEdit(cur, { heading: $('quickEditHeading') ? $('quickEditHeading').textContent : 'Just scanned' });
        } else if (!cur) {
          closeQuickEdit();
        }
      }
      renderPendingList();

      if (pendingItems.some(function (x) { return x.enriching; })) {
        ensureEnrichPoll();
      } else if (_enrichTimer) {
        clearInterval(_enrichTimer);
        _enrichTimer = null;
      }
    } catch (e) { /* transient */ }
  }

  function ensureEnrichPoll() {
    if (_enrichTimer) return;
    _enrichTimer = setInterval(function () {
      if (!document.hidden) loadScanPending();
    }, 1800);
  }

  async function commitPendingIds(ids) {
    await flushAllQuickEditSaves();
    var statusEl = $('scanPendingStatus');
    if (statusEl) {
      statusEl.classList.remove('d-none');
      statusEl.innerHTML = '<div class="alert alert-info py-1 px-2 small mb-0"><span class="spinner-border spinner-border-sm me-1"></span>Adding to pantry…</div>';
    }
    try {
      var r = await fetch('pending/commit', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ids: ids }),
      });
      var d = await r.json().catch(function () { return {}; });
      if (!r.ok) throw new Error(d.detail || d.message || r.statusText);
      var errs = (d.results || []).filter(function (x) { return x.status === 'error'; });
      if (errs.length === 0) {
        if (statusEl) { statusEl.innerHTML = ''; statusEl.classList.add('d-none'); }
        showToast('Added ' + d.imported + ' item' + (d.imported === 1 ? '' : 's') + ' to pantry');
      } else if (statusEl) {
        statusEl.innerHTML = '<div class="alert alert-warning py-1 px-2 small mb-0">'
          + d.imported + ' added, ' + errs.length + ' failed: '
          + errs.map(function (x) { return PR.esc(x.error); }).join('; ')
          + '</div>';
      }
      if (!ids || (activeEditId != null && ids.indexOf(activeEditId) !== -1)) {
        closeQuickEdit();
      }
      await loadScanPending();
    } catch (e) {
      if (statusEl) {
        statusEl.innerHTML = '<div class="alert alert-danger py-1 px-2 small mb-0">Failed: ' + PR.esc(e.message || String(e)) + '</div>';
      }
    }
  }

  function commitQuickEditItem() { if (activeEditId != null) commitPendingIds([activeEditId]); }
  function commitPendingItem(id) { commitPendingIds([id]); }
  function commitAllScanPending() { commitPendingIds(null); }

  async function discardPendingItem(id) {
    try {
      var r = await fetch('pending/' + id, { method: 'DELETE' });
      if (!r.ok) {
        var err = await r.json().catch(function () { return {}; });
        throw new Error(err.detail || r.statusText);
      }
      if (activeEditId === id) closeQuickEdit();
      pendingItems = pendingItems.filter(function (x) { return x.id !== id; });
      pendingById.delete(id);
      renderPendingList();
      showToast('Discarded');
    } catch (e) {
      showToast('Could not discard: ' + (e.message || e), true);
    }
  }

  function discardQuickEditItem() { if (activeEditId != null) discardPendingItem(activeEditId); }

  // ------------------------------------------------------- recent activity --
  function addRecent(mode, iconClass, text, meta) {
    if (!recentByMode[mode]) recentByMode[mode] = [];
    var entry = Object.assign(
      { icon: iconClass, text: text, time: formatTimeNow(), undone: false, busy: false },
      meta || {}
    );
    recentByMode[mode].unshift(entry);
    if (recentByMode[mode].length > 15) recentByMode[mode].length = 15;
    if (currentMode === mode) renderRecentActivity();
  }

  function renderRecentActivity() {
    var sec = $('recentActivitySection');
    var listEl = $('recentActivityList');
    if (!sec || !listEl) return;
    var items = recentByMode[currentMode] || [];
    // Hide completely until something is scanned in this mode.
    sec.classList.toggle('d-none', currentMode === 'inventory' || items.length === 0);
    listEl.innerHTML = items.map(function (entry, idx) {
      var rightControl = '';
      if (currentMode === 'consume' && entry.transactionId) {
        if (entry.undone) {
          rightControl = '<span class="badge text-bg-secondary">Undone</span>';
        } else {
          rightControl = '<button type="button" class="btn btn-sm btn-outline-secondary py-0 px-2" '
            + (entry.busy ? 'disabled ' : '')
            + 'data-on-click="undoRemoveTransaction(' + PR.escAttrJs(entry.transactionId) + ', this)">'
            + '<i class="bi bi-arrow-counterclockwise me-1"></i>Undo</button>';
        }
      } else if (currentMode === 'shopping' && entry.shoppingItemId) {
        if (entry.undone) {
          rightControl = '<span class="badge text-bg-secondary">Removed</span>';
        } else {
          rightControl = '<button type="button" class="btn btn-sm btn-outline-secondary py-0 px-2" '
            + (entry.busy ? 'disabled ' : '')
            + 'title="Remove from shopping list" '
            + 'data-on-click="undoRecentShoppingItem(' + PR.escAttrJs(entry.shoppingItemId) + ', this)">'
            + '<i class="bi bi-arrow-counterclockwise me-1"></i>Undo</button>';
        }
      }
      var reasonRowHtml = '';
      if (currentMode === 'consume' && !entry.undone && entry.transactionId && entry.productId != null) {
        var curRsn = entry.reason || 'consumed';
        var pills = ['consumed', 'spoiled', 'deleted'].map(function (r) {
          var rm = REASON_META[r];
          var isAct = curRsn === r;
          return '<button type="button" class="scan-reason-btn' + (isAct ? ' active' + rm.activeExtra : '') + '" '
            + 'aria-pressed="' + (isAct ? 'true' : 'false') + '" '
            + (entry.busy ? 'disabled ' : '')
            + 'data-on-click="changeRecentRemoveReason(' + idx + ', \'' + r + '\')">'
            + '<i class="bi ' + rm.btnIcon + '" aria-hidden="true"></i>'
            + '<span>' + PR.esc(rm.label) + '</span></button>';
        }).join('');
        reasonRowHtml = '<div class="scan-recent-reason-row" role="group" aria-label="Removal reason">' + pills + '</div>';
      }
      var shoppingSimHtml = '';
      if (currentMode === 'shopping' && !entry.undone && entry.shoppingItemId) {
        shoppingSimHtml = shoppingSimilarHtml(
          entry.shoppingItemId,
          entry.shoppingListId || '',
          entry.similarProducts || [],
          entry.rawName || '',
          !!entry.busy
        );
      }
      var leftCls = entry.undone ? 'scan-recent-undone' : '';
      return '<li class="list-group-item bg-transparent">'
        + '<div class="d-flex align-items-center justify-content-between gap-2">'
        + '<span class="' + leftCls + '"><i class="bi ' + PR.esc(entry.icon) + ' me-2"></i>' + entry.text + '</span>'
        + '<span class="d-flex align-items-center gap-2 flex-shrink-0">'
        + rightControl
        + '<span class="small text-secondary">' + PR.esc(entry.time) + '</span>'
        + '</span>'
        + '</div>'
        + reasonRowHtml
        + shoppingSimHtml
        + '</li>';
    }).join('');
    updateShellSpacing();
  }

  async function changeRecentRemoveReason(idx, newReason) {
    var list = recentByMode.consume || [];
    var entry = list[idx];
    if (!entry || entry.undone || entry.busy) return;
    if ((entry.reason || 'consumed') === newReason) return;
    if (!entry.transactionId || entry.productId == null) return;
    entry.busy = true;
    renderRecentActivity();
    try {
      var r = await fetch('pending/change-remove-reason', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          transaction_id: entry.transactionId,
          product_id: entry.productId,
          quantity: 1,
          stock_id: entry.stockId || null,
          reason: newReason,
        }),
      });
      var d = await r.json().catch(function () { return {}; });
      if (!r.ok) throw new Error(d.detail || r.statusText);
      var rm = REASON_META[d.reason] || REASON_META.consumed;
      entry.reason = d.reason || newReason;
      entry.icon = rm.icon;
      if (d.transaction_id) entry.transactionId = d.transaction_id;
      if (d.stock_id) entry.stockId = d.stock_id;
      entry.busy = false;
      renderRecentActivity();
      clearScanStatus();
      showToast((entry.name || 'Item') + ' marked ' + rm.label.toLowerCase());
    } catch (e) {
      entry.busy = false;
      renderRecentActivity();
      showStatus('Could not update reason: ' + PR.esc(e.message || String(e)), 'warning');
    }
  }

  async function undoRemoveTransaction(txId, btn) {
    txId = String(txId || '').trim();
    if (!txId) return;
    if (btn) btn.disabled = true;
    try {
      var r = await fetch('pending/undo-transaction', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ transaction_id: txId }),
      });
      var d = await r.json().catch(function () { return {}; });
      if (!r.ok) throw new Error(d.detail || r.statusText);
      var itemName = '';
      (recentByMode.consume || []).forEach(function (entry) {
        if (entry.transactionId === txId) {
          entry.undone = true;
          if (!itemName && entry.name) itemName = entry.name;
        }
      });
      renderRecentActivity();
      showStatus(
        'Restored <strong>' + PR.esc(itemName || 'item') + '</strong> to stock.',
        'info'
      );
      showToast('Undid removal' + (itemName ? ': ' + itemName : ''));
    } catch (e) {
      if (btn) btn.disabled = false;
      showStatus('Could not undo: ' + PR.esc(e.message || String(e)), 'warning');
    }
  }

  // ------------------------------------------------------------------ scan --
  async function submitScan(code) {
    code = String(code || '').trim();
    if (!code) return;
    flashHero();
    if (_modeWriteInFlight > 0) {
      try { await _modeWritePromise; } catch (e) { /* proceed with server mode */ }
    }
    if (currentMode !== 'inventory') {
      showStatus('<span class="spinner-border spinner-border-sm me-1"></span>Working…', 'info');
    }
    var result;
    try {
      var r = await fetch('pending/scan', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(Object.assign(
          { barcode: code, quantity: 1, source: 'scanner' },
          (currentMode === 'inventory' && selectedScanLocation) ? { location_key: selectedScanLocation } : {}
        )),
      });
      if (!r.ok) {
        var err = await r.json().catch(function () { return {}; });
        showStatus('Error: ' + PR.esc(err.detail || r.statusText), 'warning');
        return;
      }
      result = await r.json();
    } catch (e) {
      showStatus('Scan failed: ' + PR.esc(String(e)), 'danger');
      return;
    }
    handleScanResult(code, result);
  }

  function formatRemainingLocations(locs) {
    if (!Array.isArray(locs) || !locs.length) return '';
    return locs.map(function (entry) {
      var n = Number(entry.amount || 0);
      var amt = n % 1 === 0 ? String(n) : n.toFixed(1);
      return amt + ' in ' + (entry.location || 'Other');
    }).join(', ');
  }

  function handleConsumedResult(code, result) {
    var name = result.name || code;
    var rsn = (result.reason && REASON_META[result.reason]) ? result.reason : 'consumed';
    var rm = REASON_META[rsn] || REASON_META.consumed;
    var txId = result.transaction_id || '';
    var pid = result.product_id != null ? result.product_id : null;
    var sid = result.stock_id || result.stock_entry_id || '';
    var remText = formatRemainingLocations(result.remaining_locations);
    var msgHtml = result.message
      ? PR.esc(result.message)
      : rm.verb + ' <strong>' + PR.esc(name) + '</strong>';
    if (remText) {
      msgHtml += ' <span class="badge text-bg-info text-dark ms-1">'
        + '<i class="bi bi-layers me-1" aria-hidden="true"></i>Still ' + PR.esc(remText) + '</span>';
    }
    if (txId) {
      msgHtml += ' <button type="button" class="btn btn-sm btn-outline-light ms-2 py-0 px-2" '
        + 'data-on-click="undoRemoveTransaction(' + PR.escAttrJs(txId) + ', this)">'
        + '<i class="bi bi-arrow-counterclockwise me-1"></i>Undo</button>';
    }
    showStatus(msgHtml, 'success');
    if (result.log_offer && rsn === 'consumed') offerLogAsEaten(result.log_offer);
    var recentHtml = '<strong>' + PR.esc(name) + '</strong>'
      + (remText ? ' <span class="text-info-emphasis small ms-1">(still ' + PR.esc(remText) + ')</span>' : '');
    addRecent('consume', rm.icon, recentHtml, {
      transactionId: txId,
      productId: pid,
      stockId: sid,
      reason: rsn,
      name: name,
    });
  }

  function handleScanResult(code, result) {
    switch (result.status) {
      case 'queued':
      case 'merged':
        handleInventoryScan(result);
        break;
      case 'consumed':
        handleConsumedResult(code, result);
        break;
      case 'consume_failed':
        if (result.confirm && result.suggestion) {
          offerLinkAndConsume(result);
          break;
        }
        showStatus(
          'Could not remove <strong>' + PR.esc(result.name || code) + '</strong>: '
            + PR.esc(result.error || 'unknown barcode or no stock'),
          'warning'
        );
        break;
      case 'shopping_added':
        handleShoppingAdded(code, result);
        break;
      case 'shopping_failed':
        showStatus('Could not add <strong>' + PR.esc(result.name || code) + '</strong>: ' + PR.esc(result.error || ''), 'warning');
        break;
      case 'matched':
        showStatus('<strong>' + PR.esc(result.name || code) + '</strong> matched (' + result.count + ')', 'success');
        addRecent('audit', 'bi-check-circle text-success', '<strong>' + PR.esc(result.name || code) + '</strong> &middot; ' + result.count);
        refreshAuditSummary();
        break;
      case 'unexpected':
        showStatus('<strong>' + PR.esc(result.name || code) + '</strong> unexpected (' + result.count + ')', 'warning');
        addRecent('audit', 'bi-exclamation-circle text-warning', '<strong>' + PR.esc(result.name || code) + '</strong> &middot; unexpected');
        refreshAuditSummary();
        break;
      case 'no_audit_session':
        showStatus('No audit in progress. Open the audit view to pick a location.', 'warning');
        refreshAuditSummary();
        break;
      case 'rejected':
        showStatus('Scan looked like multiple barcodes; try again.', 'warning');
        break;
      default:
        handleInventoryScan(result);
    }
  }

  function shoppingSimilarHtml(itemId, listId, sims, rawName, busy) {
    if (!itemId) return '';
    var hasSims = Array.isArray(sims) && sims.length > 0;
    var hasRaw = !!(rawName && String(rawName).trim());
    if (!hasSims && !hasRaw) return '';
    var disabled = busy ? 'disabled ' : '';
    var out = '<div class="quick-edit-similar">';
    if (hasSims) {
      out += '<span class="quick-edit-similar-label"><i class="bi bi-stars me-1" aria-hidden="true"></i>Use existing:</span>';
      out += sims.map(function (s) {
        return '<button type="button" class="btn btn-sm btn-outline-info quick-edit-similar-chip" '
          + disabled
          + 'title="Rename shopping item to match existing pantry product" '
          + 'data-on-click="renameRecentShoppingItem('
          + PR.escAttrJs(String(itemId)) + ', ' + PR.escAttrJs(s.name) + ', ' + PR.escAttrJs(String(listId || '')) + ')">'
          + PR.esc(s.name) + '</button>';
      }).join('');
    }
    if (hasRaw) {
      out += '<button type="button" class="btn btn-sm btn-outline-secondary quick-edit-similar-chip" '
        + disabled
        + 'title="Keep original branded name" '
        + 'data-on-click="renameRecentShoppingItem('
        + PR.escAttrJs(String(itemId)) + ', ' + PR.escAttrJs(rawName) + ', ' + PR.escAttrJs(String(listId || '')) + ')">'
        + 'Keep &ldquo;' + PR.esc(rawName) + '&rdquo;</button>';
    }
    out += '</div>';
    return out;
  }

  function handleShoppingAdded(code, result) {
    var addedName = result.name || code;
    var itemId = result.item_id != null ? String(result.item_id) : '';
    var listId = result.list_id != null ? String(result.list_id) : '';
    var sims = Array.isArray(result.similar_products) ? result.similar_products : [];
    var rawName = result.raw_name ? String(result.raw_name) : '';

    var msgHtml = 'Added <strong>' + PR.esc(addedName) + '</strong> to shopping list';
    if (rawName && rawName.toLowerCase() !== String(addedName).toLowerCase()) {
      msgHtml += ' <span class="small opacity-75">(brand stripped)</span>';
    }
    if (itemId) {
      msgHtml += ' <button type="button" class="btn btn-sm btn-outline-light ms-2 py-0 px-2" '
        + 'data-on-click="undoRecentShoppingItem(' + PR.escAttrJs(itemId) + ', this)">'
        + '<i class="bi bi-arrow-counterclockwise me-1"></i>Undo</button>';
    }
    if (itemId && (sims.length || rawName)) {
      msgHtml += shoppingSimilarHtml(itemId, listId, sims, rawName, false);
    }
    showStatus(msgHtml, 'success');
    addRecent('shopping', 'bi-cart-plus text-primary', '<strong>' + PR.esc(addedName) + '</strong>', {
      shoppingItemId: itemId,
      shoppingListId: listId,
      name: addedName,
      rawName: rawName,
      similarProducts: sims,
    });
  }

  async function undoRecentShoppingItem(itemId, btn) {
    itemId = String(itemId || '').trim();
    if (!itemId) return;

    var list = recentByMode.shopping || [];
    var entry = list.find(function (e) { return e.shoppingItemId === itemId; });
    if (entry && (entry.undone || entry.busy)) return;
    if (btn) btn.disabled = true;
    if (entry) {
      entry.busy = true;
      renderRecentActivity();
    }
    try {
      var r = await fetch('mealie/shopping/items/' + encodeURIComponent(itemId), {
        method: 'DELETE',
      });
      if (!r.ok) {
        var err = await r.json().catch(function () { return {}; });
        throw new Error(err.detail || r.statusText);
      }
      var itemName = entry ? (entry.name || '') : '';
      if (entry) {
        entry.undone = true;
        entry.busy = false;
        entry.similarProducts = [];
        entry.rawName = '';
      }
      renderRecentActivity();
      showStatus('Removed <strong>' + PR.esc(itemName || 'item') + '</strong> from shopping list.', 'info');
      showToast('Removed from shopping list' + (itemName ? ': ' + itemName : ''));
    } catch (e) {
      if (btn) btn.disabled = false;
      if (entry) {
        entry.busy = false;
        renderRecentActivity();
      }
      showStatus('Could not remove shopping item: ' + PR.esc(String(e.message || e)), 'warning');
    }
  }

  async function renameRecentShoppingItem(itemId, newName, listId) {
    itemId = String(itemId || '').trim();
    newName = String(newName || '').trim();
    listId = String(listId || '').trim();
    if (!itemId || !newName) return;

    var list = recentByMode.shopping || [];
    var entry = list.find(function (e) { return e.shoppingItemId === itemId; });
    if (entry) {
      if (entry.undone || entry.busy) return;
      entry.busy = true;
      renderRecentActivity();
    }
    try {
      var payload = { id: itemId, note: newName, rename: true };
      if (listId) payload.shoppingListId = listId;
      var r = await fetch('mealie/shopping/items/' + encodeURIComponent(itemId), {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      if (!r.ok) {
        var err = await r.json().catch(function () { return {}; });
        throw new Error(err.detail || r.statusText);
      }
      if (entry) {
        entry.name = newName;
        entry.text = '<strong>' + PR.esc(newName) + '</strong>';
        entry.similarProducts = [];
        entry.rawName = '';
        entry.busy = false;
      }
      renderRecentActivity();
      var renamedHtml = 'Renamed shopping item to <strong>' + PR.esc(newName) + '</strong>'
        + ' <button type="button" class="btn btn-sm btn-outline-light ms-2 py-0 px-2" '
        + 'data-on-click="undoRecentShoppingItem(' + PR.escAttrJs(itemId) + ', this)">'
        + '<i class="bi bi-arrow-counterclockwise me-1"></i>Undo</button>';
      showStatus(renamedHtml, 'success');
    } catch (e) {
      if (entry) {
        entry.busy = false;
        renderRecentActivity();
      }
      showStatus('Could not rename shopping item: ' + PR.esc(String(e.message || e)), 'warning');
    }
  }

  function handleInventoryScan(result) {
    var item = result.item || {};
    var enriching = !!(result.enriching || item.enriching);
    var merged = result.status === 'merged';
    clearScanStatus();
    if (item.id != null) {
      item.enriching = enriching;
      mergeItemIntoState(item);
      if (currentMode === 'inventory') {
        var heading = merged ? 'Quantity bumped' : (item.barcode ? 'Just scanned' : 'Added');
        renderQuickEdit(item, { heading: heading });
      }
      if (enriching) ensureEnrichPoll();
    }
    if (cameraScanner) {
      cameraScanner.showToast(
        enriching ? 'Saved <strong>' + PR.esc(item.barcode || '') + '</strong>, looking up…'
                  : 'Saved: <strong>' + PR.esc(item.name || '') + '</strong>',
        'success',
        enriching ? 'Barcode saved' : undefined
      );
    }
    renderPendingList();
  }

  function offerLinkAndConsume(result) {
    var status = $('scanStatus');
    if (!status) return;
    var name = (result.suggestion && result.suggestion.name) || result.barcode;
    if (cameraScanner) {
      cameraScanner.showToast('Close camera to confirm product link.', 'warning');
    }
    status.innerHTML = '';
    var box = document.createElement('div');
    box.className = 'alert alert-warning py-2 px-3 mb-2 small';
    var msg = document.createElement('div');
    msg.innerHTML = 'Link this barcode to <strong>' + PR.esc(name) + '</strong> and remove 1?';
    var row = document.createElement('div');
    row.className = 'mt-2 d-flex gap-2';
    var yes = document.createElement('button');
    yes.type = 'button';
    yes.className = 'btn btn-sm btn-warning';
    yes.textContent = 'Link & remove';
    var no = document.createElement('button');
    no.type = 'button';
    no.className = 'btn btn-sm btn-outline-secondary';
    no.textContent = 'Cancel';
    row.appendChild(yes);
    row.appendChild(no);
    box.appendChild(msg);
    box.appendChild(row);
    status.appendChild(box);
    no.addEventListener('click', clearScanStatus);
    yes.addEventListener('click', async function () {
      yes.disabled = true;
      no.disabled = true;
      try {
        var r = await fetch((result.confirm && result.confirm.url) || 'pending/consume-link', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            barcode: result.confirm.barcode,
            product_id: result.confirm.product_id,
            quantity: result.confirm.quantity || 1,
          }),
        });
        var reply = await r.json().catch(function () { return {}; });
        if (!r.ok) throw new Error(reply.detail || r.statusText);
        if (reply.status === 'consumed') {
          if (!reply.name) reply.name = name;
          handleConsumedResult(name, reply);
        } else {
          showStatus('Could not remove: ' + PR.esc(reply.error || 'no stock'), 'warning');
        }
      } catch (e) {
        yes.disabled = false;
        no.disabled = false;
        showStatus('Could not link: ' + PR.esc(e.message || String(e)), 'warning');
      }
    });
  }

  function offerLogAsEaten(offer) {
    var status = $('scanStatus');
    if (!status || !offer || offer.calories == null) return;
    var wrap = document.createElement('div');
    wrap.className = 'mb-2';
    var btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'btn btn-sm btn-outline-success';
    btn.innerHTML = '<i class="bi bi-heart-pulse me-1"></i>Log as eaten (' + Math.round(offer.calories) + ' kcal)';
    btn.addEventListener('click', async function () {
      btn.disabled = true;
      try {
        var r = await fetch('nutrition/log', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            name: offer.name, servings: 1, calories: offer.calories,
            protein: offer.protein, carbs: offer.carbs, fat: offer.fat, source: 'barcode',
          }),
        });
        if (!r.ok) throw new Error(r.statusText);
        wrap.innerHTML = '<span class="text-success small"><i class="bi bi-check2 me-1"></i>Logged to journal.</span>';
      } catch (e) {
        btn.disabled = false;
      }
    });
    wrap.appendChild(btn);
    status.appendChild(wrap);
  }

  // ------------------------------------------------ unified input actions --
  function isBarcodeLike(val) {
    var s = String(val || '').trim();
    if (!s) return false;
    return /^grcy:/i.test(s) || /^\d{6,}$/.test(s);
  }

  function formatSuggestMeta(item) {
    if (!item || !item.in_stock) return '';
    var amt = Number(item.amount || 0);
    if (!isFinite(amt) || amt <= 0) return '';
    var qtyStr = Number.isInteger(amt) ? String(amt) : String(Math.round(amt * 100) / 100);
    var unit = String(item.unit || '').trim();
    var unitPlur = String(item.unit_plural || unit).trim();
    var low = unit.toLowerCase();
    var isGeneric = !low || low === 'unit' || low === 'units' || low === 'piece' || low === 'pieces' || low === 'item' || low === 'items';
    if (amt === 1 && isGeneric) return 'In stock';
    var label = amt === 1 ? (unit || 'Unit') : (unitPlur || 'Units');
    return qtyStr + ' ' + label;
  }

  function closeSuggestions() {
    suggestItems = [];
    suggestIdx = -1;
    suggestOpen = false;
    if (_suggestTimer) {
      clearTimeout(_suggestTimer);
      _suggestTimer = null;
    }
    var menu = $('scanSuggestMenu');
    if (menu) {
      menu.innerHTML = '';
      menu.classList.add('d-none');
    }
    var input = $('scanInput');
    if (input) input.setAttribute('aria-expanded', 'false');
  }

  function renderSuggestions() {
    var menu = $('scanSuggestMenu');
    var input = $('scanInput');
    if (!menu) return;
    if (!suggestItems.length) {
      closeSuggestions();
      return;
    }
    suggestOpen = true;
    menu.innerHTML = suggestItems.map(function (it, idx) {
      var active = idx === suggestIdx ? ' active' : '';
      var meta = formatSuggestMeta(it);
      var metaHtml = meta ? '<span class="scan-suggest-meta">' + PR.esc(meta) + '</span>' : '';
      return '<button type="button" class="list-group-item list-group-item-action scan-suggest-item' + active + '" '
        + 'role="option" aria-selected="' + (idx === suggestIdx ? 'true' : 'false') + '" '
        + 'data-suggest-idx="' + idx + '">'
        + '<span class="scan-suggest-name">' + PR.esc(it.name) + '</span>'
        + metaHtml
        + '</button>';
    }).join('');
    menu.classList.remove('d-none');
    if (input) input.setAttribute('aria-expanded', 'true');
  }

  function pickSuggestion(idx) {
    var picked = suggestItems[idx];
    if (!picked) return;
    var input = $('scanInput');
    if (input) input.value = '';
    closeSuggestions();
    submitManual(picked.name, picked.product_id);
  }

  function onScanInput(value) {
    var q = String(value || '').trim();
    if (_suggestTimer) clearTimeout(_suggestTimer);
    if (!q || /^\d+$/.test(q) || /^grcy:/i.test(q)) {
      closeSuggestions();
      return;
    }
    var reqSeq = ++_suggestSeq;
    var reqMode = currentMode;
    _suggestTimer = setTimeout(async function () {
      try {
        var url = 'pending/products/suggest?q=' + encodeURIComponent(q)
          + '&mode=' + encodeURIComponent(reqMode) + '&limit=8';
        var r = await fetch(url);
        if (!r.ok || reqSeq !== _suggestSeq || reqMode !== currentMode) return;
        var data = await r.json();
        var items = (data && data.items) || [];
        var curInput = $('scanInput');
        if (!curInput || curInput.value.trim() !== q) return;
        suggestItems = items;
        suggestIdx = -1;
        renderSuggestions();
      } catch (e) { /* ignore */ }
    }, 150);
  }

  async function submitManual(name, productId) {
    name = String(name || '').trim();
    if (!name) return;
    flashHero();
    if (currentMode !== 'inventory') {
      showStatus('<span class="spinner-border spinner-border-sm me-1"></span>Working…', 'info');
    }
    var result;
    try {
      var payload = { name: name, mode: currentMode, quantity: 1, source: 'manual' };
      if (productId != null) payload.product_id = productId;
      if (currentMode === 'inventory' && selectedScanLocation) payload.location_key = selectedScanLocation;
      var r = await fetch('pending/manual', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      if (!r.ok) {
        var err = await r.json().catch(function () { return {}; });
        showStatus('Error: ' + PR.esc(err.detail || r.statusText), 'warning');
        return;
      }
      result = await r.json();
    } catch (e) {
      showStatus('Action failed: ' + PR.esc(String(e)), 'danger');
      return;
    }
    handleScanResult(name, result);
  }

  function submitScanInput() {
    if (suggestOpen && suggestIdx >= 0 && suggestItems[suggestIdx]) {
      pickSuggestion(suggestIdx);
      return;
    }
    var input = $('scanInput');
    if (!input) return;
    var val = input.value.trim();
    if (!val) return;
    input.value = '';
    closeSuggestions();
    if (isBarcodeLike(val)) {
      submitScan(val);
      return;
    }
    submitManual(val, null);
  }

  // --------------------------------------------------------------- audit --
  async function refreshAuditSummary() {
    var textEl = $('auditSummaryText');
    if (!textEl) return;
    try {
      var r = await fetch('audit/status');
      if (!r.ok) return;
      var s = await r.json();
      if (s && s.active) {
        var c = s.counts || {};
        textEl.innerHTML = 'Counting <strong>' + PR.esc(s.location || 'All areas') + '</strong>: '
          + (c.seen || 0) + '/' + (c.expected || 0) + ' seen, '
          + (c.missing || 0) + ' missing';
      } else {
        textEl.textContent = 'Scan any item to start counting.';
      }
    } catch (e) { /* ignore */ }
  }

  // ------------------------------------------------------- smart camera --
  // One button: opens live camera on HTTPS, or falls back to snapping a photo on HTTP.
  function triggerScanCamera() {
    if (hasLiveCamera && cameraScanner) {
      return cameraScanner.start({
        title: 'Camera · ' + MODE_META[currentMode].sub,
        onScan: submitScan,
        onError: function (message, type) {
          showStatus(PR.esc(message), type);
        },
      });
    }
    var photoInput = $('barcodePhotoInput');
    if (photoInput) photoInput.click();
  }

  async function decodeScanPhoto(input) {
    var file = input.files && input.files[0];
    if (!file || !cameraScanner) return;
    input.value = '';
    showStatus('<span class="spinner-border spinner-border-sm me-1"></span>Reading barcode…', 'info');
    try {
      await cameraScanner.loadDecoder();
      var decoder = new Html5Qrcode('reader', {
        formatsToSupport: [
          Html5QrcodeSupportedFormats.EAN_13, Html5QrcodeSupportedFormats.EAN_8,
          Html5QrcodeSupportedFormats.UPC_A, Html5QrcodeSupportedFormats.UPC_E,
          Html5QrcodeSupportedFormats.CODE_128, Html5QrcodeSupportedFormats.CODE_39,
          Html5QrcodeSupportedFormats.QR_CODE,
        ],
        verbose: false,
      });
      var result = await decoder.scanFileV2(file, false);
      await submitScan(result.decodedText);
    } catch (e) {
      showStatus('No barcode found in photo — try closer with less glare.', 'warning');
    }
  }

  // ------------------------------------------------------- keyboard wedge --
  (function () {
    var buf = '';
    var last = 0;
    var lastSubmitAt = 0;
    var GAP_MS = 300;
    var TRAILING_ENTER_MS = 250;
    document.addEventListener('keydown', function (e) {
      if (e.ctrlKey || e.altKey || e.metaKey) return;
      var ae = document.activeElement;
      var inField = ae && (ae.tagName === 'INPUT' || ae.tagName === 'TEXTAREA' || ae.tagName === 'SELECT');
      var now = Date.now();
      if (now - last > GAP_MS) buf = '';
      last = now;
      if (e.key === 'Enter') {
        if (!inField && buf.length >= 6) {
          var code = buf;
          buf = '';
          lastSubmitAt = now;
          submitScan(code);
          e.preventDefault();
          e.stopPropagation();
        } else if (!inField && now - lastSubmitAt < TRAILING_ENTER_MS) {
          // Suppress a trailing LF/Enter on CR+LF scanners so it never activates
          // whatever mode button or link currently holds focus.
          e.preventDefault();
          e.stopPropagation();
        }
        buf = '';
        return;
      }
      if (!inField && e.key === 'Tab' && buf.length >= 2) {
        // Prevent a scanner Tab suffix from walking focus across mode buttons.
        e.preventDefault();
        return;
      }
      if (e.key.length === 1) {
        if (!inField && e.key === ' ' && buf.length >= 1) {
          // Prevent a Space mid-burst from clicking a focused button.
          e.preventDefault();
        }
        buf += e.key;
      }
    });
  })();

  function initPage() {
    var isKiosk = false;
    try { isKiosk = localStorage.getItem('kioskMode') === 'true'; } catch (e) {}
    if (isKiosk) {
      var camBtn = $('startScanBtn');
      if (camBtn) camBtn.classList.add('d-none');
    }

    // Pointer clicks on the mode switcher shouldn't leave focus trapped on a mode
    // button where a stray scanner Enter/Space could switch modes mid-scan.
    var modeBar = $('modeSelector');
    if (modeBar) {
      modeBar.addEventListener('click', function (e) {
        if (e.detail > 0) {
          var btn = e.target && e.target.closest ? e.target.closest('button') : null;
          if (btn && typeof btn.blur === 'function') btn.blur();
        }
      });
    }

    var locBar = $('scanLocationBar');
    if (locBar) {
      locBar.addEventListener('click', function (e) {
        if (e.detail > 0) {
          var btn = e.target && e.target.closest ? e.target.closest('button') : null;
          if (btn && typeof btn.blur === 'function') btn.blur();
        }
      });
    }

    var expiryBar = $('expirySteppers');
    if (expiryBar) {
      expiryBar.addEventListener('click', function (e) {
        if (e.detail > 0) {
          var btn = e.target && e.target.closest ? e.target.closest('button') : null;
          if (btn && typeof btn.blur === 'function') btn.blur();
        }
      });
    }

    var input = $('scanInput');
    if (input) {
      input.addEventListener('keydown', function (e) {
        if (!suggestOpen || !suggestItems.length) return;
        if (e.key === 'ArrowDown') {
          e.preventDefault();
          suggestIdx = (suggestIdx + 1) % suggestItems.length;
          renderSuggestions();
        } else if (e.key === 'ArrowUp') {
          e.preventDefault();
          suggestIdx = suggestIdx <= 0 ? suggestItems.length - 1 : suggestIdx - 1;
          renderSuggestions();
        } else if (e.key === 'Escape') {
          e.preventDefault();
          closeSuggestions();
        }
      });
    }

    var menu = $('scanSuggestMenu');
    if (menu) {
      menu.addEventListener('mousedown', function (e) {
        // Keep focus on input during desktop click so blur doesn't race.
        e.preventDefault();
      });
      menu.addEventListener('click', function (e) {
        var btn = e.target && e.target.closest ? e.target.closest('[data-suggest-idx]') : null;
        if (!btn) return;
        var idx = parseInt(btn.getAttribute('data-suggest-idx'), 10);
        if (!isNaN(idx)) pickSuggestion(idx);
      });
    }

    var qeInput = $('quickEditName');
    if (qeInput) {
      qeInput.addEventListener('keydown', function (e) {
        if (!qeSuggestOpen || !qeSuggestItems.length) return;
        if (e.key === 'ArrowDown') {
          e.preventDefault();
          qeSuggestIdx = (qeSuggestIdx + 1) % qeSuggestItems.length;
          renderQuickEditSuggestions();
        } else if (e.key === 'ArrowUp') {
          e.preventDefault();
          qeSuggestIdx = qeSuggestIdx <= 0 ? qeSuggestItems.length - 1 : qeSuggestIdx - 1;
          renderQuickEditSuggestions();
        } else if (e.key === 'Escape') {
          e.preventDefault();
          closeQuickEditSuggestions();
        }
      });
    }

    var qeMenu = $('quickEditNameMenu');
    if (qeMenu) {
      qeMenu.addEventListener('mousedown', function (e) {
        e.preventDefault();
      });
      qeMenu.addEventListener('click', function (e) {
        var btn = e.target && e.target.closest ? e.target.closest('[data-qe-suggest-idx]') : null;
        if (!btn) return;
        var idx = parseInt(btn.getAttribute('data-qe-suggest-idx'), 10);
        if (!isNaN(idx)) pickQuickEditSuggestion(idx);
      });
    }

    document.addEventListener('click', function (e) {
      if (suggestOpen) {
        var col = input && input.closest ? input.closest('.scan-input-col') : null;
        if (col && e.target && !col.contains(e.target)) {
          closeSuggestions();
        }
      }
      if (qeSuggestOpen) {
        var qeWrap = qeInput && qeInput.closest ? qeInput.closest('.quick-edit-name-wrap') : null;
        if (qeWrap && e.target && !qeWrap.contains(e.target)) {
          closeQuickEditSuggestions();
        }
      }
    });

    applyScanMode(currentMode);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initPage);
  } else {
    initPage();
  }

  window.selectScanMode = selectScanMode;
  window.selectScanLocation = selectScanLocation;
  window.changeRecentRemoveReason = changeRecentRemoveReason;
  window.undoRemoveTransaction = undoRemoveTransaction;
  window.renameRecentShoppingItem = renameRecentShoppingItem;
  window.undoRecentShoppingItem = undoRecentShoppingItem;
  window.onScanInput = onScanInput;
  window.submitScanInput = submitScanInput;
  window.triggerScanCamera = triggerScanCamera;
  window.startScanCamera = triggerScanCamera;
  window.decodeScanPhoto = decodeScanPhoto;
  window.clearScanStatus = clearScanStatus;
  window.closeQuickEdit = closeQuickEdit;
  window.toggleQuickEditMore = toggleQuickEditMore;
  window.openPendingForEdit = openPendingForEdit;
  window.saveQuickEditField = saveQuickEditField;
  window.onQuickEditNameInput = onQuickEditNameInput;
  window.submitQuickEditName = submitQuickEditName;
  window.applySuggestedName = applySuggestedName;
  window.stepExpiry = stepExpiry;
  window.applyExpiryOffset = applyExpiryOffset;
  window.setQuickEditDateToday = setQuickEditDateToday;
  window.clearQuickEditDate = clearQuickEditDate;
  window.stepQuickEditQty = stepQuickEditQty;
  window.commitQuickEditItem = commitQuickEditItem;
  window.commitPendingItem = commitPendingItem;
  window.commitAllScanPending = commitAllScanPending;
  window.discardQuickEditItem = discardQuickEditItem;
  window.discardPendingItem = discardPendingItem;
  window.loadScanPending = loadScanPending;
})();
