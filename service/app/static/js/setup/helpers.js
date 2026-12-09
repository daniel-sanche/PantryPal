// Shared helpers
function val(id) { return document.getElementById(id)?.value.trim() || ''; }

// Pane scripts that load on first use (FoodAssistant-0hwez). The deck editor,
// label designer, and camera tools together are about 150KB of JS most
// Settings visits never touch, so they are not in the page's script list;
// the first open of their pane injects them here instead. Each file loads
// once; `then` runs after it is in (immediately on later calls). One-time
// per-file setup lives in _LAZY_SCRIPT_INIT: cameras-ha.js registers
// DOMContentLoaded work that would never fire this late, so it is run by
// hand after the load.
const _LAZY_SCRIPT_INIT = {
  'cameras-ha.js': function () {
    if (typeof _haFillSnippetUrls === 'function') _haFillSnippetUrls();
    if (typeof _haInitDeviceEvents === 'function') _haInitDeviceEvents();
  },
};
const _lazyScripts = {};  // file -> Promise resolved once it has executed
function loadPaneScript(file, then) {
  if (!_lazyScripts[file]) {
    _lazyScripts[file] = new Promise(function (resolve, reject) {
      const s = document.createElement('script');
      s.src = 'static/js/setup/' + file + '?v=' + (window.__ASSET_VERSION || window.__APP_VERSION || '');
      s.onload = function () {
        try { if (_LAZY_SCRIPT_INIT[file]) _LAZY_SCRIPT_INIT[file](); } catch (e) { }
        resolve();
      };
      s.onerror = function () { delete _lazyScripts[file]; reject(new Error(file + ' failed to load')); };
      document.body.appendChild(s);
    });
  }
  const p = _lazyScripts[file];
  if (then) p.then(then).catch(function () { /* the pane retries on next open */ });
  return p;
}

// Where the "Open Grocy" button should point. A localhost/Docker API base is
// not reachable from the browser, so prefer the server-computed browser link
// (<hostname>.local or LAN IP); otherwise use the entered URL as-is. On a
// satellite the server-computed link always wins: it resolves to the main
// server's LAN address rather than an address local to that server.
function _grocyOpenHref() {
  const entered = val('grocy_base_url');
  const isLocal = /^https?:\/\/(localhost|127\.0\.0\.1|0\.0\.0\.0|grocy)(:|\/|$)/i.test(entered);
  if ((IS_SATELLITE || !entered || isLocal) && GROCY_BROWSER_LINK) return GROCY_BROWSER_LINK;
  return entered;
}
function _updateGrocyOpenLink() {
  const link = document.getElementById('grocy-open-link');
  if (link) {
    const href = _grocyOpenHref();
    if (href) link.href = href;
  }
}
function num(id, fallback) { const v = parseInt(val(id), 10); return isNaN(v) ? fallback : v; }

// The kitchen name becomes part of the Forager web address (a subdomain), so
// only letters, numbers, and dashes survive there. Sanitize the field as the
// user types so a friendly name like "Dan's Kitchen" turns into "dans-kitchen"
// instead of tripping up sign-in. Gentle by design: it lowercases, turns runs
// of spaces or underscores into single dashes, and drops anything else, but it
// never blocks typing and leaves a trailing dash alone mid-word.
function _slugKitchenName(raw) {
  return String(raw || '')
    .toLowerCase()
    .replace(/[\s_]+/g, '-')
    .replace(/[^a-z0-9-]/g, '')
    .replace(/-{2,}/g, '-');
}
function sanitizeKitchenName(el) {
  if (!el) return;
  const cleaned = _slugKitchenName(el.value);
  if (cleaned !== el.value) el.value = cleaned;
}

function secretVal(id) {
  const el = document.getElementById(id);
  if (!el) return '';
  if (el.dataset.clear === '1') return '__CLEAR__';
  return el.value.trim();
}

// GET a URL as JSON with a hard per-request timeout (AbortController). The
// setup wizard's watch loops (Mealie/Grocy install, log tailing) poll the host
// bridge, and a single request that never answers must not stall the loop
// forever: a timed-out fetch rejects, the caller counts the iteration, and the
// loop stays bounded. Throws on timeout, network error, or a non-JSON body.
async function _fetchJson(url, ms, opts) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), ms || 8000);
  try {
    const r = await fetch(url, Object.assign({ signal: ctrl.signal }, opts || {}));
    return await r.json();
  } finally {
    clearTimeout(t);
  }
}

// Append an empty additional-key row for a provider's fallback list.
function addExtraKey(provider) {
  const box = document.querySelector(`.extra-keys[data-provider="${provider}"]`);
  if (!box) return;
  const row = document.createElement('div');
  row.className = 'input-group mb-2 extra-key-row';
  row.innerHTML =
    '<input type="text" class="form-control font-monospace extra-key-input" ' +
    'placeholder="paste a spare API key">' +
    '<button class="btn btn-outline-danger" type="button" title="Remove key" ' +
    'data-on-click="this.closest(\'.extra-key-row\').remove()"><i class="bi bi-trash3"></i></button>';
  box.appendChild(row);
}

// Reveal a hidden secret-change block (the password Change / Set flows in the
// Security pane) and hide the button that opened it, then focus the first
// field. Keeps the change-password fields behind an explicit action rather than
// always visible (FoodAssistant-jcnh).
function revealSecretChange(targetId, btn) {
  const box = document.getElementById(targetId);
  if (!box) return;
  box.classList.remove('d-none');
  if (btn) btn.classList.add('d-none');
  const inp = box.querySelector('input');
  if (inp) inp.focus();
}

// Build {provider: [keys]} from the additional-key rows. Untouched saved rows
// keep their __KEEP__:<index> placeholder so secrets are never echoed.
function collectExtraKeys() {
  const out = {};
  document.querySelectorAll('.extra-keys').forEach(box => {
    const provider = box.dataset.provider;
    const keys = [...box.querySelectorAll('.extra-key-input')]
      .map(i => i.value.trim()).filter(Boolean);
    if (keys.length) out[provider] = keys;
    else out[provider] = [];
  });
  return out;
}

const _CAT_TYPE_LABELS = {
  refrigerated: 'Refrigerated',
  frozen: 'Frozen',
  room_temp: 'Room Temp',
  dry: 'Dry',
};

const _STARTER_STORAGE_CATS = [
  { key: 'refrigerated', label: 'Fridge', storage_type: 'refrigerated', icon: 'bi-thermometer-low', color: '#74c0fc', bg: '#0d3b5e', location: 'Refrigerator', match: ['refriger', 'fridge'] },
  { key: 'frozen', label: 'Freezer', storage_type: 'frozen', icon: 'bi-snow', color: '#a5b4fc', bg: '#1a1a4d', location: 'Freezer', match: ['freezer', 'frozen'] },
  { key: 'room_temp', label: 'Room Temp / Counter', storage_type: 'room_temp', icon: 'bi-sun', color: '#ffa94d', bg: '#3b2100', location: 'Counter / Room Temp', match: ['counter', 'room'] },
  { key: 'pantry', label: 'Pantry / Dry Storage', storage_type: 'dry', icon: 'bi-box-seam', color: '#69db7c', bg: '#1a2e10', location: 'Pantry / Dry Storage', match: ['pantry', 'dry'] },
];

function updateCatPreview(el) {
  const row = el && el.closest ? el.closest('.cat-row') : null;
  if (!row) return;
  const preview = row.querySelector('.cat-icon-preview');
  const iconEl = preview && preview.querySelector('i');
  if (!preview || !iconEl) return;
  let iconName = (row.querySelector('.cat-icon')?.value || '').trim() || 'bi-box';
  if (!iconName.startsWith('bi-')) iconName = 'bi-' + iconName;
  iconEl.className = 'bi ' + iconName.replace(/[^a-z0-9_-]/gi, '');
  const color = (row.querySelector('.cat-color')?.value || '').trim();
  if (color) preview.style.color = color;
}

function updateCatDefaultBadges() {
  const seen = new Set();
  const rows = [...document.querySelectorAll('#storage-cat-editor .cat-row')];
  for (const row of rows) {
    const st = (row.querySelector('.cat-storage-type')?.value || '').trim();
    const wrap = row.querySelector('.cat-default-badge-wrap');
    const badge = row.querySelector('.cat-default-badge');
    if (!wrap || !badge) continue;
    if (st && !seen.has(st)) {
      seen.add(st);
      badge.textContent = 'Default for ' + (_CAT_TYPE_LABELS[st] || st);
      wrap.classList.remove('d-none');
    } else {
      badge.textContent = '';
      wrap.classList.add('d-none');
    }
  }
}

function moveCatRow(btn, dir) {
  const row = btn.closest('.storage-order-row');
  if (!row || !row.parentElement) return;
  if (dir < 0 && row.previousElementSibling) {
    row.parentElement.insertBefore(row, row.previousElementSibling);
  } else if (dir > 0 && row.nextElementSibling) {
    row.parentElement.insertBefore(row.nextElementSibling, row);
  }
  updateCatDefaultBadges();
}

function removeCatRow(btn) {
  const row = btn.closest('.cat-row');
  if (row) row.remove();
  updateCatDefaultBadges();
}

function _catSlug(name) {
  return String(name || '').trim().toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
}

function _buildCatRowHtml(c) {
  const keyAttr = c.key ? ` data-key="${PR.esc(c.key)}"` : '';
  const origAttr = c.location ? ` data-orig-location="${PR.esc(c.location)}"` : '';
  const bgAttr = ` data-bg="${PR.esc(c.bg || '#2a2a33')}"`;
  const matchAttr = c.match && c.match.length ? ` data-match="${PR.esc(c.match.join(', '))}"` : '';
  const st = c.storage_type || '';
  return `<div class="storage-order-row cat-row border rounded p-2"${keyAttr}${origAttr}${bgAttr}${matchAttr}>
    <div class="d-flex align-items-start gap-2">
      <div class="btn-group-vertical btn-group-sm flex-shrink-0 mt-1" role="group" aria-label="Reorder location">
        <button type="button" class="btn btn-outline-secondary" data-on-click="moveCatRow(this, -1)" title="Move up" aria-label="Move up"><i class="bi bi-arrow-up"></i></button>
        <button type="button" class="btn btn-outline-secondary" data-on-click="moveCatRow(this, 1)" title="Move down" aria-label="Move down"><i class="bi bi-arrow-down"></i></button>
      </div>
      <div class="flex-grow-1 min-w-0">
        <div class="row g-2 align-items-end">
          <div class="col-12 col-md-4">
            <label class="form-label small mb-1">Name</label>
            <input class="form-control form-control-sm cat-label" value="${PR.esc(c.label || '')}" placeholder="e.g. Pantry, Deep Freeze, Spice Rack">
          </div>
          <div class="col-6 col-md-3">
            <label class="form-label small mb-1">Type</label>
            <select class="form-select form-select-sm cat-storage-type" aria-label="Storage type" data-on-change="updateCatDefaultBadges()">
              <option value=""${st === '' ? ' selected' : ''}>None</option>
              <option value="refrigerated"${st === 'refrigerated' ? ' selected' : ''}>Refrigerated</option>
              <option value="frozen"${st === 'frozen' ? ' selected' : ''}>Frozen</option>
              <option value="room_temp"${st === 'room_temp' ? ' selected' : ''}>Room Temp</option>
              <option value="dry"${st === 'dry' ? ' selected' : ''}>Dry / Pantry</option>
            </select>
          </div>
          <div class="col-6 col-md-3">
            <label class="form-label small mb-1">Icon <a href="https://icons.getbootstrap.com/" target="_blank" class="text-secondary" title="Browse icons"><i class="bi bi-box-arrow-up-right"></i></a></label>
            <div class="input-group input-group-sm">
              <span class="input-group-text cat-icon-preview" style="background: ${PR.esc(c.bg || '#2a2a33')}; color: ${PR.esc(c.color || '#adb5bd')};" aria-hidden="true"><i class="bi ${PR.esc(c.icon || 'bi-box')}"></i></span>
              <input class="form-control form-control-sm cat-icon" placeholder="bi-snow" value="${PR.esc(c.icon || 'bi-box')}" data-on-input="updateCatPreview(this)">
            </div>
          </div>
          <div class="col-6 col-md-1">
            <label class="form-label small mb-1">Color</label>
            <input type="color" class="form-control form-control-sm form-control-color cat-color" value="${PR.esc(c.color || '#adb5bd')}" data-on-input="updateCatPreview(this)">
          </div>
          <div class="col-6 col-md-1 d-grid">
            <button type="button" class="btn btn-outline-danger btn-sm" data-on-click="removeCatRow(this)" title="Remove" aria-label="Remove"><i class="bi bi-trash"></i></button>
          </div>
        </div>
        <div class="cat-default-badge-wrap mt-1 d-none">
          <span class="badge text-bg-secondary cat-default-badge" style="font-size:0.7rem;"></span>
        </div>
      </div>
    </div>
  </div>`;
}

function addCatRow() {
  const editor = document.getElementById('storage-cat-editor');
  if (!editor) return;
  editor.insertAdjacentHTML('beforeend', _buildCatRowHtml({}));
  updateCatDefaultBadges();
  const inputs = editor.querySelectorAll('.cat-label');
  if (inputs.length) inputs[inputs.length - 1].focus();
}

function resetStorageCategories() {
  const editor = document.getElementById('storage-cat-editor');
  if (!editor) return;
  editor.innerHTML = _STARTER_STORAGE_CATS.map(_buildCatRowHtml).join('');
  updateCatDefaultBadges();
}

async function saveStorageCategories() {
  const btn = document.getElementById('catSaveBtn');
  const result = document.getElementById('catSaveResult');
  btn.disabled = true;
  btn.innerHTML = '<span class="spinner-border spinner-border-sm me-1"></span>Saving…';
  result.textContent = '';
  const allRows = [...document.querySelectorAll('#storage-cat-editor .cat-row')];
  const categories = [];
  for (const row of allRows) {
    const label = (row.querySelector('.cat-label')?.value || '').trim();
    if (!label) continue;
    const key = row.dataset.key || _catSlug(label);
    if (key) row.dataset.key = key;
    const origLocation = (row.dataset.origLocation || '').trim();
    const rawMatch = (row.dataset.match || '').split(',').map(s => s.trim()).filter(Boolean);
    categories.push({
      key,
      label,
      location: label,
      orig_location: origLocation,
      storage_type: (row.querySelector('.cat-storage-type')?.value || '').trim(),
      icon:         (row.querySelector('.cat-icon')?.value || '').trim() || 'bi-box',
      color:        (row.querySelector('.cat-color')?.value || '').trim() || '#adb5bd',
      bg:           (row.dataset.bg || '').trim() || '#2a2a33',
      match:        rawMatch,
    });
  }
  try {
    const r = await fetch('setup/storage-categories', {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({ unified: true, categories }),
    });
    const d = await r.json();
    if (!r.ok) throw new Error(d.detail || r.statusText);
    // Sync each saved row's origLocation to its newly saved location so a second save won't re-rename.
    const saved = d.categories || [];
    allRows.forEach((row, idx) => {
      if (saved[idx]) {
        row.dataset.key = saved[idx].key;
        row.dataset.origLocation = saved[idx].location;
        row.dataset.match = (saved[idx].match || []).join(', ');
      }
    });
    updateCatDefaultBadges();
    result.className = 'small text-success';
    const renames = (d.renamed || []).map(x => `${x.from} → ${x.to}`).join(', ');
    result.textContent = renames ? `Saved (renamed in Grocy: ${renames})` : 'Saved';
    setTimeout(() => { result.textContent = ''; }, 4000);
  } catch(e) {
    result.className = 'small text-danger';
    result.textContent = e.message;
  } finally {
    btn.disabled = false;
    btn.innerHTML = '<i class="bi bi-check2 me-1"></i>Save locations';
  }
}

function moveRecipeCatRow(btn, dir) {
  const row = btn.closest('.recipe-cat-row');
  if (!row || !row.parentElement) return;
  if (dir < 0 && row.previousElementSibling) {
    row.parentElement.insertBefore(row, row.previousElementSibling);
  } else if (dir > 0 && row.nextElementSibling) {
    row.parentElement.insertBefore(row.nextElementSibling, row);
  }
  syncRecipeDefaultSelect();
}

function removeRecipeCatRow(btn) {
  const row = btn.closest('.recipe-cat-row');
  if (row) row.remove();
  syncRecipeDefaultSelect();
}

function addRecipeCatRow() {
  const editor = document.getElementById('recipe-cat-editor');
  if (!editor) return;
  const tpl = `<div class="recipe-cat-row border rounded px-2 py-2 d-flex align-items-center gap-2">
    <div class="btn-group btn-group-sm flex-shrink-0" role="group" aria-label="Reorder category">
      <button type="button" class="btn btn-outline-secondary" data-on-click="moveRecipeCatRow(this, -1)" title="Move up" aria-label="Move up"><i class="bi bi-arrow-up"></i></button>
      <button type="button" class="btn btn-outline-secondary" data-on-click="moveRecipeCatRow(this, 1)" title="Move down" aria-label="Move down"><i class="bi bi-arrow-down"></i></button>
    </div>
    <input class="form-control form-control-sm recipe-cat-name" placeholder="e.g. Desserts"
           aria-label="Category name" data-on-input="syncRecipeDefaultSelect()">
    <button type="button" class="btn btn-outline-danger btn-sm flex-shrink-0"
            data-on-click="removeRecipeCatRow(this)" title="Remove"><i class="bi bi-trash"></i></button>
  </div>`;
  editor.insertAdjacentHTML('beforeend', tpl);
  const inputs = editor.querySelectorAll('.recipe-cat-name');
  if (inputs.length) inputs[inputs.length - 1].focus();
}

function syncRecipeDefaultSelect() {
  const sel = document.getElementById('recipeDefaultCategory');
  if (!sel) return;
  const prev = sel.value;
  const names = [...document.querySelectorAll('#recipe-cat-editor .recipe-cat-name')]
    .map(i => i.value.trim())
    .filter(n => n && n.toLowerCase() !== 'all' && n.toLowerCase() !== 'uncategorized');
  const seen = new Set();
  const unique = names.filter(n => {
    const k = n.toLowerCase();
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
  sel.innerHTML = unique.map(n => `<option value="${PR.esc(n)}">${PR.esc(n)}</option>`).join('')
    + '<option value="All">All</option>';
  if (prev === 'All' || unique.includes(prev)) sel.value = prev;
  else sel.value = unique[0] || 'All';
}

async function saveRecipeCategories() {
  const btn = document.getElementById('recipeCatSaveBtn');
  const result = document.getElementById('recipeCatSaveResult');
  btn.disabled = true;
  btn.innerHTML = '<span class="spinner-border spinner-border-sm me-1"></span>Saving…';
  result.textContent = '';
  const categories = [...document.querySelectorAll('#recipe-cat-editor .recipe-cat-name')]
    .map(i => i.value.trim())
    .filter(Boolean);
  const default_category = (document.getElementById('recipeDefaultCategory')?.value || 'Dinner').trim();
  try {
    const r = await fetch('setup/recipe-categories', {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({categories, default_category}),
    });
    const d = await r.json();
    if (!r.ok) throw new Error(d.detail || r.statusText);
    result.className = 'small text-success';
    result.textContent = 'Saved';
    setTimeout(() => { result.textContent = ''; }, 3000);
  } catch (e) {
    result.className = 'small text-danger';
    result.textContent = e.message;
  } finally {
    btn.disabled = false;
    btn.innerHTML = '<i class="bi bi-check2 me-1"></i>Save categories';
  }
}

function toggleGcalSection(elId, show) {
  const el = document.getElementById(elId);
  if (el) el.classList.toggle('d-none', !show);
}

function toggleGcalShopTime(mode) {
  const el = document.getElementById('gcalShopTimeFields');
  if (el) el.classList.toggle('d-none', mode === 'all_day');
}

function toggleGcalCookRow(chk) {
  const row = chk && chk.closest ? chk.closest('.gcal-cook-row') : null;
  if (!row) return;
  const fields = row.querySelector('.gcal-cook-time-fields');
  if (fields) fields.classList.toggle('d-none', !chk.checked);
}

function _collectGcalEventConfig() {
  const cookMeals = {};
  document.querySelectorAll('#gcalCookOpts .gcal-cook-row').forEach(row => {
    const kind = row.dataset.cookKind;
    if (!kind) return;
    cookMeals[kind] = {
      enabled: !!row.querySelector('.gcal-cook-on')?.checked,
      time: (row.querySelector('.gcal-cook-start')?.value || '').trim() || '18:00',
      duration_min: parseInt(row.querySelector('.gcal-cook-dur')?.value || '60', 10) || 60,
    };
  });
  return {
    shopping: {
      enabled: !!document.getElementById('gcalShopEnabled')?.checked,
      all_day: (document.getElementById('gcalShopMode')?.value || 'all_day') === 'all_day',
      time: (document.getElementById('gcalShopTime')?.value || '').trim() || '10:00',
      duration_min: parseInt(document.getElementById('gcalShopDur')?.value || '60', 10) || 60,
    },
    meal_banners: {
      enabled: !!document.getElementById('gcalBannersEnabled')?.checked,
    },
    cook_events: {
      enabled: !!document.getElementById('gcalCookEnabled')?.checked,
      skip_eat_out: !!document.getElementById('gcalCookSkipEatOut')?.checked,
      meals: cookMeals,
    },
  };
}

function _gcalPayload(overrideSa) {
  const saEl = document.getElementById('gcalServiceAccountJson');
  return {
    enabled: !!document.getElementById('gcalEnabled')?.checked,
    two_way: !!document.getElementById('gcalTwoWay')?.checked,
    service_account_json: overrideSa !== undefined ? overrideSa : (saEl ? saEl.value.trim() : ''),
    meals_calendar_id: (document.getElementById('gcalMealsCalendarId')?.value || '').trim(),
    shopping_calendar_id: (document.getElementById('gcalShoppingCalendarId')?.value || '').trim(),
    sync_days_ahead: parseInt(document.getElementById('gcalSyncDaysAhead')?.value || '60', 10) || 60,
    event_config: _collectGcalEventConfig(),
  };
}

function _setGcalStatus(msg, cls) {
  const el = document.getElementById('gcalStatusResult');
  if (!el) return;
  el.className = 'small ' + (cls || 'text-secondary');
  el.textContent = msg || '';
}

function _updateGcalEmailBadge(email) {
  const wrap = document.getElementById('gcalConfiguredEmailWrap');
  const code = document.getElementById('gcalConfiguredEmail');
  const ta = document.getElementById('gcalServiceAccountJson');
  if (!wrap || !code) return;
  if (email) {
    code.textContent = email;
    wrap.classList.remove('d-none');
    wrap.className = 'small text-success';
    if (ta) ta.placeholder = 'Saved on server — paste a new JSON key only to replace it.';
  } else {
    code.textContent = '';
    wrap.classList.add('d-none');
    if (ta) ta.placeholder = 'Paste the entire downloaded .json service account key here…';
  }
}

async function saveGcalSettings(overrideSa) {
  const btn = document.getElementById('gcalSaveBtn');
  if (btn) {
    btn.disabled = true;
    btn.innerHTML = '<span class="spinner-border spinner-border-sm me-1"></span>Saving…';
  }
  _setGcalStatus('');
  try {
    const r = await fetch('setup/gcal', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(_gcalPayload(overrideSa)),
    });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(d.detail || r.statusText);
    const ta = document.getElementById('gcalServiceAccountJson');
    if (ta) ta.value = '';
    _updateGcalEmailBadge(d.client_email || '');
    _setGcalStatus(overrideSa === '__CLEAR__' ? 'Key cleared' : 'Saved', 'text-success');
  } catch (e) {
    _setGcalStatus(e.message || String(e), 'text-danger');
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.innerHTML = '<i class="bi bi-check2 me-1"></i>Save';
    }
  }
}

function clearGcalKey() {
  saveGcalSettings('__CLEAR__');
}

function copyGcalEmail() {
  const email = (document.getElementById('gcalConfiguredEmail')?.textContent || '').trim();
  if (!email) return;
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(email).then(
      () => _setGcalStatus('Copied service account email', 'text-success'),
      () => _setGcalStatus('Copy manually: ' + email, 'text-secondary')
    );
  } else {
    const ta = document.createElement('textarea');
    ta.value = email;
    ta.style.position = 'fixed';
    ta.style.top = '-9999px';
    document.body.appendChild(ta);
    ta.select();
    try { document.execCommand('copy'); _setGcalStatus('Copied service account email', 'text-success'); } catch (_) {}
    document.body.removeChild(ta);
  }
}

async function testGcalSettings() {
  const btn = document.getElementById('gcalTestBtn');
  if (btn) {
    btn.disabled = true;
    btn.innerHTML = '<span class="spinner-border spinner-border-sm me-1"></span>Testing…';
  }
  _setGcalStatus('');
  try {
    const r = await fetch('setup/gcal/test', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(_gcalPayload()),
    });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(d.detail || r.statusText);
    const cals = (d.calendars || []).map(c => `${c.role}: "${c.summary}"`).join(' · ');
    _setGcalStatus('Connected — ' + (cals || d.client_email), 'text-success');
  } catch (e) {
    _setGcalStatus(e.message || String(e), 'text-danger');
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.innerHTML = '<i class="bi bi-plug me-1"></i>Test connection';
    }
  }
}

async function syncGcalNow() {
  const btn = document.getElementById('gcalSyncBtn');
  if (btn) {
    btn.disabled = true;
    btn.innerHTML = '<span class="spinner-border spinner-border-sm me-1"></span>Syncing…';
  }
  _setGcalStatus('');
  try {
    const r = await fetch('mealie/mealplan/gcal-sync', { method: 'POST' });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(d.detail || r.statusText);
    _setGcalStatus(d.summary || 'Synced', 'text-success');
    const line = document.getElementById('gcalLastSyncLine');
    if (line && d.synced_at) {
      line.textContent = 'Last sync: ' + d.synced_at + ' — ' + (d.summary || 'Up to date');
      line.classList.remove('d-none');
    }
  } catch (e) {
    _setGcalStatus(e.message || String(e), 'text-danger');
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.innerHTML = '<i class="bi bi-arrow-repeat me-1"></i>Sync now';
    }
  }
}

function toggleAuthRequired() {
  const on = document.getElementById('auth_required').checked;
  const hint = document.getElementById('auth-pw-hint');
  if (hint) hint.classList.toggle('text-danger', on);
  // Keep the Authentication panel's On/Off state pill in sync (FoodAssistant-jcnh).
  const statePill = document.getElementById('auth-state-pill');
  if (statePill) {
    statePill.textContent = on ? 'On' : 'Off';
    statePill.classList.toggle('set-pill-good', on);
    statePill.classList.toggle('set-pill-neutral', !on);
  }
}

// The settings backup can carry API keys and passwords, so the download is a
// POST that re-confirms the current app password (FoodAssistant-16cj). We fetch
// the zip as a blob so a wrong password can show an inline error instead of
// dumping a JSON 403 into a downloaded file. An open install (no password
// field rendered) simply posts an empty password and the server streams it.
async function downloadBackup(btn) {
  const orig = btn.innerHTML;
  const result = document.getElementById('backup-result');
  const pwField = document.getElementById('backup_password');
  if (result) result.innerHTML = '';
  btn.disabled = true;
  btn.innerHTML = '<span class="spinner-border spinner-border-sm me-1"></span>Preparing…';
  try {
    const fd = new FormData();
    fd.append('backup_password', pwField?.value || '');
    fd.append('include_secrets',
      document.getElementById('backup_include_secrets')?.checked ? 'true' : 'false');
    const r = await fetch('admin/backup', { method: 'POST', body: fd });
    if (!r.ok) {
      let msg = 'Download failed.';
      try { const d = await r.json(); if (d.detail) msg = d.detail; } catch (e) {}
      throw new Error(msg);
    }
    const blob = await r.blob();
    let name = 'foodassistant-backup.zip';
    const cd = r.headers.get('Content-Disposition') || '';
    const m = cd.match(/filename="?([^"]+)"?/);
    if (m) name = m[1];
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
    if (pwField) pwField.value = '';
  } catch (e) {
    if (result) result.innerHTML = '<span class="text-danger"><i class="bi bi-x-circle me-1"></i>'
      + e.message + '</span>';
  } finally {
    btn.innerHTML = orig;
    btn.disabled = false;
  }
}

async function checkUpdate(btn) {
  const orig = btn.innerHTML;
  btn.disabled = true;
  btn.innerHTML = '<span class="spinner-border spinner-border-sm me-1"></span>Checking…';
  const el = document.getElementById('update-result');
  try {
    const r = await fetch('admin/check-update');
    const d = await r.json();
    if (!d.ok) {
      el.innerHTML = '<span class="text-secondary"><i class="bi bi-dash-circle me-1"></i>' +
        (d.error || 'Update check unavailable') + ' (running v' + d.current + ').</span>';
    } else if (d.update_available) {
      el.innerHTML = '<span class="text-warning"><i class="bi bi-exclamation-circle-fill me-1"></i>' +
        'Update available: <strong>' + versionLabel(d.latest) + '</strong> (you have ' + versionLabel(d.current) + '). ' +
        '<a href="' + (d.release_url || '#') + '" target="_blank">View on GitHub</a>, then run a command below.</span>';
    } else {
      el.innerHTML = '<span class="text-success"><i class="bi bi-check-circle-fill me-1"></i>' +
        'You are on the latest version (v' + d.current + ').</span>';
    }
  } catch (e) {
    el.innerHTML = '<span class="text-secondary">Update check failed.</span>';
  }
  btn.disabled = false;
  btn.innerHTML = orig;
}

function randomHex(n) {
  const arr = new Uint8Array(n);
  crypto.getRandomValues(arr);
  return Array.from(arr, b => b.toString(16).padStart(2, '0')).join('');
}

// Copy text to the clipboard with a non-secure-context fallback (the kiosk and
// LAN browsers run over plain HTTP, where navigator.clipboard is unavailable).
async function copyText(text, btn) {
  let ok = false;
  try {
    await navigator.clipboard.writeText(text);
    ok = true;
  } catch (e) {
    const t = document.createElement('textarea');
    t.value = text;
    t.style.position = 'fixed';
    t.style.opacity = '0';
    document.body.appendChild(t);
    t.select();
    try { ok = document.execCommand('copy'); } catch (_) {}
    t.remove();
  }
  if (btn) {
    const old = btn.innerHTML;
    btn.innerHTML = ok ? '<i class="bi bi-check-lg"></i>' : '<i class="bi bi-x-lg"></i>';
    setTimeout(() => { btn.innerHTML = old; }, 1200);
  }
  return ok;
}

// Show a "copy it now" note with a Copy button right under a freshly generated
// secret. The note is rebuilt idempotently so repeated Generate clicks update it.
function showGeneratedSecret(id, value) {
  const el = document.getElementById(id);
  if (!el) return;
  const group = el.closest('.input-group') || el.parentElement;
  let note = document.getElementById(id + '-gennote');
  if (!note) {
    note = document.createElement('div');
    note.id = id + '-gennote';
    note.className = 'alert alert-warning d-flex align-items-center gap-2 py-2 mt-2 mb-0 small';
    group.parentElement.insertBefore(note, group.nextSibling);
  }
  note.innerHTML =
    '<i class="bi bi-exclamation-triangle-fill"></i>' +
    '<span class="flex-grow-1">New key generated. <strong>Copy it now</strong>: it is hidden once you save.</span>' +
    '<button class="btn btn-sm btn-outline-dark" type="button" title="Copy key"><i class="bi bi-clipboard me-1"></i>Copy</button>';
  note.querySelector('button').onclick = function () { copyText(value, this); };
}

function clearSecret(id) {
  const el = document.getElementById(id);
  if (el.dataset.clear === '1') {
    el.dataset.clear = '';
    el.disabled = false;
    el.placeholder = '•••• saved, leave blank to keep';
  } else {
    el.dataset.clear = '1';
    el.value = '';
    el.disabled = true;
    el.placeholder = 'will be erased on save';
  }
}

function toggleVis(id) {
  const el = document.getElementById(id);
  el.type = el.type === 'password' ? 'text' : 'password';
}

// A version for display with exactly one leading "v". A release tag already
// carries one ("v0.21.0") while APP_VERSION does not ("0.21.0").
function versionLabel(v) {
  return 'v' + String(v == null ? '?' : v).replace(/^v/i, '');
}

function setResult(id, ok, msg) {
  const el = document.getElementById(id);
  if (!el) return;
  // The message is often a server's or another service's error, so it always
  // lands as text, never as markup.
  const span = document.createElement('span');
  span.className = ok ? 'text-success' : 'text-danger';
  const icon = document.createElement('i');
  icon.className = 'bi ' + (ok ? 'bi-check-circle-fill' : 'bi-x-circle-fill') + ' me-1';
  span.appendChild(icon);
  span.appendChild(document.createTextNode(msg == null ? '' : String(msg)));
  el.textContent = '';
  el.appendChild(span);
}

function showProvider() {
  const p = val('vision_provider') || document.getElementById('vision_provider')?.value;
  document.querySelectorAll('.provider-fields').forEach(d => {
    d.style.display = 'none';
    d.classList.add('d-none');
  });
  const target = document.getElementById('fields-' + p);
  if (target) {
    target.style.display = '';
    target.classList.remove('d-none');
  }
  // Forager (stored as "cloud") picks and runs the model itself and holds no
  // provider key here, so there is no fields-cloud block and the direct-provider
  // model/key controls stay hidden. Show the managed-model note in their place;
  // hide it for every direct provider (FoodAssistant-rgwa).
  const foragerNote = document.getElementById('forager-managed-note');
  if (foragerNote) foragerNote.classList.toggle('d-none', p !== 'cloud');
  // The enrichment override follows the vision provider when it is left on
  // "same as vision provider", so re-sync its Forager gate too.
  if (typeof syncEnrichForagerGate === 'function') syncEnrichForagerGate();
}

// Provider-dependent model picker -------------------------------------------

// Sync the note + custom-input visibility after the dropdown changes.
function aiModelSelChanged(provider) {
  const sel = document.getElementById(provider + '_model_sel');
  const input = document.getElementById(provider + '_model');
  const note = document.getElementById(provider + '_model_note');
  if (!sel || !input) return;
  if (sel.value === '__custom__') {
    input.classList.remove('d-none');
    if (note) note.textContent = 'Enter any vision-capable model id this provider accepts.';
    if (!input.value) input.focus();
  } else {
    input.value = sel.value;            // the value buildPayload reads
    input.classList.add('d-none');
    const m = (AI_MODELS[provider] || []).find(x => x.id === sel.value);
    if (note) note.textContent = m ? m.note : '';
  }
}

// On load, point each provider's dropdown at the stored model (or Custom when
// the stored model is not in the curated list), and show the matching note.
function initAiModelPickers() {
  Object.keys(AI_MODELS).forEach(provider => {
    const sel = document.getElementById(provider + '_model_sel');
    const input = document.getElementById(provider + '_model');
    if (!sel || !input) return;
    const current = (input.value || '').trim();
    const known = (AI_MODELS[provider] || []).some(x => x.id === current);
    if (current && !known) {
      sel.value = '__custom__';
    } else if (current) {
      sel.value = current;
    }
    aiModelSelChanged(provider);
  });
}

// Barcode enrichment model picker (FoodAssistant-r4nz). Mirrors the main AI
// model dropdown but its options follow the enrichment provider (or the vision
// provider when "Same as vision provider" is chosen). The hidden #enrich_model
// input holds the effective value the save path reads: empty (use the
// provider's default), a curated id, or a custom id.
function _enrichEffectiveProvider() {
  return (document.getElementById('enrich_provider')?.value)
    || document.getElementById('vision_provider')?.value
    || 'gemini';
}

// Forager (stored as "cloud") manages its own model, so a model override is
// meaningless and would be ignored. When the effective enrichment provider is
// Forager, hide the model-override row and show the managed-model note in its
// place; a direct provider gets the override back (FoodAssistant-rgwa).
function syncEnrichForagerGate() {
  const row = document.getElementById('enrich-model-row');
  const note = document.getElementById('enrich-forager-note');
  const isForager = _enrichEffectiveProvider() === 'cloud';
  if (row) row.classList.toggle('d-none', isForager);
  if (note) note.classList.toggle('d-none', !isForager);
}

function populateEnrichModelOptions() {
  const sel = document.getElementById('enrich_model_sel');
  if (!sel) return;
  const provider = _enrichEffectiveProvider();
  const models = AI_MODELS[provider] || [];
  let html = '<option value="">Same as the provider\'s model</option>';
  models.forEach(m => { html += `<option value="${m.id}">${m.id}: ${m.note}</option>`; });
  html += '<option value="__custom__">Custom model…</option>';
  sel.innerHTML = html;
}

// Reflect the dropdown choice into the hidden #enrich_model input + note.
function enrichModelSelChanged() {
  const sel = document.getElementById('enrich_model_sel');
  const input = document.getElementById('enrich_model');
  const note = document.getElementById('enrich_model_note');
  if (!sel || !input) return;
  if (sel.value === '__custom__') {
    input.classList.remove('d-none');
    if (note) note.textContent = 'Enter any model id this provider accepts (text-only, so a small model is fine).';
    if (!input.value) input.focus();
  } else if (sel.value === '') {
    input.value = '';
    input.classList.add('d-none');
    if (note) note.textContent = 'Empty uses the enrichment provider\'s default model above.';
  } else {
    input.value = sel.value;
    input.classList.add('d-none');
    const m = (AI_MODELS[_enrichEffectiveProvider()] || []).find(x => x.id === sel.value);
    if (note) note.textContent = m ? m.note : '';
  }
}

// Point the dropdown at the stored enrich_model (Custom when it is not in the
// curated list for the effective provider), and show the matching note.
function initEnrichModelPicker() {
  const sel = document.getElementById('enrich_model_sel');
  const input = document.getElementById('enrich_model');
  if (!sel || !input) return;
  populateEnrichModelOptions();
  const current = (input.value || '').trim();
  const known = (AI_MODELS[_enrichEffectiveProvider()] || []).some(x => x.id === current);
  if (!current) {
    sel.value = '';
  } else if (known) {
    sel.value = current;
  } else {
    sel.value = '__custom__';
  }
  enrichModelSelChanged();
  syncEnrichForagerGate();
}

// When the enrichment provider changes, rebuild the option list. Keep the
// stored model if it is still valid for the new provider; otherwise fall back
// to the provider default (empty) so we never show a model from another vendor.
function onEnrichProviderChange() {
  const sel = document.getElementById('enrich_model_sel');
  const input = document.getElementById('enrich_model');
  if (!sel || !input) return;
  const current = (input.value || '').trim();
  populateEnrichModelOptions();
  const known = (AI_MODELS[_enrichEffectiveProvider()] || []).some(x => x.id === current);
  if (current && known) {
    sel.value = current;
  } else if (current) {
    sel.value = '__custom__';
  } else {
    sel.value = '';
  }
  enrichModelSelChanged();
  syncEnrichForagerGate();
}

function showRecipeSource() {
  const src = document.getElementById('recipe_source')?.value;
  const td = document.getElementById('source-themealdb');
  const sd = document.getElementById('source-spoonacular');
  if (td) td.style.display = src === 'themealdb' ? '' : 'none';
  if (sd) sd.style.display = src === 'spoonacular' ? '' : 'none';
}

function showRecipeSourceWiz() {
  const src = document.getElementById('recipe_source_wiz')?.value;
  const sd = document.getElementById('wiz-source-spoonacular');
  if (sd) sd.classList.toggle('d-none', src !== 'spoonacular');
}

// Connection tests
async function postJson(url, body) {
  const r = await fetch(url, {
    method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(body),
  });
  return r.json();
}

// Live install/start log tailing (FoodAssistant-59z).
// Collapse the flood of Docker image-pull progress into a readable view
// (FoodAssistant-n5ky). Without a terminal, `docker compose up` emits a new
// line for every byte of every layer's Downloading/Extracting progress, so a
// normal-but-slow pull on a Pi SD card looks like hundreds of near-identical
// lines. This turns that into: the real log messages, plus one live status
// line per image summarizing how many layers are done and what is happening
// now. Pure function (no DOM), so it is unit-testable.
function _cleanInstallLog(lines) {
  // Per-layer progress words that repeat by the hundred: dropped from the body
  // and summarized instead. Image-level Pulling/Pulled lines are kept as
  // milestones.
  var NOISE = /\b(Pulling fs layer|Waiting|Downloading|Verifying Checksum|Download complete|Extracting|Pull complete|Already exists)\b/;
  var DONE = /\b(Pull complete|Already exists)\b/;
  var ACTIVE = /\b(Downloading|Extracting)\b/;
  var isLayer = function (tok) { return /^[0-9a-f]{12,}$/.test(tok); };

  // image -> {layers:Set, done:Set, phase:string}
  var images = {};
  var current = null;   // the image whose layers we are currently counting
  var body = [];
  for (var i = 0; i < lines.length; i++) {
    var raw = lines[i];
    var m = raw.match(/^\s*(\S+)\s+(.*)$/);
    var tok = m ? m[1] : '';
    var rest = m ? m[2] : '';
    if (tok && !isLayer(tok) && /^Pulling\b/.test(rest)) {
      // "grocy Pulling" starts an image; make it the current counting target.
      if (!images[tok]) images[tok] = {layers: {}, done: {}, phase: '', pulled: false};
      current = tok;
      body.push(raw.trim());
      continue;
    }
    if (tok && !isLayer(tok) && /^Pulled\b/.test(rest)) {
      if (images[tok]) images[tok].pulled = true;
      body.push(raw.trim());
      continue;
    }
    if (isLayer(tok) && current && images[current]) {
      var img = images[current];
      img.layers[tok] = true;
      if (DONE.test(rest)) img.done[tok] = true;
      if (ACTIVE.test(rest)) img.phase = /Downloading/.test(rest) ? 'downloading' : 'extracting';
      continue;   // per-layer noise: summarized, not shown
    }
    if (NOISE.test(raw)) continue;   // stray progress line without a known image
    body.push(raw);                  // a real message, error, or echo: keep it
  }

  var status = [];
  Object.keys(images).forEach(function (name) {
    var img = images[name];
    var total = Object.keys(img.layers).length;
    var done = Object.keys(img.done).length;
    if (img.pulled) {
      status.push(name + ': downloaded');
    } else if (total) {
      status.push(name + ': ' + done + '/' + total + ' layers' +
                  (img.phase ? ' (' + img.phase + ')' : ''));
    } else {
      status.push(name + ': starting');
    }
  });
  return {body: body, status: status};
}

// Each install action has one or more <pre class="install-log" data-log="NAME">
// panels (there can be two, one per setup view). Fetch the bridge log tail and
// render it into every matching panel, auto-scrolling to the newest line.
async function _refreshInstallLog(name) {
  const panels = document.querySelectorAll('.install-log[data-log="' + name + '"]');
  if (!panels.length) return {ok: false};
  let data;
  try {
    data = await _fetchJson('setup/logs/' + name, 8000);
  } catch (e) {
    return {ok: false};
  }
  const lines = (data && Array.isArray(data.lines)) ? data.lines : [];
  let text;
  if (lines.length) {
    const clean = _cleanInstallLog(lines);
    // Keep the tail of real messages readable, then the live pull summary so
    // the newest, most useful state sits at the bottom by the auto-scroll.
    const body = clean.body.slice(-40).join('\n');
    const summary = clean.status.length
      ? '\nPulling images (this is one-time and slower on an SD card):\n  ' +
        clean.status.join('\n  ')
      : '';
    text = (body + summary).trim() || '(waiting for output…)';
  } else {
    text = '(waiting for output…)';
  }
  panels.forEach(p => {
    p.classList.remove('d-none');
    const atBottom = p.scrollTop + p.clientHeight >= p.scrollHeight - 4;
    p.textContent = text;
    if (atBottom) p.scrollTop = p.scrollHeight;
  });
  return data || {ok: false};
}

// Poll the log every ~1.5s while a step is in flight. `isDone()` returns true
// once the caller's own status poll says the work finished, which stops the
// log loop after one final refresh so the last output stays on screen.
function _startLogPolling(name, isDone) {
  let stopped = false;
  const tick = async () => {
    if (stopped) return;
    await _refreshInstallLog(name);
    if (isDone()) {
      await _refreshInstallLog(name);
      return;
    }
    setTimeout(tick, 1500);
  };
  tick();
  return () => { stopped = true; };
}

async function testGrocy() {
  setResult('grocy-result', true, 'Testing…');
  const d = await postJson('setup/test/grocy',
    {grocy_base_url: val('grocy_base_url'), grocy_api_key: secretVal('grocy_api_key')});
  setResult('grocy-result', d.ok, d.ok ? d.message : d.error);
  if (!d.ok && d.fallback_url) _offerGrocyFallback(d.fallback_url);
}

// The test found Grocy, but only at another address. Offer that one: it fills
// the address box, and saving keeps it.
function _offerGrocyFallback(url) {
  const el = document.getElementById('grocy-result');
  if (!el) return;
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'btn btn-sm btn-outline-primary ms-2';
  btn.textContent = 'Use this address';
  btn.addEventListener('click', () => {
    const field = document.getElementById('grocy_base_url');
    if (field) {
      field.value = url;
      field.dataset.typed = '1';
    }
    setResult('grocy-result', true, 'Address changed to ' + url + '. Save to keep it.');
  });
  el.appendChild(btn);
}

// Reveal/enable every "Open Mealie" link once Mealie actually serves HTTP.
function _enableMealieLinks() {
  ['wiz-mealie-open', 'mealie-open-link', 'mealie-url-open'].forEach(id => {
    const el = document.getElementById(id);
    if (el) { el.classList.remove('disabled'); el.removeAttribute('aria-disabled'); }
  });
  document.querySelectorAll('#mealie-token-hint').forEach(el => el.classList.remove('d-none'));
}

const _sleep = ms => new Promise(r => setTimeout(r, ms));

// Once a just-started Mealie serves HTTP, ask the server to connect it
// automatically (FoodAssistant-syxf): it creates the API token, secures the
// sign-in, and adds a Groceries shopping list, so no manual token dance is
// needed. Idempotent: the server-side start hook may already have done it,
// in which case this simply reports the connected state. When Mealie turns
// out to have its own sign-in already, the manual token instructions stay.
async function _mealieAutoConnect() {
  let d;
  try {
    d = await postJson('setup/first-run/mealie',
      {base_url: val('mealie_base_url') || 'http://localhost:9285'});
  } catch (e) {
    d = null;
  }
  if (d && d.ok && d.configured) {
    setResult('mealie-start-result', true,
      d.message || 'Mealie is connected and ready to use.');
    // The manual token instructions no longer apply; hide them. No reload:
    // in the wizard that would throw the user back to the first step.
    document.querySelectorAll('#mealie-token-hint').forEach(el => el.classList.add('d-none'));
    return;
  }
  setResult('mealie-start-result', true,
    'Mealie is running. Open it to create an API token, then paste it below.');
}

// The Grocy twin of _mealieAutoConnect, used by the wizard's appliance
// install watch: once the local Grocy serves HTTP, ask the server to
// connect it automatically. Falls back to the manual API key instructions
// when Grocy turns out to have its own sign-in already.
async function _grocyAutoConnect() {
  let d;
  try {
    d = await postJson('setup/first-run/grocy', {base_url: val('grocy_base_url')});
  } catch (e) {
    d = null;
  }
  if (d && d.ok && d.configured) {
    window._firstRunGrocyDone = true;
    setResult('grocy-install-result', true,
      'Your inventory is set up and ready.');
    return;
  }
  setResult('grocy-install-result', true,
    'Your inventory service is up and finishing its setup automatically.');
}

// Poll Mealie's status until it actually answers HTTP before claiming
// success. The bridge runs the image pull/up in the background, so on first
// run this can take a few minutes; we keep a progress state and live log
// visible until state == "running", then reveal the Open Mealie link
// (FoodAssistant-28z + 59z). Shared by startMealie and the page-load
// re-attach below (FoodAssistant-nqpb).
// Single-flight guard: startMealie and the page-load resume can both reach
// here, and a stacked second loop would double the polling and could re-disable
// a button the other loop already released. Only one Mealie watch runs at a time.
let _mealieWatchActive = false;
async function _watchMealie() {
  if (_mealieWatchActive) return;
  _mealieWatchActive = true;
  let running = false;
  const stopLog = _startLogPolling('mealie', () => running);
  try {
    // Poll status every ~2s. Mealie reports "running" only once it serves HTTP.
    // Each probe has a hard timeout, so one request that never answers cannot
    // freeze this loop (and the caller's spinner) forever: it counts as a miss
    // and the bounded loop moves on.
    for (let i = 0; i < 150 && !running; i++) {
      await _sleep(2000);
      let s;
      try {
        s = await _fetchJson('setup/mealie/status', 8000);
      } catch (e) {
        continue;
      }
      if (!s || s.ok === false) continue;
      if (s.state === 'running') {
        running = true;
        setResult('mealie-start-result', true, 'Mealie is running. Connecting it to Pantry Pal…');
        _enableMealieLinks();
        await _mealieAutoConnect();
      } else if (s.state === 'not-installed') {
        running = true;
        setResult('mealie-start-result', false, 'Mealie stopped before it started serving. Check the log above and try again.');
      }
      // state === "starting": keep waiting, the log panel shows progress.
    }
    if (!running) {
      running = true;
      setResult('mealie-start-result', false, 'Mealie is taking longer than expected. Check the log above; it may still come up.');
    }
  } finally {
    running = true;
    stopLog();
    _mealieWatchActive = false;
  }
}

async function startMealie(btn) {
  const orig = btn.innerHTML;
  btn.disabled = true;
  btn.innerHTML = '<span class="spinner-border spinner-border-sm me-1"></span>Starting...';
  try {
    const d = await _fetchJson('setup/mealie/start', 15000,
      {method: 'POST', headers: {'Content-Type': 'application/json'}, body: '{}'});
    if (!d.ok) {
      setResult('mealie-start-result', false, d.error || 'Failed to start Mealie.');
      return;
    }
    if (d.state === 'running') {
      setResult('mealie-start-result', true, 'Mealie is running. Connecting it to Pantry Pal…');
      _enableMealieLinks();
      await _mealieAutoConnect();
      return;
    }
    setResult('mealie-start-result', true, 'Starting Mealie (the first start downloads it and can take a few minutes)…');
    await _watchMealie();
  } catch(e) {
    setResult('mealie-start-result', false, e.message);
  } finally {
    btn.disabled = false;
    btn.innerHTML = orig;
  }
}

// If a Mealie start is already running (the page was left and reopened
// mid-download), pick it back up: show the progress state and log again
// instead of sitting idle until the button is clicked a second time.
async function resumeMealieWatch() {
  if (!document.querySelector('.install-log[data-log="mealie"]')) return;
  let s;
  try {
    s = await _fetchJson('setup/mealie/status', 8000);
  } catch (e) {
    return;
  }
  if (!s || s.ok === false || s.state !== 'starting') return;
  setResult('mealie-start-result', true, 'Mealie is still starting from an earlier request; reconnected to its progress…');
  await _watchMealie();
}
document.addEventListener('DOMContentLoaded', resumeMealieWatch);

async function testMealie() {
  setResult('mealie-result', true, 'Testing…');
  const d = await postJson('setup/test/mealie',
    {mealie_base_url: val('mealie_base_url'), mealie_api_key: secretVal('mealie_api_key')});
  setResult('mealie-result', d.ok, d.ok ? d.message : d.error);
}

// Zero-touch first-run provisioning (FoodAssistant-syxf): "Set up for me"
// buttons in the Grocy and Mealie panes. The server signs in with the
// backend's factory sign-in, creates the API key/token itself, secures the
// account, and saves everything; the page then reloads to show the connected
// state. A backend that is already someone's (key saved, or password
// changed) is reported and left untouched.
async function firstRunProvision(service, btn, resultId, baseUrl, reload = true) {
  const orig = btn.innerHTML;
  btn.disabled = true;
  btn.innerHTML = '<span class="spinner-border spinner-border-sm me-1"></span>Setting up…';
  try {
    const d = await postJson('setup/first-run/' + service, {base_url: baseUrl || ''});
    setResult(resultId, !!d.ok, d.message || d.error || 'Something went wrong.');
    if (d.ok && d.configured) {
      if (service === 'grocy') window._firstRunGrocyDone = true;
      // Reload to show the connected state, except in the wizard, where a
      // reload would throw the user back to the first step.
      if (reload) setTimeout(() => location.reload(), 1600);
    }
  } catch (e) {
    setResult(resultId, false, e.message);
  } finally {
    btn.disabled = false;
    btn.innerHTML = orig;
  }
}

function firstRunGrocy(btn) {
  return firstRunProvision('grocy', btn, 'grocy-firstrun-result', val('grocy_base_url'));
}

function firstRunMealie(btn) {
  return firstRunProvision('mealie', btn, 'mealie-firstrun-result', val('mealie_base_url'));
}

// Reveal the generated backend sign-in stored when Pantry Pal set the
// backend up itself. Fetched on click only, never rendered into the page.
async function revealFirstRunLogin(service, resultId) {
  const d = await postJson('setup/first-run/reveal', {service: service});
  const el = document.getElementById(resultId);
  if (!el) return;
  if (d.ok) {
    el.innerHTML = '';
    const wrap = document.createElement('span');
    wrap.className = 'font-monospace small';
    wrap.textContent = 'Username: ' + d.username + '   Password: ' + d.password;
    el.appendChild(wrap);
  } else {
    setResult(resultId, false, d.error || 'No saved sign-in.');
  }
}

function scannerTypeChanged() {
  // The hints exist only on the settings page. The first-run wizard page has
  // its own wiz-scanner-* controls, so guard the lookups: an unguarded
  // dereference here used to abort init() before it reached _initCloudMeta(),
  // which is what reveals the wizard's "Continue with Google" button.
  var v = val('scanner_type');
  var usbHint = document.getElementById('scanner-usb-hint');
  var camHint = document.getElementById('scanner-camera-hint');
  if (usbHint) usbHint.classList.toggle('d-none', v !== 'usb');
  if (camHint) camHint.classList.toggle('d-none', v !== 'camera');
  if (v !== 'usb') {
    var inp = document.getElementById('scanner-test-input');
    if (inp) inp.value = '';
    setResult('scanner-test-result', true, '');
  }
}

var _scannerIdleTimer = null;

function scannerTestInput(v) {
  if (v.length < 6) setResult('scanner-test-result', true, '');
  // Not every scanner is configured to send a trailing Enter/CR. Confirm on a
  // short idle once enough characters have arrived, so a wedge that just types
  // the digits still passes the test without an explicit Enter suffix.
  if (_scannerIdleTimer) clearTimeout(_scannerIdleTimer);
  _scannerIdleTimer = setTimeout(function () { scannerTestEnter(v); }, 250);
}

function scannerTestEnter(v) {
  if (_scannerIdleTimer) { clearTimeout(_scannerIdleTimer); _scannerIdleTimer = null; }
  v = v.trim();
  if (!v) return;
  if (/^[\x20-\x7E]{6,}$/.test(v)) {
    setResult('scanner-test-result', true, 'Barcode received: ' + v);
  } else {
    setResult('scanner-test-result', false, 'Input looks unexpected: check scanner is in HID mode.');
  }
}

function wizScannerTypeChanged() {
  var v = document.getElementById('wiz-scanner_type').value;
  document.getElementById('wiz-scanner-usb-hint').classList.toggle('d-none', v !== 'usb');
  document.getElementById('wiz-scanner-camera-hint').classList.toggle('d-none', v !== 'camera');
  if (v !== 'usb') {
    var inp = document.getElementById('wiz-scanner-test-input');
    if (inp) inp.value = '';
    setResult('wiz-scanner-test-result', true, '');
  }
}

function wizScannerTestInput(v) {
  if (v.length < 6) setResult('wiz-scanner-test-result', true, '');
}

function wizScannerTestEnter(v) {
  v = v.trim();
  if (!v) return;
  if (/^[\x20-\x7E]{6,}$/.test(v)) {
    setResult('wiz-scanner-test-result', true, 'Barcode received: ' + v);
  } else {
    setResult('wiz-scanner-test-result', false, 'Input looks unexpected: check scanner is in HID mode.');
  }
}

function providerTestPayload(provider, modelOverride) {
  return {
    provider,
    api_key: secretVal(provider + '_api_key'),
    model: modelOverride || val(provider + '_model'),
    base_url: val('ollama_base_url'),
  };
}

async function testVision() {
  setResult('vision-result', true, 'Testing…');
  const p = document.getElementById('vision_provider').value;
  if (p === 'none') { setResult('vision-result', false, 'No provider selected.'); return; }
  const d = await postJson('setup/test/provider', providerTestPayload(p, ''));
  setResult('vision-result', d.ok, d.ok ? d.message : d.error);
}

async function testEnrich() {
  setResult('enrich-result', true, 'Testing…');
  const provider = val('enrich_provider') || document.getElementById('vision_provider').value;
  const d = await postJson('setup/test/provider', providerTestPayload(provider, val('enrich_model')));
  setResult('enrich-result', d.ok, d.ok ? d.message : d.error);
}

async function testRecipes() {
  setResult('recipes-result', true, 'Testing…');
  const src = document.getElementById('recipe_source').value;
  const d = await postJson('setup/test/recipes',
    {source: src, api_key: secretVal(src === 'spoonacular' ? 'spoonacular_api_key' : 'themealdb_api_key')});
  setResult('recipes-result', d.ok, d.ok ? d.message : d.error);
}
