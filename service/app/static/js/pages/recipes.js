// Recipes page (templates/recipes.html).
// Server values arrive in the page's #recipes-data JSON block.
const RECIPES_DATA = JSON.parse(document.getElementById('recipes-data').textContent);
// The public demo's Mealie is not reachable from a visitor's browser, so it
// offers no Open Mealie links.
const MEALIE_URL = document.documentElement.dataset.demo === '1' ? null : RECIPES_DATA.mealie_url;
const NATIVE_BACKEND = RECIPES_DATA.native_backend;
const LIBRARY_NAME = RECIPES_DATA.library_name;
const FORAGER_LINKED = RECIPES_DATA.forager_linked;
const AI_CONFIGURED = RECIPES_DATA.ai_configured;
const SHARE_ATTRIBUTION_DEFAULT = RECIPES_DATA.share_attribution_default;
const RECIPE_CATEGORIES = Array.isArray(RECIPES_DATA.recipe_categories)
  ? RECIPES_DATA.recipe_categories
  : ['Dinner', 'Breakfast', 'Lunch', 'Snacks', 'Baking'];
const RECIPE_DEFAULT_CATEGORY = RECIPES_DATA.recipe_default_category || 'Dinner';
const SHOPPING_BACKEND = RECIPES_DATA.shopping_backend || 'grocy';

let activeCategoryTab = RECIPE_DEFAULT_CATEGORY;
let userPickedCategoryTab = false;
let lastLoadedItems = [];
let lastLoadedSearch = '';

// ── Offline Recipe Library Cache ─────────────────────────────────────────────
const RECIPES_LIST_CACHE_KEY = 'pr_recipes_list_v1';
const RECIPES_DETAILS_CACHE_KEY = 'pr_recipes_details_v1';
const SHOPPING_QUEUE_KEY = 'pr_shopping_queue_v1_' + SHOPPING_BACKEND;
const SHOPPING_CACHE_KEY = 'pr_shopping_cache_v1_' + SHOPPING_BACKEND;
const CURRENT_RECIPE_CACHE_KEY = 'pr_current_recipe_cache_v1';
const RECIPE_FETCH_TIMEOUT_MS = 4500;

let recipesOffline = false;
let cachedRecipesList = null;    // { savedAt, items }
let cachedRecipeDetails = {};    // slug -> detail preview object

function rStorageGet(key) {
  try {
    const raw = window.localStorage.getItem(key);
    return raw ? JSON.parse(raw) : null;
  } catch (_) { return null; }
}

function rStorageSet(key, val) {
  try {
    window.localStorage.setItem(key, JSON.stringify(val));
    return true;
  } catch (_) { return false; }
}

function loadRecipeOfflineCaches() {
  const listObj = rStorageGet(RECIPES_LIST_CACHE_KEY);
  if (listObj && Array.isArray(listObj.items)) {
    cachedRecipesList = { savedAt: Number(listObj.savedAt) || 0, items: listObj.items };
  }
  const detObj = rStorageGet(RECIPES_DETAILS_CACHE_KEY);
  if (detObj && typeof detObj === 'object' && !Array.isArray(detObj)) {
    cachedRecipeDetails = detObj;
  }
}

function saveRecipeListCache(items) {
  const clean = (items || []).filter(r => r && r.source === 'mealie').map(r => {
    const copy = Object.assign({}, r);
    delete copy.detail;
    return copy;
  });
  cachedRecipesList = { savedAt: Date.now(), items: clean };
  rStorageSet(RECIPES_LIST_CACHE_KEY, cachedRecipesList);
}

function cacheRecipeDetail(slug, detail) {
  if (!slug || !detail) return;
  cachedRecipeDetails[String(slug)] = detail;
  rStorageSet(RECIPES_DETAILS_CACHE_KEY, cachedRecipeDetails);
}

function cacheRecipeDetailsBatch(map) {
  if (!map || typeof map !== 'object') return;
  Object.keys(map).forEach(slug => {
    if (map[slug]) cachedRecipeDetails[slug] = map[slug];
  });
  rStorageSet(RECIPES_DETAILS_CACHE_KEY, cachedRecipeDetails);
}

function isRecipeNetworkFailure(err, resp) {
  if (resp) return resp.status === 502 || resp.status === 503 || resp.status === 504 || resp.status === 0;
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return true;
  if (!err) return false;
  if (err.name === 'AbortError' || err.name === 'TypeError') return true;
  return /failed to fetch|load failed|networkerror|network request failed|timed out|aborted/i.test(String(err.message || err || ''));
}

async function fetchRecipeTimeout(url, opts = {}, timeoutMs = RECIPE_FETCH_TIMEOUT_MS) {
  const ctl = typeof AbortController === 'function' ? new AbortController() : null;
  let timer = null;
  if (ctl) timer = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const finalOpts = Object.assign({ cache: 'no-store' }, opts);
    if (ctl) finalOpts.signal = ctl.signal;
    return await fetch(url, finalOpts);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function formatRecipeSavedTime(ts) {
  if (!ts) return '';
  try {
    const d = new Date(ts);
    const sameDay = d.toDateString() === new Date().toDateString();
    return sameDay
      ? d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })
      : d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
  } catch (_) { return ''; }
}

function setRecipesOffline(offline) {
  recipesOffline = !!offline;
  const el = document.getElementById('recipes-offline-banner');
  const txt = document.getElementById('recipes-offline-text');
  if (!el || !txt) return;
  if (!recipesOffline) {
    el.classList.add('d-none');
    return;
  }
  const n = cachedRecipesList ? cachedRecipesList.items.length : 0;
  const when = cachedRecipesList && cachedRecipesList.savedAt ? formatRecipeSavedTime(cachedRecipesList.savedAt) : '';
  const whenNote = when ? ` (saved ${when})` : '';
  txt.innerHTML = `<strong>Offline</strong> — Showing ${n} saved recipe${n === 1 ? '' : 's'}${PR.esc(whenNote)}. `
    + 'You can search, read, cook, and queue ingredients for your shopping list; editing/importing needs your home network.';
  el.classList.remove('d-none');
}

function filterCachedRecipes(search) {
  const all = (cachedRecipesList && cachedRecipesList.items) || [];
  const q = String(search || '').trim().toLowerCase();
  if (!q) return all;
  return all.filter(r => {
    const hay = [
      r.name || '',
      r.description || '',
      ...(Array.isArray(r.categories) ? r.categories : []),
    ].join(' ').toLowerCase();
    if (hay.includes(q)) return true;
    const det = r.slug ? cachedRecipeDetails[r.slug] : null;
    if (det && Array.isArray(det.ingredients)) {
      if (det.ingredients.join(' ').toLowerCase().includes(q)) return true;
    }
    return false;
  });
}

function openCachedRecipeInCookGuide(slug, fallbackName) {
  const det = cachedRecipeDetails[String(slug || '')];
  if (!det) {
    PR.notice('This recipe has not been cached offline yet. Connect to your home network to open it.');
    return;
  }
  const servMatch = String(det.servings || '').match(/(\d+(?:\.\d+)?)/);
  const servNum = servMatch ? Math.max(1, Number(servMatch[1])) : 1;
  const sections = Array.isArray(det.ingredient_sections) ? det.ingredient_sections : [];
  const ings = (Array.isArray(det.ingredients) ? det.ingredients : []).map((line, i) => ({
    name: String(line || ''),
    section: String(sections[i] || ''),
    scaled_quantity: null,
    unit: '',
    optional: /\[optional\]/i.test(String(line || '')),
  }));
  const activeRec = {
    slot: 0,
    id: String(slug),
    source: 'mealie',
    title: det.name || fallbackName || 'Recipe',
    servings: servNum,
    scaled_servings: servNum,
    servings_scale: 1,
    notes: det.description || '',
    ingredients: ings,
    steps: Array.isArray(det.instructions) ? det.instructions : [],
  };
  rStorageSet(CURRENT_RECIPE_CACHE_KEY, {
    savedAt: Date.now(),
    recipes: [activeRec],
    focus: 0,
    tablet: false,
    step: null,
    offlineOpened: true,
  });
  window.location.href = 'ui/current-recipe';
}

function queueIngredientForOfflineShopping(text) {
  const clean = String(text || '').trim();
  if (!clean) return false;
  const snap = rStorageGet(SHOPPING_CACHE_KEY);
  const defaultListId = (snap && snap.defaultListId)
    || (snap && Array.isArray(snap.lists) && snap.lists[0] && String(snap.lists[0].id))
    || '';
  const q = rStorageGet(SHOPPING_QUEUE_KEY);
  const nextQ = Array.isArray(q) ? q : [];
  nextQ.push({
    op: 'add',
    tempId: 'local-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8),
    listId: String(defaultListId),
    note: clean,
  });
  return rStorageSet(SHOPPING_QUEUE_KEY, nextQ);
}

async function addPreviewIngredientToShopping(text, btn) {
  const clean = String(text || '').trim();
  if (!clean) return;
  if (btn) btn.disabled = true;
  const markAdded = (offline) => {
    if (btn) {
      btn.className = 'btn btn-sm btn-success py-0 px-1 flex-shrink-0';
      btn.innerHTML = '<i class="bi bi-check-lg"></i>';
      btn.title = offline ? 'Queued for shopping list (syncs when online)' : 'Added to shopping list';
    }
    showToast(offline ? `Queued "${clean}" for shopping list (syncs when online).` : `Added "${clean}" to shopping list.`);
  };
  if (recipesOffline) {
    if (queueIngredientForOfflineShopping(clean)) markAdded(true);
    else if (btn) btn.disabled = false;
    return;
  }
  const previewTitle = (document.getElementById('pv-name') && document.getElementById('pv-name').textContent || '').trim();
  const rowEl = btn && btn.closest ? btn.closest('li[data-ing-section]') : null;
  const ingSec = rowEl ? String(rowEl.dataset.ingSection || '').trim() : '';
  const mealRef = previewTitle
    ? {title: previewTitle, recipe_slug: (mealiePreview && mealiePreview.slug) ? mealiePreview.slug : null}
    : null;
  if (mealRef && ingSec) mealRef.section = ingSec;
  const mealTags = mealRef ? [mealRef] : null;
  try {
    const payload = {list_id: '', note: clean};
    if (mealTags) payload.meals = mealTags;
    const r = await fetchRecipeTimeout('mealie/shopping/items', {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify(payload),
    });
    if (isRecipeNetworkFailure(null, r)) {
      setRecipesOffline(true);
      if (queueIngredientForOfflineShopping(clean)) markAdded(true);
      return;
    }
    if (!r.ok) throw new Error(await prErrText(r));
    markAdded(false);
  } catch (e) {
    if (isRecipeNetworkFailure(e, null)) {
      setRecipesOffline(true);
      if (queueIngredientForOfflineShopping(clean)) markAdded(true);
      return;
    }
    if (btn) btn.disabled = false;
    showToast('Could not add to shopping list: ' + e.message, true);
  }
}

function retryRecipesOnline() {
  const q = document.getElementById('recipe-filter') ? document.getElementById('recipe-filter').value.trim() : '';
  loadRecipes(q);
}

window.addEventListener('online', () => { if (recipesOffline) retryRecipesOnline(); });
document.addEventListener('visibilitychange', () => { if (!document.hidden && recipesOffline) retryRecipesOnline(); });
window.addEventListener('focus', () => { if (recipesOffline) retryRecipesOnline(); });

loadRecipeOfflineCaches();

// One-click migration: copy the whole Mealie library into Pantry Pal's own
// store (FoodAssistant-zwwe). Read-only toward Mealie and safe to re-run.
async function migrateFromMealie(btn) {
  if (!(await PR.confirmBox('Mealie itself is not changed.', { title: 'Copy all your Mealie recipes into Pantry Pal?', ok: 'Copy' }))) return;
  const orig = btn.innerHTML;
  btn.disabled = true;
  btn.innerHTML = '<span class="spinner-border spinner-border-sm me-1"></span>Copying…';
  try {
    const r = await fetch('recipes/migrate-from-mealie', {method: 'POST'});
    const d = await r.json();
    if (!r.ok) throw new Error(d.detail || d.message || r.statusText);
    await PR.notice(d.message || 'Done.');
    window.location.reload();
  } catch (e) {
    btn.disabled = false;
    btn.innerHTML = orig;
    PR.notice('Could not copy the recipes: ' + e.message);
  }
}

// Browse
let filterTimer = null;
document.getElementById('recipe-filter').addEventListener('input', e => {
  const q = e.target.value.trim();
  const genBtn = document.getElementById('btn-generate-ai');
  if (genBtn) genBtn.classList.toggle('d-none', !q);  // absent when no AI is configured
  clearTimeout(filterTimer);
  filterTimer = setTimeout(() => loadRecipes(q), 300);
});

function reloadRecipes() {
  loadRecipes(document.getElementById('recipe-filter').value.trim());
}

// A compact "where this came from" chip, driven by the backend's per-recipe
// source badge (FoodAssistant-5frk). Absent/empty badge renders nothing.
function sourceBadge(r) {
  if (!r.badge || !r.badge.label) return '';
  return `<span class="badge ${PR.esc(r.badge.css_class)} ms-1">${PR.esc(r.badge.label)}</span>`;
}

function fmtCookDate(iso) {
  const s = String(iso || '').slice(0, 10);
  const p = s.split('-').map(Number);
  if (p.length !== 3 || !p[0] || !p[1] || !p[2]) return s;
  const d = new Date(p[0], p[1] - 1, p[2]);
  const now = new Date();
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const diff = Math.round((today - d) / 86400000);
  if (diff === 0) return 'Today';
  if (diff === 1) return 'Yesterday';
  const mo = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][d.getMonth()];
  return d.getFullYear() === now.getFullYear() ? `${mo} ${d.getDate()}` : `${mo} ${d.getDate()}, ${d.getFullYear()}`;
}

// Keep the card list calm: cook history is captured in the background and
// shown inside the recipe detail quick-view modal (#pv-meta) instead.
function madeBadge() {
  return '';
}

function recipeRow(r) {
  if (r.source === 'mealie') {
    // Every value handed to a handler goes through PR.escAttrJs, and every value shown
    // goes through PR.esc, so no recipe text can become markup or code.
    const slugArg = PR.escAttrJs(r.slug);
    const nameArg = PR.escAttrJs(r.name);
    const cats = Array.isArray(r.categories) ? r.categories.filter(Boolean) : [];
    const nutParts = [];
    if (r.calories_per_serving != null && r.calories_per_serving !== '') nutParts.push(`${Number(r.calories_per_serving)} cal`);
    if (r.protein_per_serving != null && r.protein_per_serving !== '') nutParts.push(`${Number(r.protein_per_serving)}g protein`);
    if (r.carbs_per_serving != null && r.carbs_per_serving !== '') nutParts.push(`${Number(r.carbs_per_serving)}g carbs`);
    if (r.fat_per_serving != null && r.fat_per_serving !== '') nutParts.push(`${Number(r.fat_per_serving)}g fat`);
    const nutTitle = nutParts.length ? `Per ${r.serving_size || '1 plate'}: ${nutParts.join(' · ')}` : '';
    const metaBadges = [];
    if (r.to_try) {
      metaBadges.push('<span class="badge pr-to-try-badge">To Try</span>');
    }
    cats.forEach(c => {
      metaBadges.push(`<span class="badge text-bg-secondary bg-opacity-25 text-body border" style="font-size:0.72rem;font-weight:500;">${PR.esc(c)}</span>`);
    });
    if (r.calories_per_serving != null && r.calories_per_serving !== '') {
      metaBadges.push(`<span class="badge bg-secondary" title="${PR.esc(nutTitle)}">${Number(r.calories_per_serving)} cal</span>`);
    }
    if (r.protein_per_serving != null && r.protein_per_serving !== '') {
      metaBadges.push(`<span class="badge bg-secondary" title="${PR.esc(nutTitle)}">${Number(r.protein_per_serving)}g protein</span>`);
    }
    if (r.total_time) {
      metaBadges.push(`<span class="badge bg-secondary"><i class="bi bi-clock me-1"></i>${PR.esc(r.total_time)}</span>`);
    }
    const metaHtml = metaBadges.length
      ? '<div class="d-flex flex-wrap gap-1 mt-1">' + metaBadges.join('') + '</div>'
      : '';
    const img = safeImageUrl(r.image);
    const thumbHtml = img
      ? `<a href="#" class="flex-shrink-0" title="Read this recipe in the app"
            data-on-click="openMealiePreview(${slugArg}, ${nameArg}); return false;">
           <img src="${PR.esc(img)}" alt="${PR.esc(r.name || 'Recipe')} photo"
                class="rounded" style="width:64px;height:64px;object-fit:cover;display:block"
                loading="lazy" data-on-error="this.closest('a').remove()">
         </a>`
      : `<a href="#" class="flex-shrink-0 rounded bg-body-tertiary border d-flex align-items-center justify-content-center text-secondary text-decoration-none"
            style="width:64px;height:64px" title="Read this recipe in the app"
            aria-label="View ${PR.esc(r.name || 'Recipe')}"
            data-on-click="openMealiePreview(${slugArg}, ${nameArg}); return false;">
           <i class="bi bi-journal-richtext fs-4"></i>
         </a>`;
    return `
      <div class="card">
        <div class="card-body py-2 d-flex flex-wrap flex-lg-nowrap align-items-center justify-content-between gap-2">
          <div class="d-flex align-items-center gap-3 min-width-0 flex-grow-1">
            ${thumbHtml}
            <div class="min-width-0 flex-grow-1">
              <a href="#" class="fw-semibold" title="Read this recipe in the app"
                 data-on-click="openMealiePreview(${slugArg}, ${nameArg}); return false;">${PR.esc(r.name)}</a>${sourceBadge(r)}${madeBadge(r)}
              ${r.description ? `<div class="small text-secondary recipe-desc">${PR.esc(r.description)}</div>` : ''}
              ${metaHtml}
            </div>
          </div>
          <div class="d-flex flex-wrap align-items-center gap-2 flex-shrink-0">
            <button class="btn btn-sm btn-outline-secondary" title="Read this recipe in the app"
                    data-on-click="openMealiePreview(${slugArg}, ${nameArg})">
              <i class="bi bi-eye me-1"></i>View
            </button>
            ${NATIVE_BACKEND ? `<button class="btn btn-sm btn-outline-secondary" title="Edit this recipe"
                    data-on-click="openRecipeEditor(${slugArg}, ${nameArg})">
              <i class="bi bi-pencil me-1"></i>Edit</button>` : ''}
            <button class="btn btn-sm btn-outline-secondary" title="Share this recipe"
                    data-on-click="openShare(${slugArg}, ${nameArg})">
              <i class="bi bi-share me-1"></i>Share
            </button>
            <button class="btn btn-sm btn-outline-primary" title="Make this the Current Recipe"
                    data-on-click="setCurrentFromMealie(${slugArg}, this)">
              <i class="bi bi-fire me-1"></i>Cook
            </button>
          </div>
        </div>
      </div>`;
  }
  // Community (Forager) rows carry a rating and a credit line; every source now
  // shows the unified source chip (FoodAssistant-5frk). Both use the same
  // preview/save/cook flow.
  const isCommunity = r.source === 'forager';
  const badge = sourceBadge(r);
  const rating = (isCommunity && r.rating)
    ? `<span class="small text-warning ms-1" title="Community rating"><i class="bi bi-star-fill"></i> ${Number(r.rating).toFixed(1)}${r.rating_count ? ` (${Number(r.rating_count) || 0})` : ''}</span>`
    : '';
  const credit = (isCommunity && r.attribution)
    ? `<div class="small text-secondary text-truncate"><i class="bi bi-person me-1"></i>${PR.esc(r.attribution)}</div>` : '';
  const img = safeImageUrl(r.image);
  const idArg = PR.escAttrJs(r.external_id);
  const srcArg = PR.escAttrJs(r.source);
  return `
    <div class="card">
      <div class="card-body py-2 d-flex align-items-center justify-content-between gap-2">
        <div class="d-flex align-items-center gap-2 min-width-0">
          ${img ? `<img src="${PR.esc(img)}" alt="${PR.esc(r.name || 'Recipe')} photo" class="rounded flex-shrink-0" style="width:48px;height:48px;object-fit:cover" loading="lazy" data-on-error="this.remove()">` : ''}
          <div class="min-width-0">
            <a href="#" class="fw-semibold" data-on-click="openPreview(${idArg}, ${srcArg}); return false;"
               title="Preview this recipe">${PR.esc(r.name)}</a>
            ${badge}${rating}${madeBadge(r)}
            ${credit}
            ${r.description ? `<div class="small text-secondary recipe-desc">${PR.esc(r.description)}</div>` : ''}
          </div>
        </div>
        <div class="d-flex gap-1 flex-shrink-0">
          <button class="btn btn-sm btn-outline-secondary" title="Preview before saving"
                  data-on-click="openPreview(${idArg}, ${srcArg})">
            <i class="bi bi-eye"></i>
          </button>
          <button class="btn btn-sm btn-outline-info" title="Save this recipe into your library"
                  data-on-click="saveExternal(${idArg}, ${srcArg}, this)">
            <i class="bi bi-download me-1"></i>Save
          </button>
          <button class="btn btn-sm btn-outline-primary" title="Save it and make it the Current Recipe"
                  data-on-click="cookExternal(${idArg}, ${srcArg}, this)">
            <i class="bi bi-fire me-1"></i>Cook
          </button>
        </div>
      </div>
    </div>`;
}

// Make a Mealie recipe the active Current Recipe, then open the Current Recipe
// page (FoodAssistant-1g4l). The backend fetches the full recipe and normalizes
// it, so we only need the slug here.
async function setCurrentFromMealie(slug, btn) {
  if (recipesOffline) {
    openCachedRecipeInCookGuide(slug);
    return;
  }
  const orig = btn ? btn.innerHTML : '';
  if (btn) { btn.disabled = true; btn.innerHTML = '<span class="spinner-border spinner-border-sm"></span>'; }
  try {
    const r = await fetchRecipeTimeout('current-recipe/from-mealie', {
      method: 'POST', headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({slug}),
    });
    if (isRecipeNetworkFailure(null, r)) {
      setRecipesOffline(true);
      openCachedRecipeInCookGuide(slug);
      return;
    }
    const d = await r.json();
    if (!r.ok) throw new Error(d.detail || d.message || r.statusText);
    window.location.href = 'ui/current-recipe';
  } catch (e) {
    if (isRecipeNetworkFailure(e, null)) {
      setRecipesOffline(true);
      openCachedRecipeInCookGuide(slug);
      return;
    }
    if (btn) { btn.disabled = false; btn.innerHTML = orig; }
    PR.notice('Could not set the current recipe: ' + e.message);
  }
}

// Quick view of a saved Mealie recipe in the same modal the community preview
// uses, so a user can read the ingredients and steps without leaving the app
// (FoodAssistant-az1s). This is read-only: the recipe is already in the library,
// so the modal shows Cook and Open in Mealie, never Save.
// Build the preview ingredient list, grouped under section sub-headings when the
// recipe has them (zq7k). ingredient_sections is the parallel list of the heading
// each line sits under; a recipe with no headings renders as one flat list,
// exactly as before.
function ingredientListHtml(ingredients, sections, allowShopAdd = false, stockInfo = null) {
  return PR.renderRecipeIngredients(ingredients, sections, {
    stockChecked: !!(stockInfo && stockInfo.stock_checked),
    statuses: stockInfo ? stockInfo.ingredient_statuses : [],
    addHandler: allowShopAdd ? 'addPreviewIngredientToShopping' : '',
  });
}

let mealiePreview = null;   // {slug} of the saved recipe in the modal
let previewDetailData = null;

function syncPreviewCartButton(d, isSaved) {
  const cartBtn = document.getElementById('pv-cart');
  if (!cartBtn) return;
  const missingCount = (!recipesOffline && d && d.stock_checked) ? Number(d.missing_count || 0) : 0;
  const show = missingCount > 0 && (isSaved || (previewRecipe && !previewRecipe._llm));
  cartBtn.className = 'btn btn-outline-warning' + (show ? '' : ' d-none');
  cartBtn.disabled = false;
  cartBtn.innerHTML = `<i class="bi bi-cart-plus me-1"></i>Add to cart${missingCount ? ` (${missingCount})` : ''}`;
}

async function cartFromRecipesPreview(btn) {
  if (recipesOffline) return;
  const orig = btn ? btn.innerHTML : '';
  if (btn) { btn.disabled = true; btn.innerHTML = '<span class="spinner-border spinner-border-sm"></span>'; }
  try {
    let r;
    if (mealiePreview && mealiePreview.slug) {
      r = await fetch('mealie/suggest/add-missing', {
        method: 'POST', headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({slug: mealiePreview.slug}),
      });
    } else if (previewDetailData && Array.isArray(previewDetailData.ingredients)) {
      const sts = previewDetailData.ingredient_statuses || [];
      const missingLines = previewDetailData.ingredients.filter((_, i) => sts[i] && sts[i].status === 'missing');
      r = await fetch('mealie/shopping/add-items', {
        method: 'POST', headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({items: missingLines}),
      });
    } else {
      return;
    }
    const d = await r.json();
    if (!r.ok) throw new Error(d.detail || d.message || r.statusText);
    if (btn) {
      btn.className = 'btn btn-success';
      btn.innerHTML = '<i class="bi bi-check2 me-1"></i>Added';
    }
    showToast(d.message || 'Added missing ingredients to shopping list.');
  } catch (e) {
    if (btn) { btn.disabled = false; btn.innerHTML = orig; }
    showToast('Could not add to cart: ' + e.message, true);
  }
}

function renderPreviewTags(categories, isToTry, showToTryToggle) {
  const wrap = document.getElementById('pv-tags');
  if (!wrap) return;
  const cats = Array.isArray(categories) ? categories.filter(Boolean) : [];
  const parts = cats.map(c =>
    `<span class="badge rounded-pill text-bg-secondary bg-opacity-25 text-body border px-2 py-1" style="font-size:0.78rem;font-weight:500;">${PR.esc(c)}</span>`
  );
  if (showToTryToggle) {
    const on = !!isToTry;
    parts.push(
      `<button type="button" id="pv-to-try" class="btn btn-sm rounded-pill py-0 px-2 ${on ? 'btn-to-try' : 'btn-outline-to-try'}" `
      + `style="font-size:0.78rem;" aria-pressed="${on ? 'true' : 'false'}" `
      + `title="${on ? 'Marked To Try — click to clear' : 'Mark as To Try'}" `
      + `data-on-click="togglePreviewToTry(this)">`
      + `<i class="bi ${on ? 'bi-bookmark-fill' : 'bi-bookmark'} me-1"></i>${on ? 'To Try' : 'Mark to try'}</button>`
    );
  }
  wrap.innerHTML = parts.join('');
  wrap.classList.toggle('d-none', !parts.length);
}

async function toggleRecipeToTry(slug, btn) {
  if (!NATIVE_BACKEND || recipesOffline || !slug) return;
  if (btn) btn.disabled = true;
  try {
    const r = await fetch(`mealie/recipes/${encodeURIComponent(slug)}/to-try`, {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({}),
    });
    const d = await r.json();
    if (!r.ok) throw new Error(d.detail || d.message || r.statusText);
    const on = !!d.to_try;
    lastLoadedItems.forEach(item => {
      if (item && item.source === 'mealie' && item.slug === slug) {
        item.to_try = on;
        if (item.detail) item.detail.to_try = on;
      }
    });
    if (cachedRecipeDetails[String(slug)]) {
      cachedRecipeDetails[String(slug)].to_try = on;
      rStorageSet(RECIPES_DETAILS_CACHE_KEY, cachedRecipeDetails);
    }
    if (cachedRecipesList && Array.isArray(cachedRecipesList.items)) {
      cachedRecipesList.items.forEach(item => {
        if (item && item.slug === slug) item.to_try = on;
      });
      rStorageSet(RECIPES_LIST_CACHE_KEY, cachedRecipesList);
    }
    if (mealiePreview && mealiePreview.slug === slug) {
      if (previewDetailData) previewDetailData.to_try = on;
      renderPreviewTags(previewDetailData ? previewDetailData.categories : [], on, true);
    }
    renderCategoryTabsAndList();
    showToast(on ? 'Marked as To Try.' : 'Removed from To Try.');
  } catch (e) {
    if (btn) btn.disabled = false;
    showToast('Could not update To Try: ' + e.message, true);
  }
}

async function togglePreviewToTry(btn) {
  if (!mealiePreview || !mealiePreview.slug) return;
  await toggleRecipeToTry(mealiePreview.slug, btn);
}

function renderMealiePreviewDetail(d, fallbackName) {
  previewDetailData = d;
  const show = (id, on) => document.getElementById(id).classList.toggle('d-none', !on);
  document.getElementById('pv-name').textContent = d.name || fallbackName || 'Recipe';
  const img = document.getElementById('pv-image');
  const imgSrc = safeImageUrl(d.image);
  img.classList.toggle('d-none', !imgSrc);
  img.alt = (d.name || fallbackName || 'Recipe') + ' photo';
  if (imgSrc) { img.src = imgSrc; img.onerror = () => img.classList.add('d-none'); }
  const nutParts = [
    d.calories_per_serving != null && `${Number(d.calories_per_serving)} cal`,
    d.protein_per_serving != null && `${Number(d.protein_per_serving)}g protein`,
    d.carbs_per_serving != null && `${Number(d.carbs_per_serving)}g carbs`,
    d.fat_per_serving != null && `${Number(d.fat_per_serving)}g fat`,
  ].filter(Boolean);
  const nutLine = nutParts.length ? `Per ${d.serving_size || '1 plate'}: ${nutParts.join(' · ')}` : '';
  const madeDates = Array.isArray(d.cook_dates) ? d.cook_dates : [];
  const madeCount = Number(d.cook_count || 0);
  const madeLine = madeCount > 0
    ? `Made ${madeCount}×${madeDates.length ? ' (' + madeDates.slice(0, 5).map(fmtCookDate).join(', ') + ')' : ''}`
    : '';
  document.getElementById('pv-meta').textContent =
    [d.servings, nutLine,
     d.prep_time && `Prep ${d.prep_time}`, d.cook_time && `Cook ${d.cook_time}`,
     d.total_time && `Total ${d.total_time}`, madeLine].filter(Boolean).join(' · ');
  document.getElementById('pv-description').textContent = d.description || '';
  const liveStock = !recipesOffline ? d : null;
  const badgesEl = document.getElementById('pv-ing-badges');
  if (badgesEl) badgesEl.innerHTML = liveStock ? PR.renderRecipeStockBadges(liveStock) : '';
  document.getElementById('pv-ingredients').innerHTML =
    ingredientListHtml(d.ingredients, d.ingredient_sections, true, liveStock);
  document.getElementById('pv-instructions').innerHTML =
    PR.renderRecipeInstructions(d.instructions, d.instruction_sections);
  const link = document.getElementById('pv-source-link');
  const sourceUrl = safeLinkUrl(d.source_url);
  link.classList.toggle('d-none', !sourceUrl);
  if (sourceUrl) link.href = sourceUrl;
  syncPreviewCartButton(d, true);
  renderPreviewTags(d.categories, !!d.to_try, Boolean(NATIVE_BACKEND && !recipesOffline));
  show('pv-loading', false); show('pv-body', true);
  document.getElementById('pv-cook').disabled = false;
}

async function openMealiePreview(slug, name) {
  mealiePreview = {slug};
  previewRecipe = null;
  previewDetailData = null;
  const show = (id, on) => document.getElementById(id).classList.toggle('d-none', !on);
  show('pv-loading', true); show('pv-body', false); show('pv-error', false);
  document.getElementById('pv-name').textContent = name || 'Recipe';
  const badgesEl = document.getElementById('pv-ing-badges');
  if (badgesEl) badgesEl.innerHTML = '';
  const cartBtn = document.getElementById('pv-cart');
  if (cartBtn) cartBtn.classList.add('d-none');
  // Read-only: already saved, so no Save button.
  document.getElementById('pv-save').classList.add('d-none');
  renderPreviewTags([], false, false);
  // Offer "Parse ingredients" for a saved recipe when AI is set up and online.
  const parseBtn = document.getElementById('pv-parse');
  parseBtn.classList.toggle('d-none', !AI_CONFIGURED || recipesOffline);
  parseBtn.disabled = false;
  parseBtn.className = 'btn btn-outline-primary' + ((AI_CONFIGURED && !recipesOffline) ? '' : ' d-none');
  parseBtn.innerHTML = '<i class="bi bi-magic me-1"></i>Parse ingredients';
  const openBtn = document.getElementById('pv-open-mealie');
  // Native library: the recipe lives here, so there is no Mealie to open.
  openBtn.classList.toggle('d-none', NATIVE_BACKEND || !MEALIE_URL || recipesOffline);
  if (!NATIVE_BACKEND && MEALIE_URL) openBtn.href = `${MEALIE_URL}/g/home/r/${slug}`;
  // Editing/deleting in place is a native-store feature and requires server connectivity.
  const canModify = NATIVE_BACKEND && !recipesOffline && document.documentElement.dataset.demo !== '1';
  document.getElementById('pv-edit').classList.toggle('d-none', !canModify);
  const delBtn = document.getElementById('pv-delete');
  if (delBtn) {
    delBtn.classList.toggle('d-none', !canModify);
    delBtn.disabled = false;
    delBtn.innerHTML = '<i class="bi bi-trash me-1"></i>Delete';
  }
  const cookBtn = document.getElementById('pv-cook');
  cookBtn.classList.remove('d-none');
  cookBtn.disabled = true;
  cookBtn.innerHTML = '<i class="bi bi-fire me-1"></i>Cook';
  cookBtn.onclick = () => cookFromMealiePreview(cookBtn);
  new bootstrap.Modal(document.getElementById('previewModal')).show();

  const cached = cachedRecipeDetails[String(slug)];
  if (recipesOffline) {
    if (cached) {
      renderMealiePreviewDetail(cached, name);
      return;
    }
    show('pv-loading', false);
    const err = document.getElementById('pv-error');
    err.textContent = 'Offline — this recipe has not been cached on this device yet.';
    err.classList.remove('d-none');
    return;
  }

  try {
    const params = new URLSearchParams({slug});
    const r = await fetchRecipeTimeout(`mealie/recipes/detail?${params}`);
    if (isRecipeNetworkFailure(null, r)) {
      throw Object.assign(new Error('Server unreachable'), { name: 'TypeError' });
    }
    const d = await r.json();
    if (!r.ok) throw new Error(d.detail || d.message || r.statusText);
    cacheRecipeDetail(slug, d);
    renderMealiePreviewDetail(d, name);
  } catch (e) {
    if (isRecipeNetworkFailure(e, null)) {
      setRecipesOffline(true);
      document.getElementById('pv-edit').classList.add('d-none');
      const delBtn = document.getElementById('pv-delete');
      if (delBtn) delBtn.classList.add('d-none');
      parseBtn.classList.add('d-none');
      if (cached) {
        renderMealiePreviewDetail(cached, name);
        return;
      }
    }
    show('pv-loading', false);
    const err = document.getElementById('pv-error');
    err.textContent = isRecipeNetworkFailure(e, null)
      ? 'Offline — this recipe has not been cached on this device yet.'
      : 'Could not load recipe: ' + e.message;
    err.classList.remove('d-none');
  }
}

// Cook from the Mealie quick view: make the saved recipe the Current Recipe.
async function cookFromMealiePreview(btn) {
  if (!mealiePreview) return;
  await setCurrentFromMealie(mealiePreview.slug, btn);
}

// Read a saved recipe's ingredients into tidy amounts/units/foods and write them
// back to Mealie (FoodAssistant-au59), for a recipe that was imported as plain
// text. Shows a working state, then the result on the button.
async function parseIngredients(btn) {
  if (!mealiePreview) return;
  btn.disabled = true;
  btn.innerHTML = '<span class="spinner-border spinner-border-sm me-1"></span>Reading ingredients…';
  try {
    const r = await fetch('mealie/recipes/parse-ingredients', {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({slug: mealiePreview.slug}),
    });
    const d = await r.json();
    if (!r.ok) throw new Error(d.detail || d.message || r.statusText);
    btn.className = 'btn btn-success';
    btn.innerHTML = '<i class="bi bi-check-lg me-1"></i>' + PR.esc(d.message || 'Parsed the ingredients.');
    // Refresh the quick view so the tidied ingredient lines show right away.
    const name = document.getElementById('pv-name').textContent;
    await openMealiePreview(mealiePreview.slug, name);
  } catch (e) {
    btn.disabled = false;
    btn.className = 'btn btn-outline-primary';
    btn.innerHTML = '<i class="bi bi-magic me-1"></i>Parse ingredients';
    PR.notice('Could not parse the ingredients: ' + e.message);
  }
}

function recipeHasCategory(r, cat) {
  const target = String(cat || '').toLowerCase();
  return (r.categories || []).some(c => String(c || '').trim().toLowerCase() === target);
}

function selectCategoryTab(tab) {
  activeCategoryTab = tab;
  userPickedCategoryTab = true;
  renderCategoryTabsAndList();
}

function renderCategoryTabsAndList() {
  const el = document.getElementById('recipe-list');
  const tabsEl = document.getElementById('recipe-cat-tabs');
  const noteEl = document.getElementById('recipe-cat-search-note');
  const mine = document.getElementById('chk-mine').checked;
  const external = document.getElementById('chk-external').checked;
  const search = lastLoadedSearch;
  const items = lastLoadedItems;

  if (!items.length) {
    if (tabsEl) tabsEl.classList.add('d-none');
    if (noteEl) noteEl.classList.add('d-none');
    let hint = search ? ' matching that search.' : ' yet, import one above!';
    if (!mine && external && !search) hint = '. Type a search to look up web recipes.';
    el.innerHTML = `<div class="text-secondary small p-2">No recipes${hint}</div>`;
    return;
  }

  const saved = items.filter(r => r.source === 'mealie');
  const showTabs = mine && saved.length > 0 && RECIPE_CATEGORIES.length > 0;

  if (tabsEl) {
    if (!showTabs) {
      tabsEl.classList.add('d-none');
    } else {
      // Build tab list: configured categories in order, any extra categories on
      // saved recipes, Uncategorized (only if needed), To Try (native), and All LAST.
      const configuredLower = new Set(RECIPE_CATEGORIES.map(c => c.toLowerCase()));
      const extras = [];
      saved.forEach(r => {
        (r.categories || []).forEach(c => {
          const name = String(c || '').trim();
          const low = name.toLowerCase();
          if (name && !configuredLower.has(low) && low !== 'all' && low !== 'uncategorized') {
            configuredLower.add(low);
            extras.push(name);
          }
        });
      });
      const uncatCount = saved.filter(r => !(r.categories || []).length).length;
      const toTryCount = saved.filter(r => !!r.to_try).length;
      const tabs = [];
      [...RECIPE_CATEGORIES, ...extras].forEach(name => {
        tabs.push({ key: name, label: name, count: saved.filter(r => recipeHasCategory(r, name)).length });
      });
      if (uncatCount > 0) {
        tabs.push({ key: '__uncategorized__', label: 'Uncategorized', count: uncatCount });
      }
      if (NATIVE_BACKEND) {
        tabs.push({ key: '__to_try__', label: 'To Try', count: toTryCount });
      }
      tabs.push({ key: 'All', label: 'All', count: saved.length });

      // Default-tab fallback: on initial load, if the default category (e.g.
      // Dinner) has no recipes yet, show All instead of an empty screen.
      if (!userPickedCategoryTab && activeCategoryTab !== 'All') {
        const match = tabs.find(t => t.key.toLowerCase() === activeCategoryTab.toLowerCase());
        if (!match || match.count === 0) activeCategoryTab = 'All';
        else activeCategoryTab = match.key;
      } else if (!tabs.some(t => t.key === activeCategoryTab)) {
        activeCategoryTab = 'All';
      }

      tabsEl.classList.remove('d-none');
      tabsEl.innerHTML = tabs.map(t => {
        const isActive = !search && activeCategoryTab === t.key;
        const keyArg = PR.escAttrJs(t.key);
        return `<button type="button" role="tab" aria-selected="${isActive ? 'true' : 'false'}"
                        class="btn btn-sm recipe-cat-tab ${isActive ? 'btn-primary' : 'btn-outline-secondary'}"
                        data-on-click="selectCategoryTab(${keyArg})">
                  ${PR.esc(t.label)} <span class="opacity-75 ms-1">${t.count}</span>
                </button>`;
      }).join('');
    }
  }

  let visible = items;
  if (showTabs && !search && activeCategoryTab !== 'All') {
    visible = items.filter(r => {
      if (r.source !== 'mealie') return true;
      if (activeCategoryTab === '__to_try__') return !!r.to_try;
      if (activeCategoryTab === '__uncategorized__') return !(r.categories || []).length;
      return recipeHasCategory(r, activeCategoryTab);
    });
  }

  if (noteEl) {
    if (showTabs && search && activeCategoryTab !== 'All') {
      noteEl.textContent = 'Showing search matches across all categories.';
      noteEl.classList.remove('d-none');
    } else {
      noteEl.classList.add('d-none');
    }
  }

  if (!visible.length) {
    if (activeCategoryTab === '__to_try__') {
      el.innerHTML = `<div class="text-secondary small p-3 border rounded text-center">
        No recipes marked <strong>To Try</strong> yet. Open any recipe to mark it, or switch to
        <a href="#" data-on-click="selectCategoryTab('All'); return false;">All</a>.
      </div>`;
      return;
    }
    const label = activeCategoryTab === '__uncategorized__' ? 'Uncategorized' : activeCategoryTab;
    el.innerHTML = `<div class="text-secondary small p-3 border rounded text-center">
      No recipes in <strong>${PR.esc(label)}</strong> yet. Edit a recipe to add it here, or switch to
      <a href="#" data-on-click="selectCategoryTab('All'); return false;">All</a>.
    </div>`;
    return;
  }

  let html = visible.map(recipeRow).join('');
  if (external && !search) {
    html += '<div class="text-secondary small p-2"><i class="bi bi-info-circle me-1"></i>Type a search to include recipes from the web too.</div>';
  }
  el.innerHTML = html;
}

async function loadRecipes(search = '') {
  const el = document.getElementById('recipe-list');
  const mine = document.getElementById('chk-mine').checked;
  const external = document.getElementById('chk-external').checked;
  if (!mine && !external) {
    const tabsEl = document.getElementById('recipe-cat-tabs');
    if (tabsEl) tabsEl.classList.add('d-none');
    el.innerHTML = '<div class="text-secondary small p-2">Select at least one recipe source above.</div>';
    return;
  }
  const wantFullBundle = Boolean(NATIVE_BACKEND && mine && !external && !String(search || '').trim());
  try {
    const params = new URLSearchParams({per_page: 200, search, mine, external});
    if (wantFullBundle) params.set('include_details', '1');
    const r = await fetchRecipeTimeout(`mealie/recipes?${params}`);
    if (isRecipeNetworkFailure(null, r)) {
      throw Object.assign(new Error('Server unreachable'), { name: 'TypeError' });
    }
    if (!r.ok) throw new Error(await prErrText(r));
    const rows = await r.json();
    if (wantFullBundle && Array.isArray(rows)) {
      const detailMap = {};
      rows.forEach(item => {
        if (item && item.slug && item.detail) detailMap[item.slug] = item.detail;
      });
      cacheRecipeDetailsBatch(detailMap);
      saveRecipeListCache(rows);
    } else if (mine && !external && !String(search || '').trim() && Array.isArray(rows)) {
      saveRecipeListCache(rows);
    }
    setRecipesOffline(false);
    lastLoadedItems = rows;
    lastLoadedSearch = search;
    renderCategoryTabsAndList();
  } catch (e) {
    if (isRecipeNetworkFailure(e, null) && cachedRecipesList && mine) {
      setRecipesOffline(true);
      lastLoadedItems = filterCachedRecipes(search);
      lastLoadedSearch = search;
      renderCategoryTabsAndList();
      return;
    }
    el.innerHTML = `<div class="alert alert-danger">Could not load recipes: ${PR.esc(e.message)}</div>`;
  }
}

// External recipe preview
let previewRecipe = null;   // {external_id, source} of the recipe in the modal

async function openPreview(externalId, source) {
  mealiePreview = null;
  previewRecipe = {external_id: externalId, source};
  previewDetailData = null;
  const show = (id, on) => document.getElementById(id).classList.toggle('d-none', !on);
  show('pv-loading', true); show('pv-body', false); show('pv-error', false);
  document.getElementById('pv-name').textContent = 'Recipe';
  renderPreviewTags([], false, false);
  const badgesEl = document.getElementById('pv-ing-badges');
  if (badgesEl) badgesEl.innerHTML = '';
  const cartBtn = document.getElementById('pv-cart');
  if (cartBtn) cartBtn.classList.add('d-none');
  // Community/web recipe: Save is offered, Open-in-Mealie is not.
  document.getElementById('pv-open-mealie').classList.add('d-none');
  document.getElementById('pv-edit').classList.add('d-none');    // not yet in the library
  const pvDel = document.getElementById('pv-delete');
  if (pvDel) pvDel.classList.add('d-none');
  document.getElementById('pv-parse').classList.add('d-none');  // not yet saved
  const saveBtn = document.getElementById('pv-save');
  saveBtn.classList.remove('d-none');
  saveBtn.disabled = true;
  saveBtn.className = 'btn btn-info';
  saveBtn.innerHTML = `<i class="bi bi-download me-1"></i>Save to ${LIBRARY_NAME}`;
  saveBtn.onclick = () => saveFromPreview(saveBtn);
  const cookBtn = document.getElementById('pv-cook');
  cookBtn.classList.remove('d-none');   // external recipe: cooking is available
  cookBtn.disabled = true;
  cookBtn.innerHTML = '<i class="bi bi-fire me-1"></i>Cook';
  cookBtn.onclick = () => cookFromPreview(cookBtn);
  new bootstrap.Modal(document.getElementById('previewModal')).show();
  try {
    const params = new URLSearchParams({external_id: externalId, source});
    const r = await fetch(`mealie/recipes/external-detail?${params}`);
    const d = await r.json();
    if (!r.ok) throw new Error(d.detail || d.message || r.statusText);
    previewDetailData = d;
    document.getElementById('pv-name').textContent = d.name || 'Recipe';
    const img = document.getElementById('pv-image');
    const imgSrc = safeImageUrl(d.image);
    img.classList.toggle('d-none', !imgSrc);
    img.alt = (d.name || 'Recipe') + ' photo';
    if (imgSrc) img.src = imgSrc;
    document.getElementById('pv-meta').textContent =
      [d.servings, d.total_time].filter(Boolean).join(' · ');
    document.getElementById('pv-description').textContent = d.description || '';
    if (badgesEl) badgesEl.innerHTML = PR.renderRecipeStockBadges(d);
    document.getElementById('pv-ingredients').innerHTML =
      ingredientListHtml(d.ingredients, d.ingredient_sections, true, d);
    document.getElementById('pv-instructions').innerHTML =
      PR.renderRecipeInstructions(d.instructions, d.instruction_sections);
    const link = document.getElementById('pv-source-link');
    const sourceUrl = safeLinkUrl(d.source_url);
    link.classList.toggle('d-none', !sourceUrl);
    if (sourceUrl) link.href = sourceUrl;
    syncPreviewCartButton(d, false);
    show('pv-loading', false); show('pv-body', true);
    document.getElementById('pv-save').disabled = false;
    document.getElementById('pv-cook').disabled = false;
  } catch (e) {
    show('pv-loading', false);
    const err = document.getElementById('pv-error');
    err.textContent = 'Could not load recipe: ' + e.message;
    err.classList.remove('d-none');
  }
}

// Cook from the preview modal: save the previewed external recipe, then make it
// the Current Recipe (FoodAssistant-j278). Only external recipes carry an
// external_id, so this button is shown for those and hidden for LLM previews.
async function cookFromPreview(btn) {
  if (!previewRecipe || previewRecipe._llm) return;
  await cookExternal(previewRecipe.external_id, previewRecipe.source, btn);
}

function showToast(msg, isError = false) {
  const toast = document.getElementById('recipesToast');
  toast.className = `toast align-items-center border-0 text-bg-${isError ? 'danger' : 'success'}`;
  document.getElementById('recipesToastMsg').textContent = msg;
  new bootstrap.Toast(toast, { delay: 3000 }).show();
}

// Ask before printing the same recipe again within a minute (FoodAssistant-r1nf).
// Guards an accidental double tap, not deliberate reprints.
const RECENT_PRINT_WINDOW_MS = 60000;
let _lastPrinted = null; // {id, at}
async function confirmIfRecentlyPrinted(id) {
  const now = Date.now();
  if (_lastPrinted && _lastPrinted.id === id && (now - _lastPrinted.at) < RECENT_PRINT_WINDOW_MS) {
    if (!(await PR.confirmBox('You printed this less than a minute ago.', { title: 'Print it again?', ok: 'Print' }))) return false;
  }
  _lastPrinted = { id, at: now };
  return true;
}

// Print the recipe shown in the quick view to the document printer
// (FoodAssistant-fb8x). Reads the rendered lists so the printout matches what is
// on screen, the same way the Cook page's quick view does.
async function printRecipePreview(btn) {
  const name = document.getElementById('pv-name').textContent.trim() || 'Recipe';
  const recipeId = previewRecipe ? (previewRecipe.slug || previewRecipe.external_id || name) : name;
  if (!(await confirmIfRecentlyPrinted(recipeId))) return;
  const ings = [...document.querySelectorAll('#pv-ingredients li')]
    .map(li => (li.dataset && li.dataset.ingText) ? li.dataset.ingText : li.textContent.trim());
  const steps = [...document.querySelectorAll('#pv-instructions li')].map(li => li.textContent.trim());
  const lines = ['Ingredients', ...ings.map(i => `- ${i}`), '', 'Steps',
    ...steps.map((s, idx) => `${idx + 1}. ${s}`)];
  const orig = btn.innerHTML;
  btn.disabled = true;
  btn.innerHTML = '<span class="spinner-border spinner-border-sm"></span>';
  try {
    const r = await fetch('printing/document', {
      method: 'POST', headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({ title: name, text: lines.join('\n') }),
    });
    const d = await r.json().catch(() => ({}));
    if (!r.ok || !d.ok) throw new Error(d.detail || d.error || r.statusText);
    btn.className = 'btn btn-outline-success';
    btn.innerHTML = '<i class="bi bi-check-lg me-1"></i>Sent to printer';
    showToast('Recipe sent to the printer.');
  } catch (e) {
    btn.disabled = false;
    btn.innerHTML = orig;
    showToast('Print failed: ' + e.message, true);
  }
}

async function saveFromPreview(btn) {
  if (!previewRecipe) return;
  const orig = btn.innerHTML;
  btn.disabled = true;
  btn.innerHTML = '<span class="spinner-border spinner-border-sm me-1"></span>Saving…';
  try {
    let url, body;
    if (previewRecipe._llm) {
      // LLM-generated recipe: save via /recipes/create
      const r = previewRecipe.recipe;
      url = 'mealie/recipes/create';
      body = {
        name: r.name, description: r.description || '',
        servings: r.servings || '', total_time: r.total_time || '',
        ingredients: r.ingredients || [], instructions: r.instructions || [],
      };
    } else {
      // External (TheMealDB/Spoonacular): import-external
      url = 'mealie/recipes/import-external';
      body = {...previewRecipe, add_missing_to_list: false};
    }
    const r = await fetch(url, {
      method: 'POST', headers: {'Content-Type': 'application/json'},
      body: JSON.stringify(body),
    });
    const d = await r.json();
    if (!r.ok) throw new Error(d.detail || d.message || r.statusText);
    btn.className = 'btn btn-success';
    if (NATIVE_BACKEND) {
      btn.innerHTML = '<i class="bi bi-check-circle me-1"></i>Saved to your recipes';
      btn.disabled = true;
    } else {
      btn.innerHTML = '<i class="bi bi-check-circle me-1"></i>Saved: view in Mealie';
      btn.disabled = false;
      btn.onclick = () => window.open(`${d.mealie_url}/g/home/r/${d.slug}`, '_blank');
    }
    reloadRecipes();
  } catch (e) {
    btn.disabled = false;
    btn.innerHTML = orig;
    PR.notice('Save failed: ' + e.message);
  }
}

// Save an external (web) recipe into Mealie, then make it the Current Recipe and
// open that page (FoodAssistant-j278). Saving-to-cook is intentional: the web
// recipe has to live in Mealie before it can be the active recipe, so we import
// it (no shopping-list changes) and use the returned slug to set the current
// recipe. Any failure restores the button rather than leaving it spinning.
async function cookExternal(externalId, source, btn) {
  const orig = btn.innerHTML;
  btn.disabled = true;
  btn.innerHTML = '<span class="spinner-border spinner-border-sm"></span>';
  try {
    const r = await fetch('mealie/recipes/import-external', {
      method: 'POST', headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({external_id: externalId, source, add_missing_to_list: false}),
    });
    const d = await r.json();
    if (!r.ok) throw new Error(d.detail || d.message || r.statusText);
    const r2 = await fetch('current-recipe/from-mealie', {
      method: 'POST', headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({slug: d.slug}),
    });
    const d2 = await r2.json();
    if (!r2.ok) throw new Error(d2.detail || r2.statusText);
    window.location.href = 'ui/current-recipe';
  } catch (e) {
    btn.disabled = false;
    btn.innerHTML = orig;
    PR.notice('Could not cook this recipe: ' + e.message);
  }
}

async function saveExternal(externalId, source, btn) {
  const orig = btn.innerHTML;
  btn.disabled = true;
  btn.innerHTML = '<span class="spinner-border spinner-border-sm"></span>';
  try {
    const r = await fetch('mealie/recipes/import-external', {
      method: 'POST', headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({external_id: externalId, source, add_missing_to_list: false}),
    });
    const d = await r.json();
    if (!r.ok) throw new Error(d.detail || d.message || r.statusText);
    btn.outerHTML = NATIVE_BACKEND
      ? `<span class="small text-success flex-shrink-0"><i class="bi bi-check-circle me-1"></i>Saved</span>`
      : `<a href="${PR.esc(d.mealie_url)}/g/home/r/${PR.esc(encodeURIComponent(d.slug || ''))}" target="_blank"
      class="small text-success flex-shrink-0"><i class="bi bi-check-circle me-1"></i>Saved</a>`;
  } catch (e) {
    btn.disabled = false;
    btn.innerHTML = orig;
    PR.notice('Save failed: ' + e.message);
  }
}

// "View recipe" link for a just-saved recipe: the in-app quick view on the
// native library, the Mealie recipe page on the Mealie backend.
function savedRecipeLink(d) {
  if (NATIVE_BACKEND) {
    return `<a href="#" data-on-click="openMealiePreview(${PR.escAttrJs(d.slug)}, null); return false;">View recipe</a>`;
  }
  return `<a href="${PR.esc(d.mealie_url)}/g/home/r/${PR.esc(encodeURIComponent(d.slug || ''))}" target="_blank">View recipe</a>`;
}

// URL import
async function importUrl() {
  const btn = document.getElementById('import-url-btn');
  const status = document.getElementById('import-url-status');
  const url = document.getElementById('import-url').value.trim();
  if (!url) return;
  btn.disabled = true;
  status.classList.remove('d-none', 'text-danger');
  status.innerHTML = '<span class="spinner-border spinner-border-sm me-2"></span>Importing, this can take ~30s if AI extraction kicks in…';
  try {
    const r = await fetch('mealie/recipes/import-url', {
      method: 'POST', headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({url}),
    });
    const d = await r.json();
    if (!r.ok) throw new Error(d.detail || d.message || r.statusText);
    if (d.saved) {
      status.innerHTML = `<span class="text-success"><i class="bi bi-check-circle me-1"></i>${PR.esc(d.message)}
        ${savedRecipeLink(d)}</span>`;
      document.getElementById('import-url').value = '';
      loadRecipes();
    } else {
      bootstrap.Modal.getInstance(document.getElementById('importUrlModal')).hide();
      openEditor(d.recipe, d.message);
    }
  } catch (e) {
    status.classList.add('text-danger');
    status.textContent = e.message;
  } finally {
    btn.disabled = false;
  }
}

// Photo import
async function extractPhoto(input) {
  const file = input.files[0];
  input.value = '';
  if (!file) return;
  const progress = document.getElementById('photo-progress');
  progress.classList.remove('d-none');
  try {
    const fd = new FormData();
    fd.append('file', file);
    const r = await fetch('mealie/recipes/extract-photo', {method: 'POST', body: fd});
    const d = await r.json();
    if (!r.ok) throw new Error(d.detail || d.message || r.statusText);
    openEditor(d.recipe, 'Extracted from your photo. Check it over, then save.');
  } catch (e) {
    progress.classList.add('d-none');
    PR.notice('Photo extraction failed: ' + e.message);
    return;
  }
  progress.classList.add('d-none');
}

// PDF import: extract the recipe text, then review-then-save like a URL import.
async function importPdf(input) {
  const file = input.files[0];
  input.value = '';
  if (!file) return;
  const progress = document.getElementById('pdf-progress');
  progress.classList.remove('d-none');
  try {
    const fd = new FormData();
    fd.append('file', file);
    const r = await fetch('mealie/recipes/import-pdf', {method: 'POST', body: fd});
    const d = await r.json();
    if (!r.ok) throw new Error(d.detail || d.message || r.statusText);
    openEditor(d.recipe, d.message || 'Read from your PDF. Check it over, then save.');
  } catch (e) {
    progress.classList.add('d-none');
    PR.notice('PDF import failed: ' + e.message);
    return;
  }
  progress.classList.add('d-none');
}

// File import (generic JSON / schema.org JSON-LD / Mealie export)
async function importFile(input) {
  const file = input.files[0];
  input.value = '';
  if (!file) return;
  const progress = document.getElementById('file-progress');
  progress.classList.remove('d-none');
  try {
    const fd = new FormData();
    fd.append('file', file);
    const r = await fetch('mealie/recipes/import-file', {method: 'POST', body: fd});
    const d = await r.json();
    if (!r.ok) throw new Error(d.detail || d.message || r.statusText);
    progress.innerHTML = `<i class="bi bi-check-circle me-1"></i>${PR.esc(d.message)}
      ${savedRecipeLink(d)}`;
    progress.classList.remove('alert-info');
    progress.classList.add('alert-success');
    loadRecipes();
    setTimeout(() => {
      progress.classList.add('d-none');
      progress.classList.remove('alert-success');
      progress.classList.add('alert-info');
      progress.innerHTML = '<span class="spinner-border spinner-border-sm me-2"></span>Importing recipe from file…';
    }, 5000);
    return;
  } catch (e) {
    progress.classList.add('d-none');
    PR.notice('File import failed: ' + e.message);
  }
}

// Render a recipe's ingredients into the textarea, one per line, with a "Group:"
// heading line before each section so the grouping survives a round-trip through
// the editor (zq7k). Accepts the flat form (ingredients as strings plus a
// parallel ingredient_sections list), the grouped form a fresh photo/PDF
// extraction returns (ingredients as {section, items} objects), or a MIX of the
// two (a multi-page scan whose pages read differently, sz4h). Mirroring the
// server's split_ingredient_sections, bare-string lines belong to the implicit
// general section, so they render first, before any heading; the grouped runs
// follow in order. Nothing is ever dropped. A recipe with no sections renders
// exactly as before: one ingredient per line, no headings.
function ingredientsToText(recipe) {
  const ings = recipe?.ingredients || [];
  const out = [];
  const pushHeading = (s) => { const h = String(s || '').trim().replace(/:+$/, ''); if (h) out.push(h + ':'); };
  if (ings.some(e => typeof e === 'object' && e !== null)) {
    const pairs = [];  // [line, heading], heading '' = the implicit general section
    ings.forEach(entry => {
      if (typeof entry === 'object' && entry !== null) {
        const heading = String(entry.section || '').trim();
        let items = entry.items;
        if (items == null) items = [entry.text || entry.name || ''];
        (items || []).forEach(item => {
          const line = String(item == null ? '' : item).trim();
          if (line) pairs.push([line, heading]);
        });
      } else {
        const line = String(entry == null ? '' : entry).trim();
        if (line) pairs.push([line, '']);
      }
    });
    pairs.filter(p => !p[1]).forEach(p => out.push(p[0]));
    let prevHeading = null;
    pairs.filter(p => p[1]).forEach(([line, heading]) => {
      if (heading !== prevHeading) pushHeading(heading);
      prevHeading = heading;
      out.push(line);
    });
    return out.join('\n');
  }
  const sections = recipe?.ingredient_sections || [];
  let prev = null;
  ings.forEach((line, i) => {
    const section = String(sections[i] || '').trim();
    if (section && section !== prev) pushHeading(section);
    prev = section || null;
    out.push(String(line));
  });
  return out.join('\n');
}

// Parse the ingredients textarea back into aligned lines and section headings.
// A line ending in a colon starts a group; the lines under it belong to it until
// the next heading. Everything the user types round-trips: they can keep, rename,
// or delete a heading, or remove all headings to flatten the recipe.
function parseIngredientLines(text) {
  const ingredients = [];
  const ingredient_sections = [];
  let current = '';
  (text || '').split('\n').forEach(raw => {
    const line = raw.trim();
    if (!line) return;
    if (line.endsWith(':')) { current = line.replace(/:+$/, '').trim(); return; }
    ingredients.push(line);
    ingredient_sections.push(current);
  });
  return { ingredients, ingredient_sections };
}

function toggleEditorCategory(btn) {
  const active = btn.getAttribute('aria-pressed') === 'true';
  const next = !active;
  btn.setAttribute('aria-pressed', next ? 'true' : 'false');
  btn.classList.toggle('btn-primary', next);
  btn.classList.toggle('btn-outline-secondary', !next);
}

function toggleEditorToTry(btn) {
  const next = btn.getAttribute('aria-pressed') !== 'true';
  btn.setAttribute('aria-pressed', next ? 'true' : 'false');
  btn.classList.toggle('btn-to-try', next);
  btn.classList.toggle('btn-outline-to-try', !next);
  btn.innerHTML = `<i class="bi ${next ? 'bi-bookmark-fill' : 'bi-bookmark'} me-1"></i>To Try`;
}

function renderEditorCategories(selected, isToTry) {
  const wrap = document.getElementById('ed-categories');
  if (!wrap) return;
  const sel = Array.isArray(selected) ? selected.map(s => String(s || '').trim()).filter(Boolean) : [];
  const selLower = new Set(sel.map(s => s.toLowerCase()));
  const options = [...RECIPE_CATEGORIES];
  const optLower = new Set(options.map(c => c.toLowerCase()));
  sel.forEach(c => {
    if (!optLower.has(c.toLowerCase())) {
      optLower.add(c.toLowerCase());
      options.push(c);
    }
  });
  let html = options.map(cat => {
    const on = selLower.has(cat.toLowerCase());
    return `<button type="button" class="btn btn-sm recipe-cat-pill-pick ${on ? 'btn-primary' : 'btn-outline-secondary'}"
                    aria-pressed="${on ? 'true' : 'false'}" data-category="${PR.esc(cat)}"
                    data-on-click="toggleEditorCategory(this)">
              ${PR.esc(cat)}
            </button>`;
  }).join('');
  if (NATIVE_BACKEND) {
    const on = !!isToTry;
    html += `<button type="button" id="ed-to-try"
                     class="btn btn-sm recipe-cat-pill-pick ${on ? 'btn-to-try' : 'btn-outline-to-try'}"
                     aria-pressed="${on ? 'true' : 'false'}"
                     title="Mark as To Try (auto-clears once cooked or planned meal date passes)"
                     data-on-click="toggleEditorToTry(this)">
               <i class="bi ${on ? 'bi-bookmark-fill' : 'bi-bookmark'} me-1"></i>To Try
             </button>`;
  }
  wrap.innerHTML = html;
}

function editorSelectedCategories() {
  const wrap = document.getElementById('ed-categories');
  if (!wrap) return [];
  return [...wrap.querySelectorAll('button[data-category][aria-pressed="true"]')]
    .map(b => b.dataset.category)
    .filter(Boolean);
}

// Fill the editor fields from a recipe object. Shared by openEditor (fresh
// modal) and optimizeDraft (already-open modal), so an optimize pass drops the
// tidied draft straight into the same fields the user reviews.
function fillEditorFields(recipe) {
  document.getElementById('ed-name').value = recipe?.name || '';
  document.getElementById('ed-description').value = recipe?.description || '';
  const srcUrlEl = document.getElementById('ed-source-url');
  if (srcUrlEl) srcUrlEl.value = recipe?.source_url || '';
  document.getElementById('ed-servings').value = recipe?.servings || '';
  document.getElementById('ed-prep').value = recipe?.prep_time || '';
  const cookEl = document.getElementById('ed-cook');
  if (cookEl) cookEl.value = recipe?.cook_time || '';
  const setVal = (id, val) => {
    const el = document.getElementById(id);
    if (el) el.value = (val != null && val !== '') ? String(val) : '';
  };
  const srvSizeEl = document.getElementById('ed-serving-size');
  if (srvSizeEl) srvSizeEl.value = (recipe?.serving_size || '').trim() || '1 plate';
  setVal('ed-calories', recipe?.calories_per_serving);
  setVal('ed-protein', recipe?.protein_per_serving);
  setVal('ed-carbs', recipe?.carbs_per_serving);
  setVal('ed-fat', recipe?.fat_per_serving);
  document.getElementById('ed-time').value = recipe?.total_time || '';
  document.getElementById('ed-ingredients').value = ingredientsToText(recipe);
  document.getElementById('ed-instructions').value = instructionsToText(recipe);
  const initToTry = editingSlug ? !!recipe?.to_try : (recipe?.to_try !== false);
  renderEditorCategories(recipe?.categories || [], initToTry);
}

function instructionsToText(recipe) {
  const steps = recipe?.instructions || [];
  const sections = recipe?.instruction_sections || [];
  const out = [];
  let prev = null;
  steps.forEach((line, i) => {
    const sec = String(sections[i] || '').trim();
    if (sec && sec !== prev) {
      out.push(sec.replace(/:+$/, '') + ':');
    }
    prev = sec || null;
    out.push(String(line));
  });
  return out.join('\n');
}

function parseInstructionLines(text) {
  const instructions = [];
  const instruction_sections = [];
  let current = '';
  (text || '').split('\n').forEach(raw => {
    const line = raw.trim();
    if (!line) return;
    if (line.endsWith(':') && line.length <= 60) {
      current = line.replace(/:+$/, '').trim();
      return;
    }
    instructions.push(line);
    instruction_sections.push(current);
  });
  return { instructions, instruction_sections };
}

// Read the current editor fields back into a recipe object (draft to save/optimize).
function editorToRecipe() {
  const cookEl = document.getElementById('ed-cook');
  const readNum = (id, isInt) => {
    const el = document.getElementById(id);
    const raw = el ? el.value.trim() : '';
    if (raw === '') return null;
    const n = isInt ? parseInt(raw, 10) : parseFloat(raw);
    return Number.isFinite(n) ? n : null;
  };
  const srvSizeEl = document.getElementById('ed-serving-size');
  const parsedIngredients = parseIngredientLines(document.getElementById('ed-ingredients').value);
  const parsedInstructions = parseInstructionLines(document.getElementById('ed-instructions').value);
  const toTryEl = document.getElementById('ed-to-try');
  const srcUrlEl = document.getElementById('ed-source-url');
  return {
    name: document.getElementById('ed-name').value.trim(),
    description: document.getElementById('ed-description').value.trim(),
    ...(srcUrlEl ? { source_url: srcUrlEl.value.trim() } : {}),
    servings: document.getElementById('ed-servings').value.trim(),
    serving_size: srvSizeEl ? srvSizeEl.value.trim() : '',
    calories_per_serving: readNum('ed-calories', true),
    protein_per_serving: readNum('ed-protein', false),
    carbs_per_serving: readNum('ed-carbs', false),
    fat_per_serving: readNum('ed-fat', false),
    prep_time: document.getElementById('ed-prep').value.trim(),
    cook_time: cookEl ? cookEl.value.trim() : '',
    total_time: document.getElementById('ed-time').value.trim(),
    categories: editorSelectedCategories(),
    ...(toTryEl ? { to_try: toTryEl.getAttribute('aria-pressed') === 'true' } : {}),
    ingredients: parsedIngredients.ingredients,
    ingredient_sections: parsedIngredients.ingredient_sections,
    instructions: parsedInstructions.instructions,
    instruction_sections: parsedInstructions.instruction_sections,
  };
}

// The slug being edited, or null for a brand-new recipe. Set by openEditor so
// saveRecipe knows whether to create or update (FoodAssistant-83jo).
let editingSlug = null;

// Editor (shared by photo / URL-fallback / manual / edit-in-place)
function openEditor(recipe = null, note = '', slug = null) {
  editingSlug = slug;
  document.getElementById('editor-title').textContent =
    slug ? 'Edit Recipe' : (recipe ? 'Review Recipe' : 'New Recipe');
  const noteEl = document.getElementById('editor-note');
  noteEl.classList.toggle('d-none', !note);
  noteEl.textContent = note;
  const saveBtn = document.getElementById('editor-save');
  saveBtn.innerHTML = slug
    ? '<i class="bi bi-check-lg me-1"></i>Save changes'
    : `<i class="bi bi-check-lg me-1"></i>Save to ${LIBRARY_NAME}`;
  const edDel = document.getElementById('editor-delete');
  if (edDel) {
    const showDel = Boolean(slug && NATIVE_BACKEND && !recipesOffline && document.documentElement.dataset.demo !== '1');
    edDel.classList.toggle('d-none', !showDel);
    edDel.disabled = false;
    edDel.innerHTML = '<i class="bi bi-trash me-1"></i>Delete';
  }
  fillEditorFields(recipe);
  resetImageField(recipe);
  document.getElementById('editor-error').classList.add('d-none');
  new bootstrap.Modal(document.getElementById('editorModal')).show();
}

// Reset the editor's image field for a fresh open: no file chosen, no removal
// queued, and the current photo (when editing a recipe that has one) shown as
// a preview so it is obvious what "leave alone" keeps (FoodAssistant-v7gj).
function resetImageField(recipe) {
  const fileInput = document.getElementById('ed-image');
  if (!fileInput) return;  // not rendered on a Mealie-backed install
  fileInput.value = '';
  const current = document.getElementById('ed-image-current');
  const removeWrap = document.getElementById('ed-image-remove-wrap');
  const removeChk = document.getElementById('ed-image-remove');
  removeChk.checked = false;
  if (recipe && safeImageUrl(recipe.image)) {
    current.src = safeImageUrl(recipe.image);
    current.classList.remove('d-none');
    removeWrap.classList.remove('d-none');
  } else {
    current.classList.add('d-none');
    removeWrap.classList.add('d-none');
  }
}

// Open a saved native recipe in the editor, pre-filled with its current fields
// (FoodAssistant-83jo). The detail endpoint returns the raw ingredient lines and
// steps as text, exactly what the editor's textareas want.
async function openRecipeEditor(slug, name) {
  try {
    const params = new URLSearchParams({slug});
    const r = await fetch(`mealie/recipes/detail?${params}`);
    const d = await r.json();
    if (!r.ok) throw new Error(d.detail || d.message || r.statusText);
    openEditor({
      name: d.name, description: d.description,
      source_url: d.source_url || '',
      servings: d.servings, serving_size: d.serving_size,
      calories_per_serving: d.calories_per_serving,
      protein_per_serving: d.protein_per_serving,
      carbs_per_serving: d.carbs_per_serving,
      fat_per_serving: d.fat_per_serving,
      prep_time: d.prep_time, cook_time: d.cook_time,
      total_time: d.total_time, image: d.image,
      categories: d.categories || [],
      to_try: !!d.to_try,
      ingredients: d.ingredients, ingredient_sections: d.ingredient_sections,
      instructions: d.instructions, instruction_sections: d.instruction_sections,
    }, '', slug);
  } catch (e) {
    PR.notice('Could not open this recipe for editing: ' + e.message);
  }
}

// Jump from the read-only quick view straight into editing the same recipe.
function editFromPreview() {
  if (!mealiePreview) return;
  const modal = bootstrap.Modal.getInstance(document.getElementById('previewModal'));
  if (modal) modal.hide();
  openRecipeEditor(mealiePreview.slug, document.getElementById('pv-name').textContent);
}

async function deleteNativeRecipe(slug, name, modalId, btn) {
  if (!slug || !NATIVE_BACKEND || recipesOffline) return;
  const label = (name || 'this recipe').trim();
  const ok = await PR.confirmBox(
    `Remove "${label}" from ${LIBRARY_NAME}? This cannot be undone.`,
    { title: 'Delete recipe?', ok: 'Delete', danger: true }
  );
  if (!ok) return;
  const orig = btn ? btn.innerHTML : '';
  if (btn) {
    btn.disabled = true;
    btn.innerHTML = '<span class="spinner-border spinner-border-sm me-1"></span>Deleting…';
  }
  try {
    const r = await fetch(`recipes/${encodeURIComponent(slug)}`, { method: 'DELETE' });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(d.detail || d.message || r.statusText);
    delete cachedRecipeDetails[String(slug)];
    rStorageSet(RECIPES_DETAILS_CACHE_KEY, cachedRecipeDetails);
    if (cachedRecipesList && Array.isArray(cachedRecipesList.items)) {
      cachedRecipesList.items = cachedRecipesList.items.filter(item => item && item.slug !== slug);
      rStorageSet(RECIPES_LIST_CACHE_KEY, cachedRecipesList);
    }
    const modalEl = document.getElementById(modalId);
    const inst = modalEl ? bootstrap.Modal.getInstance(modalEl) : null;
    if (inst) inst.hide();
    showToast(`Deleted "${label}".`);
    reloadRecipes();
  } catch (e) {
    if (btn) { btn.disabled = false; btn.innerHTML = orig; }
    showToast('Could not delete recipe: ' + e.message, true);
  }
}

function deleteFromPreview(btn) {
  if (!mealiePreview || !mealiePreview.slug) return;
  const name = (document.getElementById('pv-name') && document.getElementById('pv-name').textContent) || '';
  deleteNativeRecipe(mealiePreview.slug, name, 'previewModal', btn);
}

function deleteFromEditor(btn) {
  if (!editingSlug) return;
  const name = (document.getElementById('ed-name') && document.getElementById('ed-name').value) || '';
  deleteNativeRecipe(editingSlug, name, 'editorModal', btn);
}

// Tidy the recipe in the editor: clearer wording, step order, units, and timer
// cues, with the same ingredients and amounts. The result lands back in the
// editor as a draft, so nothing is saved until the user reviews and saves.
async function optimizeDraft(btn) {
  const err = document.getElementById('editor-error');
  err.classList.add('d-none');
  const body = editorToRecipe();
  if (!body.name && !body.instructions.length) {
    err.textContent = 'Add a recipe to optimize first.';
    err.classList.remove('d-none');
    return;
  }
  const orig = btn.innerHTML;
  btn.disabled = true;
  btn.innerHTML = '<span class="spinner-border spinner-border-sm me-1"></span>Optimizing…';
  try {
    const r = await fetch('mealie/recipes/optimize', {
      method: 'POST', headers: {'Content-Type': 'application/json'},
      body: JSON.stringify(body),
    });
    const d = await r.json();
    if (!r.ok) throw new Error(d.detail || d.message || r.statusText);
    fillEditorFields({
      ...d.recipe,
      source_url: d.recipe?.source_url || body.source_url || '',
      categories: d.recipe?.categories?.length ? d.recipe.categories : body.categories,
      to_try: body.to_try,
      serving_size: d.recipe?.serving_size || body.serving_size,
      calories_per_serving: d.recipe?.calories_per_serving ?? body.calories_per_serving,
      protein_per_serving: d.recipe?.protein_per_serving ?? body.protein_per_serving,
      carbs_per_serving: d.recipe?.carbs_per_serving ?? body.carbs_per_serving,
      fat_per_serving: d.recipe?.fat_per_serving ?? body.fat_per_serving,
    });
    const noteEl = document.getElementById('editor-note');
    noteEl.textContent = d.message || 'Tidied up. Review and save.';
    noteEl.classList.remove('d-none');
  } catch (e) {
    err.textContent = 'Could not optimize: ' + e.message;
    err.classList.remove('d-none');
  } finally {
    btn.disabled = false;
    btn.innerHTML = orig;
  }
}

async function saveRecipe() {
  const err = document.getElementById('editor-error');
  const btn = document.getElementById('editor-save');
  err.classList.add('d-none');
  const body = editorToRecipe();
  if (!body.name) { err.textContent = 'Name is required.'; err.classList.remove('d-none'); return; }
  btn.disabled = true;
  try {
    // An existing recipe is updated in place (PUT); a fresh one is created (POST).
    const editing = !!editingSlug;
    const url = editing ? `mealie/recipes/${encodeURIComponent(editingSlug)}` : 'mealie/recipes/create';
    const r = await fetch(url, {
      method: editing ? 'PUT' : 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify(body),
    });
    const d = await r.json();
    if (!r.ok) throw new Error(d.detail || d.message || r.statusText);
    await saveEditorImage(d.slug);
    bootstrap.Modal.getInstance(document.getElementById('editorModal')).hide();
    loadRecipes();
  } catch (e) {
    err.textContent = e.message;
    err.classList.remove('d-none');
  } finally {
    btn.disabled = false;
  }
}

// Apply the editor's image choice after the recipe itself is saved, so a
// failed image upload never blocks the recipe from saving (FoodAssistant-v7gj).
// A file chosen replaces the photo; the remove checkbox (only offered when a
// photo already exists) clears it; neither leaves the existing photo as-is.
async function saveEditorImage(slug) {
  const fileInput = document.getElementById('ed-image');
  if (!fileInput || !slug) return;
  const file = fileInput.files[0];
  const removeChk = document.getElementById('ed-image-remove');
  try {
    if (file) {
      const fd = new FormData();
      fd.append('file', file);
      const r = await fetch(`recipes/${encodeURIComponent(slug)}/image`, {method: 'POST', body: fd});
      if (!r.ok) throw new Error(await prErrText(r));
    } else if (removeChk && removeChk.checked) {
      const r = await fetch(`recipes/${encodeURIComponent(slug)}/image`, {method: 'DELETE'});
      if (!r.ok) throw new Error(await prErrText(r));
    }
  } catch (e) {
    // The recipe itself is already saved; only the photo failed. Say so
    // without blocking the modal close or the list refresh.
    PR.notice('The recipe was saved, but the photo could not be updated: ' + e.message);
  }
}

// AI recipe generation
async function generateFromSearch() {
  const query = document.getElementById('recipe-filter').value.trim();
  if (!query) return;
  const btn = document.getElementById('btn-generate-ai');
  const orig = btn.innerHTML;
  btn.disabled = true;
  btn.innerHTML = '<span class="spinner-border spinner-border-sm me-1"></span>Generating…';
  // Reuse the preview modal: it will show a spinner then the result.
  previewRecipe = null;
  const show = id => document.getElementById(id).classList.toggle('d-none', false);
  const hide = id => document.getElementById(id).classList.add('d-none');
  document.getElementById('pv-name').textContent = `Generating "${query}"…`;
  renderPreviewTags([], false, false);
  document.getElementById('pv-open-mealie').classList.add('d-none');
  document.getElementById('pv-edit').classList.add('d-none');    // not yet in the library
  const pvDel = document.getElementById('pv-delete');
  if (pvDel) pvDel.classList.add('d-none');
  document.getElementById('pv-parse').classList.add('d-none');  // not yet saved
  const badgesEl = document.getElementById('pv-ing-badges');
  if (badgesEl) badgesEl.innerHTML = '';
  const cartBtn = document.getElementById('pv-cart');
  if (cartBtn) cartBtn.classList.add('d-none');
  const saveBtn = document.getElementById('pv-save');
  saveBtn.classList.remove('d-none');
  saveBtn.disabled = true;
  saveBtn.className = 'btn btn-info';
  saveBtn.innerHTML = `<i class="bi bi-download me-1"></i>Save to ${LIBRARY_NAME}`;
  saveBtn.onclick = () => saveFromPreview(saveBtn);
  // LLM-generated previews have no external_id/slug to cook from; hide Cook.
  document.getElementById('pv-cook').classList.add('d-none');
  show('pv-loading'); hide('pv-body'); hide('pv-error');
  new bootstrap.Modal(document.getElementById('previewModal')).show();
  btn.disabled = false;
  btn.innerHTML = orig;
  try {
    const r = await fetch('mealie/recipes/generate', {
      method: 'POST', headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({name: query}),
    });
    const d = await r.json();
    if (!r.ok) throw new Error(d.detail || d.message || r.statusText);
    // Store so saveFromPreview can POST to /recipes/create
    previewRecipe = {_llm: true, recipe: d};
    document.getElementById('pv-name').textContent = d.name || query;
    const img = document.getElementById('pv-image');
    img.classList.add('d-none');
    document.getElementById('pv-meta').textContent =
      [d.servings, d.total_time].filter(Boolean).join(' · ');
    document.getElementById('pv-description').textContent = d.description || '';
    document.getElementById('pv-ingredients').innerHTML =
      ingredientListHtml(d.ingredients, d.ingredient_sections, false, null);
    document.getElementById('pv-instructions').innerHTML =
      PR.renderRecipeInstructions(d.instructions, d.instruction_sections);
    document.getElementById('pv-source-link').classList.add('d-none');
    hide('pv-loading'); show('pv-body');
    saveBtn.disabled = false;
  } catch (e) {
    hide('pv-loading');
    const err = document.getElementById('pv-error');
    err.textContent = 'Generation failed: ' + e.message;
    err.classList.remove('d-none');
  }
}

// ── Share hub (FoodAssistant-l2hk community post + FoodAssistant-l697 links) ──
// One modal covers every way out: a private link (with copy/email/social
// buttons), sending to a person, posting to the community, and the no-account
// fallbacks (file download, email the text).
let shareSlug = null;
let shareTitle = '';
let shareLink = null;   // the created link URL; made once per open and reused


// A recipe image URL fit for an img src: a relative app path or http(s) only,
// so a javascript: or data: value never reaches the page. An unusable URL comes
// back empty. Still pass the result through PR.esc() when it goes into markup.
function safeImageUrl(u) {
  const s = String(u ?? '').trim();
  const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(s);
  if (scheme && !/^https?$/i.test(scheme[1])) return '';
  return s;
}


// A recipe's source link: an absolute http(s) URL or nothing, so a javascript:
// link from an imported or community recipe never becomes a clickable link.
function safeLinkUrl(u) {
  const s = String(u ?? '').trim();
  return /^https?:\/\//i.test(s) ? s : '';
}

function openShare(slug, name) {
  shareSlug = slug;
  shareTitle = name || 'Recipe';
  shareLink = null;
  document.getElementById('share-name').textContent = name || 'this recipe';
  // The download links work with no cloud at all, so they are always live:
  // the import file for another Pantry Pal, the plain text for a person.
  document.getElementById('share-download-btn').href =
    `mealie/recipes/export?slug=${encodeURIComponent(slug)}`;
  document.getElementById('share-download-text-btn').href =
    `mealie/recipes/export-text?slug=${encodeURIComponent(slug)}`;
  const emailTextBtn = document.getElementById('share-email-text-btn');
  emailTextBtn.disabled = false;
  emailTextBtn.innerHTML = '<i class="bi bi-envelope me-1"></i>Email the recipe text';
  if (FORAGER_LINKED) {
    // Keep a credit the user already typed; otherwise offer the default.
    const attr = document.getElementById('share-attribution');
    if (!attr.value.trim()) attr.value = SHARE_ATTRIBUTION_DEFAULT;
    const linkBtn = document.getElementById('share-link-btn');
    linkBtn.disabled = false;
    linkBtn.innerHTML = '<i class="bi bi-link-45deg me-1"></i>Create share link';
    document.getElementById('share-link-result').classList.add('d-none');
    document.getElementById('share-social').innerHTML = '';
    document.getElementById('share-email').value = '';
    document.getElementById('share-note').value = '';
    const sendBtn = document.getElementById('share-send-btn');
    sendBtn.disabled = false;
    sendBtn.textContent = 'Send';
    const shareBtn = document.getElementById('share-btn');
    shareBtn.disabled = false;
    shareBtn.innerHTML = '<i class="bi bi-people me-1"></i>Share with the community';
    document.getElementById('share-community-result').classList.add('d-none');
    document.getElementById('share-community-social').innerHTML = '';
    for (const id of ['share-link-status', 'share-send-status', 'share-status']) {
      const el = document.getElementById(id);
      el.classList.add('d-none');
      el.classList.remove('text-danger', 'text-success');
      el.textContent = '';
    }
  }
  new bootstrap.Modal(document.getElementById('shareModal')).show();
}

function shareStatusMsg(id, text, kind) {
  const el = document.getElementById(id);
  el.classList.remove('d-none', 'text-danger', 'text-success');
  if (kind) el.classList.add(kind === 'ok' ? 'text-success' : 'text-danger');
  el.innerHTML = kind === 'ok' ? `<i class="bi bi-check-circle me-1"></i>${PR.esc(text)}` : PR.esc(text);
}

function shareCredit() {
  const attribution = document.getElementById('share-attribution').value.trim();
  if (!attribution) document.getElementById('share-attribution').focus();
  return attribution;
}

// Ask the cloud for the share link. Called by both the link section and the
// send-to-a-person section; recipient/email_to/message ride along for the latter.
async function requestShareLink(extra = {}) {
  const r = await fetch('mealie/recipes/share-link', {
    method: 'POST', headers: {'Content-Type': 'application/json'},
    body: JSON.stringify({slug: shareSlug, attribution: shareCredit(), ...extra}),
  });
  const d = await r.json();
  if (!r.ok) throw new Error(d.detail || d.message || r.statusText);
  return d;
}

async function createShareLink(btn) {
  if (!shareCredit()) {
    shareStatusMsg('share-link-status', 'Add who to credit first, then create the link.', 'err');
    return;
  }
  if (shareLink) { renderShareLink(); return; }   // one link per open, reused everywhere
  const orig = btn.innerHTML;
  btn.disabled = true;
  btn.innerHTML = '<span class="spinner-border spinner-border-sm me-1"></span>Creating link…';
  try {
    const d = await requestShareLink();
    shareLink = d.url;
    btn.innerHTML = '<i class="bi bi-check-lg me-1"></i>Link created';
    shareStatusMsg('share-link-status', d.message || 'Your share link is ready.', 'ok');
    renderShareLink();
  } catch (e) {
    btn.disabled = false;
    btn.innerHTML = orig;
    shareStatusMsg('share-link-status', e.message, 'err');
  }
}

// One share button per destination, every one a plain link that carries the
// recipe's public URL: no SDKs, no scripts, nothing tracking the click. Used
// under both the private share link and the community post.
function socialButtonsHtml(url, title) {
  const u = encodeURIComponent(url);
  const t = encodeURIComponent(title);
  const mailSubject = encodeURIComponent(`Recipe: ${title}`);
  const mailBody = encodeURIComponent(
    `Thought you would like this recipe.\n\n${title}\n${url}`);
  const targets = [
    {label: 'Email', icon: 'bi-envelope', href: `mailto:?subject=${mailSubject}&body=${mailBody}`, mail: true},
    {label: 'X', icon: 'bi-twitter-x', href: `https://twitter.com/intent/tweet?text=${t}&url=${u}`},
    {label: 'Facebook', icon: 'bi-facebook', href: `https://www.facebook.com/sharer/sharer.php?u=${u}`},
    {label: 'Reddit', icon: 'bi-reddit', href: `https://www.reddit.com/submit?url=${u}&title=${t}`},
    {label: 'Pinterest', icon: 'bi-pinterest', href: `https://www.pinterest.com/pin/create/button/?url=${u}&description=${t}`},
    {label: 'WhatsApp', icon: 'bi-whatsapp', href: `https://wa.me/?text=${encodeURIComponent(`${title} ${url}`)}`},
    {label: 'Telegram', icon: 'bi-telegram', href: `https://t.me/share/url?url=${u}&text=${t}`},
  ];
  let html = targets.map(x => `
    <a class="btn btn-sm btn-outline-secondary" href="${x.href}"
       ${x.mail ? '' : 'target="_blank" rel="noopener"'} aria-label="Share on ${x.label}">
      <i class="bi ${x.icon} me-1"></i>${x.label}
    </a>`).join('');
  // The device's own share sheet, where the browser offers one.
  if (navigator.share) {
    html += `
    <button class="btn btn-sm btn-outline-secondary" data-share-url="${PR.esc(url).replace(/"/g, '&quot;')}"
            data-on-click="nativeShareUrl(this)" aria-label="Share using your device">
      <i class="bi bi-box-arrow-up me-1"></i>Share…
    </button>`;
  }
  return html;
}

// Show the created link with the open and copy buttons and one button per
// destination. Every button carries the same link the create call returned.
function renderShareLink() {
  if (!shareLink) return;
  document.getElementById('share-link-result').classList.remove('d-none');
  document.getElementById('share-link-url').value = shareLink;
  document.getElementById('share-link-open-btn').href = shareLink;
  document.getElementById('share-social').innerHTML =
    socialButtonsHtml(shareLink, shareTitle);
}

async function nativeShareUrl(btn) {
  const url = btn.dataset.shareUrl;
  if (!url || !navigator.share) return;
  try {
    await navigator.share({title: shareTitle, url});
  } catch (e) { /* the user closed the share sheet; nothing to report */ }
}

async function copyLinkInput(btn, inputId) {
  const input = document.getElementById(inputId);
  let copied = false;
  if (navigator.clipboard && navigator.clipboard.writeText) {
    try { await navigator.clipboard.writeText(input.value); copied = true; } catch (e) {}
  }
  if (!copied) {
    // Clipboard API needs a secure context; plain-HTTP LAN pages fall back to
    // the classic select-and-copy.
    input.select();
    input.setSelectionRange(0, input.value.length);
    try { copied = document.execCommand('copy'); } catch (e) {}
  }
  btn.innerHTML = copied
    ? '<i class="bi bi-check-lg me-1"></i>Copied'
    : '<i class="bi bi-clipboard me-1"></i>Copy';
  if (!copied) showToast('Could not copy automatically. Select the link and copy it.', true);
  setTimeout(() => { btn.innerHTML = '<i class="bi bi-clipboard me-1"></i>Copy'; }, 2000);
}

// Send the recipe straight to someone: the cloud emails them the link, and if
// they use Forager it also lands in their Shared with you.
async function sendShareToPerson(btn) {
  const email = document.getElementById('share-email').value.trim();
  if (!email || !email.includes('@')) {
    shareStatusMsg('share-send-status', 'Enter their email address first.', 'err');
    document.getElementById('share-email').focus();
    return;
  }
  if (!shareCredit()) {
    shareStatusMsg('share-send-status', 'Add who to credit first, then send.', 'err');
    return;
  }
  const note = document.getElementById('share-note').value.trim();
  btn.disabled = true;
  btn.innerHTML = '<span class="spinner-border spinner-border-sm"></span>';
  try {
    const d = await requestShareLink({recipient: email, email_to: email, message: note});
    btn.innerHTML = '<i class="bi bi-check-lg"></i>';
    shareStatusMsg('share-send-status', d.message || 'On its way.', 'ok');
  } catch (e) {
    btn.disabled = false;
    btn.textContent = 'Send';
    shareStatusMsg('share-send-status', e.message, 'err');
  }
}

// Post the recipe to the public Forager community catalog (FoodAssistant-l2hk).
async function submitShare() {
  const attribution = shareCredit();
  const btn = document.getElementById('share-btn');
  if (!attribution) {
    shareStatusMsg('share-status', 'Add who to credit before sharing this recipe with the community.', 'err');
    return;
  }
  btn.disabled = true;
  btn.innerHTML = '<span class="spinner-border spinner-border-sm me-1"></span>Sharing…';
  shareStatusMsg('share-status', 'Sharing with the community…');
  try {
    const r = await fetch('mealie/recipes/share', {
      method: 'POST', headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({slug: shareSlug, attribution}),
    });
    const d = await r.json();
    if (!r.ok) throw new Error(d.detail || d.message || r.statusText);
    btn.innerHTML = '<i class="bi bi-check-lg me-1"></i>Shared';
    if (d.url) {
      // Hand the public page straight to the user (FoodAssistant-9uoq): the
      // link itself, ready to open, copy, or pass along.
      shareStatusMsg('share-status',
                     'Shared with the community. Here is its public page:', 'ok');
      document.getElementById('share-community-url').value = d.url;
      document.getElementById('share-community-open-btn').href = d.url;
      document.getElementById('share-community-social').innerHTML =
        socialButtonsHtml(d.url, shareTitle);
      document.getElementById('share-community-result').classList.remove('d-none');
    } else {
      shareStatusMsg('share-status', d.message || 'Shared with the community. Thank you!', 'ok');
    }
  } catch (e) {
    shareStatusMsg('share-status', e.message, 'err');
    btn.disabled = false;
    btn.innerHTML = '<i class="bi bi-people me-1"></i>Share with the community';
  }
}

// Open the user's mail app with a prefilled message. Mail apps cut off long
// mailto URLs (and some drop them entirely), so the ENCODED length is what
// gets capped: a huge recipe is trimmed cleanly with a note, never handed
// over as a link that silently fails.
function openMailto(subject, body) {
  const MAX_URL = 1900;
  const head = `mailto:?subject=${encodeURIComponent(subject)}&body=`;
  let encoded = encodeURIComponent(body);
  if (head.length + encoded.length > MAX_URL) {
    const note = '\n... (the recipe continues past what fits in an email)';
    let keep = body;
    do {
      keep = keep.slice(0, keep.length - 80);
      encoded = encodeURIComponent(keep + note);
    } while (keep.length && head.length + encoded.length > MAX_URL);
  }
  // A real anchor click reaches the mail app in more browsers than assigning
  // location.href does, and it never navigates this page away.
  const a = document.createElement('a');
  a.href = head + encoded;
  document.body.appendChild(a);
  a.click();
  a.remove();
}

// No-account fallback: put the whole recipe (ingredients and steps) into an
// email body, so it can be sent anywhere with nothing installed. The body is
// the same readable text the Download as text button saves.
async function emailRecipeText(btn) {
  const orig = btn.innerHTML;
  btn.disabled = true;
  btn.innerHTML = '<span class="spinner-border spinner-border-sm me-1"></span>Preparing…';
  try {
    const r = await fetch(`mealie/recipes/export-text?slug=${encodeURIComponent(shareSlug)}`);
    if (!r.ok) {
      let detail = r.statusText;
      try { detail = (await r.json()).detail || detail; } catch (e) {}
      throw new Error(detail);
    }
    const text = await r.text();
    const name = text.split('\n', 1)[0] || shareTitle;
    openMailto(`Recipe: ${name}`, text);
  } catch (e) {
    showToast('Could not prepare the email: ' + e.message, true);
  } finally {
    btn.disabled = false;
    btn.innerHTML = orig;
  }
}

// ── Shared with you: recipes people sent to this kitchen (FoodAssistant-l697) ──
// A small chip with a count; expanding it lists each share with an Import
// button. Invisible until the inbox has something, and any fetch problem just
// leaves it hidden.
async function loadSharedInbox() {
  const wrap = document.getElementById('shared-inbox-wrap');
  if (!wrap) return;   // not linked: the section is not rendered
  try {
    const r = await fetch('mealie/recipes/shared-inbox');
    if (!r.ok) return;
    const d = await r.json();
    const shares = d.shares || [];
    if (!shares.length) { wrap.classList.add('d-none'); return; }
    document.getElementById('shared-inbox-count').textContent = shares.length;
    document.getElementById('shared-inbox-list').innerHTML = shares.map(s => `
      <div class="card">
        <div class="card-body py-2 d-flex align-items-center justify-content-between gap-2">
          <div class="min-width-0">
            <span class="fw-semibold">${PR.esc(s.title || 'Recipe')}</span>
            ${s.attribution ? `<div class="small text-secondary text-truncate"><i class="bi bi-person me-1"></i>From ${PR.esc(s.attribution)}</div>` : ''}
          </div>
          <button class="btn btn-sm btn-outline-info flex-shrink-0"
                  data-on-click="importShared(${PR.escAttrJs(s.token)}, this)"
                  aria-label="Import ${PR.esc(s.title || 'this recipe')} into your recipes">
            <i class="bi bi-download me-1"></i>Import
          </button>
        </div>
      </div>`).join('');
    wrap.classList.remove('d-none');
  } catch (e) { /* inbox is a nicety: leave it hidden when it cannot load */ }
}

function toggleSharedInbox() {
  const list = document.getElementById('shared-inbox-list');
  const open = list.classList.toggle('d-none');
  document.getElementById('shared-inbox-toggle').setAttribute('aria-expanded', String(!open));
}

async function importShared(token, btn) {
  const orig = btn.innerHTML;
  btn.disabled = true;
  btn.innerHTML = '<span class="spinner-border spinner-border-sm"></span>';
  try {
    const r = await fetch('mealie/recipes/import-shared', {
      method: 'POST', headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({token}),
    });
    const d = await r.json();
    if (!r.ok) throw new Error(d.detail || d.message || r.statusText);
    btn.outerHTML = '<span class="small text-success flex-shrink-0"><i class="bi bi-check-circle me-1"></i>Saved</span>';
    showToast(d.message || 'Saved to your recipes.');
    reloadRecipes();
  } catch (e) {
    btn.disabled = false;
    btn.innerHTML = orig;
    showToast('Could not import this recipe: ' + e.message, true);
  }
}

// Paint cached recipes immediately on load so browsing works instantaneously
// even when away from home Wi-Fi, then refresh live in the background.
if (cachedRecipesList && cachedRecipesList.items.length) {
  lastLoadedItems = cachedRecipesList.items;
  lastLoadedSearch = '';
  renderCategoryTabsAndList();
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    setRecipesOffline(true);
  }
}

loadRecipes();
loadSharedInbox();

// Deep-link support (e.g. from Meal Plan modal, Cook modal Edit, or Shopping List meal tags):
// /ui/recipes?recipe=<slug> opens that recipe's quick-view modal directly;
// adding &edit=1 opens the native recipe editor directly.
(function openLinkedRecipeIfPresent() {
  try {
    const params = new URLSearchParams(window.location.search);
    const linkedSlug = (params.get('recipe') || params.get('slug') || '').trim();
    const wantsEdit = params.get('edit') === '1';
    if (!linkedSlug) return;
    const cachedHit = (cachedRecipesList && Array.isArray(cachedRecipesList.items))
      ? cachedRecipesList.items.find(it => String(it.slug || '') === linkedSlug)
      : null;
    const cleanParams = () => {
      try {
        const cleanUrl = new URL(window.location.href);
        if (cleanUrl.searchParams.has('recipe') || cleanUrl.searchParams.has('slug') || cleanUrl.searchParams.has('edit')) {
          cleanUrl.searchParams.delete('recipe');
          cleanUrl.searchParams.delete('slug');
          cleanUrl.searchParams.delete('edit');
          window.history.replaceState({}, '', cleanUrl.pathname + cleanUrl.search + cleanUrl.hash);
        }
      } catch (_) {}
    };
    if (wantsEdit && NATIVE_BACKEND && !recipesOffline) {
      openRecipeEditor(linkedSlug, cachedHit ? cachedHit.name : '');
      const edEl = document.getElementById('editorModal');
      if (edEl) edEl.addEventListener('hidden.bs.modal', cleanParams, { once: true });
      return;
    }
    openMealiePreview(linkedSlug, cachedHit ? cachedHit.name : '');
    const modalEl = document.getElementById('previewModal');
    if (modalEl) {
      modalEl.addEventListener('hidden.bs.modal', cleanParams, { once: true });
    }
  } catch (_) {}
})();
