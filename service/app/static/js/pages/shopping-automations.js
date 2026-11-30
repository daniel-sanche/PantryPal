// Pantry Pal Shopping Automations (templates/shopping_automations.html).
(function () {
  'use strict';

  var DATA = JSON.parse(document.getElementById('sa-data').textContent);
  var rules = [];
  var stores = [];
  var defaultListId = '';
  var activeFilter = 'all';

  var acTimer = null;
  var acSeq = 0;
  var acMatches = [];
  var acIdx = -1;

  // Per-row autocomplete state: ruleId -> { timer, seq, matches, idx }
  var rowAcState = {};
  var suppressBlurRuleId = null;
  var suppressBlurTimer = null;

  function $(id) { return document.getElementById(id); }

  function pad2(n) { return n < 10 ? '0' + n : String(n); }
  function todayIso() {
    var d = new Date();
    return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate());
  }

  function showMsg(text, kind) {
    var el = $('sa-msg');
    if (!el) return;
    if (!text) { el.classList.add('d-none'); el.textContent = ''; return; }
    el.className = 'alert alert-' + (kind || 'info') + ' py-2 px-3 small';
    el.textContent = text;
    el.classList.remove('d-none');
  }

  function storeNameById(lid) {
    var s = stores.find(function (x) { return String(x.id) === String(lid); });
    return s ? s.name : ('List #' + lid);
  }

  function populateNewStoreSelect() {
    var sel = $('sa-new-store');
    if (!sel) return;
    var prev = sel.value;
    sel.innerHTML = stores.map(function (s) {
      return '<option value="' + PR.esc(s.id) + '">' + PR.esc(s.name) + '</option>';
    }).join('');
    if (prev && stores.some(function (s) { return String(s.id) === prev; })) {
      sel.value = prev;
    } else if (activeFilter !== 'all' && stores.some(function (s) { return String(s.id) === activeFilter; })) {
      sel.value = activeFilter;
    } else if (defaultListId && stores.some(function (s) { return String(s.id) === defaultListId; })) {
      sel.value = defaultListId;
    }
  }

  function renderFilterTabs() {
    var el = $('sa-store-tabs');
    if (!el) return;
    if (stores.length <= 1 || !rules.length) {
      el.classList.add('d-none');
      return;
    }
    var pills = stores.map(function (s) {
      var lid = String(s.id);
      var count = rules.filter(function (r) { return String(r.list_id) === lid; }).length;
      var active = activeFilter === lid;
      return '<button type="button" role="tab" aria-selected="' + (active ? 'true' : 'false') + '" '
        + 'class="btn btn-sm sa-tab ' + (active ? 'btn-primary' : 'btn-outline-secondary') + '" '
        + 'data-on-click="saSelectFilter(' + PR.escAttrJs(lid) + ')">'
        + '<i class="bi bi-shop me-1"></i>' + PR.esc(s.name) + ' <span class="opacity-75 ms-1">' + count + '</span>'
        + '</button>';
    });
    var allActive = activeFilter === 'all';
    pills.push(
      '<button type="button" role="tab" aria-selected="' + (allActive ? 'true' : 'false') + '" '
      + 'class="btn btn-sm sa-tab ' + (allActive ? 'btn-primary' : 'btn-outline-secondary') + '" '
      + 'data-on-click="saSelectFilter(\'all\')">'
      + 'All stores <span class="opacity-75 ms-1">' + rules.length + '</span>'
      + '</button>'
    );
    el.innerHTML = pills.join('');
    el.classList.remove('d-none');
  }

  function renderRules() {
    var wrap = $('sa-rules-wrap');
    if (!wrap) return;
    renderFilterTabs();

    var visible = activeFilter === 'all'
      ? rules
      : rules.filter(function (r) { return String(r.list_id) === activeFilter; });

    if (!visible.length) {
      wrap.innerHTML = '<div class="text-secondary small p-4 border rounded text-center">'
        + (rules.length
          ? 'No automation rules for this store yet.'
          : 'No shopping automations yet. Add a recurring item above (like Milk every 1 week or Paper Towels every 3 weeks).')
        + '</div>';
      return;
    }

    var today = todayIso();
    var storeOptionsHtml = function (selectedId) {
      return stores.map(function (s) {
        var sel = String(s.id) === String(selectedId) ? ' selected' : '';
        return '<option value="' + PR.esc(s.id) + '"' + sel + '>' + PR.esc(s.name) + '</option>';
      }).join('');
    };

    var rowsHtml = visible.map(function (r) {
      var isOnce = r.interval_unit === 'once' || !!r.one_shot;
      var isDue = r.enabled && (!r.next_run_date || r.next_run_date <= today);
      var isCompletedOnce = isOnce && !r.enabled && !!r.last_added_at;
      var metaParts = [];
      if (isCompletedOnce) {
        metaParts.push('Added ' + r.last_added_at);
      } else {
        if (isOnce) metaParts.push('One-time');
        if (r.last_added_at) metaParts.push('Last added ' + r.last_added_at);
      }
      var hasMeta = isDue || isCompletedOnce || metaParts.length > 0;
      var metaHtml = hasMeta
        ? '<div class="sa-rule-meta">'
          + (isCompletedOnce ? '<span class="badge text-bg-success sa-due-badge me-1">Done</span>' : '')
          + (!isCompletedOnce && isDue ? '<span class="badge text-bg-info sa-due-badge me-1">Due</span>' : '')
          + PR.esc(metaParts.join(' · '))
          + '</div>'
        : '';

      var schedHtml = isOnce
        ? '<div>'
          + '<select class="form-select form-select-sm" aria-label="Schedule frequency" '
          + 'data-on-change="saUpdateField(' + r.id + ', \'interval_unit\', this.value)">'
          + '<option value="once" selected>Once (one-time)</option>'
          + '<option value="days">Repeat every days</option>'
          + '<option value="weeks">Repeat every weeks</option>'
          + '</select>'
          + '</div>'
        : '<div class="input-group input-group-sm">'
          + '<span class="input-group-text">Every</span>'
          + '<input type="number" class="form-control text-center" min="1" max="365" value="' + r.interval_value + '" '
          + 'inputmode="numeric" aria-label="Interval count" '
          + 'data-on-change="saUpdateField(' + r.id + ', \'interval_value\', this.value)">'
          + '<select class="form-select" aria-label="Interval unit" '
          + 'data-on-change="saUpdateField(' + r.id + ', \'interval_unit\', this.value)">'
          + '<option value="days"' + (r.interval_unit === 'days' ? ' selected' : '') + '>days</option>'
          + '<option value="weeks"' + (r.interval_unit === 'weeks' ? ' selected' : '') + '>weeks</option>'
          + '<option value="once">once</option>'
          + '</select>'
          + '</div>';

      return '<div class="list-group-item sa-rule-row ' + (r.enabled ? '' : 'sa-paused') + '" data-rule-id="' + r.id + '">'
        + '<div class="form-check form-switch mb-0">'
        + '<input class="form-check-input" type="checkbox" role="switch" ' + (r.enabled ? 'checked' : '')
        + ' aria-label="Enable ' + PR.esc(r.item_name) + '"'
        + ' data-on-change="saUpdateField(' + r.id + ', \'enabled\', this.checked)">'
        + '</div>'

        + '<div class="min-width-0">'
        + '<div class="sa-ac-wrap" data-sa-row-ac="' + r.id + '">'
        + '<input type="text" class="form-control form-control-sm fw-semibold" id="sa-row-item-' + r.id + '" '
        + 'value="' + PR.esc(r.item_name) + '" autocomplete="off" '
        + 'role="combobox" aria-autocomplete="list" aria-expanded="false" aria-controls="sa-row-ac-' + r.id + '" '
        + 'aria-label="Item name" data-sa-rule-id="' + r.id + '" '
        + 'data-on-input="saSuggestRow(' + r.id + ', this.value)" '
        + 'data-on-change="saRowItemChange(' + r.id + ', this)" '
        + 'data-on-enter="saRowItemEnter(' + r.id + ', this)">'
        + '<div id="sa-row-ac-' + r.id + '" class="sa-ac-menu list-group shadow d-none" role="listbox"></div>'
        + '</div>'
        + '</div>'

        + '<div>'
        + '<select class="form-select form-select-sm" aria-label="Target store" '
        + 'data-on-change="saUpdateField(' + r.id + ', \'list_id\', this.value)">'
        + storeOptionsHtml(r.list_id)
        + '</select>'
        + '</div>'

        + schedHtml

        + '<div>'
        + '<input type="date" class="form-control form-control-sm" value="' + PR.esc(r.next_run_date || today) + '" '
        + 'aria-label="' + (isOnce ? 'Scheduled date' : 'Next run date') + '" title="' + (isOnce ? 'Date to add item' : 'Next scheduled date') + '" '
        + 'data-on-change="saUpdateField(' + r.id + ', \'next_run_date\', this.value)">'
        + '</div>'

        + '<div class="d-flex gap-1 justify-content-end">'
        + '<button type="button" class="btn btn-sm btn-outline-primary btn-icon" '
        + 'data-on-click="saRunOne(' + r.id + ', this)" title="Add to ' + PR.esc(storeNameById(r.list_id)) + ' now">'
        + '<i class="bi bi-play-fill"></i></button>'
        + '<button type="button" class="btn btn-sm btn-outline-danger btn-icon" '
        + 'data-on-click="saDeleteRule(' + r.id + ')" title="Delete rule">'
        + '<i class="bi bi-trash"></i></button>'
        + '</div>'
        + metaHtml
        + '</div>';
    }).join('');

    wrap.innerHTML = '<div class="card sa-rule-card"><div class="list-group list-group-flush">' + rowsHtml + '</div></div>';
  }

  async function loadAll() {
    if (DATA.backend !== 'grocy') return;
    try {
      var r = await fetch('mealie/shopping/automations');
      if (!r.ok) throw new Error(await prErrText(r));
      var d = await r.json();
      if (d.error) showMsg('Grocy warning: ' + d.error, 'warning');
      stores = d.lists || [];
      defaultListId = String(d.default_list_id || '');
      rules = d.rules || [];
      populateNewStoreSelect();
      renderRules();
    } catch (e) {
      showMsg('Could not load automations: ' + (e.message || e), 'danger');
    }
  }

  // ── Autocomplete ──────────────────────────────────────────────────────────
  function closeAc() {
    clearTimeout(acTimer);
    acMatches = [];
    acIdx = -1;
    var menu = $('sa-ac-menu');
    var input = $('sa-new-item');
    if (menu) { menu.classList.add('d-none'); menu.innerHTML = ''; }
    if (input) input.setAttribute('aria-expanded', 'false');
  }

  function renderAc() {
    var menu = $('sa-ac-menu');
    var input = $('sa-new-item');
    if (!menu || !input) return;
    if (!acMatches.length) { closeAc(); return; }
    menu.innerHTML = acMatches.map(function (name, idx) {
      return '<button type="button" role="option" aria-selected="' + (idx === acIdx ? 'true' : 'false') + '" '
        + 'class="list-group-item list-group-item-action sa-ac-item ' + (idx === acIdx ? 'active' : '') + '" '
        + 'data-on-click="saPickSuggestion(' + PR.escAttrJs(name) + ')">'
        + '<i class="bi bi-box-seam text-info flex-shrink-0"></i>'
        + '<span class="text-truncate">' + PR.esc(name) + '</span>'
        + '</button>';
    }).join('');
    menu.classList.remove('d-none');
    input.setAttribute('aria-expanded', 'true');
  }

  function saPickSuggestion(name) {
    var input = $('sa-new-item');
    if (input) input.value = name;
    closeAc();
  }

  function saSuggest(q) {
    clearTimeout(acTimer);
    q = String(q || '').trim();
    if (!q) { closeAc(); return; }
    var seq = ++acSeq;
    acTimer = setTimeout(async function () {
      try {
        var r = await fetch('mealie/foods/suggest?limit=10&q=' + encodeURIComponent(q));
        if (!r.ok || seq !== acSeq) return;
        var d = await r.json();
        if (seq !== acSeq) return;
        acMatches = (d.suggestions || []).filter(Boolean);
        acIdx = -1;
        renderAc();
      } catch (_) {}
    }, 120);
  }

  // ── Per-Row Autocomplete ──────────────────────────────────────────────────
  function getRowAc(ruleId) {
    var k = String(ruleId);
    if (!rowAcState[k]) rowAcState[k] = { timer: null, seq: 0, matches: [], idx: -1 };
    return rowAcState[k];
  }

  function closeRowAc(ruleId) {
    var st = getRowAc(ruleId);
    clearTimeout(st.timer);
    st.matches = [];
    st.idx = -1;
    var menu = $('sa-row-ac-' + ruleId);
    var input = $('sa-row-item-' + ruleId);
    if (menu) { menu.classList.add('d-none'); menu.innerHTML = ''; }
    if (input) {
      input.setAttribute('aria-expanded', 'false');
      var row = input.closest('.sa-rule-row');
      if (row) row.classList.remove('sa-row-ac-open');
    }
  }

  function closeAllRowAc() {
    Object.keys(rowAcState).forEach(closeRowAc);
  }

  function renderRowAc(ruleId) {
    var st = getRowAc(ruleId);
    var menu = $('sa-row-ac-' + ruleId);
    var input = $('sa-row-item-' + ruleId);
    if (!menu || !input) return;
    if (!st.matches.length) { closeRowAc(ruleId); return; }
    menu.innerHTML = st.matches.map(function (name, idx) {
      return '<button type="button" role="option" aria-selected="' + (idx === st.idx ? 'true' : 'false') + '" '
        + 'class="list-group-item list-group-item-action sa-ac-item ' + (idx === st.idx ? 'active' : '') + '" '
        + 'data-sa-pick-rule="' + ruleId + '" '
        + 'data-on-click="saPickRowSuggestion(' + ruleId + ', ' + PR.escAttrJs(name) + ')">'
        + '<i class="bi bi-box-seam text-info flex-shrink-0"></i>'
        + '<span class="text-truncate">' + PR.esc(name) + '</span>'
        + '</button>';
    }).join('');
    menu.classList.remove('d-none');
    input.setAttribute('aria-expanded', 'true');
    var row = input.closest('.sa-rule-row');
    if (row) row.classList.add('sa-row-ac-open');
  }

  function saSuggestRow(ruleId, q) {
    var st = getRowAc(ruleId);
    clearTimeout(st.timer);
    q = String(q || '').trim();
    if (!q) { closeRowAc(ruleId); return; }
    var seq = ++st.seq;
    st.timer = setTimeout(async function () {
      try {
        var r = await fetch('mealie/foods/suggest?limit=10&q=' + encodeURIComponent(q));
        if (!r.ok || seq !== st.seq) return;
        var d = await r.json();
        if (seq !== st.seq) return;
        st.matches = (d.suggestions || []).filter(Boolean);
        st.idx = -1;
        renderRowAc(ruleId);
      } catch (_) {}
    }, 120);
  }

  function saPickRowSuggestion(ruleId, name) {
    suppressBlurRuleId = null;
    clearTimeout(suppressBlurTimer);
    var input = $('sa-row-item-' + ruleId);
    if (input) input.value = name;
    closeRowAc(ruleId);
    saUpdateField(ruleId, 'item_name', name);
  }

  function saRowItemChange(ruleId, inputEl) {
    if (String(suppressBlurRuleId) === String(ruleId)) return;
    closeRowAc(ruleId);
    if (!inputEl) return;
    saUpdateField(ruleId, 'item_name', inputEl.value);
  }

  function saRowItemEnter(ruleId, inputEl) {
    var st = getRowAc(ruleId);
    if (st.matches.length && st.idx >= 0) {
      saPickRowSuggestion(ruleId, st.matches[st.idx]);
      return;
    }
    closeRowAc(ruleId);
    if (inputEl) inputEl.blur();
  }

  // ── Actions ───────────────────────────────────────────────────────────────
  function saSelectFilter(key) {
    activeFilter = String(key);
    populateNewStoreSelect();
    renderRules();
  }

  function saNewUnitChanged(unit) {
    var isOnce = unit === 'once';
    var iv = $('sa-new-interval');
    var schedLbl = $('sa-new-sched-label');
    var nextLbl = $('sa-new-next-label');
    if (iv) {
      iv.classList.toggle('d-none', isOnce);
      iv.required = !isOnce;
    }
    if (schedLbl) schedLbl.textContent = isOnce ? 'Schedule' : 'Every';
    if (nextLbl) nextLbl.textContent = isOnce ? 'Add on' : 'Next run';
  }

  async function saCreateRule(ev) {
    ev.preventDefault();
    closeAc();
    var name = ($('sa-new-item').value || '').trim();
    var listId = $('sa-new-store').value;
    var intervalUnit = $('sa-new-unit').value || 'weeks';
    var intervalValue = intervalUnit === 'once' ? 1 : (parseInt($('sa-new-interval').value, 10) || 1);
    var nextRunDate = $('sa-new-next').value || todayIso();
    if (!name || !listId) return;

    var btn = $('sa-add-btn');
    btn.disabled = true;
    try {
      var r = await fetch('mealie/shopping/automations', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          item_name: name,
          list_id: listId,
          interval_value: intervalValue,
          interval_unit: intervalUnit,
          next_run_date: nextRunDate,
        }),
      });
      var d = await r.json();
      if (!r.ok) throw new Error(d.detail || d.message || r.statusText);
      $('sa-new-item').value = '';
      var verb = intervalUnit === 'once' ? 'Scheduled one-time add for' : 'Added automation for';
      showMsg(verb + ' "' + name + '" → ' + storeNameById(listId) + '.', 'success');
      await loadAll();
      $('sa-new-item').focus();
    } catch (e) {
      showMsg('Could not add rule: ' + (e.message || e), 'danger');
    } finally {
      btn.disabled = false;
    }
  }

  async function saUpdateField(ruleId, field, value) {
    var payload = {};
    payload[field] = field === 'interval_value' ? (parseInt(value, 10) || 1) : value;
    try {
      var r = await fetch('mealie/shopping/automations/' + ruleId, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      var d = await r.json();
      if (!r.ok) throw new Error(d.detail || d.message || r.statusText);
      showMsg('');
      await loadAll();
    } catch (e) {
      showMsg('Could not update rule: ' + (e.message || e), 'danger');
      await loadAll();
    }
  }

  async function saDeleteRule(ruleId) {
    try {
      var r = await fetch('mealie/shopping/automations/' + ruleId, { method: 'DELETE' });
      if (!r.ok) throw new Error(await prErrText(r));
      showMsg('');
      await loadAll();
    } catch (e) {
      showMsg('Could not delete rule: ' + (e.message || e), 'danger');
    }
  }

  async function saRunOne(ruleId, btn) {
    if (btn) btn.disabled = true;
    try {
      var r = await fetch('mealie/shopping/automations/run', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ids: [ruleId] }),
      });
      var d = await r.json();
      if (!r.ok) throw new Error(d.detail || d.message || r.statusText);
      if ((d.added || []).length) {
        var a = d.added[0];
        showMsg('Added "' + a.item_name + '" to ' + storeNameById(a.list_id) + '.', 'success');
      } else if ((d.skipped || []).length) {
        var s = d.skipped[0];
        showMsg('"' + s.item_name + '" is already on ' + storeNameById(s.list_id) + ' — skipped (left untouched).', 'info');
      }
      await loadAll();
    } catch (e) {
      showMsg('Could not run rule: ' + (e.message || e), 'danger');
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  // ── Init ──────────────────────────────────────────────────────────────────
  (function init() {
    var nextEl = $('sa-new-next');
    if (nextEl && !nextEl.value) nextEl.value = todayIso();

    var input = $('sa-new-item');
    var wrap = $('sa-ac-wrap');
    if (input) {
      input.addEventListener('keydown', function (e) {
        if (!acMatches.length) return;
        if (e.key === 'ArrowDown') {
          e.preventDefault();
          acIdx = (acIdx + 1) % acMatches.length;
          renderAc();
        } else if (e.key === 'ArrowUp') {
          e.preventDefault();
          acIdx = (acIdx <= 0 ? acMatches.length : acIdx) - 1;
          renderAc();
        } else if (e.key === 'Enter' && acIdx >= 0) {
          e.preventDefault();
          saPickSuggestion(acMatches[acIdx]);
        } else if (e.key === 'Escape') {
          closeAc();
        }
      });
    }

    var rulesWrap = $('sa-rules-wrap');
    if (rulesWrap) {
      rulesWrap.addEventListener('keydown', function (e) {
        var t = e.target;
        if (!t || !t.dataset || !t.dataset.saRuleId) return;
        var rid = t.dataset.saRuleId;
        var st = getRowAc(rid);
        if (!st.matches.length) return;
        if (e.key === 'ArrowDown') {
          e.preventDefault();
          st.idx = (st.idx + 1) % st.matches.length;
          renderRowAc(rid);
        } else if (e.key === 'ArrowUp') {
          e.preventDefault();
          st.idx = (st.idx <= 0 ? st.matches.length : st.idx) - 1;
          renderRowAc(rid);
        } else if (e.key === 'Escape') {
          closeRowAc(rid);
        }
      });

      // Prevent premature blur-change when picking an autocomplete item on desktop or touch
      rulesWrap.addEventListener('mousedown', function (e) {
        var btn = e.target && e.target.closest ? e.target.closest('[data-sa-pick-rule]') : null;
        if (btn) {
          e.preventDefault();
          suppressBlurRuleId = btn.dataset.saPickRule;
          clearTimeout(suppressBlurTimer);
          suppressBlurTimer = setTimeout(function () { suppressBlurRuleId = null; }, 450);
        }
      });
      rulesWrap.addEventListener('pointerdown', function (e) {
        var btn = e.target && e.target.closest ? e.target.closest('[data-sa-pick-rule]') : null;
        if (btn) {
          suppressBlurRuleId = btn.dataset.saPickRule;
          clearTimeout(suppressBlurTimer);
          suppressBlurTimer = setTimeout(function () { suppressBlurRuleId = null; }, 450);
        }
      });
    }

    document.addEventListener('click', function (e) {
      if (wrap && !wrap.contains(e.target)) closeAc();
      if (!e.target || !e.target.closest || !e.target.closest('[data-sa-row-ac]')) {
        closeAllRowAc();
      }
    });

    window.saSuggest = saSuggest;
    window.saPickSuggestion = saPickSuggestion;
    window.saSuggestRow = saSuggestRow;
    window.saPickRowSuggestion = saPickRowSuggestion;
    window.saRowItemChange = saRowItemChange;
    window.saRowItemEnter = saRowItemEnter;
    window.saSelectFilter = saSelectFilter;
    window.saNewUnitChanged = saNewUnitChanged;
    window.saCreateRule = saCreateRule;
    window.saUpdateField = saUpdateField;
    window.saDeleteRule = saDeleteRule;
    window.saRunOne = saRunOne;

    loadAll();
  })();
})();
