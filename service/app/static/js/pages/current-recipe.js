// On the Line — Cook Guide page controller
// Supports: independent out-of-order step checkboxes, checkable ingredients,
// multi-course tabs, slim active timers strip + slide-over Timers drawer,
// inline step timer pills, zero-fear Finish Cooking pantry checklist,
// Screen Wake Lock, text-size scaling, and smart empty state.

const _crRoot = document.getElementById('cr-page');
const _crData = (() => {
  try {
    const el = document.getElementById('current-recipe-data');
    return el ? JSON.parse(el.textContent || '{}') : {};
  } catch (_) {
    return {};
  }
})();
const MEALIE_URL = _crData.mealie_url || ((_crRoot && _crRoot.dataset.mealieUrl) ? _crRoot.dataset.mealieUrl : '');
let crTablet = typeof _crData.tablet === 'boolean' ? _crData.tablet : !!(_crRoot && _crRoot.dataset.tablet === '1');

let crAll = [];
let crFocus = 0;
let crRecipe = null;
let crStep = null;
let crSuggestions = [];
let crTimers = [];
let crTimersPollId = null;
let crTimersTickId = null;
let crFinishPreviewItems = [];
let crEmptySearchTimer = null;
let crAddSearchTimer = null;
const crChimedIds = new Set();

const CHECKS_PREFIX = 'cr_checks_v1:';
const CR_CACHE_KEY = 'pr_current_recipe_cache_v1';
const CR_FETCH_TIMEOUT_MS = 4500;
let crOffline = false;

function crIsNetworkFailure(err, resp) {
  if (resp) return resp.status === 502 || resp.status === 503 || resp.status === 504 || resp.status === 0;
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return true;
  if (!err) return false;
  if (err.name === 'AbortError' || err.name === 'TypeError') return true;
  return /failed to fetch|load failed|networkerror|network request failed|timed out|aborted/i.test(String(err.message || err || ''));
}

async function crFetchTimeout(url, opts = {}, timeoutMs = CR_FETCH_TIMEOUT_MS) {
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

function loadCachedCurrentRecipe() {
  try {
    const raw = localStorage.getItem(CR_CACHE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || !Array.isArray(parsed.recipes)) return null;
    return parsed;
  } catch (_) { return null; }
}

function saveCachedCurrentRecipe(recipes, focus, step) {
  try {
    localStorage.setItem(CR_CACHE_KEY, JSON.stringify({
      savedAt: Date.now(),
      recipes: Array.isArray(recipes) ? recipes : [],
      focus: Number(focus) || 0,
      tablet: !!crTablet,
      step: typeof step === 'number' ? step : null,
      offlineOpened: false,
    }));
  } catch (_) {}
}

function setCrOffline(offline, cachedObj) {
  crOffline = !!offline;
  const el = document.getElementById('cr-offline-banner');
  const txt = document.getElementById('cr-offline-text');
  if (!el || !txt) return;
  if (!crOffline) {
    el.classList.add('d-none');
    return;
  }
  const hasCached = cachedObj && Array.isArray(cachedObj.recipes) && cachedObj.recipes.length > 0;
  txt.innerHTML = hasCached
    ? '<strong>Offline</strong> — Showing saved recipe. Ingredient and step checkboxes still save on this device; live timers and Finish Cooking need your home network.'
    : '<strong>Offline</strong> — Can\'t reach your Pantry Pal server right now.';
  el.classList.remove('d-none');
}

function retryCurrentRecipeOnline() {
  loadCurrentRecipe();
}

window.addEventListener('online', () => { if (crOffline) retryCurrentRecipeOnline(); });
document.addEventListener('visibilitychange', () => { if (!document.hidden && crOffline) retryCurrentRecipeOnline(); });
window.addEventListener('focus', () => { if (crOffline) retryCurrentRecipeOnline(); });

// ── Utilities ────────────────────────────────────────────────────────────────

function crShow(id) {
  const el = document.getElementById(id);
  if (el) el.classList.remove('d-none');
}
function crHide(id) {
  const el = document.getElementById(id);
  if (el) el.classList.add('d-none');
}

function recipeStorageKey(r) {
  if (!r) return '';
  const ident = (r.id || r.title || '').toString().trim().toLowerCase();
  return ident ? CHECKS_PREFIX + ident : '';
}

function loadRecipeChecks(r) {
  const key = recipeStorageKey(r);
  if (!key) return { ings: [], steps: [] };
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return { ings: [], steps: [] };
    const parsed = JSON.parse(raw);
    return {
      ings: Array.isArray(parsed.ings) ? parsed.ings : [],
      steps: Array.isArray(parsed.steps) ? parsed.steps : [],
    };
  } catch (_) {
    return { ings: [], steps: [] };
  }
}

function saveRecipeChecks(r, state) {
  const key = recipeStorageKey(r);
  if (!key) return;
  try {
    localStorage.setItem(key, JSON.stringify(state));
  } catch (_) {}
}

function clearRecipeChecks(r) {
  const key = recipeStorageKey(r);
  if (!key) return;
  try {
    localStorage.removeItem(key);
  } catch (_) {}
}

function fmtQty(n) {
  if (n == null || Number.isNaN(n)) return '';
  const rounded = Math.round(n * 100) / 100;
  const whole = Math.floor(rounded);
  const frac = rounded - whole;
  const fracs = [
    [0.25, '¼'],
    [0.33, '⅓'],
    [0.5, '½'],
    [0.67, '⅔'],
    [0.75, '¾'],
  ];
  for (const [v, sym] of fracs) {
    if (Math.abs(frac - v) < 0.03) {
      return whole > 0 ? `${whole} ${sym}` : sym;
    }
  }
  return Number.isInteger(rounded) ? String(rounded) : String(rounded);
}

// Keep exact duration label shape (covered by test_cook_by_voice.py).
function fmtLength(sec) {
  sec = Math.max(1, Math.round(sec || 0));
  if (sec < 60) return `${sec} sec`;
  if (sec < 600) {
    const m = Math.floor(sec / 60);
    const s = sec % 60;
    return s ? `${m} min ${s} sec` : `${m} min`;
  }
  const mins = Math.round(sec / 60);
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  if (h) return m ? `${h} hr ${m} min` : `${h} hr`;
  return `${mins} min`;
}

function fmtClock(sec) {
  const total = Math.max(0, Math.ceil(sec || 0));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const mm = String(m).padStart(2, '0');
  const ss = String(s).padStart(2, '0');
  return h ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}

function timerRemaining(t) {
  if (typeof t.deadline_epoch === 'number') {
    return Math.max(0, t.deadline_epoch - Date.now() / 1000);
  }
  return Math.max(0, Number(t.remaining_seconds || 0));
}

function chimeFinished() {
  if (document.documentElement.getAttribute('data-quiet-mode') === 'true') return;
  try {
    const Ctx = window.AudioContext || window.webkitAudioContext;
    if (!Ctx) return;
    const ctx = new Ctx();
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'sine';
    osc.frequency.value = 880;
    osc.connect(gain);
    gain.connect(ctx.destination);
    gain.gain.setValueAtTime(0.0001, ctx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.25, ctx.currentTime + 0.02);
    gain.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + 0.65);
    osc.start();
    osc.stop(ctx.currentTime + 0.65);
    osc.onended = () => { try { ctx.close(); } catch (_) {} };
  } catch (_) {}
}

// ── Load active recipes (standard + tablet mode) ─────────────────────────────

function show(id) { crShow(id); }
function hide(id) { crHide(id); }

async function loadTabletRecipe() {
  const resp = await crFetchTimeout('api/screens/recipe?full=1&extras=1');
  if (resp.status === 404 || resp.status === 401 || resp.status === 403) {
    crTablet = false;
    return false;
  }
  if (crIsNetworkFailure(null, resp)) {
    throw Object.assign(new Error('Server unreachable'), { name: 'TypeError' });
  }
  if (!resp.ok) throw new Error(resp.statusText || 'Could not load tablet recipe');
  const data = await resp.json();
  const rec = data && data.recipe ? data.recipe : null;
  crSuggestions = Array.isArray(data && data.suggestions) ? data.suggestions : [];
  crStep = typeof (data && data.step) === 'number' ? data.step : null;
  setCrOffline(false);
  if (!rec) {
    crAll = [];
    crRecipe = null;
    saveCachedCurrentRecipe([], 0, null);
    hide('cr-loading');
    hide('cr-active');
    show('cr-empty');
  } else {
    rec.slot = 0;
    crAll = [rec];
    crFocus = 0;
    crRecipe = rec;
    saveCachedCurrentRecipe(crAll, crFocus, crStep);
    hide('cr-loading');
    hide('cr-empty');
    show('cr-active');
    renderCourseStrip();
    renderRecipe();
    fillTimerButtons();
  }
  startTimerPolling();
  return true;
}

function renderFromOfflineCache(cached) {
  crAll = (cached && Array.isArray(cached.recipes)) ? cached.recipes : [];
  crStep = cached && typeof cached.step === 'number' ? cached.step : null;
  crSuggestions = [];
  hide('cr-loading');
  if (!crAll.length) {
    crRecipe = null;
    hide('cr-active');
    show('cr-empty');
    return;
  }
  const wantFocus = cached && cached.focus != null ? cached.focus : crFocus;
  const found = crAll.find(item => item.slot === wantFocus);
  crRecipe = found || crAll[0];
  crFocus = crRecipe.slot;
  hide('cr-empty');
  show('cr-active');
  renderCourseStrip();
  renderRecipe();
  if (typeof renderDrawerRecipeTimers === 'function') renderDrawerRecipeTimers();
}

async function loadCurrentRecipe() {
  // Paint any cached active recipe immediately so opening On the Line away
  // from home never hangs on a spinner, then refresh live.
  const cachedInitial = loadCachedCurrentRecipe();
  if (cachedInitial && cachedInitial.recipes.length && !crRecipe) {
    renderFromOfflineCache(cachedInitial);
  }
  try {
    if (crTablet) {
      const handled = await loadTabletRecipe();
      if (handled) return;
    }
    const r = await crFetchTimeout('current-recipe/all');
    if (crIsNetworkFailure(null, r)) {
      throw Object.assign(new Error('Server unreachable'), { name: 'TypeError' });
    }
    if (!r.ok) throw new Error(r.statusText || 'Failed to load recipes');
    const data = await r.json();
    crAll = Array.isArray(data.recipes) ? data.recipes : [];
    crStep = null;
    setCrOffline(false);
    saveCachedCurrentRecipe(crAll, crFocus, null);
    hide('cr-loading');
    if (!crAll.length) {
      crRecipe = null;
      crSuggestions = [];
      hide('cr-active');
      show('cr-empty');
      if (typeof loadEmptyStateSuggestions === 'function') loadEmptyStateSuggestions();
      if (typeof renderDrawerRecipeTimers === 'function') renderDrawerRecipeTimers();
      startTimerPolling();
      return;
    }
    const found = crAll.find(item => item.slot === crFocus);
    crRecipe = found || crAll[0];
    crFocus = crRecipe.slot;
    hide('cr-empty');
    show('cr-active');
    renderCourseStrip();
    await loadTimerSuggestions();
    renderRecipe();
    if (typeof renderDrawerRecipeTimers === 'function') renderDrawerRecipeTimers();
    startTimerPolling();
  } catch (e) {
    const cached = loadCachedCurrentRecipe();
    if (crIsNetworkFailure(e, null)) {
      setCrOffline(true, cached);
      renderFromOfflineCache(cached);
      return;
    }
    hide('cr-loading');
    show('cr-empty');
    if (window.PR && PR.notice) {
      PR.notice('Could not load On the Line: ' + (e.message || e));
    }
  }
}

async function loadTimerSuggestions() {
  if (!crRecipe) {
    crSuggestions = [];
    return;
  }
  try {
    const r = await fetch(`current-recipe/timer-suggestions?slot=${encodeURIComponent(crFocus)}`);
    if (!r.ok) {
      crSuggestions = [];
      return;
    }
    const data = await r.json();
    crSuggestions = Array.isArray(data.suggestions) ? data.suggestions : [];
  } catch (_) {
    crSuggestions = [];
  }
}

// ── Course tabs ──────────────────────────────────────────────────────────────

function renderCourseStrip() {
  const bar = document.getElementById('cr-courses');
  if (!bar) return;
  if (crAll.length <= 1) {
    bar.classList.add('d-none');
    bar.innerHTML = '';
    return;
  }
  bar.classList.remove('d-none');
  const html = crAll.map(rec => {
    const active = rec.slot === crFocus;
    const checks = loadRecipeChecks(rec);
    const total = (rec.steps || []).length;
    const done = checks.steps.filter(idx => idx >= 0 && idx < total).length;
    const prog = total ? `<span class="cr-course-progress">${done}/${total}</span>` : '';
    return `<button type="button" class="cr-course-tab${active ? ' is-active' : ''}" role="tab"
      aria-selected="${active ? 'true' : 'false'}"
      data-on-click="selectCourse(${Number(rec.slot)})">
      <span>${PR.esc(rec.title || 'Untitled')}</span>${prog}
    </button>`;
  }).join('');
  bar.innerHTML = html;
}

async function selectCourse(slot) {
  const next = crAll.find(r => r.slot === slot);
  if (!next) return;
  crFocus = next.slot;
  crRecipe = next;
  await loadTimerSuggestions();
  renderCourseStrip();
  renderRecipe();
  renderDrawerRecipeTimers();
}

// ── Render Active Recipe (Ingredients + Independent Steps) ───────────────────

function renderRecipe() {
  const r = crRecipe;
  if (!r) return;

  const titleEl = document.getElementById('cr-title');
  if (titleEl) titleEl.textContent = r.title || 'Untitled recipe';

  const scaledServings = r.scaled_servings || r.servings || 1;
  const servInput = document.getElementById('cr-servings');
  if (servInput) servInput.value = String(Math.round(scaledServings * 10) / 10);

  const metaServ = document.getElementById('cr-meta-servings');
  if (metaServ) {
    const n = Math.round(scaledServings * 10) / 10;
    metaServ.textContent = `${n} serving${n === 1 ? '' : 's'}`;
  }

  // Highlight quick scale pills (0.5x, 1x, 2x)
  const scale = Number(r.servings_scale || 1);
  document.querySelectorAll('.cr-scale-pill').forEach(btn => {
    const target = Number(btn.getAttribute('data-scale'));
    btn.classList.toggle('is-active', Math.abs(scale - target) < 0.02);
  });

  // Keep header calm: cook count is tracked in the background and shown in recipe detail.
  const cookedBadge = document.getElementById('cr-cooked-badge');
  if (cookedBadge) cookedBadge.classList.add('d-none');

  // Open in Mealie anchor (kept gated on r.source === 'mealie' + MEALIE_URL)
  const mealieLink = document.getElementById('cr-open-mealie');
  if (mealieLink) {
    if (MEALIE_URL && r.source === 'mealie' && r.id) {
      mealieLink.href = `${MEALIE_URL.replace(/\/$/, '')}/g/home/r/${encodeURIComponent(r.id)}`;
      mealieLink.classList.remove('d-none');
    } else {
      mealieLink.classList.add('d-none');
      mealieLink.removeAttribute('href');
    }
  }

  // Notes card
  const notesText = (r.notes || '').trim();
  const notesCard = document.getElementById('cr-notes-card');
  const notesEl = document.getElementById('cr-notes');
  if (notesCard && notesEl) {
    if (notesText) {
      notesEl.textContent = notesText;
      notesCard.classList.remove('d-none');
    } else {
      notesCard.classList.add('d-none');
    }
  }

  renderIngredients();
  renderSteps();
}

function renderIngredients() {
  const r = crRecipe;
  const ul = document.getElementById('cr-ingredients');
  if (!r || !ul) return;

  const ings = Array.isArray(r.ingredients) ? r.ingredients : [];
  const checks = loadRecipeChecks(r);
  const checkedSet = new Set(checks.ings);

  const countEl = document.getElementById('cr-ing-count');
  const resetBtn = document.getElementById('cr-ing-reset');
  const checkedCount = ings.reduce((acc, _, idx) => acc + (checkedSet.has(idx) ? 1 : 0), 0);
  if (countEl) {
    countEl.textContent = checkedCount > 0 ? `${checkedCount}/${ings.length}` : String(ings.length);
  }
  if (resetBtn) resetBtn.classList.toggle('d-none', checkedCount === 0);

  if (!ings.length) {
    ul.innerHTML = '<li class="px-3 py-3 text-secondary small">No ingredients listed.</li>';
    return;
  }

  let prevSection = null;
  const rows = [];
  ings.forEach((i, idx) => {
    const sec = (i.section || '').trim();
    if (sec && sec !== prevSection) {
      rows.push(`<li class="cr-ing-section">${PR.esc(sec)}</li>`);
      prevSection = sec;
    } else if (!sec && prevSection) {
      prevSection = null;
    }

    const qty = i.scaled_quantity != null ? fmtQty(i.scaled_quantity) : '';
    const unit = (i.unit || '').trim();
    const amountStr = [qty, unit].filter(Boolean).join(' ');
    const isChecked = checkedSet.has(idx);
    const optBadge = i.optional
      ? ' <span class="badge text-bg-secondary bg-opacity-25 text-secondary fw-normal ms-1">optional</span>'
      : '';

    rows.push(`<li>
      <button type="button" class="cr-ing-row${isChecked ? ' is-checked' : ''}"
              aria-pressed="${isChecked ? 'true' : 'false'}"
              data-on-click="toggleIngredient(${idx})">
        <span class="cr-check-circle" aria-hidden="true"><i class="bi bi-check-lg"></i></span>
        <span class="cr-ing-text">
          ${amountStr ? `<span class="cr-ing-qty">${PR.esc(amountStr)}</span>` : ''}${PR.esc(i.name || '')}${optBadge}
        </span>
      </button>
    </li>`);
  });

  ul.innerHTML = rows.join('');
}

function toggleIngredient(idx) {
  if (!crRecipe) return;
  const state = loadRecipeChecks(crRecipe);
  const set = new Set(state.ings);
  if (set.has(idx)) set.delete(idx);
  else set.add(idx);
  state.ings = Array.from(set).sort((a, b) => a - b);
  saveRecipeChecks(crRecipe, state);
  renderIngredients();
}

function resetIngredientChecks() {
  if (!crRecipe) return;
  const state = loadRecipeChecks(crRecipe);
  state.ings = [];
  saveRecipeChecks(crRecipe, state);
  renderIngredients();
}

function renderSteps() {
  const r = crRecipe;
  const list = document.getElementById('cr-steps');
  if (!r || !list) return;

  const steps = Array.isArray(r.steps) ? r.steps : [];
  const checks = loadRecipeChecks(r);
  const doneSet = new Set(checks.steps.filter(i => i >= 0 && i < steps.length));

  const progEl = document.getElementById('cr-steps-progress');
  const metaProg = document.getElementById('cr-meta-progress');
  const resetBtn = document.getElementById('cr-steps-reset');

  const doneCount = doneSet.size;
  if (progEl) progEl.textContent = steps.length ? `${doneCount} / ${steps.length} done` : '0 steps';
  if (metaProg) {
    if (steps.length) {
      metaProg.textContent = `${doneCount} of ${steps.length} steps done`;
      metaProg.classList.remove('d-none');
    } else {
      metaProg.classList.add('d-none');
    }
  }
  if (resetBtn) resetBtn.classList.toggle('d-none', doneCount === 0);

  if (!steps.length) {
    list.innerHTML = '<div class="text-secondary small">No directions listed for this recipe.</div>';
    return;
  }

  // Group timer suggestions by step_index so each step shows its own inline pills
  const timersByStep = new Map();
  for (const s of crSuggestions) {
    const si = Number(s.step_index);
    if (!timersByStep.has(si)) timersByStep.set(si, []);
    timersByStep.get(si).push(s);
  }

  // First unchecked step gets a subtle visual cue (without forcing order!)
  let firstUnchecked = -1;
  for (let i = 0; i < steps.length; i++) {
    if (!doneSet.has(i)) {
      firstUnchecked = i;
      break;
    }
  }

  const stepSections = Array.isArray(r.step_sections) ? r.step_sections : [];
  let prevStepSection = null;

  list.innerHTML = steps.map((text, idx) => {
    const isDone = doneSet.has(idx);
    const isNext = !isDone && idx === firstUnchecked;
    const sec = String(stepSections[idx] || '').trim();
    let headingHtml = '';
    if (sec && sec !== prevStepSection) {
      headingHtml = `<div class="cr-step-section">${PR.esc(sec)}</div>`;
      prevStepSection = sec;
    } else if (!sec && prevStepSection) {
      prevStepSection = null;
    }

    const stepTimers = timersByStep.get(idx) || [];
    const timerPills = stepTimers.length
      ? `<div class="cr-step-timers">${stepTimers.map(t => {
          const dur = fmtLength(t.seconds);
          const lbl = (t.label || '').trim();
          const btnText = lbl && lbl.toLowerCase() !== 'timer' ? `${dur} · ${lbl}` : dur;
          return `<button type="button" class="cr-inline-timer-btn"
            data-on-click="startSuggestedTimer(${idx}, ${PR.escAttrJs(lbl)}, ${Number(t.seconds)}, this, event)">
            <i class="bi bi-play-fill"></i><span>${PR.esc(btnText)}</span>
          </button>`;
        }).join('')}</div>`
      : '';

    const numContent = isDone ? '<i class="bi bi-check-lg"></i>' : String(idx + 1);
    return `${headingHtml}<div class="cr-step-card${isDone ? ' is-done' : ''}${isNext ? ' is-next' : ''}"
                 role="checkbox" tabindex="0"
                 aria-checked="${isDone ? 'true' : 'false'}"
                 data-step-idx="${idx}"
                 data-on-click="toggleStep(${idx}, event)">
      <div class="cr-step-num" aria-hidden="true">${numContent}</div>
      <div class="cr-step-content">
        <div class="cr-step-body-text">${PR.esc(text)}</div>
        ${timerPills}
      </div>
    </div>`;
  }).join('');

  renderCourseStrip();
}

function toggleStep(idx, ev) {
  if (ev && ev.target && ev.target.closest && ev.target.closest('.cr-inline-timer-btn')) {
    return;
  }
  if (!crRecipe) return;
  const state = loadRecipeChecks(crRecipe);
  const set = new Set(state.steps);
  if (set.has(idx)) set.delete(idx);
  else set.add(idx);
  state.steps = Array.from(set).sort((a, b) => a - b);
  saveRecipeChecks(crRecipe, state);
  renderSteps();
}

function resetStepChecks() {
  if (!crRecipe) return;
  const state = loadRecipeChecks(crRecipe);
  state.steps = [];
  saveRecipeChecks(crRecipe, state);
  renderSteps();
}

// ── Scaling ──────────────────────────────────────────────────────────────────

async function applyScaleFactor(factor) {
  if (!crRecipe || !(factor > 0)) return;
  try {
    const url = crTablet ? 'api/screens/recipe/scale' : `current-recipe/${crFocus}/scale`;
    const r = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ factor }),
    });
    if (!r.ok) throw new Error(await prErrText(r));
    const data = await r.json();
    if (data && data.recipe) {
      data.recipe.slot = crFocus;
      crRecipe = data.recipe;
      crAll = crAll.map(item => (item.slot === crFocus ? crRecipe : item));
      renderRecipe();
    }
  } catch (e) {
    PR.notice('Could not scale recipe: ' + (e.message || e));
  }
}

function setScaleFactor(factor) {
  applyScaleFactor(Number(factor));
}

function setServings(raw) {
  if (!crRecipe) return;
  const target = parseFloat(raw);
  const base = Number(crRecipe.servings || 1);
  if (!(target > 0) || !(base > 0)) return;
  applyScaleFactor(target / base);
}

function stepServings(delta) {
  if (!crRecipe) return;
  const cur = Math.round(Number(crRecipe.scaled_servings || crRecipe.servings || 1));
  const next = Math.max(1, Math.min(99, cur + delta));
  setServings(next);
}

// ── Timers (Shared /timers backend + Slim Strip + Slide-over Drawer) ─────────

function openTimersDrawer() {
  const el = document.getElementById('crTimersDrawer');
  if (!el || !window.bootstrap) return;
  bootstrap.Offcanvas.getOrCreateInstance(el).show();
  refreshTimers();
}

function startTimerPolling() {
  refreshTimers();
  if (!crTimersPollId) {
    crTimersPollId = setInterval(() => {
      if (!document.hidden) refreshTimers();
    }, 5000);
  }
  if (!crTimersTickId) {
    crTimersTickId = setInterval(renderTimersUi, 1000);
  }
}

async function refreshTimers() {
  if (crOffline) return;
  try {
    const r = await crFetchTimeout('timers', {}, 2500);
    if (!r.ok) return;
    const data = await r.json();
    crTimers = Array.isArray(data.timers) ? data.timers : [];
    renderTimersUi();
  } catch (_) {}
}

function renderTimersUi() {
  const activeTimers = crTimers;
  const count = activeTimers.length;
  let anyDone = false;

  for (const t of activeTimers) {
    const rem = timerRemaining(t);
    const done = !!t.expired || t.state === 'ringing' || t.state === 'expired' || rem <= 0;
    if (done) {
      anyDone = true;
      if (!crChimedIds.has(t.id)) {
        crChimedIds.add(t.id);
        chimeFinished();
      }
    }
  }

  // Header badges
  document.querySelectorAll('.cr-timers-badge').forEach(badge => {
    badge.textContent = String(count);
    badge.classList.toggle('d-none', count === 0);
    badge.classList.toggle('text-bg-danger', anyDone);
    badge.classList.toggle('text-bg-primary', !anyDone);
  });

  // Slim top strips (both active view & empty view)
  const stripHtml = count
    ? activeTimers.map(t => {
        const rem = timerRemaining(t);
        const done = !!t.expired || t.state === 'ringing' || t.state === 'expired' || rem <= 0;
        const label = (t.label || 'Timer').trim();
        const actions = done
          ? `<button type="button" class="cr-timer-pill-btn is-dismiss"
               data-on-click="dismissTimer(${Number(t.id)})">Dismiss</button>`
          : `<button type="button" class="cr-timer-pill-btn"
               data-on-click="extendTimer(${Number(t.id)}, 60)" title="Add 1 minute">+1m</button>
             <button type="button" class="cr-timer-pill-btn"
               data-on-click="cancelTimer(${Number(t.id)})" aria-label="Cancel ${PR.esc(label)}">✕</button>`;
        return `<div class="cr-timer-pill${done ? ' is-done' : ''}">
          <i class="bi bi-stopwatch${done ? ' text-danger' : ' text-primary'}"></i>
          <span class="cr-timer-pill-label">${PR.esc(label)}</span>
          <span class="cr-timer-pill-clock">${done ? 'Done!' : fmtClock(rem)}</span>
          ${actions}
        </div>`;
      }).join('') +
      `<button type="button" class="btn btn-sm btn-outline-secondary rounded-pill ms-auto"
               data-on-click="openTimersDrawer()">
         <i class="bi bi-plus-lg me-1"></i>Timer
       </button>`
    : '';

  for (const stripId of ['cr-timers-strip', 'cr-empty-timers-strip']) {
    const strip = document.getElementById(stripId);
    if (!strip) continue;
    if (count === 0) {
      strip.classList.add('d-none');
      strip.innerHTML = '';
    } else {
      strip.classList.remove('d-none');
      strip.innerHTML = stripHtml;
    }
  }

  // Slide-over drawer running timers
  const drawerList = document.getElementById('cr-drawer-timers');
  const drawerEmpty = document.getElementById('cr-drawer-timers-empty');
  const clearAllBtn = document.getElementById('cr-drawer-clear-all');
  if (drawerEmpty) drawerEmpty.classList.toggle('d-none', count > 0);
  if (clearAllBtn) clearAllBtn.classList.toggle('d-none', count < 2);
  if (drawerList) {
    drawerList.innerHTML = activeTimers.map(t => {
      const rem = timerRemaining(t);
      const done = !!t.expired || t.state === 'ringing' || t.state === 'expired' || rem <= 0;
      const label = (t.label || 'Timer').trim();
      return `<div class="cr-drawer-timer-card${done ? ' is-done' : ''}">
        <div class="d-flex align-items-center justify-content-between gap-2 mb-2">
          <div class="fw-semibold text-truncate">${PR.esc(label)}</div>
          <div class="cr-drawer-timer-clock">${done ? 'Done!' : fmtClock(rem)}</div>
        </div>
        <div class="d-flex gap-2">
          ${done
            ? `<button type="button" class="btn btn-danger btn-sm flex-grow-1"
                 data-on-click="dismissTimer(${Number(t.id)})">
                 <i class="bi bi-check2 me-1"></i>Dismiss
               </button>`
            : `<button type="button" class="btn btn-outline-secondary btn-sm flex-grow-1"
                 data-on-click="extendTimer(${Number(t.id)}, 60)">+1 min</button>
               <button type="button" class="btn btn-outline-danger btn-sm"
                 data-on-click="cancelTimer(${Number(t.id)})">Stop</button>`}
        </div>
      </div>`;
    }).join('');
  }
}

function fillTimerButtons() {
  renderDrawerRecipeTimers();
}

function renderDrawerRecipeTimers() {
  const wrap = document.getElementById('cr-drawer-recipe-timers');
  const list = document.getElementById('cr-drawer-recipe-timers-list');
  if (!wrap || !list) return;
  if (!crSuggestions.length) {
    wrap.classList.add('d-none');
    list.innerHTML = '';
    return;
  }
  wrap.classList.remove('d-none');
  list.innerHTML = crSuggestions.map(s => {
    const dur = fmtLength(s.seconds);
    const lbl = (s.label || '').trim();
    const text = lbl && lbl.toLowerCase() !== 'timer' ? `${dur} · ${lbl}` : dur;
    return `<button type="button" class="cr-inline-timer-btn"
      data-on-click="startSuggestedTimer(${Number(s.step_index)}, ${PR.escAttrJs(lbl)}, ${Number(s.seconds)}, this, event)">
      <i class="bi bi-play-fill"></i><span>${PR.esc(text)}</span>
    </button>`;
  }).join('');
}

async function startQuickTimer(label, minutes) {
  const seconds = Math.round(Number(minutes) * 60);
  if (!(seconds > 0)) return;
  try {
    const r = await fetch('timers', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ label: label || '', seconds }),
    });
    if (!r.ok) throw new Error(await prErrText(r));
    await refreshTimers();
  } catch (e) {
    PR.notice('Could not start timer: ' + (e.message || e));
  }
}

async function startSuggestedTimer(stepIndex, label, seconds, btn, ev) {
  if (ev && ev.stopPropagation) ev.stopPropagation();
  const orig = btn ? btn.innerHTML : '';
  if (btn) btn.disabled = true;
  try {
    const r = await fetch('current-recipe/timers/start', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        step_index: stepIndex,
        label: label || null,
        seconds: seconds || null,
        slot: crFocus,
      }),
    });
    if (!r.ok) throw new Error(await prErrText(r));
    if (btn) {
      btn.classList.add('is-started');
      btn.innerHTML = '<i class="bi bi-check2"></i><span>Started</span>';
      setTimeout(() => {
        btn.classList.remove('is-started');
        btn.innerHTML = orig;
        btn.disabled = false;
      }, 1400);
    }
    await refreshTimers();
  } catch (e) {
    if (btn) {
      btn.innerHTML = orig;
      btn.disabled = false;
    }
    PR.notice('Could not start timer: ' + (e.message || e));
  }
}

async function extendTimer(id, seconds) {
  try {
    const r = await fetch(`timers/${id}/extend`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ seconds: seconds || 60 }),
    });
    if (!r.ok) throw new Error(await prErrText(r));
    await refreshTimers();
  } catch (e) {
    PR.notice('Could not extend timer: ' + (e.message || e));
  }
}

async function cancelTimer(id) {
  try {
    const r = await fetch(`timers/${id}`, { method: 'DELETE' });
    if (!r.ok && r.status !== 404) throw new Error(await prErrText(r));
    crChimedIds.delete(id);
    await refreshTimers();
  } catch (e) {
    PR.notice('Could not stop timer: ' + (e.message || e));
  }
}

async function dismissTimer(id) {
  try {
    const r = await fetch(`timers/${id}/dismiss`, { method: 'POST' });
    if (!r.ok && r.status !== 404) throw new Error(await prErrText(r));
    crChimedIds.delete(id);
    await refreshTimers();
  } catch (e) {
    PR.notice('Could not dismiss timer: ' + (e.message || e));
  }
}

async function clearAllTimers() {
  if (!crTimers.length) return;
  const ok = await PR.confirmBox(
    `This will cancel all ${crTimers.length} running timers.`,
    { title: 'Clear all timers?', ok: 'Clear all', danger: true }
  );
  if (!ok) return;
  try {
    const r = await fetch('timers', { method: 'DELETE' });
    if (!r.ok) throw new Error(await prErrText(r));
    crChimedIds.clear();
    await refreshTimers();
  } catch (e) {
    PR.notice('Could not clear timers: ' + (e.message || e));
  }
}

// ── Close recipe without changing pantry ─────────────────────────────────────

async function clearCurrentRecipe(btn) {
  if (!crRecipe) return;
  const title = crRecipe.title || 'this recipe';
  const ok = await PR.confirmBox(
    'This removes the recipe from On the Line without changing your pantry. Its timers keep running.',
    { title: `Close "${title}"?`, ok: 'Close recipe' }
  );
  if (!ok) return;
  if (btn) btn.disabled = true;
  try {
    const url = crTablet ? 'api/screens/recipe/clear' : `current-recipe/${crFocus}`;
    const opts = crTablet
      ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }
      : { method: 'DELETE' };
    const r = await fetch(url, opts);
    if (!r.ok) throw new Error(await prErrText(r));
    clearRecipeChecks(crRecipe);
    await loadCurrentRecipe();
  } catch (e) {
    PR.notice('Could not close recipe: ' + (e.message || e));
  } finally {
    if (btn) btn.disabled = false;
  }
}

// ── Zero-Fear Finish Cooking Modal ───────────────────────────────────────────

function openFinishModal() {
  if (!crRecipe) return;
  if (crOffline) {
    PR.notice('Finish Cooking updates your pantry on the server — reconnect to your home network first.');
    return;
  }
  const titleEl = document.getElementById('crFinishModalLabel');
  if (titleEl) titleEl.textContent = `Finish "${crRecipe.title || 'recipe'}"`;

  crShow('cr-finish-loading');
  crHide('cr-finish-body');
  crFinishPreviewItems = [];
  updateFinishButtons();

  const modalEl = document.getElementById('crFinishModal');
  if (modalEl && window.bootstrap) {
    bootstrap.Modal.getOrCreateInstance(modalEl).show();
  }
  loadFinishPreview();
}

async function loadFinishPreview() {
  try {
    const r = await fetch(`current-recipe/${crFocus}/finish-preview`);
    if (!r.ok) throw new Error(await prErrText(r));
    const data = await r.json();
    crFinishPreviewItems = Array.isArray(data.items) ? data.items : [];
  } catch (_) {
    crFinishPreviewItems = [];
  }
  renderFinishPreview();
}

function renderFinishPreview() {
  crHide('cr-finish-loading');
  crShow('cr-finish-body');

  const marked = crFinishPreviewItems.filter(i => i.consumes);
  const other = crFinishPreviewItems.filter(i => !i.consumes);

  const markedSec = document.getElementById('cr-finish-marked-section');
  const markedList = document.getElementById('cr-finish-marked-list');
  const otherSec = document.getElementById('cr-finish-other-section');
  const otherCount = document.getElementById('cr-finish-other-count');
  const otherList = document.getElementById('cr-finish-other-list');
  const noneBox = document.getElementById('cr-finish-none');

  const rowHtml = (item, checked) => {
    const stockTxt = Number.isInteger(item.amount_in_stock)
      ? String(item.amount_in_stock)
      : String(Math.round(item.amount_in_stock * 10) / 10);
    return `<label class="cr-finish-item">
      <input type="checkbox" class="form-check-input cr-finish-chk"
             value="${Number(item.product_id)}"${checked ? ' checked' : ''}
             data-on-change="updateFinishButtons()">
      <div class="cr-finish-item-info">
        <div class="fw-semibold">${PR.esc(item.product_name)}</div>
        <div class="small text-secondary">In pantry: ${PR.esc(stockTxt)} · matches “${PR.esc(item.ingredient_name)}”</div>
      </div>
    </label>`;
  };

  if (markedSec && markedList) {
    if (marked.length) {
      markedList.innerHTML = marked.map(i => rowHtml(i, true)).join('');
      markedSec.classList.remove('d-none');
    } else {
      markedList.innerHTML = '';
      markedSec.classList.add('d-none');
    }
  }

  if (otherSec && otherList && otherCount) {
    if (other.length) {
      otherCount.textContent = String(other.length);
      otherList.innerHTML = other.map(i => rowHtml(i, false)).join('');
      otherSec.classList.remove('d-none');
    } else {
      otherList.innerHTML = '';
      otherSec.classList.add('d-none');
    }
  }

  if (noneBox) {
    noneBox.classList.toggle('d-none', marked.length > 0 || other.length > 0);
  }
  updateFinishButtons();
}

function getSelectedFinishProductIds() {
  return Array.from(document.querySelectorAll('.cr-finish-chk:checked'))
    .map(cb => Number(cb.value))
    .filter(n => Number.isFinite(n) && n > 0);
}

function updateFinishButtons() {
  const checked = getSelectedFinishProductIds();
  const confirmBtn = document.getElementById('cr-finish-confirm-btn');
  const skipBtn = document.getElementById('cr-finish-skip-btn');
  if (confirmBtn) {
    if (checked.length > 0) {
      confirmBtn.innerHTML = `<i class="bi bi-check2-circle me-1"></i>Finish &amp; deduct ${checked.length} item${checked.length === 1 ? '' : 's'}`;
    } else {
      confirmBtn.innerHTML = '<i class="bi bi-check2-circle me-1"></i>Finish (no pantry changes)';
    }
  }
  if (skipBtn) {
    skipBtn.classList.toggle('d-none', checked.length === 0);
  }
}

async function submitFinish(skipInventory, btn) {
  if (!crRecipe) return;
  const confirmBtn = document.getElementById('cr-finish-confirm-btn');
  const skipBtn = document.getElementById('cr-finish-skip-btn');
  if (confirmBtn) confirmBtn.disabled = true;
  if (skipBtn) skipBtn.disabled = true;

  const productIds = skipInventory ? [] : getSelectedFinishProductIds();
  const title = crRecipe.title || 'Recipe';

  try {
    const url = crTablet ? 'api/screens/recipe/cooked' : `current-recipe/${crFocus}/cooked`;
    const r = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        skip_inventory: skipInventory || productIds.length === 0,
        product_ids: productIds,
        skip_leftover_prompt: true,
      }),
    });
    if (!r.ok) throw new Error(await prErrText(r));
    const data = await r.json();

    clearRecipeChecks(crRecipe);
    const modalEl = document.getElementById('crFinishModal');
    if (modalEl && window.bootstrap) {
      bootstrap.Modal.getOrCreateInstance(modalEl).hide();
    }

    const consumed = Array.isArray(data.consumed) ? data.consumed : [];
    const summary = consumed.length
      ? `Deducted: ${consumed.join(', ')}.`
      : 'No pantry items were changed.';
    if (window.PR && PR.notice) {
      PR.notice(`Finished ${title}. ${summary}`);
    }
    await loadCurrentRecipe();
  } catch (e) {
    PR.notice('Could not finish recipe: ' + (e.message || e));
  } finally {
    if (confirmBtn) confirmBtn.disabled = false;
    if (skipBtn) skipBtn.disabled = false;
  }
}

// ── Smart Empty State & Add Another Recipe Modal ─────────────────────────────

function mealTypeLabel(t) {
  const map = { breakfast: 'Breakfast', lunch: 'Lunch', dinner: 'Dinner', side: 'Side' };
  return map[String(t || '').toLowerCase()] || 'Planned';
}

function renderPickRow(item, asCourse) {
  const slug = item.slug || item.recipe_slug || '';
  const name = item.name || item.title || 'Untitled';
  const subParts = [];
  if (item.entry_type) subParts.push(mealTypeLabel(item.entry_type));
  if (item.total_time) subParts.push(String(item.total_time));
  if (item.servings) subParts.push(`${item.servings} servings`);
  const sub = subParts.join(' · ');
  const btnLabel = asCourse ? 'Cook alongside' : 'Cook';
  const btnCls = asCourse ? 'btn-outline-primary' : 'btn-primary';
  return `<div class="cr-pick-row">
    <div class="cr-pick-info">
      <div class="cr-pick-title">${PR.esc(name)}</div>
      ${sub ? `<div class="cr-pick-sub">${PR.esc(sub)}</div>` : ''}
    </div>
    <button type="button" class="btn btn-sm ${btnCls}"
            data-on-click="startCookingSlug(${PR.escAttrJs(slug)}, ${asCourse ? 'true' : 'false'}, this)">
      <i class="bi bi-${asCourse ? 'plus-lg' : 'fire'} me-1"></i>${btnLabel}
    </button>
  </div>`;
}

async function fetchTodaysPlannedMeals() {
  try {
    const r = await fetch('mealie/mealplan?days=1');
    if (!r.ok) return [];
    const data = await r.json();
    const entries = Array.isArray(data.entries) ? data.entries : [];
    const seen = new Set();
    const out = [];
    for (const e of entries) {
      const slug = (e.recipe_slug || '').trim();
      if (!slug || seen.has(slug)) continue;
      seen.add(slug);
      out.push({
        slug,
        name: e.title || slug,
        entry_type: e.entry_type || '',
      });
    }
    return out;
  } catch (_) {
    return [];
  }
}

async function searchLibraryRecipes(query) {
  try {
    const r = await fetch(`mealie/recipes?search=${encodeURIComponent(query || '')}&per_page=15`);
    if (!r.ok) return [];
    const data = await r.json();
    if (Array.isArray(data)) return data;
    return Array.isArray(data && data.recipes) ? data.recipes : [];
  } catch (_) {
    return [];
  }
}

async function loadEmptyStateSuggestions() {
  const [today, recipes] = await Promise.all([
    fetchTodaysPlannedMeals(),
    searchLibraryRecipes(document.getElementById('cr-empty-search')?.value || ''),
  ]);

  const todayCard = document.getElementById('cr-today-card');
  const todayList = document.getElementById('cr-today-list');
  if (todayCard && todayList) {
    if (today.length) {
      todayList.innerHTML = today.map(item => renderPickRow(item, false)).join('');
      todayCard.classList.remove('d-none');
    } else {
      todayCard.classList.add('d-none');
    }
  }
  renderRecipePickerResults('cr-empty-results', recipes, false);
}

function renderRecipePickerResults(containerId, recipes, asCourse) {
  const el = document.getElementById(containerId);
  if (!el) return;
  const openSlugs = new Set(crAll.map(r => r.id).filter(Boolean));
  const filtered = asCourse ? recipes.filter(r => !openSlugs.has(r.slug)) : recipes;
  if (!filtered.length) {
    el.innerHTML = '<div class="text-secondary small">No matching recipes found.</div>';
    return;
  }
  el.innerHTML = filtered.map(r => renderPickRow(r, asCourse)).join('');
}

async function openAddRecipeModal() {
  const modalEl = document.getElementById('crAddRecipeModal');
  if (modalEl && window.bootstrap) {
    bootstrap.Modal.getOrCreateInstance(modalEl).show();
  }
  const searchEl = document.getElementById('cr-add-search');
  if (searchEl) searchEl.value = '';
  const resultsEl = document.getElementById('cr-add-results');
  if (resultsEl) resultsEl.textContent = 'Loading recipes…';

  const openSlugs = new Set(crAll.map(r => r.id).filter(Boolean));
  const [today, recipes] = await Promise.all([
    fetchTodaysPlannedMeals(),
    searchLibraryRecipes(''),
  ]);
  const todayWrap = document.getElementById('cr-add-today-wrap');
  const todayList = document.getElementById('cr-add-today-list');
  const availToday = today.filter(item => !openSlugs.has(item.slug));
  if (todayWrap && todayList) {
    if (availToday.length) {
      todayList.innerHTML = availToday.map(item => renderPickRow(item, true)).join('');
      todayWrap.classList.remove('d-none');
    } else {
      todayWrap.classList.add('d-none');
    }
  }
  renderRecipePickerResults('cr-add-results', recipes, true);
}

async function startCookingSlug(slug, asCourse, btn) {
  if (!slug) return;
  const orig = btn ? btn.innerHTML : '';
  if (btn) {
    btn.disabled = true;
    btn.innerHTML = '<span class="spinner-border spinner-border-sm"></span>';
  }
  try {
    const r = await fetch('current-recipe/from-mealie', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ slug, as_course: !!asCourse }),
    });
    if (!r.ok) throw new Error(await prErrText(r));
    const data = await r.json();
    if (data && data.recipe && typeof data.recipe.slot === 'number') {
      crFocus = data.recipe.slot;
    }
    const addModal = document.getElementById('crAddRecipeModal');
    if (addModal && window.bootstrap) {
      const inst = bootstrap.Modal.getInstance(addModal);
      if (inst) inst.hide();
    }
    await loadCurrentRecipe();
  } catch (e) {
    if (btn) {
      btn.disabled = false;
      btn.innerHTML = orig;
    }
    PR.notice('Could not open recipe: ' + (e.message || e));
  }
}

// ── Event wiring ─────────────────────────────────────────────────────────────

document.addEventListener('DOMContentLoaded', () => {
  // Keyboard toggle on step cards (Space / Enter)
  const stepsList = document.getElementById('cr-steps');
  if (stepsList) {
    stepsList.addEventListener('keydown', ev => {
      if (ev.key !== 'Enter' && ev.key !== ' ') return;
      const card = ev.target && ev.target.closest ? ev.target.closest('.cr-step-card') : null;
      if (!card || ev.target.closest('.cr-inline-timer-btn')) return;
      ev.preventDefault();
      toggleStep(Number(card.dataset.stepIdx), ev);
    });
  }

  // Custom timer form inside slide-over drawer
  const customForm = document.getElementById('cr-custom-timer-form');
  if (customForm) {
    customForm.addEventListener('submit', async ev => {
      ev.preventDefault();
      const labelEl = document.getElementById('cr-custom-timer-label');
      const minEl = document.getElementById('cr-custom-timer-min');
      const mins = parseFloat(minEl ? minEl.value : '');
      if (!(mins > 0)) return;
      await startQuickTimer(labelEl ? labelEl.value.trim() : '', mins);
      if (labelEl) labelEl.value = '';
      if (minEl) minEl.value = '';
    });
  }

  // Finish modal: focus safe Close (X) button on open
  const finishModal = document.getElementById('crFinishModal');
  if (finishModal) {
    finishModal.addEventListener('shown.bs.modal', () => {
      const closeBtn = finishModal.querySelector('.btn-close');
      if (closeBtn) closeBtn.focus();
    });
  }

  // Empty state live recipe search
  const emptySearch = document.getElementById('cr-empty-search');
  if (emptySearch) {
    emptySearch.addEventListener('input', () => {
      clearTimeout(crEmptySearchTimer);
      crEmptySearchTimer = setTimeout(async () => {
        const recipes = await searchLibraryRecipes(emptySearch.value.trim());
        renderRecipePickerResults('cr-empty-results', recipes, false);
      }, 180);
    });
  }

  // Add Recipe modal live search
  const addSearch = document.getElementById('cr-add-search');
  if (addSearch) {
    addSearch.addEventListener('input', () => {
      clearTimeout(crAddSearchTimer);
      crAddSearchTimer = setTimeout(async () => {
        const recipes = await searchLibraryRecipes(addSearch.value.trim());
        renderRecipePickerResults('cr-add-results', recipes, true);
      }, 180);
    });
  }

  // Refresh timers on tab return
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) {
      refreshTimers();
    }
  });

  loadCurrentRecipe();
});
