// Pantry Pal Monthly Meal Plan Calendar (templates/mealplan_month.html).
(function () {
  'use strict';

  var DATA = JSON.parse(document.getElementById('mealplan-data').textContent);
  var MAX_SPAN = 14;
  var MONTH_NAMES = [
    'January', 'February', 'March', 'April', 'May', 'June',
    'July', 'August', 'September', 'October', 'November', 'December',
  ];
  var SHORT_DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  var SHORT_MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

  var now = new Date();
  var viewYear = now.getFullYear();
  var viewMonth = now.getMonth();
  var entries = [];
  var entriesById = {};
  var recipesCache = [];
  var recipesLoaded = false;

  // Modal state
  var editingId = null;
  var selectedRecipeId = null;
  var selectedRecipeSlug = null;
  var acMatches = [];
  var acIndex = -1;
  var estimateReason = '';

  function $(id) { return document.getElementById(id); }

  // ── Pure local-date helpers (DST-safe) ────────────────────────────────────
  function pad2(n) { return n < 10 ? '0' + n : String(n); }

  function fmtIso(d) {
    return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate());
  }

  function todayIso() { return fmtIso(new Date()); }

  function parseIso(iso) {
    var parts = String(iso || '').split('-').map(Number);
    if (parts.length !== 3 || !parts[0] || !parts[1] || !parts[2]) return null;
    return new Date(parts[0], parts[1] - 1, parts[2]);
  }

  function addDays(iso, delta) {
    var d = parseIso(iso);
    if (!d) return iso;
    d.setDate(d.getDate() + delta);
    return fmtIso(d);
  }

  function diffDays(isoA, isoB) {
    var a = parseIso(isoA);
    var b = parseIso(isoB);
    if (!a || !b) return 0;
    var utcA = Date.UTC(a.getFullYear(), a.getMonth(), a.getDate());
    var utcB = Date.UTC(b.getFullYear(), b.getMonth(), b.getDate());
    return Math.round((utcB - utcA) / 86400000);
  }

  function prettyShortDate(iso) {
    var d = parseIso(iso);
    if (!d) return iso;
    return SHORT_DAYS[d.getDay()] + ', ' + SHORT_MONTHS[d.getMonth()] + ' ' + d.getDate();
  }

  function clampSpan(n) {
    var v = parseInt(n, 10);
    if (!Number.isFinite(v) || v < 1) return 1;
    return Math.min(MAX_SPAN, v);
  }

  function isEatOut(title) {
    return /\beat\s+out\b/i.test(String(title || ''));
  }

  // Mirrors meal_plan.estimate_span_days on the server.
  function estimateSpanDays(servings, servingSize) {
    var m1 = String(servings || '').match(/(\d+(?:\.\d+)?)/);
    if (!m1) return { days: 1, label: '' };
    var total = parseFloat(m1[1]);
    if (!Number.isFinite(total) || total <= 0) return { days: 1, label: '' };

    var unitOf = function (txt) {
      var words = String(txt || '').toLowerCase().replace(/\d+(?:\.\d+)?/g, ' ').match(/[a-z]+/g);
      if (!words || !words.length) return '';
      var w = words[0];
      return (w.length > 3 && w.endsWith('s')) ? w.slice(0, -1) : w;
    };
    var m2 = String(servingSize || '').match(/(\d+(?:\.\d+)?)/);
    var perServing = m2 ? parseFloat(m2[1]) : 0;
    var u1 = unitOf(servings);
    var u2 = unitOf(servingSize);
    var days;
    if (perServing > 1 && u1 && u2 && u1 === u2 && u1 !== 'serving' && u1 !== 'portion') {
      days = Math.ceil(total / perServing);
    } else {
      days = Math.round(total);
    }
    days = Math.max(1, Math.min(7, days));
    var reason = 'Estimated from ' + String(servings).trim();
    if (servingSize && perServing > 1 && u1 === u2) {
      reason += ' (' + String(servingSize).trim() + '/day)';
    }
    return { days: days, label: reason };
  }

  function showNotice(text, kind) {
    var el = $('mp-notice');
    if (!el) return;
    if (!text) { el.classList.add('d-none'); el.textContent = ''; return; }
    el.className = 'alert alert-' + (kind || 'warning') + ' py-2 px-3 small';
    el.textContent = text;
    el.classList.remove('d-none');
  }

  // ── Month Grid ────────────────────────────────────────────────────────────
  function buildWeeks(year, month) {
    var first = new Date(year, month, 1);
    var last = new Date(year, month + 1, 0);
    var gridStart = addDays(fmtIso(first), -first.getDay());
    var gridEnd = addDays(fmtIso(last), 6 - last.getDay());
    var weeks = [];
    var cur = gridStart;
    while (cur <= gridEnd) {
      var week = [];
      for (var i = 0; i < 7; i++) {
        week.push(cur);
        cur = addDays(cur, 1);
      }
      weeks.push(week);
    }
    return { gridStart: gridStart, gridEnd: gridEnd, weeks: weeks };
  }

  var MEAL_TYPE_ORDER = { breakfast: 0, lunch: 1, dinner: 2, side: 3 };

  function normalizeMealType(t) {
    var v = String(t || 'dinner').trim().toLowerCase();
    return Object.prototype.hasOwnProperty.call(MEAL_TYPE_ORDER, v) ? v : 'dinner';
  }

  function inferMealTypeFromCategories(cats) {
    var low = (Array.isArray(cats) ? cats : []).map(function (c) { return String(c || '').trim().toLowerCase(); });
    if (low.indexOf('dinner') !== -1) return 'dinner';
    if (low.indexOf('lunch') !== -1) return 'lunch';
    if (low.indexOf('breakfast') !== -1) return 'breakfast';
    if (low.indexOf('snacks') !== -1 || low.indexOf('snack') !== -1 || low.indexOf('baking') !== -1) return 'side';
    return 'dinner';
  }

  function spanClass(entry) {
    var type = normalizeMealType(entry.entry_type);
    var variant = isEatOut(entry.title)
      ? 'mp-var-eatout'
      : (entry.recipe_slug ? 'mp-var-recipe' : 'mp-var-free');
    return 'mp-type-' + type + ' ' + variant;
  }

  function renderCalendar() {
    var labelEl = $('mp-month-label');
    if (labelEl) labelEl.textContent = MONTH_NAMES[viewMonth] + ' ' + viewYear;

    var grid = buildWeeks(viewYear, viewMonth);
    var today = todayIso();
    var container = $('mp-weeks');
    if (!container) return;

    var canEdit = DATA.backend === 'native';

    var weeksHtml = grid.weeks.map(function (week) {
      var wStart = week[0];
      var wEnd = week[6];

      // Background day cells
      var cellsHtml = week.map(function (iso) {
        var d = parseIso(iso);
        var outside = d.getMonth() !== viewMonth;
        var isToday = iso === today;
        var cls = 'mp-day-cell'
          + (outside ? ' mp-day-outside' : '')
          + (isToday ? ' mp-day-today' : '');
        return '<div class="' + cls + '" data-date="' + iso + '" data-on-click="mpClickDay(' + PR.escAttrJs(iso) + ')">'
          + '<span class="mp-day-num">' + d.getDate() + '</span>'
          + '</div>';
      }).join('');

      // Collect overlapping meal spans for this week
      var segs = [];
      entries.forEach(function (e) {
        var span = clampSpan(e.span_days || 1);
        var eStart = e.date;
        var eEnd = addDays(eStart, span - 1);
        if (eEnd < wStart || eStart > wEnd) return;
        var segStart = eStart < wStart ? wStart : eStart;
        var segEnd = eEnd > wEnd ? wEnd : eEnd;
        var colStart = diffDays(wStart, segStart) + 1; // 1..7
        var colSpan = diffDays(segStart, segEnd) + 1;  // 1..7
        segs.push({
          entry: e,
          span: span,
          colStart: colStart,
          colEnd: colStart + colSpan - 1,
          colSpan: colSpan,
          isStart: segStart === eStart,
          isEnd: segEnd === eEnd,
        });
      });

      // Earlier start first, longer spans first, then Breakfast -> Lunch -> Dinner -> Side
      segs.sort(function (a, b) {
        if (a.colStart !== b.colStart) return a.colStart - b.colStart;
        if (a.colSpan !== b.colSpan) return b.colSpan - a.colSpan;
        var ta = MEAL_TYPE_ORDER[normalizeMealType(a.entry.entry_type)] || 2;
        var tb = MEAL_TYPE_ORDER[normalizeMealType(b.entry.entry_type)] || 2;
        if (ta !== tb) return ta - tb;
        return (a.entry.id || 0) - (b.entry.id || 0);
      });

      var laneEnds = [];
      var spansHtml = segs.map(function (seg) {
        var lane = 0;
        while (lane < laneEnds.length && laneEnds[lane] >= seg.colStart) {
          lane++;
        }
        laneEnds[lane] = seg.colEnd;
        var rowNum = lane + 1;
        var e = seg.entry;
        var eatOut = isEatOut(e.title);
        var cls = 'mp-span ' + spanClass(e)
          + (seg.isStart ? '' : ' mp-cont-left')
          + (seg.isEnd ? '' : ' mp-cont-right');
        var icon = eatOut
          ? '<i class="bi bi-shop me-1 flex-shrink-0"></i>'
          : (e.recipe_slug ? '<i class="bi bi-book me-1 flex-shrink-0 opacity-75"></i>' : '');
        var daysTag = (seg.isStart && seg.span > 1)
          ? '<span class="mp-span-days">' + seg.span + 'd</span>'
          : '';
        var leftHandle = (canEdit && seg.isStart)
          ? '<span class="mp-handle mp-handle-left" data-handle="left" title="Drag to change start date"></span>'
          : '';
        var rightHandle = (canEdit && seg.isEnd)
          ? '<span class="mp-handle mp-handle-right" data-handle="right" title="Drag to resize duration"></span>'
          : '';
        var titleAttr = e.title + (seg.span > 1 ? ' (' + seg.span + ' days)' : '');
        return '<div class="' + cls + '" data-entry-id="' + e.id + '" '
          + 'style="grid-column: ' + seg.colStart + ' / span ' + seg.colSpan + '; grid-row: ' + rowNum + ';" '
          + 'title="' + PR.esc(titleAttr) + '">'
          + leftHandle
          + icon
          + '<span class="mp-span-label">' + PR.esc(e.title || 'Meal') + '</span>'
          + daysTag
          + rightHandle
          + '</div>';
      }).join('');

      var laneCount = Math.max(2, laneEnds.length);
      var minH = Math.max(118, 44 + laneCount * 34);
      return '<div class="mp-week" style="min-height: ' + minH + 'px;">'
        + '<div class="mp-week-bg">' + cellsHtml + '</div>'
        + '<div class="mp-week-lanes">' + spansHtml + '</div>'
        + '</div>';
    }).join('');

    container.innerHTML = weeksHtml;
  }

  // ── Data Loading ──────────────────────────────────────────────────────────
  async function loadMonth() {
    var grid = buildWeeks(viewYear, viewMonth);
    var labelEl = $('mp-month-label');
    if (labelEl) labelEl.textContent = MONTH_NAMES[viewMonth] + ' ' + viewYear;
    showNotice('');
    try {
      var params = new URLSearchParams({ start: grid.gridStart, end: grid.gridEnd });
      var r = await fetch('mealie/mealplan?' + params.toString());
      if (!r.ok) throw new Error(await prErrText(r));
      var d = await r.json();
      entries = (d.entries || []).map(function (e) {
        return {
          id: e.id,
          date: e.date,
          entry_type: e.entry_type || 'dinner',
          title: e.title || '',
          recipe_slug: e.recipe_slug || null,
          span_days: clampSpan(e.span_days || 1),
        };
      });
      entriesById = {};
      entries.forEach(function (e) { entriesById[String(e.id)] = e; });
      renderCalendar();
    } catch (e) {
      showNotice('Could not load meal plan: ' + (e.message || e), 'danger');
    }
  }

  async function loadRecipesCache() {
    if (recipesLoaded) return;
    try {
      var r = await fetch('mealie/recipes?mine=true&external=false&per_page=200');
      if (!r.ok) return;
      var items = await r.json();
      recipesCache = (items || []).filter(function (x) { return x && x.name; });
      recipesLoaded = true;
    } catch (_) {}
  }

  // ── Month Navigation ──────────────────────────────────────────────────────
  function mpPrevMonth() {
    viewMonth -= 1;
    if (viewMonth < 0) { viewMonth = 11; viewYear -= 1; }
    loadMonth();
  }

  function mpNextMonth() {
    viewMonth += 1;
    if (viewMonth > 11) { viewMonth = 0; viewYear += 1; }
    loadMonth();
  }

  function mpGoToday() {
    var t = new Date();
    viewYear = t.getFullYear();
    viewMonth = t.getMonth();
    loadMonth();
  }

  // ── Modal & Autocomplete ──────────────────────────────────────────────────
  function setModalError(msg) {
    var el = $('mp-modal-err');
    if (!el) return;
    if (!msg) { el.classList.add('d-none'); el.textContent = ''; return; }
    el.textContent = msg;
    el.classList.remove('d-none');
  }

  function updateEatOutPill() {
    var pill = $('mp-eatout-pill');
    var title = ($('mp-title') && $('mp-title').value) || '';
    var type = normalizeMealType($('mp-type') && $('mp-type').value);
    if (pill) {
      pill.className = 'badge mp-badge-eatout mp-type-' + type + (isEatOut(title) ? '' : ' d-none');
    }
  }

  function mpMealTypeChanged() {
    updateEatOutPill();
  }

  function mpUpdateRangeHint() {
    var startIso = $('mp-date').value;
    var days = clampSpan($('mp-days').value);
    var hintEl = $('mp-days-hint');
    if (!hintEl) return;
    var parts = [days === 1 ? '1 day' : days + ' days'];
    if (startIso && days > 1) {
      parts.push('through ' + prettyShortDate(addDays(startIso, days - 1)));
    }
    if (estimateReason) {
      parts.push('· ' + estimateReason);
    }
    hintEl.textContent = parts.join(' ');
  }

  function closeAc() {
    acMatches = [];
    acIndex = -1;
    var menu = $('mp-recipe-dropdown');
    var input = $('mp-title');
    if (menu) { menu.classList.add('d-none'); menu.innerHTML = ''; }
    if (input) input.setAttribute('aria-expanded', 'false');
  }

  function renderAc() {
    var menu = $('mp-recipe-dropdown');
    var input = $('mp-title');
    if (!menu || !input) return;
    if (!acMatches.length) {
      menu.classList.add('d-none');
      menu.innerHTML = '';
      input.setAttribute('aria-expanded', 'false');
      return;
    }
    menu.innerHTML = acMatches.map(function (rec, idx) {
      var est = estimateSpanDays(rec.servings, rec.serving_size);
      var meta = rec.servings
        ? PR.esc(rec.servings) + ' (~' + est.days + 'd)'
        : (est.days > 1 ? '~' + est.days + 'd' : '1d');
      return '<button type="button" role="option" aria-selected="' + (idx === acIndex ? 'true' : 'false') + '" '
        + 'class="list-group-item list-group-item-action mp-ac-item ' + (idx === acIndex ? 'active' : '') + '" '
        + 'data-on-click="mpPickRecipe(' + idx + ')">'
        + '<span class="text-truncate"><i class="bi bi-book text-success me-2"></i>' + PR.esc(rec.name) + '</span>'
        + '<small class="text-secondary flex-shrink-0">' + meta + '</small>'
        + '</button>';
    }).join('');
    menu.classList.remove('d-none');
    input.setAttribute('aria-expanded', 'true');
  }

  function mpPickRecipe(idx) {
    var rec = acMatches[idx];
    if (!rec) return;
    selectedRecipeId = rec.id != null ? String(rec.id) : (rec.slug || null);
    selectedRecipeSlug = rec.slug || null;
    $('mp-title').value = rec.name;
    if ($('mp-type') && editingId == null) {
      $('mp-type').value = inferMealTypeFromCategories(rec.categories);
    }
    var est = estimateSpanDays(rec.servings, rec.serving_size);
    $('mp-days').value = String(est.days);
    estimateReason = est.label;
    closeAc();
    updateEatOutPill();
    mpUpdateRangeHint();
  }

  function mpTitleInput(val) {
    selectedRecipeId = null;
    selectedRecipeSlug = null;
    estimateReason = '';
    updateEatOutPill();
    mpUpdateRangeHint();

    var q = String(val || '').trim().toLowerCase();
    if (!q) { closeAc(); return; }
    var starts = [];
    var contains = [];
    recipesCache.forEach(function (r) {
      var low = (r.name || '').toLowerCase();
      if (low.indexOf(q) === 0) starts.push(r);
      else if (low.indexOf(q) !== -1) contains.push(r);
    });
    acMatches = starts.concat(contains).slice(0, 8);
    acIndex = -1;
    renderAc();
  }

  function mpStepDays(delta) {
    var el = $('mp-days');
    if (!el) return;
    el.value = String(clampSpan((parseInt(el.value, 10) || 1) + delta));
    estimateReason = '';
    mpUpdateRangeHint();
  }

  function mpDaysManualInput() {
    estimateReason = '';
    mpUpdateRangeHint();
  }

  function openAddModal(dateIso) {
    editingId = null;
    selectedRecipeId = null;
    selectedRecipeSlug = null;
    estimateReason = '';
    setModalError('');
    closeAc();
    $('mp-modal-title').textContent = 'Plan a Meal';
    $('mp-title').value = '';
    $('mp-date').value = dateIso || todayIso();
    if ($('mp-type')) $('mp-type').value = 'dinner';
    $('mp-days').value = '1';
    $('mp-delete-btn').classList.add('d-none');
    $('mp-cook-btn').classList.add('d-none');
    updateEatOutPill();
    mpUpdateRangeHint();
    bootstrap.Modal.getOrCreateInstance($('mpMealModal')).show();
    setTimeout(function () { $('mp-title').focus(); }, 180);
  }

  function openEditModal(entry) {
    editingId = entry.id;
    selectedRecipeId = entry.recipe_slug || null;
    selectedRecipeSlug = entry.recipe_slug || null;
    estimateReason = '';
    setModalError('');
    closeAc();
    $('mp-modal-title').textContent = 'Edit Planned Meal';
    $('mp-title').value = entry.title || '';
    $('mp-date').value = entry.date || todayIso();
    if ($('mp-type')) $('mp-type').value = normalizeMealType(entry.entry_type);
    $('mp-days').value = String(clampSpan(entry.span_days || 1));
    $('mp-delete-btn').classList.remove('d-none');
    $('mp-cook-btn').classList.toggle('d-none', !entry.recipe_slug);
    updateEatOutPill();
    mpUpdateRangeHint();
    bootstrap.Modal.getOrCreateInstance($('mpMealModal')).show();
  }

  function mpClickDay(iso) {
    openAddModal(iso);
  }

  function mpOpenAddToday() {
    openAddModal(todayIso());
  }

  async function mpSaveModal(ev) {
    ev.preventDefault();
    closeAc();
    setModalError('');
    var title = $('mp-title').value.trim();
    var dateIso = $('mp-date').value.trim();
    var entryType = normalizeMealType($('mp-type') ? $('mp-type').value : 'dinner');
    var days = clampSpan($('mp-days').value);
    if (!title && !selectedRecipeId) {
      setModalError('Enter a meal name or pick a recipe.');
      $('mp-title').focus();
      return;
    }
    var btn = $('mp-save-btn');
    btn.disabled = true;
    try {
      var r;
      if (editingId != null) {
        var existing = entriesById[String(editingId)];
        var clearRecipe = !!(existing && existing.recipe_slug && !selectedRecipeSlug);
        r = await fetch('mealie/mealplan/' + editingId, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            date: dateIso,
            entry_type: entryType,
            title: title,
            recipe_id: selectedRecipeId,
            span_days: days,
            clear_recipe: clearRecipe,
          }),
        });
      } else {
        r = await fetch('mealie/mealplan', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            date: dateIso,
            entry_type: entryType,
            recipe_id: selectedRecipeId,
            title: title,
            span_days: days,
          }),
        });
      }
      var d = await r.json();
      if (!r.ok) throw new Error(d.detail || d.message || r.statusText);
      bootstrap.Modal.getInstance($('mpMealModal')).hide();
      await loadMonth();
    } catch (e) {
      setModalError('Could not save: ' + (e.message || e));
    } finally {
      btn.disabled = false;
    }
  }

  async function mpDeleteCurrent() {
    if (editingId == null) return;
    var btn = $('mp-delete-btn');
    btn.disabled = true;
    try {
      var r = await fetch('mealie/mealplan/' + editingId, { method: 'DELETE' });
      if (!r.ok) throw new Error(await prErrText(r));
      bootstrap.Modal.getInstance($('mpMealModal')).hide();
      await loadMonth();
    } catch (e) {
      setModalError('Could not delete: ' + (e.message || e));
    } finally {
      btn.disabled = false;
    }
  }

  async function mpCookCurrent(btn) {
    if (!selectedRecipeSlug) return;
    var orig = btn ? btn.innerHTML : '';
    if (btn) { btn.disabled = true; btn.innerHTML = '<span class="spinner-border spinner-border-sm"></span>'; }
    try {
      var r = await fetch('current-recipe/from-mealie', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ slug: selectedRecipeSlug }),
      });
      var d = await r.json();
      if (!r.ok) throw new Error(d.detail || d.message || r.statusText);
      window.location.href = 'ui/current-recipe';
    } catch (e) {
      if (btn) { btn.disabled = false; btn.innerHTML = orig; }
      setModalError('Could not open recipe: ' + (e.message || e));
    }
  }

  // ── Pointer Drag-to-Move & Handle Drag-to-Resize (Mouse + iPad Touch) ─────
  var drag = null;

  function dateUnderPoint(x, y) {
    var els = document.elementsFromPoint ? document.elementsFromPoint(x, y) : [];
    for (var i = 0; i < els.length; i++) {
      var cell = els[i].closest ? els[i].closest('.mp-day-cell') : null;
      if (cell && cell.dataset.date) return cell.dataset.date;
    }
    return null;
  }

  function clearDropHighlight() {
    document.querySelectorAll('.mp-day-cell.mp-day-drop').forEach(function (el) {
      el.classList.remove('mp-day-drop');
    });
  }

  function highlightRange(startIso, spanDays) {
    clearDropHighlight();
    var endIso = addDays(startIso, spanDays - 1);
    document.querySelectorAll('.mp-day-cell[data-date]').forEach(function (el) {
      var d = el.dataset.date;
      if (d >= startIso && d <= endIso) el.classList.add('mp-day-drop');
    });
  }

  function ensureGhost() {
    var g = document.querySelector('.mp-drag-ghost');
    if (!g) {
      g = document.createElement('div');
      g.className = 'mp-drag-ghost';
      document.body.appendChild(g);
    }
    return g;
  }

  function removeGhost() {
    var g = document.querySelector('.mp-drag-ghost');
    if (g) g.remove();
  }

  function onCalendarPointerDown(e) {
    if (e.button !== undefined && e.button !== 0) return;
    var spanEl = e.target.closest ? e.target.closest('.mp-span') : null;
    if (!spanEl) return;
    var entry = entriesById[spanEl.dataset.entryId];
    if (!entry) return;

    var handleEl = e.target.closest ? e.target.closest('.mp-handle') : null;
    var mode = 'move';
    if (handleEl && handleEl.dataset.handle === 'right') mode = 'resize-right';
    else if (handleEl && handleEl.dataset.handle === 'left') mode = 'resize-left';

    var canEdit = DATA.backend === 'native';
    var anchorDate = dateUnderPoint(e.clientX, e.clientY) || entry.date;
    drag = {
      pointerId: e.pointerId,
      mode: canEdit ? mode : 'tap-only',
      entry: entry,
      spanEl: spanEl,
      startX: e.clientX,
      startY: e.clientY,
      moved: false,
      anchorDate: anchorDate,
      origStart: entry.date,
      origSpan: clampSpan(entry.span_days || 1),
      previewStart: entry.date,
      previewSpan: clampSpan(entry.span_days || 1),
    };
    if (spanEl.setPointerCapture) {
      try { spanEl.setPointerCapture(e.pointerId); } catch (_) {}
    }
    e.preventDefault();
  }

  function onCalendarPointerMove(e) {
    if (!drag || e.pointerId !== drag.pointerId) return;
    var dx = e.clientX - drag.startX;
    var dy = e.clientY - drag.startY;
    if (!drag.moved) {
      if (Math.hypot(dx, dy) < 6) return;
      if (drag.mode === 'tap-only') return;
      drag.moved = true;
      document.querySelectorAll('.mp-span[data-entry-id="' + drag.entry.id + '"]').forEach(function (el) {
        el.classList.add('mp-dragging');
      });
    }

    var hoverDate = dateUnderPoint(e.clientX, e.clientY);
    if (hoverDate) {
      if (drag.mode === 'move') {
        var delta = diffDays(drag.anchorDate, hoverDate);
        drag.previewStart = addDays(drag.origStart, delta);
        drag.previewSpan = drag.origSpan;
      } else if (drag.mode === 'resize-right') {
        drag.previewStart = drag.origStart;
        drag.previewSpan = clampSpan(diffDays(drag.origStart, hoverDate) + 1);
      } else if (drag.mode === 'resize-left') {
        var origEnd = addDays(drag.origStart, drag.origSpan - 1);
        var newSpan = clampSpan(diffDays(hoverDate, origEnd) + 1);
        drag.previewStart = addDays(origEnd, -(newSpan - 1));
        drag.previewSpan = newSpan;
      }
      highlightRange(drag.previewStart, drag.previewSpan);
    }

    var ghost = ensureGhost();
    var dayLabel = drag.previewSpan === 1 ? '1 day' : drag.previewSpan + ' days';
    ghost.textContent = drag.entry.title + ' · ' + dayLabel;
    ghost.style.left = e.clientX + 'px';
    ghost.style.top = e.clientY + 'px';
  }

  async function onCalendarPointerUp(e) {
    if (!drag || e.pointerId !== drag.pointerId) return;
    var state = drag;
    drag = null;

    clearDropHighlight();
    removeGhost();
    document.querySelectorAll('.mp-span.mp-dragging').forEach(function (el) {
      el.classList.remove('mp-dragging');
    });

    if (!state.moved) {
      openEditModal(state.entry);
      return;
    }

    if (state.previewStart === state.origStart && state.previewSpan === state.origSpan) {
      return;
    }

    // Optimistic update for instant feel
    state.entry.date = state.previewStart;
    state.entry.span_days = state.previewSpan;
    renderCalendar();

    try {
      var r = await fetch('mealie/mealplan/' + state.entry.id, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          date: state.previewStart,
          span_days: state.previewSpan,
        }),
      });
      if (!r.ok) throw new Error(await prErrText(r));
      showNotice('');
    } catch (err) {
      showNotice('Could not update meal: ' + (err.message || err), 'danger');
      await loadMonth();
    }
  }

  // ── Bind Listeners & Expose Actions ───────────────────────────────────────
  (function init() {
    var weeksEl = $('mp-weeks');
    if (weeksEl) {
      weeksEl.addEventListener('pointerdown', onCalendarPointerDown);
      window.addEventListener('pointermove', onCalendarPointerMove);
      window.addEventListener('pointerup', onCalendarPointerUp);
      window.addEventListener('pointercancel', onCalendarPointerUp);
    }

    var titleInput = $('mp-title');
    var acWrap = $('mp-ac-wrap');
    if (titleInput) {
      titleInput.addEventListener('keydown', function (e) {
        if (!acMatches.length) return;
        if (e.key === 'ArrowDown') {
          e.preventDefault();
          acIndex = (acIndex + 1) % acMatches.length;
          renderAc();
        } else if (e.key === 'ArrowUp') {
          e.preventDefault();
          acIndex = (acIndex <= 0 ? acMatches.length : acIndex) - 1;
          renderAc();
        } else if (e.key === 'Enter' && acIndex >= 0) {
          e.preventDefault();
          mpPickRecipe(acIndex);
        } else if (e.key === 'Escape') {
          closeAc();
        }
      });
    }
    document.addEventListener('click', function (e) {
      if (acWrap && !acWrap.contains(e.target)) closeAc();
    });

    // Register global action handlers for data-on-*
    window.mpPrevMonth = mpPrevMonth;
    window.mpNextMonth = mpNextMonth;
    window.mpGoToday = mpGoToday;
    window.mpClickDay = mpClickDay;
    window.mpOpenAddToday = mpOpenAddToday;
    window.mpTitleInput = mpTitleInput;
    window.mpPickRecipe = mpPickRecipe;
    window.mpStepDays = mpStepDays;
    window.mpDaysManualInput = mpDaysManualInput;
    window.mpUpdateRangeHint = mpUpdateRangeHint;
    window.mpMealTypeChanged = mpMealTypeChanged;
    window.mpSaveModal = mpSaveModal;
    window.mpDeleteCurrent = mpDeleteCurrent;
    window.mpCookCurrent = mpCookCurrent;

    loadRecipesCache();
    loadMonth();
  })();
})();
