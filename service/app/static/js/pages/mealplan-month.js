// Pantry Pal Monthly Meal Plan Calendar (templates/mealplan_month.html).
(function () {
  'use strict';

  var DATA = JSON.parse(document.getElementById('mealplan-data').textContent);
  var HAS_SHOPPING = DATA.shopping_backend === 'grocy';
  var MAX_SPAN = 14;
  var MONTH_NAMES = [
    'January', 'February', 'March', 'April', 'May', 'June',
    'July', 'August', 'September', 'October', 'November', 'December',
  ];
  var SHORT_DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  var FULL_DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
  var SHORT_MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

  var now = new Date();
  var viewYear = now.getFullYear();
  var viewMonth = now.getMonth();
  var entries = [];
  var entriesById = {};
  var trips = [];
  var tripsByKey = {};
  var storesCache = [];
  var defaultStoreId = '';
  var recipesCache = [];
  var recipesLoaded = false;

  // Meal modal state
  var editingId = null;
  var modalMode = 'meal'; // 'meal' | 'eatout'
  var selectedRecipeId = null;
  var selectedRecipeSlug = null;
  var ingSeq = 0;
  var acMatches = [];
  var acIndex = -1;
  var estimateReason = '';
  var suggestSeq = 0;
  var suggestItems = [];
  var suggestMeta = { date: '', is_projected: false, error: null };
  var suggestFilterMode = 'meal'; // 'meal' | 'all'

  // Shopping trip modal state
  var editingTripId = null;
  var editingTripObj = null;
  var tripEditScope = 'single';
  var tripPreviewSeq = 0;
  var tripPreviewData = null;
  var tripListDirty = false;
  var missingState = { meals_checked: 0, missing: [] };
  var missingStoreOverride = 'auto';
  var lastDismissedOptional = null;
  var tripAcTimer = null;
  var tripAcSeq = 0;
  var tripAcMatches = [];
  var tripAcIdx = -1;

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

  function showNotice(text, kind, isHtml) {
    var el = $('mp-notice');
    if (!el) return;
    if (!text) { el.classList.add('d-none'); el.textContent = ''; return; }
    el.className = 'alert alert-' + (kind || 'warning') + ' py-2 px-3 small';
    if (isHtml) el.innerHTML = text;
    else el.textContent = text;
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
    var usedLegend = {
      breakfast: false,
      lunch: false,
      dinner: false,
      side: false,
      eatout: false,
      shopping: false,
    };

    var weeksHtml = grid.weeks.map(function (week) {
      var wStart = week[0];
      var wEnd = week[6];

      // Background day cells
      var cellsHtml = week.map(function (iso) {
        var d = parseIso(iso);
        var outside = d.getMonth() !== viewMonth;
        var isToday = iso === today;
        var isPast = iso < today;
        var cls = 'mp-day-cell'
          + (outside ? ' mp-day-outside' : '')
          + (isPast ? ' mp-day-past' : '')
          + (isToday ? ' mp-day-today' : '');
        return '<div class="' + cls + '" data-date="' + iso + '" data-on-click="mpClickDay(' + PR.escAttrJs(iso) + ')">'
          + '<span class="mp-day-num">' + d.getDate() + '</span>'
          + '</div>';
      }).join('');

      // Collect overlapping meal spans and shopping trips for this week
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
          kind: 'meal',
          entry: e,
          span: span,
          colStart: colStart,
          colEnd: colStart + colSpan - 1,
          colSpan: colSpan,
          isStart: segStart === eStart,
          isEnd: segEnd === eEnd,
          isPast: eEnd < today,
        });
      });

      if (HAS_SHOPPING) {
        trips.forEach(function (t) {
          if (!t.date || t.date < wStart || t.date > wEnd) return;
          var colStart = diffDays(wStart, t.date) + 1;
          segs.push({
            kind: 'trip',
            trip: t,
            span: 1,
            colStart: colStart,
            colEnd: colStart,
            colSpan: 1,
            isStart: true,
            isEnd: true,
            isPast: t.date < today,
          });
        });
      }

      // Earlier start first, longer spans first, then Shopping -> Breakfast -> Lunch -> Dinner -> Side
      segs.sort(function (a, b) {
        if (a.colStart !== b.colStart) return a.colStart - b.colStart;
        if (a.colSpan !== b.colSpan) return b.colSpan - a.colSpan;
        var ta = a.kind === 'trip' ? -1 : (MEAL_TYPE_ORDER[normalizeMealType(a.entry.entry_type)] || 2);
        var tb = b.kind === 'trip' ? -1 : (MEAL_TYPE_ORDER[normalizeMealType(b.entry.entry_type)] || 2);
        if (ta !== tb) return ta - tb;
        var ia = a.kind === 'trip' ? (a.trip.id || 0) : (a.entry.id || 0);
        var ib = b.kind === 'trip' ? (b.trip.id || 0) : (b.entry.id || 0);
        return ia - ib;
      });

      var laneEnds = [];
      var spansHtml = segs.map(function (seg) {
        var lane = 0;
        while (lane < laneEnds.length && laneEnds[lane] >= seg.colStart) {
          lane++;
        }
        laneEnds[lane] = seg.colEnd;
        var rowNum = lane + 1;

        if (seg.kind === 'trip') {
          usedLegend.shopping = true;
          var t = seg.trip;
          var total = Number(t.total_count || 0);
          var countTag = total > 0 ? '<span class="mp-span-days">' + total + '</span>' : '';
          var repIcon = t.is_recurring
            ? '<i class="bi bi-arrow-repeat mp-span-rep-icon" aria-hidden="true"></i>'
            : '';
          var tipParts = [t.store_name + ' shopping trip'];
          if (t.is_override && t.occurrence_date && t.date !== t.occurrence_date) {
            tipParts.push('Moved from ' + prettyShortDate(t.occurrence_date));
          }
          if (t.is_recurring && t.repeat_label) tipParts.push(t.repeat_label);
          if (t.current_count) tipParts.push(t.current_count + ' on list');
          if (t.projected_count) tipParts.push(t.projected_count + ' scheduled');
          return '<div class="mp-span mp-type-shopping mp-var-shopping' + (seg.isPast ? ' mp-span-past' : '') + '" data-trip-key="' + PR.esc(t.instance_key || String(t.id)) + '" '
            + 'style="grid-column: ' + seg.colStart + ' / span 1; grid-row: ' + rowNum + ';" '
            + 'title="' + PR.esc(tipParts.join(' · ')) + '">'
            + '<i class="bi bi-cart3 me-1 flex-shrink-0"></i>'
            + '<span class="mp-span-label">' + PR.esc(t.store_name || 'Shopping') + '</span>'
            + repIcon
            + countTag
            + '</div>';
        }

        var e = seg.entry;
        var eatOut = isEatOut(e.title);
        usedLegend[normalizeMealType(e.entry_type)] = true;
        if (eatOut) usedLegend.eatout = true;
        var cls = 'mp-span ' + spanClass(e)
          + (seg.isPast ? ' mp-span-past' : '')
          + (seg.isStart ? '' : ' mp-cont-left')
          + (seg.isEnd ? '' : ' mp-cont-right');
        var icon = eatOut
          ? '<i class="bi bi-shop me-1 flex-shrink-0"></i>'
          : (e.recipe_to_try && !seg.isPast
              ? '<i class="bi bi-bookmark-fill me-1 flex-shrink-0" title="To Try"></i>'
              : (e.recipe_slug ? '<i class="bi bi-book me-1 flex-shrink-0 opacity-75"></i>' : ''));
        var daysTag = (seg.isStart && seg.span > 1)
          ? '<span class="mp-span-days">' + seg.span + 'd</span>'
          : '';
        var leftHandle = (canEdit && seg.isStart)
          ? '<span class="mp-handle mp-handle-left" data-handle="left" title="Drag to change start date"></span>'
          : '';
        var rightHandle = (canEdit && seg.isEnd)
          ? '<span class="mp-handle mp-handle-right" data-handle="right" title="Drag to resize duration"></span>'
          : '';
        var titleAttr = e.title
          + (e.recipe_to_try && !seg.isPast ? ' · To Try' : '')
          + (seg.span > 1 ? ' (' + seg.span + ' days)' : '');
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

    var legendEl = $('mp-legend');
    if (legendEl) {
      var anyMeal = usedLegend.breakfast || usedLegend.lunch || usedLegend.dinner || usedLegend.side;
      var anyExtra = usedLegend.eatout || usedLegend.shopping;
      legendEl.querySelectorAll('[data-legend]').forEach(function (el) {
        var key = el.getAttribute('data-legend');
        el.classList.toggle('d-none', !usedLegend[key]);
      });
      var sep = legendEl.querySelector('[data-legend-sep]');
      if (sep) sep.classList.toggle('d-none', !(anyMeal && anyExtra));
    }
  }

  // ── Data Loading ──────────────────────────────────────────────────────────
  async function loadMonth() {
    var grid = buildWeeks(viewYear, viewMonth);
    var monthStart = fmtIso(new Date(viewYear, viewMonth, 1));
    var monthEnd = fmtIso(new Date(viewYear, viewMonth + 1, 0));
    var labelEl = $('mp-month-label');
    if (labelEl) labelEl.textContent = MONTH_NAMES[viewMonth] + ' ' + viewYear;
    showNotice('');
    try {
      var params = new URLSearchParams({ start: grid.gridStart, end: grid.gridEnd });
      var reqs = [fetch('mealie/mealplan?' + params.toString())];
      if (HAS_SHOPPING) {
        reqs.push(fetch('mealie/mealplan/shopping-trips?' + params.toString()));
        if (DATA.backend === 'native') {
          var mParams = new URLSearchParams({ start: monthStart, end: monthEnd });
          reqs.push(fetch('mealie/mealplan/missing?' + mParams.toString()));
        }
      }
      var resps = await Promise.all(reqs);
      var r = resps[0];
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

      if (HAS_SHOPPING && resps[1] && resps[1].ok) {
        var td = await resps[1].json();
        trips = td.trips || [];
        storesCache = td.stores || [];
        defaultStoreId = String(td.default_list_id || (storesCache[0] && storesCache[0].id) || '');
        tripsByKey = {};
        trips.forEach(function (t) {
          var key = t.instance_key || String(t.id);
          t.instance_key = key;
          tripsByKey[key] = t;
        });
      }
      renderCalendar();

      if (HAS_SHOPPING && DATA.backend === 'native' && resps[2] && resps[2].ok) {
        var md = await resps[2].json();
        missingState = md || { meals_checked: 0, missing: [] };
        renderMissingPanel();
      }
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

  function recipeViewHref(slug) {
    return 'ui/recipes?recipe=' + encodeURIComponent(String(slug || ''));
  }

  function updateEatOutPill() {
    var pill = $('mp-eatout-pill');
    var title = ($('mp-title') && $('mp-title').value) || '';
    var type = normalizeMealType($('mp-type') && $('mp-type').value);
    var showEatOut = modalMode === 'eatout' || isEatOut(title);
    if (pill) {
      pill.className = 'badge mp-badge-eatout mp-type-' + type + (showEatOut ? '' : ' d-none');
    }
  }

  function syncRecipeFooterActions() {
    var hasSlug = !!selectedRecipeSlug && modalMode !== 'eatout';
    var viewBtn = $('mp-view-recipe-btn');
    if (viewBtn) {
      viewBtn.classList.toggle('d-none', !hasSlug);
      if (hasSlug) viewBtn.href = recipeViewHref(selectedRecipeSlug);
      else viewBtn.removeAttribute('href');
    }
    var cookBtn = $('mp-cook-btn');
    if (cookBtn) {
      cookBtn.classList.toggle('d-none', !hasSlug || editingId == null);
    }
  }

  function isExpiringIngredient(ingLine, expNames, matchedNames) {
    if (!expNames || !expNames.length) return false;
    var expLower = expNames.map(function (n) { return String(n || '').trim().toLowerCase(); }).filter(Boolean);
    if (matchedNames && matchedNames.length) {
      return matchedNames.some(function (m) {
        return expLower.indexOf(String(m || '').trim().toLowerCase()) !== -1;
      });
    }
    var low = String(ingLine || '').toLowerCase();
    return expLower.some(function (n) {
      if (low.indexOf(n) !== -1) return true;
      var words = n.split(/[^a-z0-9]+/).filter(function (w) { return w.length >= 4; });
      return words.some(function (w) { return low.indexOf(w) !== -1; });
    });
  }

  function matchedStockHtml(item, stockMap) {
    var names = (stockMap && stockMap[item]) || [];
    if (!names.length) return '';
    if (names.length === 1 && names[0].trim().toLowerCase() === String(item || '').trim().toLowerCase()) {
      return '';
    }
    var shown = names.slice(0, 3).map(function (n) { return PR.esc(n); }).join(', ');
    var extra = names.length > 3 ? ' +' + (names.length - 3) : '';
    return ' <small class="mp-matched-stock">&rarr; ' + shown + extra + '</small>';
  }

  function setModalIngredientsExpanded(expanded) {
    var toggle = $('mp-ing-toggle');
    var body = $('mp-ing-body');
    if (!toggle || !body) return;
    toggle.setAttribute('aria-expanded', expanded ? 'true' : 'false');
    body.classList.toggle('d-none', !expanded);
  }

  function mpToggleModalIngredients() {
    var toggle = $('mp-ing-toggle');
    if (!toggle) return;
    var open = toggle.getAttribute('aria-expanded') === 'true';
    setModalIngredientsExpanded(!open);
  }

  function hideModalIngredients() {
    ++ingSeq;
    var sec = $('mp-ingredients-section');
    var body = $('mp-ing-body');
    var badges = $('mp-ing-badges');
    if (sec) sec.classList.add('d-none');
    if (body) body.innerHTML = '';
    if (badges) badges.innerHTML = '';
  }

  function renderModalIngredients(d) {
    var heading = $('mp-ing-heading');
    var badges = $('mp-ing-badges');
    var body = $('mp-ing-body');
    if (!body) return;

    var matched = d.matched_ingredients || [];
    var staples = d.staple_ingredients || [];
    var missing = d.unmatched_ingredients || [];
    var optMatched = d.optional_matched_ingredients || [];
    var optStaples = d.optional_staple_ingredients || [];
    var optMissing = d.optional_unmatched_ingredients || [];
    var expNames = d.expiring_items_used || [];
    var stockMap = d.matched_stock || {};
    var onShop = {};
    (d.on_shopping_list || []).forEach(function (x) { onShop[String(x)] = true; });
    var total = matched.length + staples.length + missing.length
      + optMatched.length + optStaples.length + optMissing.length;

    if (heading) {
      heading.textContent = total ? ('Ingredients (' + total + ')') : 'Ingredients';
    }

    if (badges) {
      var badgeHtml = '';
      if (total && !d.grocy_error) {
        var pct = Math.round((Number(d.coverage) || 0) * 100);
        var color = pct >= 90 ? 'success' : (pct >= 50 ? 'info' : 'warning');
        var titleAttr = pct > 100
          ? ' title="All required ingredients + ' + optMatched.length + ' optional in stock"'
          : '';
        badgeHtml += '<span class="badge text-bg-' + color + '"' + titleAttr + '>' + pct + '% in stock</span>';
      }
      if (expNames.length) {
        badgeHtml += '<span class="badge text-bg-warning text-dark" title="Uses expiring: ' + PR.esc(expNames.join(', ')) + '">'
          + '<i class="bi bi-clock-history me-1"></i>' + expNames.length + ' expiring soon</span>';
      }
      badges.innerHTML = badgeHtml;
    }

    if (!total) {
      body.innerHTML = '<div class="text-secondary small">No ingredients listed for this recipe.</div>';
      return;
    }

    var noticeHtml = d.grocy_error
      ? '<div class="small text-warning mb-2"><i class="bi bi-plug me-1"></i>Could not check current stock right now.</div>'
      : '';

    var rows = []
      .concat(matched.map(function (item) {
        var matchHint = matchedStockHtml(item, stockMap);
        if (isExpiringIngredient(item, expNames, stockMap[item])) {
          return '<li><i class="bi bi-clock-history text-success flex-shrink-0" title="In stock · expires soon"></i>'
            + '<span>' + PR.esc(item) + matchHint + ' <small class="text-success">(expires soon)</small></span></li>';
        }
        return '<li><i class="bi bi-check-circle-fill text-success flex-shrink-0" title="In stock"></i>'
          + '<span>' + PR.esc(item) + matchHint + '</span></li>';
      }))
      .concat(staples.map(function (item) {
        return '<li><i class="bi bi-box-seam text-info flex-shrink-0" title="Pantry staple"></i>'
          + '<span class="text-secondary">' + PR.esc(item) + ' <small>(staple)</small></span></li>';
      }))
      .concat(missing.map(function (item) {
        if (onShop[String(item)]) {
          return '<li><i class="bi bi-cart-check-fill text-warning flex-shrink-0" title="On shopping list (not in stock)"></i>'
            + '<span class="text-secondary">' + PR.esc(item) + ' <small class="text-warning">(on shopping list)</small></span></li>';
        }
        return '<li><i class="bi bi-cart-plus text-secondary flex-shrink-0" title="Missing"></i>'
          + '<span class="text-secondary">' + PR.esc(item) + ' <small>(missing)</small></span></li>';
      }))
      .concat(optMatched.map(function (item) {
        var matchHint = matchedStockHtml(item, stockMap);
        if (isExpiringIngredient(item, expNames, stockMap[item])) {
          return '<li><i class="bi bi-clock-history text-success flex-shrink-0" title="Optional · in stock · expires soon"></i>'
            + '<span>' + PR.esc(item) + matchHint + ' <small class="text-success">(optional, expires soon)</small></span></li>';
        }
        return '<li><i class="bi bi-check-circle-fill text-success flex-shrink-0" title="Optional · in stock"></i>'
          + '<span>' + PR.esc(item) + matchHint + ' <small class="text-secondary">(optional)</small></span></li>';
      }))
      .concat(optStaples.map(function (item) {
        return '<li><i class="bi bi-box-seam text-info flex-shrink-0" title="Optional pantry staple"></i>'
          + '<span class="text-secondary">' + PR.esc(item) + ' <small>(optional, staple)</small></span></li>';
      }))
      .concat(optMissing.map(function (item) {
        if (onShop[String(item)]) {
          return '<li><i class="bi bi-cart-check-fill text-warning flex-shrink-0" title="Optional · on shopping list (not in stock)"></i>'
            + '<span class="text-secondary">' + PR.esc(item) + ' <small class="text-warning">(optional, on shopping list)</small></span></li>';
        }
        return '<li><i class="bi bi-plus-circle text-secondary flex-shrink-0" title="Optional · not in stock"></i>'
          + '<span class="text-secondary">' + PR.esc(item) + ' <small>(optional)</small></span></li>';
      }));

    body.innerHTML = noticeHtml + '<ul class="mp-ing-list">' + rows.join('') + '</ul>';
  }

  async function loadModalIngredients(slug, expandByDefault) {
    var sec = $('mp-ingredients-section');
    var body = $('mp-ing-body');
    var badges = $('mp-ing-badges');
    var heading = $('mp-ing-heading');
    if (!sec || !body || !slug || modalMode === 'eatout') {
      hideModalIngredients();
      return;
    }
    var seq = ++ingSeq;
    sec.classList.remove('d-none');
    if (heading) heading.textContent = 'Ingredients';
    if (badges) badges.innerHTML = '';
    setModalIngredientsExpanded(!!expandByDefault);
    body.innerHTML = '<div class="text-secondary small py-2">'
      + '<span class="spinner-border spinner-border-sm me-2"></span>Checking pantry stock…</div>';
    try {
      var params = new URLSearchParams({ slug: slug });
      var r = await fetch('mealie/mealplan/recipe-ingredients?' + params.toString());
      if (seq !== ingSeq) return;
      var d = await r.json();
      if (!r.ok) throw new Error(d.detail || d.message || r.statusText);
      renderModalIngredients(d);
    } catch (e) {
      if (seq !== ingSeq) return;
      body.innerHTML = '<div class="text-secondary small">Could not load ingredients right now.</div>';
    }
  }

  function applyModalModeUI() {
    var isEatOutMode = modalMode === 'eatout';
    var mealBtn = $('mp-mode-meal-btn');
    var eatOutBtn = $('mp-mode-eatout-btn');
    var titleLabel = $('mp-title-label');
    var titleInput = $('mp-title');
    var eatOutHint = $('mp-eatout-hint');
    var sugSec = $('mp-suggest-section');

    if (mealBtn) {
      mealBtn.className = isEatOutMode ? 'btn btn-outline-secondary' : 'btn btn-primary';
      mealBtn.disabled = !isEatOutMode;
    }
    if (eatOutBtn) {
      eatOutBtn.className = isEatOutMode ? 'btn btn-warning text-dark fw-semibold' : 'btn btn-outline-secondary';
      eatOutBtn.disabled = isEatOutMode;
    }
    if (editingId == null) {
      $('mp-modal-title').textContent = isEatOutMode ? 'Plan Eating Out' : 'Plan a Meal';
    }
    if (titleLabel) {
      titleLabel.textContent = isEatOutMode ? 'Restaurant or place (optional)' : 'Meal or recipe';
    }
    if (titleInput) {
      titleInput.placeholder = isEatOutMode
        ? 'e.g. Chipotle, Sushi — leave blank for "Eat Out"'
        : 'Pick a suggestion below, search recipes, or type anything…';
    }
    if (eatOutHint) {
      eatOutHint.classList.toggle('d-none', !isEatOutMode);
    }
    if (sugSec && editingId == null) {
      sugSec.classList.toggle('d-none', isEatOutMode);
    }
    if (isEatOutMode) {
      selectedRecipeId = null;
      selectedRecipeSlug = null;
      estimateReason = '';
      closeAc();
      hideModalIngredients();
    }
    updateEatOutPill();
    syncRecipeFooterActions();
  }

  function mpSetModalMode(mode) {
    modalMode = mode === 'eatout' ? 'eatout' : 'meal';
    setModalError('');
    applyModalModeUI();
    if (modalMode === 'meal' && editingId == null) {
      loadMealSuggestions();
    }
    mpUpdateRangeHint();
    var titleInput = $('mp-title');
    if (titleInput) titleInput.focus();
  }

  function safeImgUrl(u) {
    var s = String(u || '').trim();
    if (!s) return null;
    if (s.indexOf('/') === 0 && s.indexOf('//') !== 0) return s.replace(/^\/+/, '');
    if (/^https?:\/\//i.test(s)) return s;
    return null;
  }

  function mealTypeToCategory(type) {
    var t = normalizeMealType(type);
    if (t === 'breakfast') return 'Breakfast';
    if (t === 'lunch') return 'Lunch';
    if (t === 'side') return 'Snacks';
    return 'Dinner';
  }

  function syncSuggestFilterUI() {
    var mealBtn = $('mp-sug-filter-meal');
    var toTryBtn = $('mp-sug-filter-totry');
    var allBtn = $('mp-sug-filter-all');
    var catLabel = mealTypeToCategory($('mp-type') ? $('mp-type').value : 'dinner');
    if (mealBtn) {
      mealBtn.textContent = catLabel;
      mealBtn.className = suggestFilterMode === 'meal' ? 'btn btn-primary' : 'btn btn-outline-secondary';
    }
    if (toTryBtn) {
      toTryBtn.className = suggestFilterMode === 'totry' ? 'btn btn-primary' : 'btn btn-outline-secondary';
    }
    if (allBtn) {
      allBtn.className = suggestFilterMode === 'all' ? 'btn btn-primary' : 'btn btn-outline-secondary';
    }
  }

  function renderMealSuggestions() {
    var body = $('mp-suggest-body');
    var heading = $('mp-suggest-heading');
    if (!body) return;

    var dt = ($('mp-date') && $('mp-date').value) || suggestMeta.date || todayIso();
    if (heading) {
      var projBadge = suggestMeta.is_projected
        ? '<span class="badge text-bg-info text-dark ms-1" style="font-size:0.66rem;" title="Ranked using your projected pantry on this date">Projected</span>'
        : '';
      heading.innerHTML = '<i class="bi bi-stars text-warning"></i><span>Suggested for '
        + PR.esc(prettyShortDate(dt)) + '</span>' + projBadge;
    }

    var typed = ($('mp-title') && $('mp-title').value || '').trim().toLowerCase();
    var items = suggestItems || [];
    if (suggestFilterMode === 'totry') {
      items = items.filter(function (s) { return !!s.to_try; });
    }
    if (typed && !selectedRecipeSlug) {
      items = items.filter(function (s) {
        return String(s.name || '').toLowerCase().indexOf(typed) !== -1;
      });
    }

    if (!items.length) {
      if (suggestFilterMode === 'totry' && suggestItems.length) {
        body.innerHTML = '<div class="text-secondary small py-2 text-center">No <strong>To Try</strong> recipes yet. '
          + '<button type="button" class="btn btn-link btn-sm p-0 align-baseline" data-on-click="mpSetSuggestFilter(\'all\')">Show all recipes</button></div>';
      } else if (typed && !selectedRecipeSlug && suggestItems.length) {
        body.innerHTML = '<div class="text-secondary small py-2 text-center">No suggested recipes match "' + PR.esc(typed) + '".</div>';
      } else if (suggestFilterMode === 'meal') {
        body.innerHTML = '<div class="text-secondary small py-2 text-center">No recipes in this category yet. '
          + '<button type="button" class="btn btn-link btn-sm p-0 align-baseline" data-on-click="mpSetSuggestFilter(\'all\')">Show all recipes</button></div>';
      } else {
        body.innerHTML = '<div class="text-secondary small py-2 text-center">No saved recipes yet.</div>';
      }
      return;
    }

    var cardsHtml = items.map(function (s) {
      var slug = String(s.slug || '');
      var isSel = !!(selectedRecipeSlug && slug && selectedRecipeSlug === slug);
      var img = safeImgUrl(s.image);
      var pct = Math.round((Number(s.coverage) || 0) * 100);
      var badgeCls = s.tier === 'other'
        ? 'text-bg-secondary'
        : (pct >= 90 ? 'text-bg-success' : (pct >= 50 ? 'text-bg-info text-dark' : 'text-bg-warning text-dark'));
      var badgeTxt = s.tier === 'other' ? 'Needs items' : (pct + '%');
      var exp = s.expiring_items_used || [];
      var expBadge = exp.length
        ? '<span class="badge text-bg-warning text-dark" title="Uses expiring: ' + PR.esc(exp.join(', ')) + '">'
          + '<i class="bi bi-clock-history me-1"></i>' + exp.length + '</span>'
        : '';

      var toTryBadge = s.to_try
        ? '<span class="badge pr-to-try-badge" title="Haven\'t tried yet">To Try</span>'
        : '';

      var subHtml = '';
      if (s.tier === 'ready' || s.tier === 'staples') {
        subHtml = exp.length
          ? '<span class="text-warning"><i class="bi bi-clock-history me-1"></i>Uses ' + PR.esc(exp[0]) + '</span>'
          : '<span class="text-success"><i class="bi bi-check-circle me-1"></i>Ready to cook</span>';
      } else {
        var missing = s.unmatched_ingredients || [];
        if (missing.length) {
          var shown = missing.slice(0, 2).join(', ');
          if (missing.length > 2) shown += ' +' + (missing.length - 2);
          subHtml = '<span class="text-secondary">Needs: ' + PR.esc(shown) + '</span>';
        }
      }

      var metaParts = [];
      if (s.estimated_days && s.estimated_days > 1) metaParts.push('~' + s.estimated_days + 'd');
      else if (s.servings) metaParts.push(String(s.servings));
      if (s.total_time) metaParts.push(String(s.total_time));
      if (s.calories_per_serving != null && s.calories_per_serving !== '') {
        metaParts.push(Number(s.calories_per_serving) + ' cal');
      }
      var metaHtml = metaParts.length
        ? '<div class="mp-sug-meta">' + metaParts.map(function (p) { return '<span>' + PR.esc(p) + '</span>'; }).join('') + '</div>'
        : '';

      return '<button type="button" class="mp-sug-card' + (isSel ? ' is-selected' : '') + '" '
        + 'data-on-click="mpPickSuggestion(' + PR.escAttrJs(slug) + ')">'
        + '<div class="mp-sug-img-wrap">'
        + '<i class="bi bi-egg-fried mp-sug-placeholder" aria-hidden="true"></i>'
        + (img ? '<img src="' + PR.esc(img) + '" alt="" class="mp-sug-img" loading="lazy" data-on-error="this.remove()">' : '')
        + '<div class="mp-sug-badges">'
        + '<span class="badge ' + badgeCls + '">' + PR.esc(badgeTxt) + '</span>'
        + toTryBadge
        + expBadge
        + '</div>'
        + (isSel ? '<span class="mp-sug-check" aria-hidden="true"><i class="bi bi-check-lg"></i></span>' : '')
        + '</div>'
        + '<div class="mp-sug-body">'
        + '<div class="mp-sug-title">' + PR.esc(s.name || '') + '</div>'
        + (subHtml ? '<div class="mp-sug-sub">' + subHtml + '</div>' : '')
        + metaHtml
        + '</div>'
        + '</button>';
    }).join('');

    var recentNote = suggestMeta.excluded_recent_count
      ? '<div class="small text-secondary mt-2"><i class="bi bi-calendar-check me-1"></i>'
        + 'Hiding ' + suggestMeta.excluded_recent_count + ' '
        + (suggestMeta.excluded_recent_count === 1 ? 'recipe' : 'recipes')
        + ' made within the last 2 weeks (still searchable above).</div>'
      : '';

    body.innerHTML = '<div class="mp-sug-grid">' + cardsHtml + '</div>' + recentNote;
  }

  async function loadMealSuggestions() {
    var sec = $('mp-suggest-section');
    var body = $('mp-suggest-body');
    if (!sec || !body || editingId != null) return;
    syncSuggestFilterUI();
    var dt = ($('mp-date') && $('mp-date').value) || todayIso();
    var cat = (suggestFilterMode === 'all' || suggestFilterMode === 'totry')
      ? 'All'
      : mealTypeToCategory($('mp-type') ? $('mp-type').value : 'dinner');
    var seq = ++suggestSeq;
    body.innerHTML = '<div class="text-secondary small py-3 text-center">'
      + '<span class="spinner-border spinner-border-sm me-2"></span>Finding best recipes for ' + PR.esc(prettyShortDate(dt)) + '…</div>';
    try {
      var params = new URLSearchParams({ date: dt, category: cat, top: '60' });
      var r = await fetch('mealie/mealplan/suggest?' + params.toString());
      if (seq !== suggestSeq) return;
      var d = await r.json();
      if (!r.ok) throw new Error(d.detail || d.message || r.statusText);
      suggestItems = d.suggestions || [];
      suggestMeta = {
        date: d.date || dt,
        is_projected: !!d.is_projected,
        excluded_recent_count: Number(d.excluded_recent_count || 0),
        error: d.error || null,
      };
      renderMealSuggestions();
    } catch (e) {
      if (seq !== suggestSeq) return;
      suggestItems = [];
      body.innerHTML = '<div class="text-secondary small py-2 text-center">Could not load suggestions right now.</div>';
    }
  }

  function mpSetSuggestFilter(mode) {
    suggestFilterMode = (mode === 'all' || mode === 'totry') ? mode : 'meal';
    syncSuggestFilterUI();
    loadMealSuggestions();
  }

  function mpPickSuggestion(slug) {
    var rec = (suggestItems || []).find(function (s) { return String(s.slug || '') === String(slug); });
    if (!rec) return;
    selectedRecipeId = rec.id != null ? String(rec.id) : (rec.slug || null);
    selectedRecipeSlug = rec.slug || null;
    $('mp-title').value = rec.name || '';
    var est = estimateSpanDays(rec.servings, rec.serving_size);
    var days = rec.estimated_days || est.days || 1;
    $('mp-days').value = String(clampSpan(days));
    estimateReason = est.label;
    closeAc();
    updateEatOutPill();
    syncRecipeFooterActions();
    mpUpdateRangeHint();
    renderMealSuggestions();
    loadModalIngredients(selectedRecipeSlug, false);
  }

  function mpDateChanged() {
    mpUpdateRangeHint();
    if (editingId == null) {
      loadMealSuggestions();
    }
  }

  function mpMealTypeChanged() {
    updateEatOutPill();
    if (editingId == null) {
      syncSuggestFilterUI();
      if (suggestFilterMode === 'meal') {
        loadMealSuggestions();
      }
    }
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
      var toTryPill = rec.to_try
        ? '<span class="badge pr-to-try-badge ms-2" style="font-size:0.65rem;">To Try</span>'
        : '';
      return '<button type="button" role="option" aria-selected="' + (idx === acIndex ? 'true' : 'false') + '" '
        + 'class="list-group-item list-group-item-action mp-ac-item ' + (idx === acIndex ? 'active' : '') + '" '
        + 'data-on-click="mpPickRecipe(' + idx + ')">'
        + '<span class="text-truncate d-flex align-items-center"><i class="bi bi-book text-success me-2 flex-shrink-0"></i><span class="text-truncate">' + PR.esc(rec.name) + '</span>' + toTryPill + '</span>'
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
    syncRecipeFooterActions();
    mpUpdateRangeHint();
    if (editingId == null) renderMealSuggestions();
    loadModalIngredients(selectedRecipeSlug, editingId != null);
  }

  function mpTitleInput(val) {
    selectedRecipeId = null;
    selectedRecipeSlug = null;
    estimateReason = '';
    updateEatOutPill();
    syncRecipeFooterActions();
    hideModalIngredients();
    mpUpdateRangeHint();
    if (modalMode === 'eatout') {
      closeAc();
      return;
    }
    if (editingId == null) renderMealSuggestions();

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

  function openAddModal(dateIso, initialMode) {
    editingId = null;
    modalMode = initialMode === 'eatout' ? 'eatout' : 'meal';
    selectedRecipeId = null;
    selectedRecipeSlug = null;
    estimateReason = '';
    setModalError('');
    closeAc();
    hideModalIngredients();
    var modeSwitch = $('mp-mode-switch');
    if (modeSwitch) modeSwitch.classList.remove('d-none');
    $('mp-title').value = '';
    $('mp-date').value = dateIso || todayIso();
    if ($('mp-type')) $('mp-type').value = 'dinner';
    $('mp-days').value = '1';
    $('mp-delete-btn').classList.add('d-none');
    suggestFilterMode = 'meal';
    applyModalModeUI();
    mpUpdateRangeHint();
    bootstrap.Modal.getOrCreateInstance($('mpMealModal')).show();
    if (modalMode === 'meal') {
      loadMealSuggestions();
    }
  }

  function openEditModal(entry) {
    editingId = entry.id;
    modalMode = 'meal';
    selectedRecipeId = entry.recipe_slug || null;
    selectedRecipeSlug = entry.recipe_slug || null;
    estimateReason = '';
    setModalError('');
    closeAc();
    $('mp-modal-title').textContent = 'Edit Planned Meal';
    var modeSwitch = $('mp-mode-switch');
    if (modeSwitch) modeSwitch.classList.add('d-none');
    var sugSec = $('mp-suggest-section');
    if (sugSec) sugSec.classList.add('d-none');
    $('mp-title').value = entry.title || '';
    $('mp-date').value = entry.date || todayIso();
    if ($('mp-type')) $('mp-type').value = normalizeMealType(entry.entry_type);
    $('mp-days').value = String(clampSpan(entry.span_days || 1));
    $('mp-delete-btn').classList.remove('d-none');
    applyModalModeUI();
    mpUpdateRangeHint();
    bootstrap.Modal.getOrCreateInstance($('mpMealModal')).show();
    if (entry.recipe_slug) {
      loadModalIngredients(entry.recipe_slug, true);
    } else {
      hideModalIngredients();
    }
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
    var rawTitle = $('mp-title').value.trim();
    var title = rawTitle;
    if (modalMode === 'eatout') {
      if (!rawTitle) title = 'Eat Out';
      else if (!isEatOut(rawTitle)) title = 'Eat Out - ' + rawTitle;
      selectedRecipeId = null;
      selectedRecipeSlug = null;
    }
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

  // ── Missing Ingredients Panel ─────────────────────────────────────────────
  function storeNameForId(lid) {
    var s = storesCache.find(function (x) { return String(x.id) === String(lid); });
    return s ? s.name : '';
  }

  function syncMissingStoreSelect() {
    var wrap = $('mp-missing-store-wrap');
    var sel = $('mp-missing-store-select');
    if (!wrap || !sel) return;
    var items = (missingState && missingState.missing) || [];
    if (storesCache.length <= 1 || !items.length) {
      wrap.classList.add('d-none');
      return;
    }
    var opts = ['<option value="auto">Auto (next trip)</option>'].concat(
      storesCache.map(function (s) {
        return '<option value="' + PR.esc(s.id) + '">' + PR.esc(s.name) + '</option>';
      })
    );
    sel.innerHTML = opts.join('');
    if (missingStoreOverride !== 'auto' && !storesCache.some(function (s) { return String(s.id) === missingStoreOverride; })) {
      missingStoreOverride = 'auto';
    }
    sel.value = missingStoreOverride;
    wrap.classList.remove('d-none');
  }

  function mpMissingStoreChanged() {
    var sel = $('mp-missing-store-select');
    missingStoreOverride = sel ? sel.value : 'auto';
    renderMissingPanel();
  }

  function resolveMissingTargetStore(item) {
    if (missingStoreOverride && missingStoreOverride !== 'auto') {
      return {
        id: missingStoreOverride,
        name: storeNameForId(missingStoreOverride) || 'list',
      };
    }
    var lid = String(item.recommended_list_id || defaultStoreId || (storesCache[0] && storesCache[0].id) || '');
    return {
      id: lid,
      name: item.recommended_store_name || storeNameForId(lid) || 'list',
    };
  }

  function renderMissingPanel() {
    var sec = $('mp-missing-section');
    var body = $('mp-missing-body');
    var countEl = $('mp-missing-count');
    var headingEl = $('mp-missing-heading');
    if (!sec || !body) return;

    if (missingState.error) {
      sec.classList.add('d-none');
      return;
    }
    var checked = Number(missingState.meals_checked || 0);
    var items = missingState.missing || [];
    if (checked === 0) {
      sec.classList.add('d-none');
      return;
    }

    sec.classList.remove('d-none');
    syncMissingStoreSelect();

    if (!items.length) {
      if (headingEl) {
        headingEl.innerHTML = '<i class="bi bi-check-circle text-success me-1"></i>All upcoming meals this month are covered';
      }
      if (countEl) countEl.classList.add('d-none');
      body.innerHTML = '';
      return;
    }

    var reqItems = items.filter(function (x) { return !x.optional; });
    var optItems = items.filter(function (x) { return !!x.optional; });

    if (headingEl) {
      if (reqItems.length) {
        headingEl.innerHTML = '<i class="bi bi-basket2 text-warning me-1"></i>Missing ingredients for ' + PR.esc(MONTH_NAMES[viewMonth]);
      } else {
        headingEl.innerHTML = '<i class="bi bi-check-circle text-success me-1"></i>All required ingredients covered';
      }
    }
    if (countEl) {
      if (reqItems.length) {
        countEl.className = 'badge rounded-pill text-bg-warning text-dark';
        countEl.textContent = optItems.length
          ? (reqItems.length + ' + ' + optItems.length + ' optional')
          : String(reqItems.length);
      } else {
        countEl.className = 'badge rounded-pill text-bg-secondary';
        countEl.textContent = optItems.length + ' optional';
      }
      countEl.classList.remove('d-none');
    }

    var rowsHtml = items.map(function (it) {
      var isOpt = !!it.optional;
      var mealsTxt = (it.meals || []).map(function (m) {
        var nameHtml = m.recipe_slug
          ? '<a class="mp-meal-link" href="' + PR.esc(recipeViewHref(m.recipe_slug)) + '">' + PR.esc(m.title) + '</a>'
          : PR.esc(m.title);
        var sec = String(m.section || '').trim();
        var hideRedundantOptSec = isOpt && sec.toLowerCase() === 'optional';
        var secHtml = (sec && !hideRedundantOptSec) ? (' - ' + PR.esc(sec)) : '';
        var optSuffix = (!isOpt && m.optional) ? ' <span class="opacity-75">(optional)</span>' : '';
        return nameHtml + secHtml + ' (' + PR.esc(prettyShortDate(m.date)) + ')' + optSuffix;
      }).join(' · ');

      var byTxt = prettyShortDate(it.earliest_date);
      var reasonHtml = '';
      var actionsHtml = '';
      var targetStore = resolveMissingTargetStore(it);
      var plan = (it.store_plans && targetStore.id && it.store_plans[targetStore.id])
        ? it.store_plans[targetStore.id]
        : {
          add_mode: it.add_mode || (it.has_trip_before ? 'add_now' : 'need_trip'),
          schedule_date: it.schedule_date || '',
          target_trip_date: it.target_trip_date || '',
          too_early_trip_date: it.too_early_trip_date || '',
        };
      var shelfTxt = it.shelf_life_days ? ('~' + it.shelf_life_days + 'd shelf life') : 'perishable';
      var freshWinTxt = it.earliest_fresh_date
        ? (prettyShortDate(it.earliest_fresh_date) + '–' + byTxt)
        : ('by ' + byTxt);

      if (it.reason === 'on_list_no_trip') {
        var listLabel = it.store_name || 'shopping list';
        var detail = it.next_trip_after
          ? ('On ' + listLabel + ' · next trip ' + prettyShortDate(it.next_trip_after) + ' (after ' + byTxt + ')')
          : ('On ' + listLabel + ' · no trip scheduled by ' + byTxt);
        if (it.expired_date) detail += ' · current expires ' + prettyShortDate(it.expired_date);
        reasonHtml = '<span class="mp-missing-reason mp-reason-trip">'
          + '<i class="bi bi-cart-x"></i>' + PR.esc(detail) + '</span>';
        actionsHtml = '<button type="button" class="btn btn-sm btn-outline-info" '
          + 'data-on-click="mpMissingScheduleTrip(' + PR.escAttrJs(it.list_id || targetStore.id) + ', ' + PR.escAttrJs(it.recommended_trip_date || it.earliest_date) + ')">'
          + '<i class="bi bi-calendar-plus me-1"></i>Schedule ' + PR.esc(listLabel) + '</button>';
      } else {
        // Build safe action buttons based on shelf-life timing for targetStore
        if (plan.add_mode === 'schedule_add' && plan.schedule_date) {
          var schedLbl = prettyShortDate(plan.schedule_date);
          var targetTripLbl = prettyShortDate(plan.target_trip_date || plan.schedule_date);
          actionsHtml = '<button type="button" class="btn btn-sm btn-outline-info" '
            + 'title="Schedule a one-time add to ' + PR.esc(targetStore.name) + ' on ' + PR.esc(schedLbl) + ' for your ' + PR.esc(targetTripLbl) + ' trip" '
            + 'data-on-click="mpMissingScheduleAdd(' + PR.escAttrJs(targetStore.id) + ', ' + PR.escAttrJs(it.add_name) + ', ' + PR.escAttrJs(plan.schedule_date) + ', ' + PR.escAttrJs(plan.target_trip_date || '') + ', ' + PR.escAttrJs(it.key || '') + ', this)">'
            + '<i class="bi bi-clock-history me-1"></i>Add on ' + PR.esc(schedLbl) + '</button>';
        } else if (plan.add_mode === 'need_fresh_trip') {
          actionsHtml = '<button type="button" class="btn btn-sm btn-outline-info" '
            + 'data-on-click="mpMissingScheduleTrip(' + PR.escAttrJs(targetStore.id) + ', ' + PR.escAttrJs(it.recommended_trip_date || it.earliest_date) + ')">'
            + '<i class="bi bi-cart-plus me-1"></i>Schedule ' + PR.esc(targetStore.name) + '</button>';
        } else if (plan.add_mode === 'need_trip') {
          actionsHtml = '<button type="button" class="btn btn-sm btn-outline-primary" '
            + 'data-on-click="mpMissingAddItem(' + PR.escAttrJs(targetStore.id) + ', ' + PR.escAttrJs(it.add_name) + ', ' + PR.escAttrJs(it.key || '') + ', this)">'
            + '<i class="bi bi-plus-lg me-1"></i>Add to ' + PR.esc(targetStore.name) + '</button>'
            + '<button type="button" class="btn btn-sm btn-outline-info" '
            + 'data-on-click="mpMissingScheduleTrip(' + PR.escAttrJs(targetStore.id) + ', ' + PR.escAttrJs(it.recommended_trip_date || it.earliest_date) + ')">'
            + '<i class="bi bi-cart-plus me-1"></i>Schedule trip</button>';
        } else {
          actionsHtml = '<button type="button" class="btn btn-sm btn-outline-primary" '
            + 'data-on-click="mpMissingAddItem(' + PR.escAttrJs(targetStore.id) + ', ' + PR.escAttrJs(it.add_name) + ', ' + PR.escAttrJs(it.key || '') + ', this)">'
            + '<i class="bi bi-plus-lg me-1"></i>Add to ' + PR.esc(targetStore.name) + '</button>';
        }

        // Build reason description
        if (it.reason === 'expired_before_meal') {
          var expTxt = it.expired_date
            ? ('Expires ' + prettyShortDate(it.expired_date) + ' (before ' + byTxt + ')')
            : ('Expires before ' + byTxt);
          if (plan.add_mode === 'schedule_add') {
            expTxt += ' · too perishable for ' + prettyShortDate(plan.too_early_trip_date) + ' trip (' + shelfTxt + ')';
          } else if (plan.add_mode === 'need_fresh_trip') {
            expTxt += ' · too perishable for ' + prettyShortDate(plan.too_early_trip_date) + ' trip (' + shelfTxt + ', need ' + freshWinTxt + ')';
          } else if (plan.add_mode === 'need_trip') {
            expTxt += ' · no ' + targetStore.name + ' trip by ' + byTxt;
          }
          reasonHtml = '<span class="mp-missing-reason mp-reason-expired">'
            + '<i class="bi bi-hourglass-bottom"></i>' + PR.esc(expTxt) + '</span>';
        } else if (plan.add_mode === 'schedule_add') {
          var qTxt = 'Too perishable for ' + prettyShortDate(plan.too_early_trip_date) + ' ' + targetStore.name
            + ' trip (' + shelfTxt + ') · auto-adds ' + prettyShortDate(plan.schedule_date) + ' for ' + prettyShortDate(plan.target_trip_date);
          reasonHtml = '<span class="mp-missing-reason mp-reason-trip">'
            + '<i class="bi bi-clock-history"></i>' + PR.esc(qTxt) + '</span>';
        } else if (plan.add_mode === 'need_fresh_trip' || it.reason === 'trip_too_early') {
          var teTxt = 'Too perishable for ' + prettyShortDate(plan.too_early_trip_date) + ' ' + targetStore.name
            + ' trip (' + shelfTxt + ') · need a trip ' + freshWinTxt;
          reasonHtml = '<span class="mp-missing-reason mp-reason-expired">'
            + '<i class="bi bi-hourglass-split"></i>' + PR.esc(teTxt) + '</span>';
        } else if (plan.add_mode === 'need_trip' || it.reason === 'not_on_list_no_trip') {
          reasonHtml = '<span class="mp-missing-reason mp-reason-notrip">'
            + '<i class="bi bi-exclamation-circle"></i>Not on any list · no ' + PR.esc(targetStore.name) + ' trip scheduled by ' + PR.esc(byTxt) + '</span>';
        } else {
          reasonHtml = '<span class="mp-missing-reason mp-reason-plain">'
            + '<i class="bi bi-bag-plus"></i>Not in pantry or on any shopping list</span>';
        }
      }

      var dismissBtn = isOpt
        ? '<button type="button" class="btn btn-sm btn-outline-secondary" '
          + 'title="Dismiss optional ingredient for these meal(s)" '
          + 'aria-label="Dismiss optional ' + PR.esc(it.name) + '" '
          + 'data-on-click="mpMissingDismiss(' + PR.escAttrJs(it.key || '') + ', this)">'
          + '<i class="bi bi-x-lg"></i></button>'
        : '';
      var optBadge = isOpt
        ? '<span class="badge text-bg-secondary ms-1 mp-opt-badge">Optional</span>'
        : '';
      var mealsPrefix = isOpt ? 'Optional for ' : 'Needed for ';

      return '<div class="list-group-item mp-missing-row' + (isOpt ? ' mp-missing-row-optional' : '') + '">'
        + '<div class="mp-missing-info">'
        + '<div class="fw-semibold small d-flex align-items-center flex-wrap gap-1">'
        + '<span>' + PR.esc(it.name) + '</span>' + optBadge + '</div>'
        + '<div class="mp-missing-meals">' + mealsPrefix + mealsTxt + '</div>'
        + '<div>' + reasonHtml + '</div>'
        + '</div>'
        + '<div class="mp-missing-actions">' + actionsHtml + dismissBtn + '</div>'
        + '</div>';
    }).join('');

    body.innerHTML = '<div class="list-group list-group-flush">' + rowsHtml + '</div>';
  }

  function mealsForMissingKey(itemKey) {
    var items = (missingState && missingState.missing) || [];
    var hit = items.find(function (x) { return String(x.key || '') === String(itemKey || ''); });
    if (!hit || !Array.isArray(hit.meals)) return [];
    return hit.meals.map(function (m) {
      var ref = { title: m.title || '', recipe_slug: m.recipe_slug || null };
      if (m.section) ref.section = m.section;
      return ref;
    }).filter(function (m) { return !!m.title; });
  }

  async function mpMissingAddItem(listId, name, itemKey, btn) {
    if (!name) return;
    var orig = btn ? btn.innerHTML : '';
    if (btn) {
      btn.disabled = true;
      btn.innerHTML = '<span class="spinner-border spinner-border-sm"></span>';
    }
    try {
      var meals = mealsForMissingKey(itemKey);
      var payload = { list_id: String(listId || ''), note: name };
      if (meals.length) payload.meals = meals;
      var r = await fetch('mealie/shopping/items', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      if (!r.ok) throw new Error(await prErrText(r));
      showNotice('');
      await loadMonth();
    } catch (e) {
      if (btn) { btn.disabled = false; btn.innerHTML = orig; }
      showNotice('Could not add ' + name + ': ' + (e.message || e), 'danger');
    }
  }

  async function mpMissingScheduleAdd(listId, name, scheduleDate, targetTripDate, itemKey, btn) {
    if (!name || !scheduleDate) return;
    var orig = btn ? btn.innerHTML : '';
    if (btn) {
      btn.disabled = true;
      btn.innerHTML = '<span class="spinner-border spinner-border-sm"></span>';
    }
    try {
      var meals = mealsForMissingKey(itemKey);
      var payload = {
        item_name: name,
        list_id: String(listId || ''),
        interval_value: 1,
        interval_unit: 'once',
        next_run_date: scheduleDate,
      };
      if (meals.length) payload.meals = meals;
      var r = await fetch('mealie/shopping/automations', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      if (!r.ok) throw new Error(await prErrText(r));
      var storeLbl = storeNameForId(listId) || 'your list';
      var tripMsg = targetTripDate ? (' for your ' + prettyShortDate(targetTripDate) + ' trip') : '';
      showNotice(
        'Queued "' + name + '" to auto-add to ' + storeLbl + ' on ' + prettyShortDate(scheduleDate) + tripMsg + '.',
        'success'
      );
      await loadMonth();
    } catch (e) {
      if (btn) { btn.disabled = false; btn.innerHTML = orig; }
      showNotice('Could not schedule ' + name + ': ' + (e.message || e), 'danger');
    }
  }

  function mpMissingScheduleTrip(listId, tripDate) {
    openAddTripModal(tripDate || todayIso(), false, listId);
  }

  async function mpMissingDismiss(itemKey, btn) {
    var items = (missingState && missingState.missing) || [];
    var hit = items.find(function (x) { return String(x.key || '') === String(itemKey || ''); });
    if (!hit) return;
    var mealIds = (hit.meals || [])
      .map(function (m) { return parseInt(m.id, 10); })
      .filter(function (id) { return Number.isFinite(id); });
    if (!mealIds.length) return;
    var orig = btn ? btn.innerHTML : '';
    if (btn) {
      btn.disabled = true;
      btn.innerHTML = '<span class="spinner-border spinner-border-sm"></span>';
    }
    try {
      var r = await fetch('mealie/mealplan/missing/dismiss', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ingredient_key: itemKey, meal_ids: mealIds }),
      });
      if (!r.ok) throw new Error(await prErrText(r));
      lastDismissedOptional = { key: itemKey, name: hit.name, meal_ids: mealIds };
      await loadMonth();
      showNotice(
        'Dismissed optional ingredient <strong>' + PR.esc(hit.name) + '</strong>. '
        + '<button type="button" class="btn btn-sm btn-link p-0 ms-2 align-baseline" data-on-click="mpMissingUndoDismiss()">Undo</button>',
        'secondary',
        true
      );
    } catch (e) {
      if (btn) { btn.disabled = false; btn.innerHTML = orig; }
      showNotice('Could not dismiss ' + hit.name + ': ' + (e.message || e), 'danger');
    }
  }

  async function mpMissingUndoDismiss() {
    if (!lastDismissedOptional) return;
    var prev = lastDismissedOptional;
    lastDismissedOptional = null;
    try {
      var r = await fetch('mealie/mealplan/missing/undismiss', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ingredient_key: prev.key, meal_ids: prev.meal_ids }),
      });
      if (!r.ok) throw new Error(await prErrText(r));
      showNotice('');
      await loadMonth();
    } catch (e) {
      showNotice('Could not restore ' + prev.name + ': ' + (e.message || e), 'danger');
    }
  }

  // ── Shopping Trip Modal & Embedded Live Shopping List ────────────────────
  function setTripError(msg) {
    var el = $('mp-trip-err');
    if (!el) return;
    if (!msg) { el.classList.add('d-none'); el.textContent = ''; return; }
    el.textContent = msg;
    el.classList.remove('d-none');
  }

  function closeTripAc() {
    clearTimeout(tripAcTimer);
    tripAcMatches = [];
    tripAcIdx = -1;
    var menu = $('mp-trip-ac-menu');
    var input = $('mp-trip-sched-input');
    if (menu) { menu.classList.add('d-none'); menu.innerHTML = ''; }
    if (input) input.setAttribute('aria-expanded', 'false');
  }

  function renderTripAc() {
    var menu = $('mp-trip-ac-menu');
    var input = $('mp-trip-sched-input');
    if (!menu || !input) return;
    if (!tripAcMatches.length) { closeTripAc(); return; }
    menu.innerHTML = tripAcMatches.map(function (name, idx) {
      return '<button type="button" role="option" aria-selected="' + (idx === tripAcIdx ? 'true' : 'false') + '" '
        + 'class="list-group-item list-group-item-action mp-ac-item ' + (idx === tripAcIdx ? 'active' : '') + '" '
        + 'data-on-click="mpTripPickSuggestion(' + PR.escAttrJs(name) + ')">'
        + '<span class="text-truncate"><i class="bi bi-box-seam text-info me-2"></i>' + PR.esc(name) + '</span>'
        + '</button>';
    }).join('');
    menu.classList.remove('d-none');
    input.setAttribute('aria-expanded', 'true');
  }

  function mpTripSuggest(q) {
    clearTimeout(tripAcTimer);
    q = String(q || '').trim();
    if (!q) { closeTripAc(); return; }
    var seq = ++tripAcSeq;
    tripAcTimer = setTimeout(async function () {
      try {
        var r = await fetch('mealie/foods/suggest?limit=10&q=' + encodeURIComponent(q));
        if (!r.ok || seq !== tripAcSeq) return;
        var d = await r.json();
        if (seq !== tripAcSeq) return;
        tripAcMatches = (d.suggestions || []).filter(Boolean);
        tripAcIdx = -1;
        renderTripAc();
      } catch (_) {}
    }, 120);
  }

  function populateTripStoreSelect(selectedId) {
    var sel = $('mp-trip-store');
    if (!sel) return;
    sel.innerHTML = storesCache.map(function (s) {
      return '<option value="' + PR.esc(s.id) + '">' + PR.esc(s.name) + '</option>';
    }).join('');
    var target = selectedId && storesCache.some(function (s) { return String(s.id) === String(selectedId); })
      ? String(selectedId)
      : (defaultStoreId || (storesCache[0] && String(storesCache[0].id)) || '');
    if (target) sel.value = target;
  }

  function renderTripPreview(data) {
    var body = $('mp-trip-items-body');
    var heading = $('mp-trip-list-heading');
    var countEl = $('mp-trip-list-count');
    var schedWrap = $('mp-trip-sched-wrap');
    var schedInput = $('mp-trip-sched-input');
    if (!body) return;

    function openPageLink(href, label) {
      return '<a href="' + href + '" class="text-secondary text-decoration-none ms-1" '
        + 'title="' + PR.esc(label) + '" aria-label="' + PR.esc(label) + '">'
        + '<i class="bi bi-box-arrow-up-right"></i></a>';
    }

    var storeName = data.store_name || 'Shopping list';
    if (data.is_past) {
      tripPreviewData = null;
      if (schedWrap) schedWrap.classList.add('d-none');
      closeTripAc();
      var added = data.added_to_inventory || [];
      if (heading) heading.textContent = 'Added to inventory on ' + prettyShortDate(data.date);
      if (countEl) countEl.textContent = added.length === 1 ? '1 item' : added.length + ' items';
      if (!added.length) {
        body.innerHTML = '<div class="text-secondary small p-3 text-center">No items were added to inventory on '
          + PR.esc(prettyShortDate(data.date)) + '.</div>';
        return;
      }
      body.innerHTML = '<div class="list-group list-group-flush">' + added.map(function (it) {
        var lbl = it.display || it.name || '';
        return '<div class="list-group-item mp-trip-item-row">'
          + '<div class="d-flex align-items-center gap-2 min-width-0">'
          + '<i class="bi bi-box-seam text-success flex-shrink-0"></i>'
          + '<span class="small text-truncate">' + PR.esc(lbl) + '</span>'
          + '</div>'
          + '</div>';
      }).join('') + '</div>';
      return;
    }

    tripPreviewData = data;
    var hasEarlier = !!data.has_earlier_trip;
    if (schedWrap) schedWrap.classList.remove('d-none');
    if (schedInput) {
      schedInput.placeholder = hasEarlier
        ? ('Schedule one-off for ' + prettyShortDate(data.date) + '…')
        : ('Add to ' + storeName + '…');
    }
    if (heading) {
      heading.innerHTML = hasEarlier
        ? (PR.esc('Scheduled for ' + prettyShortDate(data.date)) + openPageLink('ui/shopping-automations', 'Manage automations'))
        : (PR.esc(storeName + ' list') + openPageLink('ui/shopping', 'Edit shopping list'));
    }

    var items = hasEarlier ? [] : (data.items || []);
    var projected = data.projected || [];
    var unchecked = items.filter(function (i) { return !i.checked; }).length;
    var total = unchecked + projected.length;
    if (countEl) {
      if (hasEarlier) {
        countEl.textContent = projected.length === 1 ? '1 scheduled' : (projected.length + ' scheduled');
      } else {
        countEl.textContent = projected.length
          ? (unchecked + ' on list · ' + projected.length + ' scheduled')
          : (total === 1 ? '1 item' : total + ' items');
      }
    }

    if (!items.length && !projected.length) {
      if (hasEarlier) {
        var prevLbl = data.prev_trip_date ? prettyShortDate(data.prev_trip_date) : 'an earlier trip';
        body.innerHTML = '<div class="text-secondary small p-3 text-center">'
          + 'Your current ' + PR.esc(storeName) + ' list will be cleared on ' + PR.esc(prevLbl) + '. '
          + 'No new scheduled items for ' + PR.esc(prettyShortDate(data.date)) + ' yet.'
          + '</div>';
      } else {
        body.innerHTML = '<div class="text-secondary small p-3 text-center">No items on '
          + PR.esc(storeName) + ' for ' + PR.esc(prettyShortDate(data.date)) + ' yet.</div>';
      }
      return;
    }

    function tripMealTagsHtml(meals) {
      if (!Array.isArray(meals) || !meals.length) return '';
      return '<div class="mp-trip-meal-tags">' + meals.map(function (m) {
        if (!m || !m.title) return '';
        var tagLabel = m.section ? (m.title + ' - ' + m.section) : m.title;
        if (m.recipe_slug) {
          return '<a class="mp-trip-meal-tag" href="' + PR.esc(recipeViewHref(m.recipe_slug)) + '" '
            + 'title="Open recipe: ' + PR.esc(tagLabel) + '">'
            + '<i class="bi bi-journal-richtext" aria-hidden="true"></i>'
            + '<span class="text-truncate">' + PR.esc(tagLabel) + '</span></a>';
        }
        return '<span class="mp-trip-meal-tag">'
          + '<span class="text-truncate">' + PR.esc(tagLabel) + '</span></span>';
      }).join('') + '</div>';
    }

    var html = '';
    if (items.length) {
      html += '<div class="list-group list-group-flush">' + items.map(function (i) {
        var idArg = PR.escAttrJs(String(i.id));
        var lbl = i.display || i.note || (i.food && i.food.name) || '';
        var autoIcon = i.automated
          ? '<i class="bi bi-arrow-repeat text-info ms-2 mp-trip-auto-icon" title="Added automatically by Shopping Automations"></i>'
          : '';
        var rowCls = i.checked ? ' opacity-50 text-decoration-line-through' : '';
        var leadIcon = i.checked ? 'bi-check2 text-success' : 'bi-dot text-secondary';
        var tagsHtml = tripMealTagsHtml(i.meals);
        return '<div class="list-group-item mp-trip-item-row">'
          + '<div class="min-width-0 flex-grow-1">'
          + '<div class="d-flex align-items-center gap-1 min-width-0' + rowCls + '">'
          + '<i class="bi ' + leadIcon + ' flex-shrink-0"></i>'
          + '<span class="small text-truncate">' + PR.esc(lbl) + '</span>'
          + autoIcon
          + '</div>'
          + tagsHtml
          + '</div>'
          + '<button type="button" class="btn btn-sm btn-link text-secondary p-0 px-1 flex-shrink-0" '
          + 'data-on-click="mpTripRemoveItem(' + idArg + ', this)" title="Remove from list" aria-label="Remove ' + PR.esc(lbl) + '">'
          + '<i class="bi bi-x-lg"></i></button>'
          + '</div>';
      }).join('') + '</div>';
    }

    if (projected.length) {
      if (!hasEarlier) {
        html += '<div class="mp-trip-section-hdr">'
          + '<i class="bi bi-arrow-repeat text-info me-1"></i>Scheduled automations by ' + PR.esc(prettyShortDate(data.date))
          + openPageLink('ui/shopping-automations', 'Manage automations')
          + '</div>';
      } else if (data.prev_trip_date) {
        html += '<div class="mp-trip-section-hdr">'
          + '<i class="bi bi-calendar-event text-info me-1"></i>Added after your ' + PR.esc(prettyShortDate(data.prev_trip_date)) + ' ' + PR.esc(storeName) + ' trip'
          + '</div>';
      }
      html += '<div class="list-group list-group-flush">' + projected.map(function (p) {
        var lbl = p.display || p.note || '';
        var isOnce = p.one_shot || p.interval_unit === 'once';
        var dueTxt = p.due_date
          ? (isOnce ? ('Adds ' + prettyShortDate(p.due_date)) : ('Due ' + prettyShortDate(p.due_date)))
          : (isOnce ? 'One-time' : 'Scheduled');
        var iconCls = isOnce ? 'bi-calendar-event' : 'bi-arrow-repeat';
        var iconTitle = isOnce ? 'One-time scheduled add' : 'Will be added automatically';
        var delOneOffBtn = (isOnce && p.automation_id)
          ? '<button type="button" class="btn btn-sm btn-link text-secondary p-0 px-1 flex-shrink-0" '
            + 'data-on-click="mpTripDeleteOneOff(' + p.automation_id + ', this)" '
            + 'title="Remove scheduled one-off" aria-label="Remove ' + PR.esc(lbl) + '">'
            + '<i class="bi bi-x-lg"></i></button>'
          : '';
        var projTagsHtml = tripMealTagsHtml(p.meals);
        return '<div class="list-group-item mp-trip-item-row mp-trip-proj-row">'
          + '<div class="min-width-0 flex-grow-1">'
          + '<div class="d-flex align-items-center gap-2 min-width-0">'
          + '<i class="bi ' + iconCls + ' text-info flex-shrink-0" title="' + iconTitle + '"></i>'
          + '<span class="small text-truncate">' + PR.esc(lbl) + '</span>'
          + '</div>'
          + projTagsHtml
          + '</div>'
          + '<div class="d-flex align-items-center gap-1 flex-shrink-0">'
          + '<span class="badge text-bg-secondary opacity-75">' + PR.esc(dueTxt) + '</span>'
          + delOneOffBtn
          + '</div>'
          + '</div>';
      }).join('') + '</div>';
    }

    body.innerHTML = html;
  }

  async function loadTripPreview() {
    var sel = $('mp-trip-store');
    var dateEl = $('mp-trip-date');
    var body = $('mp-trip-items-body');
    if (!sel || !dateEl || !body) return;
    var lid = sel.value;
    var dt = dateEl.value;
    if (!lid || !dt) {
      body.innerHTML = '<div class="text-secondary small p-3 text-center">Pick a store and date to preview the shopping list.</div>';
      return;
    }
    var seq = ++tripPreviewSeq;
    body.innerHTML = '<div class="text-secondary small p-3 text-center"><span class="spinner-border spinner-border-sm me-2"></span>Loading shopping list…</div>';
    try {
      var params = new URLSearchParams({ list_id: lid, date: dt });
      var r = await fetch('mealie/mealplan/shopping-trips/preview?' + params.toString());
      if (seq !== tripPreviewSeq) return;
      var d = await r.json();
      if (!r.ok) throw new Error(d.detail || d.message || r.statusText);
      renderTripPreview(d);
    } catch (e) {
      if (seq !== tripPreviewSeq) return;
      body.innerHTML = '<div class="text-danger small p-3">Could not load shopping list: ' + PR.esc(e.message || String(e)) + '</div>';
    }
  }

  function weekdayName(iso) {
    var d = parseIso(iso);
    return d ? FULL_DAYS[d.getDay()] : 'week';
  }

  function populateTripRepeatSelect(anchorDateIso, intervalVal, unitVal) {
    var sel = $('mp-trip-repeat');
    var customWrap = $('mp-trip-custom-repeat');
    var nEl = $('mp-trip-repeat-n');
    var uEl = $('mp-trip-repeat-unit');
    if (!sel) return;
    var wd = weekdayName(anchorDateIso || todayIso());
    var prevVal = sel.value;
    var opts = [
      ['0', 'Does not repeat'],
      ['1:weeks', 'Every ' + wd],
      ['2:weeks', 'Every 2 weeks on ' + wd],
      ['3:weeks', 'Every 3 weeks on ' + wd],
      ['4:weeks', 'Every 4 weeks on ' + wd],
      ['custom', 'Custom interval…'],
    ];
    sel.innerHTML = opts.map(function (kv) {
      return '<option value="' + PR.esc(kv[0]) + '">' + PR.esc(kv[1]) + '</option>';
    }).join('');

    if (intervalVal !== undefined) {
      var n = parseInt(intervalVal, 10) || 0;
      var u = String(unitVal || 'weeks').toLowerCase();
      if (n <= 0) {
        sel.value = '0';
      } else if (u === 'weeks' && n >= 1 && n <= 4) {
        sel.value = n + ':weeks';
      } else {
        sel.value = 'custom';
        if (nEl) nEl.value = String(n);
        if (uEl) uEl.value = u === 'days' ? 'days' : 'weeks';
      }
    } else if (prevVal) {
      sel.value = prevVal;
    }
    if (customWrap) customWrap.classList.toggle('d-none', sel.value !== 'custom');
  }

  function mpTripRepeatChanged() {
    var sel = $('mp-trip-repeat');
    var customWrap = $('mp-trip-custom-repeat');
    if (sel && customWrap) {
      customWrap.classList.toggle('d-none', sel.value !== 'custom');
    }
  }

  function readTripRepeatChoice() {
    var sel = $('mp-trip-repeat');
    if (!sel || sel.value === '0') return { interval: 0, unit: 'weeks' };
    if (sel.value === 'custom') {
      var n = parseInt(($('mp-trip-repeat-n') && $('mp-trip-repeat-n').value) || '1', 10) || 1;
      var u = ($('mp-trip-repeat-unit') && $('mp-trip-repeat-unit').value) || 'weeks';
      return { interval: Math.max(1, n), unit: u };
    }
    var parts = sel.value.split(':');
    return { interval: parseInt(parts[0], 10) || 1, unit: parts[1] || 'weeks' };
  }

  function syncTripScopeUI() {
    var isRec = !!(editingTripObj && editingTripObj.is_recurring);
    var isOverride = !!(editingTripObj && editingTripObj.is_override);
    var isFirstOcc = !!(isRec && editingTripObj.series_anchor_date && editingTripObj.occurrence_date === editingTripObj.series_anchor_date);
    var seriesInfo = $('mp-trip-series-info');
    var scopeGroup = $('mp-trip-scope-group');
    var repeatWrap = $('mp-trip-repeat-wrap');
    var singleBtn = $('mp-scope-single-btn');
    var seriesBtn = $('mp-scope-series-btn');
    if (isOverride) tripEditScope = 'single';
    if (seriesInfo) seriesInfo.classList.toggle('d-none', !isRec);
    if (scopeGroup) scopeGroup.classList.toggle('d-none', !isRec || isOverride);
    if (repeatWrap) repeatWrap.classList.toggle('d-none', isRec && (isOverride || tripEditScope === 'single'));
    if (singleBtn) {
      singleBtn.className = tripEditScope === 'single' ? 'btn btn-primary' : 'btn btn-outline-secondary';
    }
    if (seriesBtn) {
      seriesBtn.textContent = 'Going forward';
      seriesBtn.className = tripEditScope === 'following' ? 'btn btn-primary' : 'btn btn-outline-secondary';
    }
  }

  function mpSetTripScope(scope) {
    tripEditScope = (scope === 'following' || scope === 'series') ? 'following' : 'single';
    if (editingTripObj && tripEditScope === 'following') {
      populateTripRepeatSelect(
        $('mp-trip-date').value || editingTripObj.series_anchor_date || editingTripObj.date,
        editingTripObj.repeat_interval,
        editingTripObj.repeat_unit
      );
    }
    syncTripScopeUI();
  }

  function mpTripSelectionChanged() {
    closeTripAc();
    // Refresh weekday wording in the Repeat dropdown when the date changes
    var dt = $('mp-trip-date') ? $('mp-trip-date').value : '';
    if (dt && (!editingTripObj || !editingTripObj.is_recurring || tripEditScope === 'following')) {
      populateTripRepeatSelect(dt);
    }
    loadTripPreview();
  }

  async function mpTripScheduleOneOff(name) {
    var clean = String(name || '').trim();
    var sel = $('mp-trip-store');
    if (!clean || !sel || !sel.value || !tripPreviewData || tripPreviewData.is_past) return;
    setTripError('');
    try {
      var r;
      if (tripPreviewData.has_earlier_trip) {
        var tripDate = $('mp-trip-date') ? $('mp-trip-date').value : tripPreviewData.date;
        var schedDate = tripPreviewData.prev_trip_date
          ? addDays(tripPreviewData.prev_trip_date, 1)
          : (tripDate || todayIso());
        if (tripDate && schedDate > tripDate) schedDate = tripDate;
        r = await fetch('mealie/shopping/automations', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            item_name: clean,
            list_id: String(sel.value),
            interval_value: 1,
            interval_unit: 'once',
            next_run_date: schedDate,
          }),
        });
      } else {
        r = await fetch('mealie/shopping/items', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ list_id: String(sel.value), note: clean }),
        });
      }
      if (!r.ok) throw new Error(await prErrText(r));
      var input = $('mp-trip-sched-input');
      if (input) input.value = '';
      tripListDirty = true;
      await loadTripPreview();
      if (input) input.focus();
    } catch (e) {
      setTripError('Could not add item: ' + (e.message || e));
    }
  }

  function mpTripPickSuggestion(name) {
    closeTripAc();
    mpTripScheduleOneOff(name);
  }

  function mpTripScheduleItem(ev) {
    ev.preventDefault();
    closeTripAc();
    var input = $('mp-trip-sched-input');
    if (input) mpTripScheduleOneOff(input.value);
  }

  async function mpTripRemoveItem(id, btn) {
    if (btn) btn.disabled = true;
    setTripError('');
    try {
      var r = await fetch('mealie/shopping/items/' + encodeURIComponent(id), {
        method: 'DELETE',
      });
      if (!r.ok) throw new Error(await prErrText(r));
      tripListDirty = true;
      await loadTripPreview();
    } catch (e) {
      setTripError('Could not remove item: ' + (e.message || e));
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  async function mpTripDeleteOneOff(ruleId, btn) {
    if (btn) btn.disabled = true;
    setTripError('');
    try {
      var r = await fetch('mealie/shopping/automations/' + encodeURIComponent(ruleId), {
        method: 'DELETE',
      });
      if (!r.ok) throw new Error(await prErrText(r));
      tripListDirty = true;
      await loadTripPreview();
    } catch (e) {
      setTripError('Could not remove scheduled item: ' + (e.message || e));
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  async function ensureStoresLoaded() {
    if (storesCache.length) return;
    try {
      var r = await fetch('mealie/shopping/all');
      if (!r.ok) return;
      var d = await r.json();
      storesCache = (d.lists || []).map(function (l) { return { id: String(l.id), name: l.name }; });
      defaultStoreId = String(d.default_list_id || (storesCache[0] && storesCache[0].id) || '');
    } catch (_) {}
  }

  async function openAddTripModal(dateIso, showSwitch, presetStoreId) {
    if (!HAS_SHOPPING) return;
    editingTripId = null;
    editingTripObj = null;
    tripEditScope = 'single';
    tripListDirty = false;
    setTripError('');
    closeTripAc();
    await ensureStoresLoaded();
    var titleEl = $('mp-trip-modal-title');
    if (titleEl) titleEl.innerHTML = '<i class="bi bi-cart3 text-info me-2"></i><span>Schedule Shopping Trip</span>';
    var sw = $('mp-trip-mode-switch');
    if (sw) sw.classList.toggle('d-none', !showSwitch);
    $('mp-trip-delete-btn').classList.add('d-none');
    var delSeriesBtn = $('mp-trip-delete-series-btn');
    if (delSeriesBtn) delSeriesBtn.classList.add('d-none');
    $('mp-trip-save-btn').innerHTML = '<i class="bi bi-check-lg me-1"></i>Add trip';
    populateTripStoreSelect(presetStoreId || defaultStoreId);
    var resolvedDate = dateIso || todayIso();
    $('mp-trip-date').value = resolvedDate;
    populateTripRepeatSelect(resolvedDate, 0, 'weeks');
    syncTripScopeUI();
    var schedInput = $('mp-trip-sched-input');
    if (schedInput) schedInput.value = '';
    bootstrap.Modal.getOrCreateInstance($('mpTripModal')).show();
    loadTripPreview();
  }

  async function openEditTripModal(trip) {
    if (!HAS_SHOPPING) return;
    editingTripId = trip.id;
    editingTripObj = trip;
    tripEditScope = 'single';
    tripListDirty = false;
    setTripError('');
    closeTripAc();
    await ensureStoresLoaded();
    var titleEl = $('mp-trip-modal-title');
    if (titleEl) titleEl.innerHTML = '<i class="bi bi-cart3 text-info me-2"></i><span>' + PR.esc(trip.store_name || 'Shopping Trip') + '</span>';
    var sw = $('mp-trip-mode-switch');
    if (sw) sw.classList.add('d-none');

    var delBtn = $('mp-trip-delete-btn');
    var delSeriesBtn = $('mp-trip-delete-series-btn');
    if (trip.is_recurring) {
      delBtn.classList.remove('d-none');
      delBtn.innerHTML = '<i class="bi bi-x-circle me-1"></i>Skip this trip';
      if (delSeriesBtn) {
        delSeriesBtn.textContent = 'Delete going forward';
        delSeriesBtn.classList.toggle('d-none', !!trip.is_override);
      }
    } else {
      delBtn.classList.remove('d-none');
      delBtn.innerHTML = '<i class="bi bi-trash me-1"></i>Delete trip';
      if (delSeriesBtn) delSeriesBtn.classList.add('d-none');
    }
    $('mp-trip-save-btn').innerHTML = '<i class="bi bi-check-lg me-1"></i>Save';
    populateTripStoreSelect(trip.list_id);
    $('mp-trip-date').value = trip.date || todayIso();

    if (trip.is_recurring) {
      var seriesText = $('mp-trip-series-text');
      var resetBtn = $('mp-trip-reset-override-btn');
      var repText = trip.repeat_label || 'Repeats';
      var lowRep = repText.charAt(0).toLowerCase() + repText.slice(1);
      if (seriesText) {
        if (trip.is_override && trip.occurrence_date && trip.date !== trip.occurrence_date) {
          seriesText.innerHTML = '<i class="bi bi-arrow-repeat text-info me-1"></i>Moved from <strong>'
            + PR.esc(prettyShortDate(trip.occurrence_date)) + '</strong> · Series repeats <strong>' + PR.esc(lowRep) + '</strong>';
        } else if (trip.is_override) {
          seriesText.innerHTML = '<i class="bi bi-arrow-repeat text-info me-1"></i>Overridden for this date · Series repeats <strong>'
            + PR.esc(lowRep) + '</strong>';
        } else {
          seriesText.innerHTML = '<i class="bi bi-arrow-repeat text-info me-1"></i>Repeats <strong>' + PR.esc(lowRep) + '</strong>';
        }
      }
      if (resetBtn) resetBtn.classList.toggle('d-none', !trip.is_override);
      populateTripRepeatSelect(trip.series_anchor_date || trip.date, trip.repeat_interval, trip.repeat_unit);
    } else {
      populateTripRepeatSelect(trip.date || todayIso(), 0, 'weeks');
    }
    syncTripScopeUI();

    var schedInput = $('mp-trip-sched-input');
    if (schedInput) schedInput.value = '';
    bootstrap.Modal.getOrCreateInstance($('mpTripModal')).show();
    loadTripPreview();
  }

  function mpOpenAddTripToday() {
    openAddTripModal(todayIso(), false);
  }

  async function mpSyncGcal() {
    var btn = $('mp-gcal-sync-btn');
    if (btn) {
      btn.disabled = true;
      btn.innerHTML = '<span class="spinner-border spinner-border-sm me-1"></span>Syncing…';
    }
    try {
      var r = await fetch('mealie/mealplan/gcal-sync', { method: 'POST' });
      var d = await r.json().catch(function () { return {}; });
      if (!r.ok) throw new Error(d.detail || r.statusText);
      await loadMonth();
      if (btn) {
        btn.classList.remove('btn-outline-secondary');
        btn.classList.add('btn-success');
        btn.innerHTML = '<i class="bi bi-check2 me-1"></i>Synced';
        setTimeout(function () {
          btn.classList.remove('btn-success');
          btn.classList.add('btn-outline-secondary');
          btn.innerHTML = '<i class="bi bi-arrow-repeat me-1"></i>Sync';
        }, 2000);
      }
    } catch (e) {
      setStatus('Google Calendar sync failed: ' + (e.message || e), 'warning');
      if (btn) btn.innerHTML = '<i class="bi bi-arrow-repeat me-1"></i>Sync';
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  function mpSwitchToTripModal() {
    var dateIso = ($('mp-date') && $('mp-date').value) || todayIso();
    var mealModal = bootstrap.Modal.getInstance($('mpMealModal'));
    if (mealModal) mealModal.hide();
    openAddTripModal(dateIso, true);
  }

  function mpSwitchToMealModal() {
    var dateIso = ($('mp-trip-date') && $('mp-trip-date').value) || todayIso();
    var tripModal = bootstrap.Modal.getInstance($('mpTripModal'));
    if (tripModal) tripModal.hide();
    openAddModal(dateIso, 'meal');
  }

  function mpSwitchToEatOutModal() {
    var dateIso = ($('mp-trip-date') && $('mp-trip-date').value) || todayIso();
    var tripModal = bootstrap.Modal.getInstance($('mpTripModal'));
    if (tripModal) tripModal.hide();
    openAddModal(dateIso, 'eatout');
  }

  async function mpSaveTrip() {
    setTripError('');
    var listId = $('mp-trip-store').value;
    var dateIso = $('mp-trip-date').value.trim();
    if (!listId) { setTripError('Choose a store.'); return; }
    if (!dateIso) { setTripError('Choose a date.'); return; }
    var btn = $('mp-trip-save-btn');
    btn.disabled = true;
    try {
      var isRec = !!(editingTripObj && editingTripObj.is_recurring);
      var targetId = isRec ? (editingTripObj.series_id || editingTripObj.id) : editingTripId;
      var payload = { list_id: listId, date: dateIso };
      if (editingTripId == null) {
        var repNew = readTripRepeatChoice();
        payload.repeat_interval = repNew.interval;
        payload.repeat_unit = repNew.unit;
      } else if (!isRec) {
        var repUpd = readTripRepeatChoice();
        payload.repeat_interval = repUpd.interval;
        payload.repeat_unit = repUpd.unit;
        payload.scope = 'series';
      } else if (tripEditScope === 'following') {
        var repSer = readTripRepeatChoice();
        payload.repeat_interval = repSer.interval;
        payload.repeat_unit = repSer.unit;
        payload.occurrence_date = editingTripObj.occurrence_date;
        payload.scope = 'following';
      } else {
        payload.occurrence_date = editingTripObj.occurrence_date;
        payload.scope = 'single';
      }

      var url = editingTripId != null
        ? 'mealie/mealplan/shopping-trips/' + targetId
        : 'mealie/mealplan/shopping-trips';
      var r = await fetch(url, {
        method: editingTripId != null ? 'PUT' : 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      var d = await r.json();
      if (!r.ok) throw new Error(d.detail || d.message || r.statusText);
      tripListDirty = false;
      bootstrap.Modal.getInstance($('mpTripModal')).hide();
      await loadMonth();
    } catch (e) {
      setTripError('Could not save trip: ' + (e.message || e));
    } finally {
      btn.disabled = false;
    }
  }

  async function mpResetTripOverride() {
    if (!editingTripObj || !editingTripObj.is_recurring) return;
    setTripError('');
    try {
      var targetId = editingTripObj.series_id || editingTripObj.id;
      var r = await fetch('mealie/mealplan/shopping-trips/' + targetId, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          occurrence_date: editingTripObj.occurrence_date,
          reset_override: true,
        }),
      });
      var d = await r.json();
      if (!r.ok) throw new Error(d.detail || d.message || r.statusText);
      tripListDirty = false;
      bootstrap.Modal.getInstance($('mpTripModal')).hide();
      await loadMonth();
    } catch (e) {
      setTripError('Could not reset trip: ' + (e.message || e));
    }
  }

  async function mpDeleteTrip(scope) {
    if (editingTripId == null) return;
    var isRec = !!(editingTripObj && editingTripObj.is_recurring);
    var isFirstOcc = !!(isRec && editingTripObj.series_anchor_date && editingTripObj.occurrence_date === editingTripObj.series_anchor_date);
    var delScope = isRec ? ((scope === 'following' || scope === 'series') ? 'following' : 'single') : 'series';
    if (isRec && delScope === 'following') {
      var promptText = isFirstOcc
        ? 'Delete this repeating shopping trip (' + (editingTripObj.repeat_label || 'repeating') + ') going forward?'
        : 'Delete this trip (' + prettyShortDate(editingTripObj.occurrence_date || editingTripObj.date) + ') and all future trips in this series? Earlier trips will be kept.';
      var ok = await PR.confirmBox(
        promptText,
        { title: 'Delete going forward?', ok: 'Delete going forward', danger: true }
      );
      if (!ok) return;
    }
    var btn = delScope === 'following' && isRec ? $('mp-trip-delete-series-btn') : $('mp-trip-delete-btn');
    if (btn) btn.disabled = true;
    try {
      var targetId = isRec ? (editingTripObj.series_id || editingTripObj.id) : editingTripId;
      var qs = new URLSearchParams({ scope: delScope });
      if (isRec && editingTripObj.occurrence_date) qs.set('occurrence_date', editingTripObj.occurrence_date);
      var r = await fetch('mealie/mealplan/shopping-trips/' + targetId + '?' + qs.toString(), { method: 'DELETE' });
      if (!r.ok) throw new Error(await prErrText(r));
      tripListDirty = false;
      bootstrap.Modal.getInstance($('mpTripModal')).hide();
      await loadMonth();
    } catch (e) {
      setTripError('Could not delete trip: ' + (e.message || e));
    } finally {
      if (btn) btn.disabled = false;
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

    if (spanEl.dataset.tripKey) {
      var trip = tripsByKey[spanEl.dataset.tripKey];
      if (!trip) return;
      var tripAnchor = dateUnderPoint(e.clientX, e.clientY) || trip.date;
      drag = {
        pointerId: e.pointerId,
        kind: 'trip',
        mode: 'move',
        trip: trip,
        spanEl: spanEl,
        startX: e.clientX,
        startY: e.clientY,
        moved: false,
        anchorDate: tripAnchor,
        origStart: trip.date,
        origSpan: 1,
        previewStart: trip.date,
        previewSpan: 1,
      };
      if (spanEl.setPointerCapture) {
        try { spanEl.setPointerCapture(e.pointerId); } catch (_) {}
      }
      e.preventDefault();
      return;
    }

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
      kind: 'meal',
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
      var sel = drag.kind === 'trip'
        ? '.mp-span[data-trip-key="' + drag.trip.instance_key + '"]'
        : '.mp-span[data-entry-id="' + drag.entry.id + '"]';
      document.querySelectorAll(sel).forEach(function (el) {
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
    if (drag.kind === 'trip') {
      ghost.textContent = drag.trip.store_name + ' · ' + prettyShortDate(drag.previewStart);
    } else {
      var dayLabel = drag.previewSpan === 1 ? '1 day' : drag.previewSpan + ' days';
      ghost.textContent = drag.entry.title + ' · ' + dayLabel;
    }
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

    if (state.kind === 'trip') {
      if (!state.moved) {
        openEditTripModal(state.trip);
        return;
      }
      if (state.previewStart === state.origStart) return;
      state.trip.date = state.previewStart;
      renderCalendar();
      try {
        var targetId = state.trip.is_recurring ? (state.trip.series_id || state.trip.id) : state.trip.id;
        var body = { date: state.previewStart };
        if (state.trip.is_recurring) {
          body.occurrence_date = state.trip.occurrence_date;
          body.scope = 'single';
        }
        var tr = await fetch('mealie/mealplan/shopping-trips/' + targetId, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        });
        if (!tr.ok) throw new Error(await prErrText(tr));
        showNotice('');
        // Reload so projected automation counts & override labels recalculate
        await loadMonth();
      } catch (err) {
        showNotice('Could not move shopping trip: ' + (err.message || err), 'danger');
        await loadMonth();
      }
      return;
    }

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
      await loadMonth();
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

    var tripInput = $('mp-trip-sched-input');
    var tripAcWrap = $('mp-trip-ac-wrap');
    if (tripInput) {
      tripInput.addEventListener('keydown', function (e) {
        if (!tripAcMatches.length) return;
        if (e.key === 'ArrowDown') {
          e.preventDefault();
          tripAcIdx = (tripAcIdx + 1) % tripAcMatches.length;
          renderTripAc();
        } else if (e.key === 'ArrowUp') {
          e.preventDefault();
          tripAcIdx = (tripAcIdx <= 0 ? tripAcMatches.length : tripAcIdx) - 1;
          renderTripAc();
        } else if (e.key === 'Enter' && tripAcIdx >= 0) {
          e.preventDefault();
          mpTripPickSuggestion(tripAcMatches[tripAcIdx]);
        } else if (e.key === 'Escape') {
          closeTripAc();
        }
      });
    }

    var tripModalEl = $('mpTripModal');
    if (tripModalEl) {
      tripModalEl.addEventListener('hidden.bs.modal', function () {
        closeTripAc();
        if (tripListDirty) {
          tripListDirty = false;
          loadMonth();
        }
      });
    }

    document.addEventListener('click', function (e) {
      if (acWrap && !acWrap.contains(e.target)) closeAc();
      if (tripAcWrap && !tripAcWrap.contains(e.target)) closeTripAc();
    });

    // Register global action handlers for data-on-*
    window.mpPrevMonth = mpPrevMonth;
    window.mpNextMonth = mpNextMonth;
    window.mpGoToday = mpGoToday;
    window.mpClickDay = mpClickDay;
    window.mpOpenAddToday = mpOpenAddToday;
    window.mpOpenAddTripToday = mpOpenAddTripToday;
    window.mpSetModalMode = mpSetModalMode;
    window.mpToggleModalIngredients = mpToggleModalIngredients;
    window.mpSwitchToTripModal = mpSwitchToTripModal;
    window.mpSwitchToMealModal = mpSwitchToMealModal;
    window.mpSwitchToEatOutModal = mpSwitchToEatOutModal;
    window.mpTripSelectionChanged = mpTripSelectionChanged;
    window.mpTripRepeatChanged = mpTripRepeatChanged;
    window.mpSetTripScope = mpSetTripScope;
    window.mpResetTripOverride = mpResetTripOverride;
    window.mpMissingStoreChanged = mpMissingStoreChanged;
    window.mpMissingAddItem = mpMissingAddItem;
    window.mpMissingScheduleAdd = mpMissingScheduleAdd;
    window.mpMissingScheduleTrip = mpMissingScheduleTrip;
    window.mpMissingDismiss = mpMissingDismiss;
    window.mpMissingUndoDismiss = mpMissingUndoDismiss;
    window.mpTripSuggest = mpTripSuggest;
    window.mpTripPickSuggestion = mpTripPickSuggestion;
    window.mpTripScheduleItem = mpTripScheduleItem;
    window.mpTripRemoveItem = mpTripRemoveItem;
    window.mpTripDeleteOneOff = mpTripDeleteOneOff;
    window.mpSaveTrip = mpSaveTrip;
    window.mpDeleteTrip = mpDeleteTrip;
    window.mpTitleInput = mpTitleInput;
    window.mpPickRecipe = mpPickRecipe;
    window.mpPickSuggestion = mpPickSuggestion;
    window.mpSetSuggestFilter = mpSetSuggestFilter;
    window.mpDateChanged = mpDateChanged;
    window.mpStepDays = mpStepDays;
    window.mpDaysManualInput = mpDaysManualInput;
    window.mpUpdateRangeHint = mpUpdateRangeHint;
    window.mpMealTypeChanged = mpMealTypeChanged;
    window.mpSaveModal = mpSaveModal;
    window.mpDeleteCurrent = mpDeleteCurrent;
    window.mpCookCurrent = mpCookCurrent;
    window.mpSyncGcal = mpSyncGcal;

    loadRecipesCache();
    loadMonth();
  })();
})();
