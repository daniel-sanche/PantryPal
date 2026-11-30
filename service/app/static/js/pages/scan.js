// PantryPal Scan Home (/ui/scan) page logic.
// Barcode-Buddy-inspired scanner interface with shared mode syncing,
// keyboard-wedge & camera scanning, inline post-scan rename/expiry editing,
// and in-page Pending queue actions.
//
// Loaded with `defer` after kiosk-status.js and camera-barcode-scanner.js.
(function () {
  var cfgEl = document.getElementById('scan-home-config');
  var cfg = (cfgEl && cfgEl.dataset) || {};
  var DEMO_MODE = cfg.demo === '1';
  var cameraScanner = window.PR && window.PR.cameraBarcodeScanner;

  var MODES = ['inventory', 'consume', 'shopping', 'audit'];
  var MODE_META = {
    inventory: {
      pill: 'Add to stock',
      icon: 'bi-plus-circle',
      submit: 'Add',
      placeholder: 'Scan or type barcode to add...',
      sub: 'Scan with a barcode scanner, open the camera, or type a code below. Items save to Pending so you can rename and set expiration dates right here.',
      hint: 'Hardware & Bluetooth scanners work anywhere on this page.',
      inputMode: 'numeric',
      linkHref: 'ui/pending',
      linkLabel: 'Full Review',
    },
    consume: {
      pill: 'Remove from stock',
      icon: 'bi-dash-circle',
      submit: 'Remove',
      placeholder: 'Scan or type barcode to remove...',
      sub: 'Each scan removes 1 unit from your inventory immediately.',
      hint: 'Scan an item wrapper as you finish it — no extra taps needed.',
      inputMode: 'numeric',
      linkHref: 'ui/inventory',
      linkLabel: 'Open Inventory',
    },
    shopping: {
      pill: 'Shopping list',
      icon: 'bi-cart-plus',
      submit: 'Add',
      placeholder: 'Scan barcode or type item name (e.g. Olive oil)...',
      sub: 'Scan a barcode or type an item name to add it straight to your shopping list.',
      hint: 'Numbers scan as barcodes; words add by name.',
      inputMode: 'text',
      linkHref: 'ui/shopping',
      linkLabel: 'Open Shopping List',
    },
    audit: {
      pill: 'Audit stock',
      icon: 'bi-clipboard-check',
      submit: 'Count',
      placeholder: 'Scan or type barcode to count...',
      sub: 'Read-only stock count. Scans compare against your inventory without changing stock.',
      hint: 'Scanning starts a whole-pantry count automatically if none is active.',
      inputMode: 'numeric',
      linkHref: 'ui/audit',
      linkLabel: 'Open Audit View',
    },
  };

  var STORAGES = {
    refrigerated: 'Refrigerated',
    frozen: 'Frozen',
    room_temp: 'Room Temp',
    dry: 'Dry',
  };

  var currentMode = 'inventory';
  var pendingItems = [];          // newest-first list of pending item dicts
  var pendingById = new Map();    // id -> item dict
  var activeEditId = null;        // pending item currently open in #justScannedCard
  var localDirty = new Set();     // fields user edited on activeEditId during enrichment
  var recentByMode = { consume: [], shopping: [], audit: [] };
  var _enrichTimer = null;
  var _shoppingSuggestTimer = null;

  // -------------------------------------------------------------- helpers --
  function $(id) { return document.getElementById(id); }

  function showToast(msg, isErr) {
    var toastEl = $('scanToast');
    var msgEl = $('scanToastMsg');
    if (!toastEl || !msgEl) return;
    toastEl.className = 'toast align-items-center border-0 ' + (isErr ? 'text-bg-danger' : 'text-bg-success');
    msgEl.textContent = msg;
    if (window.bootstrap && window.bootstrap.Toast) {
      window.bootstrap.Toast.getOrCreateInstance(toastEl, { delay: 2600 }).show();
    }
  }

  function flashHero() {
    var hero = $('scanHero');
    if (!hero) return;
    hero.classList.remove('hero-flash');
    void hero.offsetWidth;
    hero.classList.add('hero-flash');
    setTimeout(function () { hero.classList.remove('hero-flash'); }, 550);
  }

  function showStatus(html, type, cameraTitle) {
    var el = $('scanStatus');
    if (el) {
      if (!html) {
        el.innerHTML = '';
      } else {
        el.innerHTML = '<div class="alert alert-' + type + ' py-2 px-3 small mb-0 d-flex align-items-center justify-content-between gap-2">'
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

  function localIsoOffset(days) {
    var d = new Date();
    d.setDate(d.getDate() + days);
    var y = d.getFullYear();
    var m = String(d.getMonth() + 1).padStart(2, '0');
    var day = String(d.getDate()).padStart(2, '0');
    return y + '-' + m + '-' + day;
  }

  function formatShortDate(iso) {
    if (!iso) return 'No expiry';
    var parts = String(iso).split('-');
    if (parts.length !== 3) return iso;
    var dt = new Date(Number(parts[0]), Number(parts[1]) - 1, Number(parts[2]));
    if (isNaN(dt.getTime())) return iso;
    return dt.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
  }

  function storageLabel(item) {
    if (item && item.grocy_location) return item.grocy_location;
    return STORAGES[item && item.storage_type] || (item && item.storage_type) || 'Refrigerated';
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

    var pillText = $('scanModePillText');
    if (pillText) pillText.textContent = meta.pill;
    var pillIcon = $('scanModePillIcon');
    if (pillIcon) pillIcon.className = 'bi ' + meta.icon;
    var sub = $('scanHeroSub');
    if (sub) sub.textContent = meta.sub;
    var submitLabel = $('scanSubmitLabel');
    if (submitLabel) submitLabel.textContent = meta.submit;
    var hint = $('scanInputHint');
    if (hint) hint.textContent = meta.hint;

    var input = $('scanInput');
    if (input) {
      input.placeholder = meta.placeholder;
      input.setAttribute('inputmode', meta.inputMode);
    }

    var isAdd = mode === 'inventory';
    var pendingSec = $('pendingQueueSection');
    var recentSec = $('recentActivitySection');
    var quickCard = $('justScannedCard');
    var auditBar = $('auditSummaryBar');

    if (pendingSec) pendingSec.classList.toggle('d-none', !isAdd);
    if (recentSec) recentSec.classList.toggle('d-none', isAdd);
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
      if (cameraScanner) cameraScanner.stop();
    }

    if (isAdd) {
      loadScanPending();
    } else {
      renderRecentActivity();
      if (mode === 'audit') refreshAuditSummary();
    }
  }

  async function selectScanMode(mode) {
    applyScanMode(mode);
    try {
      var r = await fetch('pending/scanner-mode', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode: mode }),
      });
      if (r.ok) {
        var state = await r.json();
        if (state && state.mode && state.mode !== currentMode) applyScanMode(state.mode);
      }
    } catch (e) { /* offline: poll will reconcile */ }
  }

  var _modeTick = null;
  function refreshMode() {
    if (!_modeTick) _modeTick = PR.poller(fetchMode);
    return _modeTick();
  }

  async function fetchMode(signal) {
    try {
      var r = await fetch('pending/scanner-mode', { signal: signal });
      if (!r.ok) return;
      var state = await r.json();
      if (state && state.mode && state.mode !== currentMode) applyScanMode(state.mode);
    } catch (e) { /* ignore */ }
  }

  window.addEventListener('pr-nav-signal', function () { refreshMode(); });

  if (window.PRKioskStatus) {
    window.PRKioskStatus.subscribe(function (s) {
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
      if (!r.ok) {
        if (r.status === 403) {
          var body = await r.json().catch(function () { return {}; });
          if (body && body.error === 'demo_read_only') scanPingStopped = true;
        }
        return;
      }
      var s = await r.json();
      var banner = $('scanner-live-banner');
      if (banner) banner.classList.toggle('d-none', !s.active);
    } catch (e) { /* transient */ }
  }

  pingScanSession();
  setInterval(pingScanSession, 10000);
  window.addEventListener('focus', pingScanSession);
  document.addEventListener('visibilitychange', function () {
    if (!document.hidden) pingScanSession();
  });

  // ---------------------------------------------------------- quick edit --
  function populateStorageSelect(item) {
    var sel = $('quickEditStorage');
    if (!sel) return;
    var html = '';
    if (item && item.grocy_location) {
      html += '<option value="grocy" selected>' + PR.esc(item.grocy_location) + '</option>';
    }
    Object.keys(STORAGES).forEach(function (k) {
      var selected = (!item || !item.grocy_location) && item && item.storage_type === k ? ' selected' : '';
      html += '<option value="' + k + '"' + selected + '>' + PR.esc(STORAGES[k]) + '</option>';
    });
    sel.innerHTML = html;
  }

  function renderQuickEdit(item, opts) {
    opts = opts || {};
    var card = $('justScannedCard');
    if (!card || !item || currentMode !== 'inventory') return;

    var isNewSelection = activeEditId !== item.id;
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
        badge.textContent = 'Needs name';
      } else {
        badge.className = 'badge text-bg-success';
        badge.textContent = 'Saved in Pending';
      }
    }

    var bc = $('quickEditBarcode');
    if (bc) bc.textContent = item.barcode ? 'Barcode ' + item.barcode : '';

    var notice = $('quickEditNotice');
    if (notice) {
      if (item.store_local) {
        notice.innerHTML = '<i class="bi bi-camera me-1"></i>This looks like a store scale sticker. Rename it below, or discard and use <a href="ui/add">Photo</a>.';
        notice.classList.remove('d-none');
      } else if (failed) {
        notice.innerHTML = '<i class="bi bi-exclamation-triangle me-1"></i>Barcode not recognized — type a product name below and it will save automatically.';
        notice.classList.remove('d-none');
      } else {
        notice.classList.add('d-none');
      }
    }

    var nameEl = $('quickEditName');
    if (nameEl && document.activeElement !== nameEl && !localDirty.has('name')) {
      nameEl.value = item.name || '';
      nameEl.classList.toggle('border-warning', failed);
    }

    var dateEl = $('quickEditDate');
    if (dateEl && document.activeElement !== dateEl && !localDirty.has('best_by_date')) {
      dateEl.value = item.best_by_date || '';
    }

    var originEl = $('quickEditDateOrigin');
    if (originEl) {
      if (!item.best_by_date) {
        originEl.textContent = 'No date set';
      } else if (item.best_by_source === 'default') {
        originEl.textContent = 'Estimated from shelf-life rules';
      } else if (item.best_by_source === 'llm') {
        originEl.textContent = 'Estimated by AI';
      } else {
        originEl.textContent = 'Custom date';
      }
    }

    var qtyEl = $('quickEditQty');
    if (qtyEl && document.activeElement !== qtyEl && !localDirty.has('quantity')) {
      qtyEl.value = item.quantity != null ? item.quantity : 1;
    }

    var storageEl = $('quickEditStorage');
    if (storageEl && document.activeElement !== storageEl && !localDirty.has('storage_type')) {
      populateStorageSelect(item);
    }

    renderPendingList();
  }

  function closeQuickEdit() {
    activeEditId = null;
    localDirty.clear();
    var card = $('justScannedCard');
    if (card) card.classList.add('d-none');
    renderPendingList();
  }

  function openPendingForEdit(id) {
    var item = pendingById.get(id);
    if (!item) return;
    renderQuickEdit(item, { heading: 'Editing pending item' });
    var card = $('justScannedCard');
    if (card && card.scrollIntoView) {
      card.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    }
  }

  async function saveQuickEditField(field, value, el) {
    if (!activeEditId) return;
    if (field === 'quantity' && (!isFinite(value) || value <= 0)) return;
    if (field === 'name' && !String(value || '').trim()) return;
    localDirty.add(field);
    var id = activeEditId;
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
      mergeItemIntoState(updated);
      if (el) {
        el.classList.add('field-saved');
        setTimeout(function () { el.classList.remove('field-saved'); }, 800);
      }
      // Clear localDirty for this field now that the server holds our value.
      localDirty.delete(field);
      if (activeEditId === id) {
        // If storage changed, server may have recomputed best_by_date — let it reflect.
        if (field === 'storage_type') localDirty.delete('best_by_date');
        renderQuickEdit(updated, { heading: $('quickEditHeading') ? $('quickEditHeading').textContent : 'Just scanned' });
      } else {
        renderPendingList();
      }
    } catch (e) {
      showToast('Could not save change: ' + (e.message || e), true);
    }
  }

  function applyExpiryOffset(days) {
    var iso = localIsoOffset(days);
    var dateEl = $('quickEditDate');
    if (dateEl) dateEl.value = iso;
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
    var listEl = $('scanPendingList');
    var emptyEl = $('scanPendingEmpty');
    var countEl = $('scanPendingCount');
    var commitAllBtn = $('scanCommitAllBtn');
    if (!listEl) return;

    var count = pendingItems.length;
    if (countEl) countEl.textContent = count;
    if (emptyEl) emptyEl.classList.toggle('d-none', count > 0);
    if (commitAllBtn) commitAllBtn.disabled = count === 0;
    refreshPendingBadge(count);

    if (count === 0) {
      listEl.innerHTML = '';
      return;
    }

    listEl.innerHTML = pendingItems.map(function (item) {
      var selected = item.id === activeEditId ? ' is-selected' : '';
      var badgeHtml = '';
      if (item.enriching) {
        badgeHtml = '<span class="badge text-bg-info"><span class="spinner-border spinner-border-sm me-1"></span>Looking up</span>';
      } else if (item.lookup_failed) {
        badgeHtml = '<span class="badge text-bg-warning"><i class="bi bi-exclamation-triangle me-1"></i>Needs name</span>';
      }
      var qtyTxt = (item.quantity != null ? item.quantity : 1) + (item.unit && item.unit !== 'item' ? ' ' + item.unit : '');
      var dateBadge = item.best_by_date
        ? '<span><i class="bi bi-calendar-event me-1"></i>' + PR.esc(formatShortDate(item.best_by_date)) + '</span>'
        : '<span class="opacity-75"><i class="bi bi-calendar me-1"></i>No expiry</span>';
      var actionBtns = DEMO_MODE ? '' : (
        '<button type="button" class="btn btn-sm btn-outline-success" title="Add to Inventory" '
        + 'aria-label="Add ' + PR.esc(item.name || 'item') + ' to inventory" '
        + 'data-on-click="commitPendingItem(' + item.id + ')">'
        + '<i class="bi bi-cloud-upload"></i></button>'
        + '<button type="button" class="btn btn-sm btn-outline-danger" title="Discard scan" '
        + 'aria-label="Discard ' + PR.esc(item.name || 'item') + '" '
        + 'data-on-click="discardPendingItem(' + item.id + ')">'
        + '<i class="bi bi-x-lg"></i></button>'
      );
      return '<div class="pending-row' + selected + '" id="scan-pending-row-' + item.id + '">'
        + '<div class="pending-row-main" role="button" tabindex="0" '
        + 'data-on-click="openPendingForEdit(' + item.id + ')" '
        + 'data-on-enter="openPendingForEdit(' + item.id + ')">'
        + '<div class="pending-row-title">'
        + '<span>' + PR.esc(item.name || 'Unnamed item') + '</span>'
        + badgeHtml
        + '</div>'
        + '<div class="pending-row-meta">'
        + '<span>Qty: ' + PR.esc(qtyTxt) + '</span>'
        + '<span>&middot;</span>'
        + '<span>' + PR.esc(storageLabel(item)) + '</span>'
        + '<span>&middot;</span>'
        + dateBadge
        + '</div>'
        + '</div>'
        + '<div class="pending-row-actions">'
        + '<button type="button" class="btn btn-sm btn-outline-secondary" title="Rename or set expiry" '
        + 'aria-label="Edit ' + PR.esc(item.name || 'item') + '" '
        + 'data-on-click="openPendingForEdit(' + item.id + ')">'
        + '<i class="bi bi-pencil"></i></button>'
        + actionBtns
        + '</div>'
        + '</div>';
    }).join('');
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
      // Newest first (highest id first) so just-scanned items stay on top.
      list.sort(function (a, b) { return (b.id || 0) - (a.id || 0); });
      pendingItems = list;
      pendingById = new Map(list.map(function (it) { return [it.id, it]; }));

      // Notify camera scanner toast when an earlier background lookup finishes.
      list.forEach(function (it) {
        if (prevEnriching.has(it.id) && !it.enriching && cameraScanner) {
          cameraScanner.queueResult(
            '<div>Barcode <strong>' + PR.esc(it.barcode || '') + '</strong></div>'
              + (it.lookup_failed ? 'Could not identify — rename it on the Scan screen.'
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
    var statusEl = $('scanPendingStatus');
    if (statusEl) {
      statusEl.classList.remove('d-none');
      statusEl.innerHTML = '<div class="alert alert-info py-1 px-2 small mb-2"><span class="spinner-border spinner-border-sm me-1"></span>Adding to inventory…</div>';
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
        showToast('Added ' + d.imported + ' item' + (d.imported === 1 ? '' : 's') + ' to inventory');
      } else if (statusEl) {
        statusEl.innerHTML = '<div class="alert alert-warning py-1 px-2 small mb-2">'
          + d.imported + ' imported, ' + errs.length + ' failed: '
          + errs.map(function (x) { return PR.esc(x.error); }).join('; ')
          + '</div>';
      }
      if (ids && activeEditId != null && ids.indexOf(activeEditId) !== -1) {
        closeQuickEdit();
      } else if (!ids) {
        closeQuickEdit();
      }
      await loadScanPending();
    } catch (e) {
      if (statusEl) {
        statusEl.innerHTML = '<div class="alert alert-danger py-1 px-2 small mb-2">Commit failed: ' + PR.esc(e.message || String(e)) + '</div>';
      }
    }
  }

  function commitQuickEditItem() {
    if (activeEditId != null) commitPendingIds([activeEditId]);
  }

  function commitPendingItem(id) {
    commitPendingIds([id]);
  }

  function commitAllScanPending() {
    commitPendingIds(null);
  }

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
      showToast('Scan discarded');
    } catch (e) {
      showToast('Could not discard: ' + (e.message || e), true);
    }
  }

  function discardQuickEditItem() {
    if (activeEditId != null) discardPendingItem(activeEditId);
  }

  // ------------------------------------------------------- recent activity --
  function addRecent(mode, iconClass, text) {
    if (!recentByMode[mode]) recentByMode[mode] = [];
    recentByMode[mode].unshift({ icon: iconClass, text: text, time: formatTimeNow() });
    if (recentByMode[mode].length > 15) recentByMode[mode].length = 15;
    if (currentMode === mode) renderRecentActivity();
  }

  function renderRecentActivity() {
    var listEl = $('recentActivityList');
    var emptyEl = $('recentActivityEmpty');
    if (!listEl || !emptyEl) return;
    var items = recentByMode[currentMode] || [];
    emptyEl.classList.toggle('d-none', items.length > 0);
    listEl.innerHTML = items.map(function (entry) {
      return '<li class="list-group-item d-flex align-items-center justify-content-between gap-2 bg-transparent">'
        + '<span><i class="bi ' + PR.esc(entry.icon) + ' me-2"></i>' + entry.text + '</span>'
        + '<span class="small text-secondary">' + PR.esc(entry.time) + '</span>'
        + '</li>';
    }).join('');
  }

  // ------------------------------------------------------------------ scan --
  async function submitScan(code) {
    code = String(code || '').trim();
    if (!code) return;
    flashHero();
    showStatus('<span class="spinner-border spinner-border-sm me-1"></span>Working…', 'info');
    var result;
    try {
      var r = await fetch('pending/scan', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ barcode: code, quantity: 1, source: 'scanner' }),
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

  function handleScanResult(code, result) {
    switch (result.status) {
      case 'queued':
      case 'merged':
        handleInventoryScan(result);
        break;
      case 'consumed':
        showStatus(
          result.message ? PR.esc(result.message)
            : 'Removed <strong>' + PR.esc(result.name || code) + '</strong> (1 off stock)',
          'success'
        );
        if (result.log_offer) offerLogAsEaten(result.log_offer);
        addRecent('consume', 'bi-check-circle text-success', '<strong>' + PR.esc(result.name || code) + '</strong> removed');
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
        showStatus('Added <strong>' + PR.esc(result.name || code) + '</strong> to the shopping list', 'success');
        addRecent('shopping', 'bi-cart-plus text-primary', '<strong>' + PR.esc(result.name || code) + '</strong>');
        break;
      case 'shopping_failed':
        showStatus('Could not add <strong>' + PR.esc(result.name || code) + '</strong>: ' + PR.esc(result.error || ''), 'warning');
        break;
      case 'matched':
        showStatus('<strong>' + PR.esc(result.name || code) + '</strong> matched (count ' + result.count + ')', 'success');
        addRecent('audit', 'bi-check-circle text-success', '<strong>' + PR.esc(result.name || code) + '</strong> &middot; count ' + result.count);
        refreshAuditSummary();
        break;
      case 'unexpected':
        showStatus('<strong>' + PR.esc(result.name || code) + '</strong> is unexpected here (count ' + result.count + ')', 'warning');
        addRecent('audit', 'bi-exclamation-circle text-warning', '<strong>' + PR.esc(result.name || code) + '</strong> &middot; unexpected (' + result.count + ')');
        refreshAuditSummary();
        break;
      case 'no_audit_session':
        showStatus('No audit in progress. Open the audit view to pick a location.', 'warning');
        refreshAuditSummary();
        break;
      case 'rejected':
        showStatus('That scan looked like several barcodes run together; try again.', 'warning');
        break;
      default:
        handleInventoryScan(result);
    }
  }

  function handleInventoryScan(result) {
    var item = result.item || {};
    var enriching = !!(result.enriching || item.enriching);
    var merged = result.status === 'merged';
    if (item.id != null) {
      item.enriching = enriching;
      mergeItemIntoState(item);
      if (currentMode === 'inventory') {
        renderQuickEdit(item, { heading: merged ? 'Quantity bumped' : 'Just scanned' });
      }
      if (enriching) ensureEnrichPoll();
    }
    showStatus(
      enriching
        ? '<span class="spinner-border spinner-border-sm me-1"></span>Saved <strong>' + PR.esc(item.barcode || '') + '</strong>, looking up…'
        : (merged
            ? '<strong>' + PR.esc(item.name || '') + '</strong> (quantity bumped to ' + PR.esc(item.quantity) + ')'
            : 'Saved to Pending: <strong>' + PR.esc(item.name || '') + '</strong>'),
      'success',
      enriching ? 'Barcode saved' : undefined
    );
    renderPendingList();
  }

  function offerLinkAndConsume(result) {
    var status = $('scanStatus');
    if (!status) return;
    var name = (result.suggestion && result.suggestion.name) || result.barcode;
    if (cameraScanner) {
      cameraScanner.showToast('Close the camera to review the suggested product. Nothing was removed yet.', 'warning');
    }
    status.innerHTML = '';
    var box = document.createElement('div');
    box.className = 'alert alert-warning py-2 px-3 mb-0 small';
    var msg = document.createElement('div');
    msg.innerHTML = 'This barcode is not linked to a product yet. Link it to <strong>' + PR.esc(name) + '</strong> and remove 1?';
    var row = document.createElement('div');
    row.className = 'mt-2 d-flex gap-2 flex-wrap';
    var yes = document.createElement('button');
    yes.type = 'button';
    yes.className = 'btn btn-sm btn-warning';
    yes.innerHTML = '<i class="bi bi-link-45deg me-1"></i>Link and remove';
    var no = document.createElement('button');
    no.type = 'button';
    no.className = 'btn btn-sm btn-outline-secondary';
    no.textContent = 'Cancel';
    row.appendChild(yes);
    row.appendChild(no);
    box.appendChild(msg);
    box.appendChild(row);
    status.appendChild(box);
    no.addEventListener('click', function () {
      showStatus('Nothing was removed.', 'secondary');
    });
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
          showStatus('Linked and removed <strong>' + PR.esc(reply.name || name) + '</strong>', 'success');
          if (reply.log_offer) offerLogAsEaten(reply.log_offer);
          addRecent('consume', 'bi-check-circle text-success', '<strong>' + PR.esc(reply.name || name) + '</strong> linked &amp; removed');
        } else {
          showStatus('Could not remove <strong>' + PR.esc(reply.name || name) + '</strong>: ' + PR.esc(reply.error || 'no stock'), 'warning');
        }
      } catch (e) {
        yes.disabled = false;
        no.disabled = false;
        showStatus('Could not link barcode: ' + PR.esc(e.message || String(e)), 'warning');
      }
    });
  }

  function offerLogAsEaten(offer) {
    var status = $('scanStatus');
    if (!status || !offer || offer.calories == null) return;
    var wrap = document.createElement('div');
    wrap.className = 'mt-2';
    var btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'btn btn-sm btn-outline-success';
    btn.innerHTML = '<i class="bi bi-heart-pulse me-1"></i>Log as eaten: ' + Math.round(offer.calories) + ' kcal'
      + (offer.basis ? ' <span class="text-secondary">(' + PR.esc(offer.basis) + ')</span>' : '');
    var note = document.createElement('span');
    btn.addEventListener('click', async function () {
      btn.disabled = true;
      try {
        var r = await fetch('nutrition/log', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            name: offer.name,
            servings: 1,
            calories: offer.calories,
            protein: offer.protein,
            carbs: offer.carbs,
            fat: offer.fat,
            source: 'barcode',
          }),
        });
        if (!r.ok) {
          var err = await r.json().catch(function () { return {}; });
          throw new Error(err.detail || r.statusText);
        }
        wrap.innerHTML = '<span class="text-success small"><i class="bi bi-check2-circle me-1"></i>'
          + PR.esc(offer.name) + ' added to today\'s journal.</span>';
      } catch (e) {
        btn.disabled = false;
        note.innerHTML = '<span class="text-warning small ms-2">Could not log: ' + PR.esc(e.message || String(e)) + '</span>';
      }
    });
    wrap.appendChild(btn);
    wrap.appendChild(note);
    status.appendChild(wrap);
  }

  // ------------------------------------------------ unified input actions --
  function onScanInput(value) {
    if (currentMode !== 'shopping') return;
    var q = String(value || '').trim();
    if (_shoppingSuggestTimer) clearTimeout(_shoppingSuggestTimer);
    var list = $('shoppingNameSuggestions');
    if (!list) return;
    if (q.length < 2 || /^\d+$/.test(q)) { list.innerHTML = ''; return; }
    _shoppingSuggestTimer = setTimeout(async function () {
      try {
        var r = await fetch('mealie/foods/suggest?q=' + encodeURIComponent(q));
        if (!r.ok) return;
        var data = await r.json();
        var names = (data && data.suggestions) || [];
        list.innerHTML = names.map(function (n) {
          return '<option value="' + PR.esc(n) + '"></option>';
        }).join('');
      } catch (e) { /* fail soft */ }
    }, 250);
  }

  async function addShoppingByName(note) {
    flashHero();
    showStatus('<span class="spinner-border spinner-border-sm me-1"></span>Adding…', 'info');
    try {
      var lr = await fetch('mealie/shopping');
      if (!lr.ok) throw new Error('shopping list unavailable');
      var data = await lr.json();
      if (data.error) throw new Error(data.error);
      var listId = data.list && data.list.id;
      if (!listId) throw new Error('no shopping list yet');
      var r = await fetch('mealie/shopping/items', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ list_id: listId, note: note }),
      });
      if (!r.ok) {
        var err = await r.json().catch(function () { return {}; });
        throw new Error(err.detail || r.statusText);
      }
      showStatus('Added <strong>' + PR.esc(note) + '</strong> to the shopping list', 'success');
      addRecent('shopping', 'bi-cart-plus text-primary', '<strong>' + PR.esc(note) + '</strong>');
    } catch (e) {
      showStatus('Could not add item: ' + PR.esc(e.message || String(e)), 'warning');
    }
  }

  function submitScanInput() {
    var input = $('scanInput');
    if (!input) return;
    var val = input.value.trim();
    if (!val) return;
    input.value = '';
    if (currentMode === 'shopping' && !/^\d{6,}$/.test(val)) {
      addShoppingByName(val);
      return;
    }
    submitScan(val);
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
          + (c.seen || 0) + ' of ' + (c.expected || 0) + ' seen, '
          + (c.missing || 0) + ' missing, ' + (c.unexpected || 0) + ' unexpected';
      } else {
        textEl.textContent = 'No audit running yet. Scan any item to count the whole pantry, or pick a location.';
      }
    } catch (e) { /* ignore */ }
  }

  // ------------------------------------------------------- camera / photo --
  function startScanCamera() {
    if (!cameraScanner) return;
    return cameraScanner.start({
      title: 'Camera Scanner · ' + MODE_META[currentMode].pill,
      onScan: submitScan,
      onError: function (message, type) {
        showStatus(PR.esc(message) + (type === 'warning' ? ' Use the input box or snap a photo instead.' : ''), type);
      },
    });
  }

  async function decodeScanPhoto(input) {
    var file = input.files && input.files[0];
    if (!file || !cameraScanner) return;
    input.value = '';
    showStatus('<span class="spinner-border spinner-border-sm me-1"></span>Decoding barcode…', 'info');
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
      showStatus('No barcode found in photo. Get closer, fill the frame, and avoid glare.', 'warning');
    }
  }

  // ------------------------------------------------------- keyboard wedge --
  // Capture rapid scanner bursts anywhere on the page (when not typing in a field).
  (function () {
    var buf = '';
    var last = 0;
    var GAP_MS = 300;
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
          submitScan(code);
          e.preventDefault();
        }
        buf = '';
        return;
      }
      if (e.key.length === 1) buf += e.key;
    });
  })();

  // --------------------------------------------------------- client init --
  function initPage() {
    var hasCamera = !!(navigator.mediaDevices && navigator.mediaDevices.getUserMedia);
    if (!hasCamera) {
      var camBtn = $('startScanBtn');
      if (camBtn) camBtn.classList.add('d-none');
    }
    var isKiosk = false;
    try { isKiosk = localStorage.getItem('kioskMode') === 'true'; } catch (e) {}
    if (isKiosk) {
      var controls = $('camera-scan-controls');
      if (controls) controls.classList.add('d-none');
    }
    applyScanMode(currentMode);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initPage);
  } else {
    initPage();
  }

  // Register actions for lib/dom.js data-on-* handlers
  window.selectScanMode = selectScanMode;
  window.onScanInput = onScanInput;
  window.submitScanInput = submitScanInput;
  window.startScanCamera = startScanCamera;
  window.decodeScanPhoto = decodeScanPhoto;
  window.clearScanStatus = clearScanStatus;
  window.closeQuickEdit = closeQuickEdit;
  window.openPendingForEdit = openPendingForEdit;
  window.saveQuickEditField = saveQuickEditField;
  window.applyExpiryOffset = applyExpiryOffset;
  window.clearQuickEditDate = clearQuickEditDate;
  window.stepQuickEditQty = stepQuickEditQty;
  window.commitQuickEditItem = commitQuickEditItem;
  window.commitPendingItem = commitPendingItem;
  window.commitAllScanPending = commitAllScanPending;
  window.discardQuickEditItem = discardQuickEditItem;
  window.discardPendingItem = discardPendingItem;
  window.loadScanPending = loadScanPending;
})();
