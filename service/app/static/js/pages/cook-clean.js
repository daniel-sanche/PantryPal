// PantryPal Clean Cook page (templates/cook_clean.html).
// Category-filtered suggestions with Ready / Pantry Staples front and center,
// and Worth a Shop Run & From the Web cleanly collapsed by default.
(function () {
  var COOK_DATA = JSON.parse((document.getElementById('cook-data') || {}).textContent || '{}');
  var MEALIE_URL = document.documentElement.dataset.demo === '1' ? null : COOK_DATA.mealie_url;
  var NATIVE_BACKEND = !!COOK_DATA.native_backend;
  var LIBRARY_NAME = COOK_DATA.library_name || 'My Recipes';
  var RECIPE_CATEGORIES = Array.isArray(COOK_DATA.recipe_categories)
    ? COOK_DATA.recipe_categories
    : ['Dinner', 'Breakfast', 'Lunch', 'Snacks', 'Baking'];
  var RECIPE_DEFAULT_CATEGORY = COOK_DATA.recipe_default_category || 'Dinner';

  var activeCategory = RECIPE_DEFAULT_CATEGORY;
  var cardSeq = 0;
  var cardIndex = {};
  var cookPreview = null;
  var aiDraft = null;
  var planRecipeId = null;

  function $(id) { return document.getElementById(id); }

  function showToast(msg, isErr) {
    var el = $('cookToast');
    var body = $('cookToastMsg');
    if (!el || !body) return;
    el.className = 'toast align-items-center border-0 ' + (isErr ? 'text-bg-danger' : 'text-bg-success');
    body.textContent = msg;
    bootstrap.Toast.getOrCreateInstance(el, { delay: 2600 }).show();
  }

  function safeUrl(u) {
    var s = String(u || '').trim();
    if (!s) return null;
    if (s.startsWith('/') && !s.startsWith('//')) return s.replace(/^\/+/, '');
    try {
      var p = new URL(s);
      return (p.protocol === 'http:' || p.protocol === 'https:') ? p.href : null;
    } catch (e) { return null; }
  }

  // --------------------------------------------------------- category tabs --
  function renderCategoryTabs() {
    var el = $('cook-cat-tabs');
    if (!el) return;
    var tabs = RECIPE_CATEGORIES.slice();
    if (NATIVE_BACKEND) tabs.push('To Try');
    tabs.push('All'); // All always last
    if (tabs.indexOf(activeCategory) === -1) {
      activeCategory = tabs[0] || 'All';
    }
    el.innerHTML = tabs.map(function (cat) {
      var on = activeCategory === cat;
      var arg = PR.escAttrJs(cat);
      return '<button type="button" role="tab" aria-selected="' + (on ? 'true' : 'false') + '" '
        + 'class="btn btn-sm cook-cat-tab ' + (on ? 'btn-primary' : 'btn-outline-secondary') + '" '
        + 'data-on-click="selectCookCategory(' + arg + ')">'
        + PR.esc(cat)
        + '</button>';
    }).join('');
  }

  function selectCookCategory(cat) {
    if (cat === activeCategory) return;
    activeCategory = cat;
    renderCategoryTabs();
    // Reset collapsed state when changing categories so sections stay calm.
    setSectionExpanded('shop-run', false);
    setSectionExpanded('ext', false);
    loadSuggestions();
  }

  // ------------------------------------------------------- collapse drawers --
  function setSectionExpanded(prefix, expanded) {
    var toggle = $(prefix + '-toggle');
    var body = $(prefix + '-body');
    if (!toggle || !body) return;
    toggle.setAttribute('aria-expanded', expanded ? 'true' : 'false');
    body.classList.toggle('d-none', !expanded);
  }

  function toggleCookSection(prefix) {
    var toggle = $(prefix + '-toggle');
    if (!toggle) return;
    var expanded = toggle.getAttribute('aria-expanded') === 'true';
    setSectionExpanded(prefix, !expanded);
  }

  // ---------------------------------------------------------- card helpers --
  function coverageBadge(s) {
    var pct = Math.round((s.coverage || 0) * 100);
    var color = pct >= 90 ? 'success' : (pct >= 50 ? 'info' : 'warning');
    var optInStock = (s.optional_matched_ingredients || []).length;
    var title = pct > 100
      ? ' title="All required ingredients + ' + optInStock + ' optional in stock"'
      : '';
    return '<span class="badge text-bg-' + color + '"' + title + '>' + pct + '%</span>';
  }

  function expiringBadge(s) {
    var exp = s.expiring_items_used || [];
    if (!exp.length) return '';
    return '<span class="badge text-bg-warning" title="Uses expiring: ' + PR.esc(exp.join(', ')) + '">'
      + '<i class="bi bi-clock-history me-1"></i>' + exp.length + ' expiring soon</span>';
  }

  function expiringLine(s) {
    var exp = s.expiring_items_used || [];
    if (!exp.length) return '';
    return '<div class="small text-warning"><i class="bi bi-clock-history me-1"></i>Expires soon: '
      + exp.map(function (name) { return PR.esc(name); }).join(', ') + '</div>';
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
    return ' <small class="cook-matched-stock">&rarr; ' + shown + extra + '</small>';
  }

  function ingredientsDrawer(s, cid) {
    var matched = s.matched_ingredients || [];
    var staples = s.staple_ingredients || [];
    var missing = s.unmatched_ingredients || [];
    var optMatched = s.optional_matched_ingredients || [];
    var optStaples = s.optional_staple_ingredients || [];
    var optMissing = s.optional_unmatched_ingredients || [];
    var expNames = s.expiring_items_used || [];
    var stockMap = s.matched_stock || {};
    var onShop = {};
    (s.on_shopping_list || []).forEach(function (x) { onShop[String(x)] = true; });
    var total = matched.length + staples.length + missing.length
      + optMatched.length + optStaples.length + optMissing.length;
    if (!total) return '';
    var listId = 'ing-list-' + cid;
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
        return '<li><i class="bi bi-box-seam text-info flex-shrink-0" title="Pantry staple"></i><span class="text-secondary">' + PR.esc(item) + ' <small>(staple)</small></span></li>';
      }))
      .concat(missing.map(function (item) {
        if (onShop[String(item)]) {
          return '<li><i class="bi bi-cart-check-fill text-warning flex-shrink-0" title="On shopping list (not in stock)"></i>'
            + '<span class="text-secondary">' + PR.esc(item) + ' <small class="text-warning">(on shopping list)</small></span></li>';
        }
        return '<li><i class="bi bi-cart-plus text-secondary flex-shrink-0" title="Missing"></i><span class="text-secondary">' + PR.esc(item) + ' <small>(missing)</small></span></li>';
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
    return '<div>'
      + '<button type="button" class="cook-ing-toggle" aria-expanded="false" aria-controls="' + listId + '" '
      + 'data-on-click="toggleCardIngredients(this, ' + PR.escAttrJs(listId) + ')">'
      + '<i class="bi bi-chevron-right cook-ing-chev" aria-hidden="true"></i>'
      + '<span>Ingredients (' + total + ')</span>'
      + '</button>'
      + '<ul class="cook-ing-list d-none" id="' + listId + '">' + rows.join('') + '</ul>'
      + '</div>';
  }

  function toggleCardIngredients(btn, listId) {
    var list = $(listId);
    if (!btn || !list) return;
    var open = btn.getAttribute('aria-expanded') === 'true';
    btn.setAttribute('aria-expanded', open ? 'false' : 'true');
    list.classList.toggle('d-none', open);
  }

  function missingLine(s) {
    var missing = s.unmatched_ingredients || [];
    if (!missing.length) return '';
    var shown = missing.slice(0, 3).map(function (m) { return PR.esc(m); }).join(', ');
    var extra = missing.length > 3 ? ' +' + (missing.length - 3) + ' more' : '';
    return '<div class="small text-secondary"><i class="bi bi-cart-plus me-1"></i>Needs: ' + shown + extra + '</div>';
  }

  function fmtCookDate(iso) {
    var s = String(iso || '').slice(0, 10);
    var p = s.split('-').map(Number);
    if (p.length !== 3 || !p[0] || !p[1] || !p[2]) return s;
    var d = new Date(p[0], p[1] - 1, p[2]);
    var now = new Date();
    var today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    var diff = Math.round((today - d) / 86400000);
    if (diff === 0) return 'Today';
    if (diff === 1) return 'Yesterday';
    var mo = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][d.getMonth()];
    return d.getFullYear() === now.getFullYear() ? (mo + ' ' + d.getDate()) : (mo + ' ' + d.getDate() + ', ' + d.getFullYear());
  }

  function suggestionCard(s) {
    var cid = 'c' + (++cardSeq);
    cardIndex[cid] = s;
    var cidArg = PR.escAttrJs(cid);
    var isLocal = s.source === 'mealie';
    var img = safeUrl(s.image);
    var missing = s.unmatched_ingredients || [];
    var optMissing = s.optional_unmatched_ingredients || [];
    var shoppableCount = missing.length + optMissing.length;
    var nutParts = [];
    if (s.calories_per_serving != null && s.calories_per_serving !== '') nutParts.push(Number(s.calories_per_serving) + ' cal');
    if (s.protein_per_serving != null && s.protein_per_serving !== '') nutParts.push(Number(s.protein_per_serving) + 'g protein');
    if (s.carbs_per_serving != null && s.carbs_per_serving !== '') nutParts.push(Number(s.carbs_per_serving) + 'g carbs');
    if (s.fat_per_serving != null && s.fat_per_serving !== '') nutParts.push(Number(s.fat_per_serving) + 'g fat');
    var nutTitle = nutParts.length ? ('Per ' + (s.serving_size || '1 plate') + ': ' + nutParts.join(' · ')) : '';
    var cookAction = isLocal
      ? 'cookThis(' + PR.escAttrJs(s.slug) + ', this)'
      : 'cookExternal(' + PR.escAttrJs(s.external_id) + ', ' + PR.escAttrJs(s.source) + ', this)';

    return '<div class="card cook-card">'
      + '<div class="card-body">'
      + '<div class="d-flex align-items-start gap-3">'
      + (img ? '<img src="' + PR.esc(img) + '" alt="" class="cook-card-thumb" loading="lazy" data-on-click="openCookPreview(' + cidArg + ')" data-on-error="this.remove()">' : '')
      + '<div class="min-width-0 flex-grow-1">'
      + '<a href="#" class="fw-semibold text-decoration-none d-block text-truncate" '
      + 'data-on-click="openCookPreview(' + cidArg + '); return false;">' + PR.esc(s.name) + '</a>'
      + '<div class="d-flex flex-wrap gap-1 mt-1">'
      + (s.to_try ? '<span class="badge pr-to-try-badge" data-card-totry="' + PR.esc(cid) + '">To Try</span>' : '')
      + coverageBadge(s)
      + expiringBadge(s)
      + (s.calories_per_serving != null && s.calories_per_serving !== '' ? '<span class="badge text-bg-secondary" title="' + PR.esc(nutTitle) + '">' + Number(s.calories_per_serving) + ' cal</span>' : '')
      + (s.protein_per_serving != null && s.protein_per_serving !== '' ? '<span class="badge text-bg-secondary" title="' + PR.esc(nutTitle) + '">' + Number(s.protein_per_serving) + 'g protein</span>' : '')
      + (s.total_time ? '<span class="badge text-bg-secondary"><i class="bi bi-clock me-1"></i>' + PR.esc(s.total_time) + '</span>' : '')
      + '</div>'
      + '</div>'
      + '</div>'
      + (s.description ? '<div class="small text-secondary recipe-desc">' + PR.esc(s.description) + '</div>' : '')
      + expiringLine(s)
      + missingLine(s)
      + ingredientsDrawer(s, cid)
      + '<div class="cook-card-actions">'
      + '<button type="button" class="btn btn-sm btn-primary" data-on-click="' + cookAction + '">'
      + '<i class="bi bi-fire me-1"></i>Cook</button>'
      + (!isLocal ? '<button type="button" class="btn btn-sm btn-outline-info" id="save-btn-' + cid + '" data-on-click="saveExternalCard(' + cidArg + ', this)"><i class="bi bi-download me-1"></i>Save</button>' : '')
      + ((isLocal && s.id) || !isLocal ? '<button type="button" class="btn btn-sm btn-outline-secondary" data-on-click="openPlanForCard(' + cidArg + ')"><i class="bi bi-calendar-plus me-1"></i>Plan</button>' : '')
      + (shoppableCount ? '<button type="button" class="btn btn-sm btn-outline-warning" data-on-click="addCardMissing(' + cidArg + ', this)"><i class="bi bi-cart-plus me-1"></i>Shop</button>' : '')
      + '</div>'
      + '</div>'
      + '</div>';
  }

  function renderTierGroup(title, icon, color, items) {
    return '<div class="mb-4">'
      + '<div class="cook-section-heading">'
      + '<h2 class="text-' + color + '"><i class="bi ' + icon + ' me-1"></i>' + PR.esc(title) + '</h2>'
      + '<span class="badge rounded-pill text-bg-' + color + '">' + items.length + '</span>'
      + '</div>'
      + '<div class="row g-2 row-cols-1 row-cols-md-2 row-cols-lg-3">'
      + items.map(function (s) { return '<div class="col">' + suggestionCard(s) + '</div>'; }).join('')
      + '</div>'
      + '</div>';
  }

  // ------------------------------------------------------ load suggestions --
  async function loadSuggestions() {
    var primaryEl = $('cook-primary-tiers');
    var noticeEl = $('cook-notice');
    var shopSec = $('shop-run-section');
    var shopCards = $('shop-run-cards');
    var shopCount = $('shop-run-count');
    var extSec = $('ext-section');
    var extTiers = $('ext-tiers');
    var extCount = $('ext-count');

    primaryEl.innerHTML = '<div class="text-secondary py-3 small">'
      + '<span class="spinner-border spinner-border-sm me-2"></span>Checking what you can cook…</div>';
    if (noticeEl) { noticeEl.classList.add('d-none'); noticeEl.innerHTML = ''; }
    if (shopSec) shopSec.classList.add('d-none');
    if (extSec) extSec.classList.add('d-none');
    cardIndex = {};

    try {
      var params = new URLSearchParams();
      if (activeCategory === 'To Try') {
        params.set('to_try', '1');
        params.set('external', 'false');
      } else if (activeCategory && activeCategory !== 'All') {
        params.set('category', activeCategory);
      }
      var r = await fetch('mealie/suggest?' + params.toString());
      if (!r.ok) throw new Error(await prErrText(r));
      var data = await r.json();

      if (data.grocy_error && noticeEl) {
        noticeEl.innerHTML = '<div class="alert alert-warning small mb-0"><i class="bi bi-plug me-2"></i>'
          + PR.esc(data.grocy_error) + '</div>';
        noticeEl.classList.remove('d-none');
      }

      var tiers = data.tiers || {};
      var ready = tiers.ready || [];
      var staples = tiers.staples || [];
      var shopping = tiers.shopping || [];

      var primaryHtml = '';
      if (ready.length) {
        primaryHtml += renderTierGroup('Ready to Cook', 'bi-check-circle', 'success', ready);
      }
      if (staples.length) {
        primaryHtml += renderTierGroup('With Pantry Staples', 'bi-egg-fried', 'info', staples);
      }
      if (!primaryHtml) {
        if (activeCategory === 'To Try') {
          primaryHtml = '<div class="text-secondary small py-4 px-3 border rounded text-center">'
            + 'No <strong>To Try</strong> recipes ready from current stock.'
            + (shopping.length ? ' Check <strong>Worth a Shop Run</strong> below,' : '')
            + ' or switch to <a href="#" data-on-click="selectCookCategory(\'All\'); return false;">All</a>.'
            + '</div>';
        } else {
          var catNote = activeCategory && activeCategory !== 'All'
            ? ' in <strong>' + PR.esc(activeCategory) + '</strong>'
            : '';
          primaryHtml = '<div class="text-secondary small py-4 px-3 border rounded text-center">'
            + 'No saved recipes ready from current stock' + catNote + '.'
            + (shopping.length ? ' Check <strong>Worth a Shop Run</strong> below' : '')
            + (activeCategory !== 'All' ? ' or switch to <a href="#" data-on-click="selectCookCategory(\'All\'); return false;">All</a>.' : '.')
            + '</div>';
        }
      }
      primaryEl.innerHTML = primaryHtml;

      // Worth a Shop Run (collapsed by default)
      if (shopping.length && shopSec && shopCards && shopCount) {
        shopCount.textContent = shopping.length;
        shopCards.innerHTML = shopping.map(function (s) {
          return '<div class="col">' + suggestionCard(s) + '</div>';
        }).join('');
        shopSec.classList.remove('d-none');
      }

      // From the Web (collapsed by default, filtered by category)
      var extData = data.external_tiers || {};
      var extReady = extData.ready || [];
      var extStaples = extData.staples || [];
      var extShopping = extData.shopping || [];
      var extTotal = extReady.length + extStaples.length + extShopping.length;
      if (extTotal > 0 && extSec && extTiers && extCount) {
        extCount.textContent = extTotal;
        var extHtml = '';
        if (extReady.length) extHtml += renderTierGroup('Ready to Cook', 'bi-check-circle', 'success', extReady);
        if (extStaples.length) extHtml += renderTierGroup('With Pantry Staples', 'bi-egg-fried', 'info', extStaples);
        if (extShopping.length) extHtml += renderTierGroup('Worth a Shop Run', 'bi-cart-plus', 'warning', extShopping);
        extTiers.innerHTML = extHtml;
        extSec.classList.remove('d-none');
      }
    } catch (e) {
      primaryEl.innerHTML = '<div class="alert alert-danger small">Could not load suggestions: '
        + PR.esc(e.message || String(e)) + '</div>';
    }
  }

  // ----------------------------------------------------------- quick view --
  async function addCookPreviewIngredientToShopping(text, btn) {
    var clean = String(text || '').trim();
    if (!clean) return;
    if (btn) btn.disabled = true;
    var title = ($('cpv-name') && $('cpv-name').textContent || '').trim();
    var slug = (cookPreview && cookPreview.source === 'mealie' && cookPreview.slug) ? cookPreview.slug : null;
    var rowEl = btn && btn.closest ? btn.closest('li[data-ing-section]') : null;
    var ingSec = rowEl ? String(rowEl.dataset.ingSection || '').trim() : '';
    var payload = { list_id: '', note: clean };
    if (title) {
      var mRef = { title: title, recipe_slug: slug };
      if (ingSec) mRef.section = ingSec;
      payload.meals = [mRef];
    }
    try {
      var r = await fetch('mealie/shopping/items', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      if (!r.ok) throw new Error(await prErrText(r));
      if (btn) {
        btn.className = 'btn btn-sm btn-success py-0 px-1 flex-shrink-0';
        btn.innerHTML = '<i class="bi bi-check-lg"></i>';
        btn.title = 'Added to shopping list';
      }
      showToast('Added "' + clean + '" to shopping list.');
    } catch (e) {
      if (btn) btn.disabled = false;
      showToast('Could not add to shopping list: ' + (e.message || e), true);
    }
  }

  var cookPreviewCategories = [];

  function renderCookPreviewTags(categories, isToTry, showToTryToggle) {
    var wrap = $('cpv-tags');
    if (!wrap) return;
    var cats = Array.isArray(categories) ? categories.filter(Boolean) : [];
    cookPreviewCategories = cats;
    var parts = cats.map(function (c) {
      return '<span class="badge rounded-pill text-bg-secondary bg-opacity-25 text-body border px-2 py-1" style="font-size:0.78rem;font-weight:500;">'
        + PR.esc(c) + '</span>';
    });
    if (showToTryToggle) {
      var on = !!isToTry;
      parts.push(
        '<button type="button" id="cpv-to-try" class="btn btn-sm rounded-pill py-0 px-2 ' + (on ? 'btn-to-try' : 'btn-outline-to-try') + '" '
        + 'style="font-size:0.78rem;" aria-pressed="' + (on ? 'true' : 'false') + '" '
        + 'title="' + (on ? 'Marked To Try — click to clear' : 'Mark as To Try') + '" '
        + 'data-on-click="toggleCookPreviewToTry(this)">'
        + '<i class="bi ' + (on ? 'bi-bookmark-fill' : 'bi-bookmark') + ' me-1"></i>' + (on ? 'To Try' : 'Mark to try') + '</button>'
      );
    }
    wrap.innerHTML = parts.join('');
    wrap.classList.toggle('d-none', !parts.length);
  }

  async function toggleCookPreviewToTry(btn) {
    if (!cookPreview || cookPreview.source !== 'mealie' || !cookPreview.slug) return;
    if (btn) btn.disabled = true;
    try {
      var r = await fetch('mealie/recipes/' + encodeURIComponent(cookPreview.slug) + '/to-try', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      var d = await r.json();
      if (!r.ok) throw new Error(d.detail || d.message || r.statusText);
      var on = !!d.to_try;
      cookPreview.to_try = on;
      renderCookPreviewTags(cookPreviewCategories, on, true);
      showToast(on ? 'Marked as To Try.' : 'Removed from To Try.');
      loadSuggestions();
    } catch (e) {
      if (btn) btn.disabled = false;
      showToast('Could not update To Try: ' + (e.message || e), true);
    }
  }

  async function openCookPreview(cid) {
    var s = cardIndex[cid];
    if (!s) return;
    cookPreview = s;
    cookPreviewCid = cid;
    var show = function (id, on) {
      var el = $(id);
      if (el) el.classList.toggle('d-none', !on);
    };
    show('cpv-loading', true);
    show('cpv-body', false);
    show('cpv-error', false);
    $('cpv-name').textContent = s.name || 'Recipe';
    var badgesEl = $('cpv-ing-badges');
    if (badgesEl) badgesEl.innerHTML = '';
    var srcLink = $('cpv-source-link');
    if (srcLink) srcLink.classList.add('d-none');
    var openBtn = $('cpv-open');
    openBtn.classList.add('d-none');
    var editBtn = $('cpv-edit');
    var canModify = s.source === 'mealie' && NATIVE_BACKEND && !!s.slug && document.documentElement.dataset.demo !== '1';
    if (editBtn) {
      editBtn.classList.toggle('d-none', !canModify);
      if (canModify) editBtn.href = 'ui/recipes?recipe=' + encodeURIComponent(s.slug) + '&edit=1';
      else editBtn.removeAttribute('href');
    }
    var delBtn = $('cpv-delete');
    if (delBtn) {
      delBtn.classList.toggle('d-none', !canModify);
      delBtn.disabled = false;
      delBtn.innerHTML = '<i class="bi bi-trash me-1"></i>Delete';
    }
    renderCookPreviewTags([], false, false);
    var saveBtn = $('cpv-save');
    if (saveBtn) {
      var showSave = s.source !== 'mealie';
      saveBtn.className = 'btn btn-outline-info' + (showSave ? '' : ' d-none');
      saveBtn.disabled = false;
      saveBtn.innerHTML = '<i class="bi bi-download me-1"></i>Save';
    }
    var planBtn = $('cpv-plan');
    if (planBtn) {
      var canPlan = (s.source === 'mealie' && !!s.id) || s.source !== 'mealie';
      planBtn.classList.toggle('d-none', !canPlan);
    }
    var cartBtn = $('cpv-cart');
    var missingCount = (s.unmatched_ingredients || []).length + (s.optional_unmatched_ingredients || []).length;
    cartBtn.classList.toggle('d-none', !missingCount);
    cartBtn.disabled = false;
    cartBtn.className = 'btn btn-outline-warning' + (missingCount ? '' : ' d-none');
    cartBtn.innerHTML = '<i class="bi bi-cart-plus me-1"></i>Add to cart' + (missingCount ? (' (' + missingCount + ')') : '');
    var cookBtn = $('cpv-cook');
    cookBtn.disabled = false;
    cookBtn.innerHTML = '<i class="bi bi-fire me-1"></i>Cook';

    bootstrap.Modal.getOrCreateInstance($('cookPreviewModal')).show();
    try {
      var url = s.source === 'mealie'
        ? 'mealie/recipes/detail?' + new URLSearchParams({ slug: s.slug })
        : 'mealie/recipes/external-detail?' + new URLSearchParams({ external_id: s.external_id, source: s.source });
      var r = await fetch(url);
      var d = await r.json();
      if (!r.ok) throw new Error(d.detail || d.message || r.statusText);
      $('cpv-name').textContent = d.name || s.name || 'Recipe';
      var showCookToTry = s.source === 'mealie' && NATIVE_BACKEND && !!s.slug;
      if (showCookToTry) s.to_try = !!d.to_try;
      renderCookPreviewTags(d.categories, !!d.to_try, showCookToTry);
      var img = $('cpv-image');
      var imgSrc = safeUrl(d.image || s.image);
      img.classList.toggle('d-none', !imgSrc);
      if (imgSrc) { img.src = imgSrc; img.onerror = function () { img.classList.add('d-none'); }; }
      var pvNutParts = [
        d.calories_per_serving != null && (Number(d.calories_per_serving) + ' cal'),
        d.protein_per_serving != null && (Number(d.protein_per_serving) + 'g protein'),
        d.carbs_per_serving != null && (Number(d.carbs_per_serving) + 'g carbs'),
        d.fat_per_serving != null && (Number(d.fat_per_serving) + 'g fat'),
      ].filter(Boolean);
      var pvNutLine = pvNutParts.length ? ('Per ' + (d.serving_size || '1 plate') + ': ' + pvNutParts.join(' · ')) : '';
      var pvMadeDates = Array.isArray(d.cook_dates) ? d.cook_dates : (Array.isArray(s.cook_dates) ? s.cook_dates : []);
      var pvCookCount = Number(d.cook_count || s.cook_count || 0);
      var pvMadeLine = pvCookCount > 0
        ? ('Made ' + pvCookCount + '×' + (pvMadeDates.length ? ' (' + pvMadeDates.slice(0, 4).map(fmtCookDate).join(', ') + ')' : ''))
        : '';
      $('cpv-meta').textContent = [
        d.servings,
        pvNutLine,
        d.prep_time && ('Prep ' + d.prep_time),
        d.cook_time && ('Cook ' + d.cook_time),
        d.total_time && ('Total ' + d.total_time),
        pvMadeLine,
      ].filter(Boolean).join(' · ');
      $('cpv-description').textContent = d.description || '';
      if (badgesEl) badgesEl.innerHTML = PR.renderRecipeStockBadges(d);
      $('cpv-ingredients').innerHTML = PR.renderRecipeIngredients(d.ingredients, d.ingredient_sections, {
        stockChecked: !!d.stock_checked,
        statuses: d.ingredient_statuses || [],
        addHandler: 'addCookPreviewIngredientToShopping',
      });
      $('cpv-instructions').innerHTML = PR.renderRecipeInstructions(d.instructions, d.instruction_sections);
      if (d.stock_checked) {
        var liveMiss = Number(d.missing_count || 0);
        cartBtn.className = 'btn btn-outline-warning' + (liveMiss ? '' : ' d-none');
        cartBtn.innerHTML = '<i class="bi bi-cart-plus me-1"></i>Add to cart' + (liveMiss ? (' (' + liveMiss + ')') : '');
      }
      var sourceHref = safeUrl(d.source_url || s.source_url);
      if (srcLink && sourceHref) {
        srcLink.href = sourceHref;
        srcLink.classList.remove('d-none');
      }
      var extHref = s.source === 'mealie'
        ? (d.mealie_url ? d.mealie_url + '/g/home/r/' + s.slug : null)
        : sourceHref;
      if (extHref) {
        openBtn.href = extHref;
        openBtn.innerHTML = '<i class="bi bi-box-arrow-up-right me-1"></i>'
          + (s.source === 'mealie' ? 'Open in Mealie' : 'View source');
        openBtn.classList.remove('d-none');
      }
      show('cpv-loading', false);
      show('cpv-body', true);
    } catch (e) {
      show('cpv-loading', false);
      $('cpv-error').textContent = 'Could not load recipe: ' + (e.message || e);
      show('cpv-error', true);
    }
  }

  async function cookThis(slug, btn) {
    var orig = btn ? btn.innerHTML : '';
    if (btn) { btn.disabled = true; btn.innerHTML = '<span class="spinner-border spinner-border-sm"></span>'; }
    try {
      var r = await fetch('current-recipe/from-mealie', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ slug: slug }),
      });
      var d = await r.json();
      if (!r.ok) throw new Error(d.detail || d.message || r.statusText);
      window.location.href = 'ui/current-recipe';
    } catch (e) {
      if (btn) { btn.disabled = false; btn.innerHTML = orig; }
      PR.notice('Could not open recipe: ' + (e.message || e));
    }
  }

  async function cookExternal(externalId, source, btn) {
    var orig = btn ? btn.innerHTML : '';
    if (btn) { btn.disabled = true; btn.innerHTML = '<span class="spinner-border spinner-border-sm"></span>'; }
    try {
      var dr = await fetch('mealie/recipes/external-detail?' + new URLSearchParams({
        external_id: externalId, source: source,
      }));
      var d = await dr.json();
      if (!dr.ok || !d || d.detail) throw new Error((d && d.detail) || dr.statusText);
      var r = await fetch('current-recipe', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title: d.name || 'Recipe',
          source: source,
          servings: parseInt(d.servings, 10) || 1,
          ingredients: (d.ingredients || []).map(function (i) { return { name: i }; }),
          steps: d.instructions || [],
          notes: d.description || '',
        }),
      });
      if (!r.ok) {
        var err = await r.json().catch(function () { return {}; });
        throw new Error(err.detail || r.statusText);
      }
      window.location.href = 'ui/current-recipe';
    } catch (e) {
      if (btn) { btn.disabled = false; btn.innerHTML = orig; }
      PR.notice('Could not open recipe: ' + (e.message || e));
    }
  }

  async function deleteFromCookPreview(btn) {
    if (!cookPreview || cookPreview.source !== 'mealie' || !cookPreview.slug) return;
    var label = String(cookPreview.name || 'this recipe').trim();
    var ok = await PR.confirmBox(
      'Remove "' + label + '" from ' + LIBRARY_NAME + '? This cannot be undone.',
      { title: 'Delete recipe?', ok: 'Delete', danger: true }
    );
    if (!ok) return;
    var orig = btn ? btn.innerHTML : '';
    if (btn) {
      btn.disabled = true;
      btn.innerHTML = '<span class="spinner-border spinner-border-sm me-1"></span>Deleting…';
    }
    try {
      var r = await fetch('recipes/' + encodeURIComponent(cookPreview.slug), { method: 'DELETE' });
      var d = await r.json().catch(function () { return {}; });
      if (!r.ok) throw new Error(d.detail || d.message || r.statusText);
      var inst = bootstrap.Modal.getInstance($('cookPreviewModal'));
      if (inst) inst.hide();
      showToast('Deleted "' + label + '".');
      loadSuggestions();
    } catch (e) {
      if (btn) { btn.disabled = false; btn.innerHTML = orig; }
      showToast('Could not delete recipe: ' + (e.message || e), true);
    }
  }

  async function cookFromPreview(btn) {
    if (!cookPreview) return;
    if (cookPreview.source === 'mealie') return cookThis(cookPreview.slug, btn);
    return cookExternal(cookPreview.external_id, cookPreview.source, btn);
  }

  async function addMissing(slug, btn) {
    var orig = btn ? btn.innerHTML : '';
    if (btn) { btn.disabled = true; btn.innerHTML = '<span class="spinner-border spinner-border-sm"></span>'; }
    try {
      var r = await fetch('mealie/suggest/add-missing', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ slug: slug }),
      });
      var d = await r.json();
      if (!r.ok) throw new Error(d.detail || d.message || r.statusText);
      if (btn) {
        btn.className = 'btn btn-sm btn-success';
        btn.innerHTML = '<i class="bi bi-check2 me-1"></i>Added';
      }
      showToast(d.message || 'Added missing ingredients to shopping list');
    } catch (e) {
      if (btn) { btn.disabled = false; btn.innerHTML = orig; }
      showToast('Could not add to cart: ' + (e.message || e), true);
    }
  }

  async function addExternalMissing(items, btn) {
    var orig = btn ? btn.innerHTML : '';
    if (btn) { btn.disabled = true; btn.innerHTML = '<span class="spinner-border spinner-border-sm"></span>'; }
    try {
      var r = await fetch('mealie/shopping/add-items', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ items: items || [] }),
      });
      var d = await r.json();
      if (!r.ok) throw new Error(d.detail || d.message || r.statusText);
      if (btn) {
        btn.className = 'btn btn-sm btn-success';
        btn.innerHTML = '<i class="bi bi-check2 me-1"></i>Added';
      }
      showToast(d.message || 'Added missing ingredients to shopping list');
    } catch (e) {
      if (btn) { btn.disabled = false; btn.innerHTML = orig; }
      showToast('Could not add to cart: ' + (e.message || e), true);
    }
  }

  function addCardMissing(cid, btn) {
    var s = cardIndex[cid];
    if (!s) return;
    if (s.source === 'mealie') return addMissing(s.slug, btn);
    return addExternalMissing(
      (s.unmatched_ingredients || []).concat(s.optional_unmatched_ingredients || []),
      btn
    );
  }

  function cartFromPreview(btn) {
    if (!cookPreview) return;
    if (cookPreview.source === 'mealie') return addMissing(cookPreview.slug, btn);
    return addExternalMissing(
      (cookPreview.unmatched_ingredients || []).concat(cookPreview.optional_unmatched_ingredients || []),
      btn
    );
  }

  async function printFromPreview(btn) {
    var name = ($('cpv-name') && $('cpv-name').textContent.trim()) || 'Recipe';
    var ings = Array.from(document.querySelectorAll('#cpv-ingredients li')).map(function (li) {
      return (li.dataset && li.dataset.ingText) ? li.dataset.ingText : li.textContent.trim();
    });
    var steps = Array.from(document.querySelectorAll('#cpv-instructions li')).map(function (li) { return li.textContent.trim(); });
    var lines = ['Ingredients']
      .concat(ings.map(function (i) { return '- ' + i; }))
      .concat(['', 'Steps'])
      .concat(steps.map(function (st, idx) { return (idx + 1) + '. ' + st; }));
    var orig = btn.innerHTML;
    btn.disabled = true;
    btn.innerHTML = '<span class="spinner-border spinner-border-sm me-1"></span>Printing…';
    try {
      var r = await fetch('printing/document', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: name, text: lines.join('\n') }),
      });
      var d = await r.json().catch(function () { return {}; });
      if (!r.ok || !d.ok) throw new Error(d.detail || d.error || r.statusText);
      showToast('Recipe sent to printer.');
    } catch (e) {
      showToast('Print failed: ' + (e.message || e), true);
    } finally {
      btn.disabled = false;
      btn.innerHTML = orig;
    }
  }

  var cookPreviewCid = null;

  async function importExternalCard(s) {
    var r = await fetch('mealie/recipes/import-external', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        external_id: s.external_id,
        source: s.source,
        add_missing_to_list: false,
      }),
    });
    var d = await r.json().catch(function () { return {}; });
    if (!r.ok) throw new Error(formatApiError(d, r.statusText));
    s.source = 'mealie';
    s.slug = d.slug || s.slug;
    if (d.id != null) s.id = d.id;
    else if (d.slug) s.id = d.slug;
    return d;
  }

  function markCardSavedUi(cid) {
    var cardBtn = cid ? $('save-btn-' + cid) : null;
    if (cardBtn) {
      cardBtn.disabled = true;
      cardBtn.className = 'btn btn-sm btn-success';
      cardBtn.innerHTML = '<i class="bi bi-check2 me-1"></i>Saved';
    }
  }

  async function saveExternalCard(cid, btn) {
    var s = cardIndex[cid];
    if (!s || s.source === 'mealie') return;
    var orig = btn ? btn.innerHTML : '';
    if (btn) { btn.disabled = true; btn.innerHTML = '<span class="spinner-border spinner-border-sm"></span>'; }
    try {
      var d = await importExternalCard(s);
      markCardSavedUi(cid);
      showToast(d.message || ('Saved "' + (s.name || 'recipe') + '" to ' + LIBRARY_NAME));
    } catch (e) {
      if (btn) { btn.disabled = false; btn.innerHTML = orig; }
      showToast('Could not save recipe: ' + (e.message || e), true);
    }
  }

  async function saveFromPreview(btn) {
    if (!cookPreview || cookPreview.source === 'mealie') return;
    var orig = btn ? btn.innerHTML : '';
    if (btn) { btn.disabled = true; btn.innerHTML = '<span class="spinner-border spinner-border-sm me-1"></span>Saving…'; }
    try {
      var d = await importExternalCard(cookPreview);
      if (btn) {
        btn.className = 'btn btn-success';
        btn.innerHTML = '<i class="bi bi-check2 me-1"></i>Saved';
      }
      markCardSavedUi(cookPreviewCid);
      showToast(d.message || ('Saved "' + (cookPreview.name || 'recipe') + '" to ' + LIBRARY_NAME));
    } catch (e) {
      if (btn) { btn.disabled = false; btn.innerHTML = orig; }
      showToast('Could not save recipe: ' + (e.message || e), true);
    }
  }

  function planFromPreview() {
    if (!cookPreview) return;
    var pvModal = bootstrap.Modal.getInstance($('cookPreviewModal'));
    if (pvModal) pvModal.hide();
    openPlanForCard(cookPreviewCid);
  }

  function openPlanForCard(cid) {
    var card = cid ? cardIndex[cid] : null;
    if (!card) return;
    openPlan(card.source === 'mealie' ? card.id : null, card.name, cid);
  }

  // ----------------------------------------------------------- meal plan --
  var planEstimateReason = '';
  var planCardCid = null;

  function localTodayIso() {
    var d = new Date();
    var m = d.getMonth() + 1;
    var day = d.getDate();
    return d.getFullYear() + '-' + (m < 10 ? '0' + m : m) + '-' + (day < 10 ? '0' + day : day);
  }

  function clampPlanDays(n) {
    var v = parseInt(n, 10);
    if (!Number.isFinite(v) || v < 1) return 1;
    return Math.min(14, v);
  }

  function estimatePlanSpanDays(servings, servingSize) {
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
    var days = (perServing > 1 && u1 && u2 && u1 === u2 && u1 !== 'serving' && u1 !== 'portion')
      ? Math.ceil(total / perServing)
      : Math.round(total);
    days = Math.max(1, Math.min(7, days));
    var reason = 'Estimated from ' + String(servings).trim();
    if (servingSize && perServing > 1 && u1 === u2) {
      reason += ' (' + String(servingSize).trim() + '/day)';
    }
    return { days: days, label: reason };
  }

  function formatApiError(d, fallback) {
    if (!d) return fallback || 'Request failed';
    if (typeof d.detail === 'string' && d.detail) return d.detail;
    if (Array.isArray(d.detail) && d.detail.length) {
      return d.detail.map(function (x) {
        return (x && typeof x === 'object') ? (x.msg || JSON.stringify(x)) : String(x);
      }).join('; ');
    }
    if (typeof d.message === 'string' && d.message) return d.message;
    if (typeof d.error === 'string' && d.error) return d.error;
    return fallback || 'Request failed';
  }

  function updatePlanDaysHint(keepReason) {
    if (!keepReason) planEstimateReason = '';
    var daysEl = $('plan-days');
    var hintEl = $('plan-days-hint');
    var dateEl = $('plan-date');
    if (!daysEl || !hintEl) return;
    var days = clampPlanDays(daysEl.value);
    var parts = [days === 1 ? '1 day' : days + ' days'];
    if (dateEl && dateEl.value && days > 1) {
      var p = dateEl.value.split('-').map(Number);
      if (p.length === 3 && p[0] && p[1] && p[2]) {
        var endD = new Date(p[0], p[1] - 1, p[2]);
        endD.setDate(endD.getDate() + days - 1);
        var wd = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][endD.getDay()];
        var mo = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][endD.getMonth()];
        parts.push('through ' + wd + ', ' + mo + ' ' + endD.getDate());
      }
    }
    if (planEstimateReason) parts.push('· ' + planEstimateReason);
    hintEl.textContent = parts.join(' ');
  }

  function stepPlanDays(delta) {
    var el = $('plan-days');
    if (!el) return;
    el.value = String(clampPlanDays((parseInt(el.value, 10) || 1) + delta));
    updatePlanDaysHint(false);
  }

  function openPlan(recipeId, name, cid) {
    planRecipeId = recipeId != null ? String(recipeId) : null;
    planCardCid = cid || null;
    $('plan-recipe-name').textContent = name || '';
    $('plan-date').value = localTodayIso();
    var card = cid ? cardIndex[cid] : null;
    var isExternal = !!(card && card.source !== 'mealie');
    var extNote = $('plan-external-note');
    if (extNote) extNote.classList.toggle('d-none', !isExternal);
    var typeEl = $('plan-type');
    if (typeEl) {
      var cat = String(activeCategory || '').trim().toLowerCase();
      if (cat === 'breakfast' || cat === 'lunch' || cat === 'dinner') typeEl.value = cat;
      else if (cat === 'snacks' || cat === 'snack' || cat === 'baking') typeEl.value = 'side';
      else typeEl.value = 'dinner';
    }
    var est = card ? estimatePlanSpanDays(card.servings, card.serving_size) : { days: 1, label: '' };
    var daysEl = $('plan-days');
    if (daysEl) daysEl.value = String(est.days);
    planEstimateReason = est.label;
    updatePlanDaysHint(true);
    $('plan-error').classList.add('d-none');
    bootstrap.Modal.getOrCreateInstance($('planModal')).show();
  }

  async function savePlan(btn) {
    var card = planCardCid ? cardIndex[planCardCid] : null;
    if (!planRecipeId && !(card && card.source !== 'mealie')) return;
    var err = $('plan-error');
    err.classList.add('d-none');
    var daysEl = $('plan-days');
    var spanDays = daysEl ? clampPlanDays(daysEl.value) : 1;
    var saveBtn = btn || $('plan-save-btn');
    var origLabel = saveBtn ? saveBtn.innerHTML : '';
    if (saveBtn) {
      saveBtn.disabled = true;
      saveBtn.innerHTML = '<span class="spinner-border spinner-border-sm me-1"></span>Saving…';
    }
    try {
      var savedExternal = false;
      if (card && card.source !== 'mealie') {
        await importExternalCard(card);
        markCardSavedUi(planCardCid);
        planRecipeId = card.id != null ? String(card.id) : (card.slug || null);
        savedExternal = true;
      }
      if (!planRecipeId) throw new Error('Could not determine saved recipe ID.');
      var r = await fetch('mealie/mealplan', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          date: $('plan-date').value,
          entry_type: $('plan-type').value,
          recipe_id: String(planRecipeId),
          span_days: spanDays,
        }),
      });
      var d = await r.json().catch(function () { return {}; });
      if (!r.ok) throw new Error(formatApiError(d, r.statusText));
      bootstrap.Modal.getInstance($('planModal')).hide();
      var spanTxt = spanDays === 1 ? '1 day' : spanDays + ' days';
      showToast(savedExternal
        ? ('Saved to ' + LIBRARY_NAME + ' & added to meal plan (' + spanTxt + ')')
        : ('Added to meal plan (' + spanTxt + ')'));
    } catch (e) {
      err.textContent = e.message || String(e);
      err.classList.remove('d-none');
    } finally {
      if (saveBtn) {
        saveBtn.disabled = false;
        saveBtn.innerHTML = origLabel;
      }
    }
  }

  // ------------------------------------------------------------------ AI --
  async function loadAiSuggestions() {
    var sec = $('ai-section');
    var cards = $('ai-cards');
    if (!sec || !cards) return;
    sec.classList.remove('d-none');
    cards.innerHTML = '<div class="col-12 text-secondary small"><span class="spinner-border spinner-border-sm me-2"></span>Asking AI for ideas…</div>';
    try {
      var prefs = activeCategory && activeCategory !== 'All' ? ('Category: ' + activeCategory) : '';
      var r = await fetch('mealie/suggest/llm', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ preferences: prefs, custom_prompt: '' }),
      });
      var d = await r.json();
      if (!r.ok) throw new Error(d.detail || d.message || r.statusText);
      var list = d.suggestions || [];
      if (!list.length) {
        cards.innerHTML = '<div class="col-12 text-secondary small">No AI ideas returned.</div>';
        return;
      }
      cards.innerHTML = list.map(function (item) {
        var arg = PR.escAttrJs(item.name || '');
        return '<div class="col"><div class="card cook-card"><div class="card-body">'
          + '<div class="fw-semibold">' + PR.esc(item.name) + '</div>'
          + (item.description ? '<div class="small text-secondary recipe-desc">' + PR.esc(item.description) + '</div>' : '')
          + '<div class="cook-card-actions">'
          + '<button type="button" class="btn btn-sm btn-outline-primary" data-on-click="openAiPreview(' + arg + ')">Generate recipe</button>'
          + '</div></div></div></div>';
      }).join('');
    } catch (e) {
      cards.innerHTML = '<div class="col-12"><div class="alert alert-warning small">' + PR.esc(e.message || String(e)) + '</div></div>';
    }
  }

  async function openAiPreview(dish) {
    aiDraft = null;
    $('aipv-name').textContent = dish || 'Recipe';
    $('aipv-loading').classList.remove('d-none');
    $('aipv-body').classList.add('d-none');
    $('aipv-error').classList.add('d-none');
    $('aipv-cook').disabled = true;
    $('aipv-save').disabled = true;
    bootstrap.Modal.getOrCreateInstance($('aiPreviewModal')).show();
    try {
      var r = await fetch('mealie/recipes/generate', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ dish: dish }),
      });
      var d = await r.json();
      if (!r.ok) throw new Error(d.detail || d.message || r.statusText);
      aiDraft = d.recipe || d;
      $('aipv-name').textContent = aiDraft.name || dish;
      $('aipv-meta').textContent = [aiDraft.servings, aiDraft.total_time].filter(Boolean).join(' · ');
      $('aipv-description').textContent = aiDraft.description || '';
      $('aipv-ingredients').innerHTML = (aiDraft.ingredients || []).map(function (i) {
        return '<li>' + PR.esc(i) + '</li>';
      }).join('');
      $('aipv-instructions').innerHTML = (aiDraft.instructions || []).map(function (i) {
        return '<li>' + PR.esc(i) + '</li>';
      }).join('');
      $('aipv-loading').classList.add('d-none');
      $('aipv-body').classList.remove('d-none');
      $('aipv-cook').disabled = false;
      $('aipv-save').disabled = false;
    } catch (e) {
      $('aipv-loading').classList.add('d-none');
      $('aipv-error').textContent = e.message || String(e);
      $('aipv-error').classList.remove('d-none');
    }
  }

  async function saveAiRecipe(btn) {
    if (!aiDraft) return;
    btn.disabled = true;
    try {
      var payload = Object.assign({}, aiDraft);
      if (activeCategory && activeCategory !== 'All') payload.categories = [activeCategory];
      var r = await fetch('mealie/recipes/create', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      var d = await r.json();
      if (!r.ok) throw new Error(d.detail || d.message || r.statusText);
      showToast('Saved to ' + LIBRARY_NAME);
      loadSuggestions();
    } catch (e) {
      btn.disabled = false;
      showToast('Could not save: ' + (e.message || e), true);
    }
  }

  async function cookAiRecipe(btn) {
    if (!aiDraft) return;
    btn.disabled = true;
    try {
      var r = await fetch('current-recipe', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title: aiDraft.name || 'AI recipe',
          source: 'ai',
          servings: parseInt(aiDraft.servings, 10) || 1,
          ingredients: (aiDraft.ingredients || []).map(function (i) { return { name: i }; }),
          steps: aiDraft.instructions || [],
        }),
      });
      if (!r.ok) {
        var d = await r.json().catch(function () { return {}; });
        throw new Error(d.detail || d.message || r.statusText);
      }
      window.location.href = 'ui/current-recipe';
    } catch (e) {
      btn.disabled = false;
      showToast('Could not start cooking: ' + (e.message || e), true);
    }
  }

  // ----------------------------------------------------------------- init --
  function initCookClean() {
    renderCategoryTabs();
    loadSuggestions();
    var dish = new URLSearchParams(window.location.search).get('generate');
    if (dish && dish.trim()) openAiPreview(dish.trim());
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initCookClean);
  } else {
    initCookClean();
  }

  window.selectCookCategory = selectCookCategory;
  window.toggleCookPreviewToTry = toggleCookPreviewToTry;
  window.toggleCookSection = toggleCookSection;
  window.toggleCardIngredients = toggleCardIngredients;
  window.loadSuggestions = loadSuggestions;
  window.openCookPreview = openCookPreview;
  window.addCookPreviewIngredientToShopping = addCookPreviewIngredientToShopping;
  window.saveExternalCard = saveExternalCard;
  window.saveFromPreview = saveFromPreview;
  window.planFromPreview = planFromPreview;
  window.openPlanForCard = openPlanForCard;
  window.cookThis = cookThis;
  window.cookExternal = cookExternal;
  window.cookFromPreview = cookFromPreview;
  window.deleteFromCookPreview = deleteFromCookPreview;
  window.addCardMissing = addCardMissing;
  window.cartFromPreview = cartFromPreview;
  window.printFromPreview = printFromPreview;
  window.openPlan = openPlan;
  window.savePlan = savePlan;
  window.stepPlanDays = stepPlanDays;
  window.updatePlanDaysHint = updatePlanDaysHint;
  window.loadAiSuggestions = loadAiSuggestions;
  window.openAiPreview = openAiPreview;
  window.saveAiRecipe = saveAiRecipe;
  window.cookAiRecipe = cookAiRecipe;
})();
