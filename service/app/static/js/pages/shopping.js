// Multi-store Shopping Lists page (templates/shopping.html).
// Server data arrives in #shopping-data: backend ('grocy' | 'mealie') and ai flag.

const SHOPPING_DATA = JSON.parse(document.getElementById('shopping-data').textContent);
const SHOPPING_BACKEND = SHOPPING_DATA.backend;
const IS_GROCY = SHOPPING_BACKEND === 'grocy';

let storeLists = [];          // [{id, name, items: [...]}]
let defaultListId = '';       // default store list ID for quick-add & recipe ingredients
let itemsById = {};           // id -> item (with list_id)
let storeModalEditingId = null;
let activeStoreTab = null;    // string listId (focused single store) or '__all__'
let editMode = false;         // reveals inline rename, delete, drag handles & store controls
const collapsedStores = new Set(); // store IDs collapsed in '__all__' view

// Per-list autocomplete state
const acState = {};           // listId -> { timer, seq, matches, idx }

// ── Offline Cache, Outbox Queue & Auto-Sync ──────────────────────────────────
// Keeps the last server snapshot + any offline edits in localStorage so the
// shopping list stays usable away from home Wi-Fi (cellular/offline) and
// replays changes automatically as soon as the server is reachable again.
const OFFLINE_CACHE_KEY = 'pr_shopping_cache_v1_' + SHOPPING_BACKEND;
const OFFLINE_QUEUE_KEY = 'pr_shopping_queue_v1_' + SHOPPING_BACKEND;
const FETCH_TIMEOUT_MS = 4500;
const PROBE_TIMEOUT_MS = 2500;

let serverSnapshot = null;    // { savedAt, defaultListId, lists }
let offlineQueue = [];        // FIFO pending ops: add | toggle | rename | remove | move | clearDone | recordDone
let isOffline = false;
let isSyncing = false;
let syncBannerHideTimer = null;
let reconnectTimer = null;
let syncedBannerState = null; // { count, recorded } while showing brief post-sync confirmation

function storageGetJson(key) {
  try {
    const raw = window.localStorage.getItem(key);
    return raw ? JSON.parse(raw) : null;
  } catch (_) { return null; }
}

function storageSetJson(key, val) {
  try {
    window.localStorage.setItem(key, JSON.stringify(val));
    return true;
  } catch (_) { return false; }
}

function cloneLists(lists) {
  try { return JSON.parse(JSON.stringify(lists || [])); } catch (_) { return []; }
}

function loadOfflineStateFromStorage() {
  const snap = storageGetJson(OFFLINE_CACHE_KEY);
  if (snap && Array.isArray(snap.lists)) {
    serverSnapshot = {
      savedAt: Number(snap.savedAt) || 0,
      defaultListId: String(snap.defaultListId || ''),
      lists: snap.lists,
    };
  }
  const q = storageGetJson(OFFLINE_QUEUE_KEY);
  if (Array.isArray(q)) {
    offlineQueue = q.filter(op => op && typeof op.op === 'string');
  }
}

function saveServerSnapshot(lists, defId) {
  serverSnapshot = {
    savedAt: Date.now(),
    defaultListId: String(defId || ''),
    lists: cloneLists(lists),
  };
  storageSetJson(OFFLINE_CACHE_KEY, serverSnapshot);
}

function saveOfflineQueue() {
  storageSetJson(OFFLINE_QUEUE_KEY, offlineQueue);
}

function isLocalId(id) {
  return String(id || '').startsWith('local-');
}

function makeLocalId() {
  return 'local-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8);
}

function formatSavedTime(ts) {
  if (!ts) return '';
  try {
    const d = new Date(ts);
    const sameDay = d.toDateString() === new Date().toDateString();
    return sameDay
      ? d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })
      : d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' }) + ' '
        + d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
  } catch (_) { return ''; }
}

function isNetworkFailure(err, resp) {
  if (resp) {
    return resp.status === 502 || resp.status === 503 || resp.status === 504 || resp.status === 0;
  }
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return true;
  if (!err) return false;
  if (err.name === 'AbortError' || err.name === 'TypeError') return true;
  const msg = String(err.message || err || '');
  return /failed to fetch|load failed|networkerror|network request failed|timed out|aborted/i.test(msg);
}

async function fetchWithTimeout(url, opts = {}, timeoutMs = FETCH_TIMEOUT_MS) {
  const ctl = typeof AbortController === 'function' ? new AbortController() : null;
  let timer = null;
  if (ctl) {
    timer = setTimeout(() => ctl.abort(), timeoutMs);
  }
  try {
    const finalOpts = Object.assign({ cache: 'no-store' }, opts);
    if (ctl) finalOpts.signal = ctl.signal;
    return await fetch(url, finalOpts);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function applyOfflineQueue(baseLists, queue) {
  const lists = cloneLists(baseLists);
  const findList = (lid) => {
    const s = String(lid || '');
    return lists.find(l => String(l.id) === s) || lists[0] || null;
  };
  const findItem = (id) => {
    const sid = String(id);
    for (const lst of lists) {
      const items = lst.items || (lst.items = []);
      const idx = items.findIndex(i => String(i.id) === sid);
      if (idx >= 0) return { list: lst, idx, item: items[idx] };
    }
    return null;
  };

  for (const op of (queue || [])) {
    if (!op || !op.op) continue;
    if (op.op === 'add') {
      const lst = findList(op.listId);
      if (!lst) continue;
      if (!Array.isArray(lst.items)) lst.items = [];
      lst.items.push({
        id: op.tempId,
        list_id: String(lst.id),
        note: op.note,
        display: op.note,
        quantity: 1,
        checked: false,
        in_db: null,
        _offline: true,
      });
    } else if (op.op === 'toggle') {
      const found = findItem(op.id);
      if (found) found.item.checked = !!op.checked;
    } else if (op.op === 'rename') {
      const found = findItem(op.id);
      if (found) {
        found.item.note = op.note;
        found.item.display = op.note;
      }
    } else if (op.op === 'remove') {
      const found = findItem(op.id);
      if (found) found.list.items.splice(found.idx, 1);
    } else if (op.op === 'move') {
      const found = findItem(op.id);
      const dst = findList(op.targetListId);
      if (found && dst) {
        const [moved] = found.list.items.splice(found.idx, 1);
        moved.list_id = String(dst.id);
        if (!Array.isArray(dst.items)) dst.items = [];
        dst.items.push(moved);
      }
    } else if (op.op === 'clearDone' || op.op === 'recordDone') {
      const targetId = String(op.listId || '');
      for (const lst of lists) {
        if (targetId && String(lst.id) !== targetId) continue;
        lst.items = (lst.items || []).filter(i => !i.checked);
      }
    }
  }
  return lists;
}

function enqueueOfflineOp(op) {
  if (!serverSnapshot && storeLists.length) {
    saveServerSnapshot(storeLists, defaultListId);
  }
  const isBarrier = (o) => o.op === 'clearDone' || o.op === 'recordDone';
  const sid = op.id != null ? String(op.id) : '';

  if (op.op === 'toggle' && sid) {
    // Coalesce repeated toggles for the same item since the last clear/record barrier.
    for (let i = offlineQueue.length - 1; i >= 0; i--) {
      const prev = offlineQueue[i];
      if (isBarrier(prev)) break;
      if (prev.op === 'toggle' && String(prev.id) === sid) {
        prev.checked = !!op.checked;
        if (op.mealieItem) prev.mealieItem = op.mealieItem;
        saveOfflineQueue();
        applyLocalViewAndRender();
        return;
      }
    }
  } else if (op.op === 'rename' && sid) {
    if (isLocalId(sid)) {
      const addOp = offlineQueue.find(o => o.op === 'add' && String(o.tempId) === sid);
      if (addOp) {
        addOp.note = op.note;
        saveOfflineQueue();
        applyLocalViewAndRender();
        return;
      }
    }
    for (let i = offlineQueue.length - 1; i >= 0; i--) {
      const prev = offlineQueue[i];
      if (isBarrier(prev)) break;
      if (prev.op === 'rename' && String(prev.id) === sid) {
        prev.note = op.note;
        if (op.mealieItem) prev.mealieItem = op.mealieItem;
        saveOfflineQueue();
        applyLocalViewAndRender();
        return;
      }
    }
  } else if (op.op === 'remove' && sid) {
    if (isLocalId(sid)) {
      // Removing an item added offline cancels its add and all subsequent edits to it.
      offlineQueue = offlineQueue.filter(o =>
        !(o.op === 'add' && String(o.tempId) === sid) && String(o.id || '') !== sid
      );
      saveOfflineQueue();
      applyLocalViewAndRender();
      return;
    }
    // Drop superseded edits to this item after the last barrier before appending remove.
    let barrierIdx = -1;
    for (let i = offlineQueue.length - 1; i >= 0; i--) {
      if (isBarrier(offlineQueue[i])) { barrierIdx = i; break; }
    }
    offlineQueue = offlineQueue.filter((o, idx) =>
      idx <= barrierIdx || !(String(o.id || '') === sid && (o.op === 'toggle' || o.op === 'rename' || o.op === 'move'))
    );
  } else if (op.op === 'move' && sid) {
    if (isLocalId(sid)) {
      const addOp = offlineQueue.find(o => o.op === 'add' && String(o.tempId) === sid);
      if (addOp) {
        addOp.listId = String(op.targetListId);
        saveOfflineQueue();
        applyLocalViewAndRender();
        return;
      }
    }
    for (let i = offlineQueue.length - 1; i >= 0; i--) {
      const prev = offlineQueue[i];
      if (isBarrier(prev)) break;
      if (prev.op === 'move' && String(prev.id) === sid) {
        prev.targetListId = String(op.targetListId);
        saveOfflineQueue();
        applyLocalViewAndRender();
        return;
      }
    }
  }

  offlineQueue.push(op);
  saveOfflineQueue();
  applyLocalViewAndRender();
}

function applyLocalViewAndRender() {
  const baseLists = serverSnapshot ? serverSnapshot.lists : storeLists;
  storeLists = applyOfflineQueue(baseLists, offlineQueue);
  if (serverSnapshot && !defaultListId) {
    defaultListId = serverSnapshot.defaultListId || (storeLists[0] && String(storeLists[0].id)) || '';
  }
  renderBoard();
  renderOfflineBanner();
  ensureReconnectProbe();
}

function setOffline(nextOffline) {
  const wasOffline = isOffline;
  isOffline = !!nextOffline;
  if (isOffline) {
    syncedBannerState = null;
    if (syncBannerHideTimer) { clearTimeout(syncBannerHideTimer); syncBannerHideTimer = null; }
  }
  renderOfflineBanner();
  ensureReconnectProbe();
  if (wasOffline && !isOffline && IS_GROCY) {
    loadSuggestions();
    loadRunout();
  }
}

function renderOfflineBanner() {
  const el = document.getElementById('shopping-offline-banner');
  const icon = document.getElementById('shopping-offline-icon');
  const text = document.getElementById('shopping-offline-text');
  const btn = document.getElementById('shopping-sync-btn');
  if (!el || !icon || !text || !btn) return;

  const qCount = offlineQueue.length;
  if (isSyncing) {
    el.className = 'shop-offline-banner alert alert-info py-2 px-3';
    icon.className = 'bi bi-arrow-repeat flex-shrink-0';
    text.textContent = qCount
      ? `Reconnected — syncing ${qCount} saved change${qCount === 1 ? '' : 's'}…`
      : 'Reconnecting to Pantry Pal…';
    btn.classList.add('d-none');
    el.classList.remove('d-none');
    return;
  }

  if (isOffline || qCount > 0) {
    el.className = 'shop-offline-banner alert alert-warning py-2 px-3';
    icon.className = 'bi bi-wifi-off flex-shrink-0';
    const savedAt = serverSnapshot && serverSnapshot.savedAt ? formatSavedTime(serverSnapshot.savedAt) : '';
    const savedNote = savedAt ? ` (saved ${savedAt})` : '';
    if (qCount > 0) {
      text.innerHTML = `<strong>Offline · ${qCount} change${qCount === 1 ? '' : 's'} saved locally</strong>`
        + ` — will sync automatically when back on your home network.`;
    } else {
      text.innerHTML = `<strong>Offline</strong> — Can't reach your Pantry Pal server${PR.esc(savedNote)}.`
        + ' Changes you make here are saved on this device and will sync when you reconnect.';
    }
    btn.classList.remove('d-none');
    btn.innerHTML = qCount > 0
      ? '<i class="bi bi-arrow-repeat me-1"></i>Retry sync'
      : '<i class="bi bi-arrow-repeat me-1"></i>Reconnect';
    el.classList.remove('d-none');
    return;
  }

  if (syncedBannerState) {
    el.className = 'shop-offline-banner alert alert-success py-2 px-3';
    icon.className = 'bi bi-cloud-check flex-shrink-0';
    const n = syncedBannerState.count;
    let html = `Synced <strong>${n} change${n === 1 ? '' : 's'}</strong> to Pantry Pal.`;
    if (syncedBannerState.recorded > 0) {
      html += ` Recorded ${syncedBannerState.recorded} to Pending. `
        + '<a href="ui/pending" class="alert-link">Review Pending &rarr;</a>';
    }
    text.innerHTML = html;
    btn.classList.add('d-none');
    el.classList.remove('d-none');
    return;
  }

  el.classList.add('d-none');
}

function ensureReconnectProbe() {
  const needsProbe = isOffline || offlineQueue.length > 0;
  if (needsProbe && !reconnectTimer) {
    reconnectTimer = setInterval(() => {
      if (!document.hidden && !isSyncing && (isOffline || offlineQueue.length > 0)) {
        retryOfflineSync(true);
      }
    }, 15000);
  } else if (!needsProbe && reconnectTimer) {
    clearInterval(reconnectTimer);
    reconnectTimer = null;
  }
}

function rewriteQueuedTempId(tempId, realId) {
  const oldStr = String(tempId);
  const newStr = String(realId);
  for (const op of offlineQueue) {
    if (op.id != null && String(op.id) === oldStr) op.id = newStr;
  }
}

async function replaySingleOp(op) {
  if (op.op === 'add') {
    const r = await fetchWithTimeout('mealie/shopping/items', {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({list_id: String(op.listId || ''), note: op.note}),
    });
    if (isNetworkFailure(null, r)) return { networkError: true };
    const d = await r.json().catch(() => ({}));
    if (!r.ok) return { drop: r.status >= 400 && r.status < 500, error: d.detail || r.statusText };
    if (d && d.id != null && op.tempId) {
      rewriteQueuedTempId(op.tempId, d.id);
    }
    return { ok: true };
  }
  if (op.op === 'toggle') {
    const payload = IS_GROCY
      ? {checked: !!op.checked}
      : Object.assign({}, op.mealieItem || {}, {checked: !!op.checked});
    const r = await fetchWithTimeout('mealie/shopping/items/' + encodeURIComponent(op.id), {
      method: 'PUT',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify(payload),
    });
    if (isNetworkFailure(null, r)) return { networkError: true };
    if (!r.ok) return { drop: r.status >= 400 && r.status < 500 };
    return { ok: true };
  }
  if (op.op === 'rename') {
    const payload = IS_GROCY
      ? {note: op.note}
      : Object.assign({}, op.mealieItem || {}, {note: op.note});
    const r = await fetchWithTimeout('mealie/shopping/items/' + encodeURIComponent(op.id), {
      method: 'PUT',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify(payload),
    });
    if (isNetworkFailure(null, r)) return { networkError: true };
    if (!r.ok) return { drop: r.status >= 400 && r.status < 500 };
    return { ok: true };
  }
  if (op.op === 'remove') {
    const r = await fetchWithTimeout('mealie/shopping/items/' + encodeURIComponent(op.id), {
      method: 'DELETE',
    });
    if (isNetworkFailure(null, r)) return { networkError: true };
    if (!r.ok) return { drop: r.status >= 400 && r.status < 500 };
    return { ok: true };
  }
  if (op.op === 'move') {
    const r = await fetchWithTimeout('mealie/shopping/items/' + encodeURIComponent(op.id) + '/move', {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({list_id: String(op.targetListId || '')}),
    });
    if (isNetworkFailure(null, r)) return { networkError: true };
    if (!r.ok) return { drop: r.status >= 400 && r.status < 500 };
    return { ok: true };
  }
  if (op.op === 'clearDone') {
    const r = await fetchWithTimeout('mealie/shopping/clear-done', {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({list_id: String(op.listId || '')}),
    });
    if (isNetworkFailure(null, r)) return { networkError: true };
    if (!r.ok) return { drop: r.status >= 400 && r.status < 500 };
    return { ok: true };
  }
  if (op.op === 'recordDone') {
    const r = await fetchWithTimeout('mealie/shopping/record-done', {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({list_id: String(op.listId || '')}),
    });
    if (isNetworkFailure(null, r)) return { networkError: true };
    const d = await r.json().catch(() => ({}));
    if (!r.ok) return { drop: r.status >= 400 && r.status < 500 };
    return { ok: true, recorded: Number(d.recorded || 0) };
  }
  return { drop: true };
}

async function syncOfflineQueue(quiet = false) {
  if (isSyncing) return false;
  if (!offlineQueue.length) return true;
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    setOffline(true);
    return false;
  }
  isSyncing = true;
  if (!quiet) renderOfflineBanner();
  let syncedCount = 0;
  let recordedTotal = 0;
  let stalled = false;

  try {
    while (offlineQueue.length > 0) {
      const op = offlineQueue[0];
      let res;
      try {
        res = await replaySingleOp(op);
      } catch (err) {
        if (isNetworkFailure(err, null)) {
          stalled = true;
          break;
        }
        res = { drop: true };
      }
      if (res.networkError) {
        stalled = true;
        break;
      }
      offlineQueue.shift();
      saveOfflineQueue();
      if (res.ok) {
        syncedCount += 1;
        if (res.recorded) recordedTotal += res.recorded;
      }
    }
  } finally {
    isSyncing = false;
  }

  if (stalled || offlineQueue.length > 0) {
    setOffline(true);
    return false;
  }

  if (syncedCount > 0) {
    syncedBannerState = { count: syncedCount, recorded: recordedTotal };
    if (syncBannerHideTimer) clearTimeout(syncBannerHideTimer);
    syncBannerHideTimer = setTimeout(() => {
      syncedBannerState = null;
      renderOfflineBanner();
    }, recordedTotal > 0 ? 8000 : 4000);
  }
  setOffline(false);
  shoppingMsg('');
  await load();
  return true;
}

async function retryOfflineSync(quiet = false) {
  if (isSyncing) return;
  if (offlineQueue.length > 0) {
    await syncOfflineQueue(quiet);
    return;
  }
  await load(quiet ? PROBE_TIMEOUT_MS : FETCH_TIMEOUT_MS);
}

window.addEventListener('online', () => {
  if (isOffline || offlineQueue.length > 0) retryOfflineSync(true);
});
document.addEventListener('visibilitychange', () => {
  if (!document.hidden && (isOffline || offlineQueue.length > 0)) retryOfflineSync(true);
});
window.addEventListener('focus', () => {
  if (isOffline || offlineQueue.length > 0) retryOfflineSync(true);
});

loadOfflineStateFromStorage();

const SHOPPING_TROUBLE = 'The shopping list is not answering right now. Try again in a moment.';
function shoppingLooksRaw(text) {
  return !text || text.length > 200
    || /[{}<>\[\]]|\b[1-5]\d\d\b|https?:|\/api\/|\/objects\/|traceback|exception|errno/i.test(text);
}
function shoppingReason(e) {
  console.error('Shopping list:', e);
  const text = prReason(e);
  return shoppingLooksRaw(text) ? SHOPPING_TROUBLE : text;
}

function shoppingMsg(text, kind = 'warning', isHtml = false) {
  const el = document.getElementById('shopping-msg');
  if (!el) return;
  if (!text) { el.classList.add('d-none'); el.textContent = ''; return; }
  el.className = `alert alert-${kind} py-2 px-3`;
  if (isHtml) el.innerHTML = text;
  else el.textContent = text;
  el.classList.remove('d-none');
}

function itemLabel(i) {
  return i.display || ((i.quantity && i.quantity !== 1 ? i.quantity + ' \xd7 ' : '') + (i.note || (i.food && i.food.name) || ''));
}

function itemMealTagsHtml(item) {
  const meals = Array.isArray(item && item.meals) ? item.meals : [];
  if (!meals.length) return '';
  const tags = meals.map(m => {
    if (!m || !m.title) return '';
    const title = String(m.title);
    const sec = String(m.section || '').trim();
    const tagLabel = sec ? `${title} - ${sec}` : title;
    const slug = String(m.recipe_slug || '').trim();
    if (slug) {
      const href = 'ui/recipes?recipe=' + encodeURIComponent(slug);
      return `<a class="shop-meal-tag" href="${PR.esc(href)}" title="View recipe: ${PR.esc(tagLabel)}">`
        + `<i class="bi bi-journal-richtext" aria-hidden="true"></i>`
        + `<span class="text-truncate">${PR.esc(tagLabel)}</span></a>`;
    }
    return `<span class="shop-meal-tag"><span class="text-truncate">${PR.esc(tagLabel)}</span></span>`;
  }).filter(Boolean);
  if (!tags.length) return '';
  return `<div class="shop-meal-tags" aria-label="For meals">${tags.join('')}</div>`;
}

function formatStoreMarkdown(lst) {
  const items = (lst.items || []).filter(i => !i.checked);
  if (!items.length) return '';
  const lines = [`## ${lst.name}`];
  for (const i of items) {
    const lbl = itemLabel(i).trim();
    if (!lbl) continue;
    lines.push(`- ${lbl}`);
  }
  return lines.length > 1 ? lines.join('\n') : '';
}

function buildShoppingMarkdown(onlyListId) {
  let targets;
  if (onlyListId != null) {
    targets = storeLists.filter(l => String(l.id) === String(onlyListId));
  } else if (activeStoreTab && activeStoreTab !== '__all__' && storeLists.length > 1) {
    targets = storeLists.filter(l => String(l.id) === String(activeStoreTab));
  } else {
    targets = storeLists;
  }
  return targets.map(formatStoreMarkdown).filter(Boolean).join('\n\n');
}

async function copyTextToClipboard(text) {
  if (navigator.clipboard && navigator.clipboard.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch (_) { /* fall through to textarea copy for HTTP LAN / Safari */ }
  }
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.setAttribute('readonly', '');
  ta.style.position = 'fixed';
  ta.style.top = '-9999px';
  ta.style.left = '-9999px';
  document.body.appendChild(ta);
  ta.focus();
  ta.select();
  ta.setSelectionRange(0, text.length);
  let ok = false;
  try { ok = document.execCommand('copy'); } catch (_) { ok = false; }
  document.body.removeChild(ta);
  return ok;
}

async function copyShoppingMarkdown(onlyListId, triggerBtn) {
  const md = buildShoppingMarkdown(onlyListId);
  if (!md) {
    shoppingMsg('Nothing to copy — shopping list is empty.', 'info');
    setTimeout(() => shoppingMsg(''), 2500);
    return;
  }
  const ok = await copyTextToClipboard(md);
  if (!ok) {
    shoppingMsg('Could not access clipboard on this browser.', 'warning');
    return;
  }
  shoppingMsg('');
  const btn = triggerBtn || document.getElementById('copy-md-btn');
  if (btn) {
    const prevHtml = btn.innerHTML;
    const isIconOnly = btn.classList.contains('btn-icon');
    btn.classList.remove('btn-outline-secondary');
    btn.classList.add('btn-success');
    btn.innerHTML = isIconOnly
      ? '<i class="bi bi-check-lg"></i>'
      : '<i class="bi bi-check-lg me-1"></i>Copied!';
    setTimeout(() => {
      btn.classList.remove('btn-success');
      btn.classList.add('btn-outline-secondary');
      btn.innerHTML = prevHtml;
    }, 1800);
  }
}

function rebuildItemIndex() {
  itemsById = {};
  storeLists.forEach(lst => {
    (lst.items || []).forEach(it => {
      it.list_id = String(lst.id);
      itemsById[String(it.id)] = it;
    });
  });
}

function syncSuggestionStoreSelect() {
  const sel = document.getElementById('suggestions-store-select');
  if (!sel) return;
  if (storeLists.length <= 1) {
    sel.classList.add('d-none');
    return;
  }
  const prev = sel.value;
  sel.innerHTML = storeLists.map(l =>
    `<option value="${PR.esc(l.id)}">${PR.esc(l.name)}</option>`).join('');
  if (prev && storeLists.some(l => String(l.id) === prev)) sel.value = prev;
  else if (defaultListId && storeLists.some(l => String(l.id) === defaultListId)) sel.value = defaultListId;
  sel.classList.remove('d-none');
}

function selectStoreTab(tab) {
  activeStoreTab = String(tab);
  renderBoard();
}

function toggleEditMode() {
  editMode = !editMode;
  syncEditModeChrome();
  renderBoard();
}

function syncEditModeChrome() {
  const btn = document.getElementById('edit-mode-btn');
  const addStoreBtn = document.getElementById('add-store-btn');
  const hint = document.getElementById('edit-mode-hint');
  if (btn) {
    btn.setAttribute('aria-pressed', editMode ? 'true' : 'false');
    btn.className = editMode ? 'btn btn-sm btn-primary' : 'btn btn-sm btn-outline-secondary';
    btn.innerHTML = editMode
      ? '<i class="bi bi-check-lg me-1"></i>Done'
      : '<i class="bi bi-pencil me-1"></i>Edit';
  }
  if (addStoreBtn) addStoreBtn.classList.toggle('d-none', !editMode);
  if (hint) hint.classList.toggle('d-none', !editMode);
}

function toggleStoreCollapse(listId) {
  const k = String(listId);
  if (collapsedStores.has(k)) collapsedStores.delete(k);
  else collapsedStores.add(k);
  renderBoard();
}

function renderStoreTabs() {
  const el = document.getElementById('store-tabs');
  if (!el) return;
  if (storeLists.length <= 1) {
    el.classList.add('d-none');
    el.innerHTML = '';
    return;
  }
  const pills = storeLists.map(lst => {
    const lid = String(lst.id);
    const active = activeStoreTab === lid;
    const count = (lst.items || []).filter(i => !i.checked).length;
    return `<button type="button" role="tab" aria-selected="${active ? 'true' : 'false'}"
                    class="btn btn-sm shop-store-tab ${active ? 'btn-primary' : 'btn-outline-secondary'}"
                    data-store-tab="${PR.esc(lid)}"
                    data-on-click="selectStoreTab(${PR.escAttrJs(lid)})">
              <i class="bi bi-shop"></i>
              <span>${PR.esc(lst.name)}</span>
              <span class="opacity-75">${count}</span>
            </button>`;
  });
  const allActive = activeStoreTab === '__all__';
  const totalUnchecked = storeLists.reduce((sum, l) => sum + (l.items || []).filter(i => !i.checked).length, 0);
  pills.push(`<button type="button" role="tab" aria-selected="${allActive ? 'true' : 'false'}"
                      class="btn btn-sm shop-store-tab ${allActive ? 'btn-primary' : 'btn-outline-secondary'}"
                      data-on-click="selectStoreTab('__all__')">
                <i class="bi bi-grid"></i>
                <span>All stores</span>
                <span class="opacity-75">${totalUnchecked}</span>
              </button>`);
  el.innerHTML = pills.join('');
  el.classList.remove('d-none');
}

function renderStoreCard(lst, idx, totalStores, isAllMode) {
  const lid = String(lst.id);
  const lidArg = PR.escAttrJs(lid);
  const nameArg = PR.escAttrJs(lst.name);
  const items = lst.items || [];
  const uncheckedCount = items.filter(i => !i.checked).length;
  const checkedCount = items.length - uncheckedCount;
  const canDelete = IS_GROCY && totalStores > 1;
  const canMoveLeft = idx > 0;
  const canMoveRight = idx < totalStores - 1;
  const collapsed = isAllMode && collapsedStores.has(lid);

  let cardHasFreeform = false;
  let cardHasAutomated = false;
  const itemsHtml = items.length
    ? '<div class="list-group list-group-flush">' + items.map(i => {
        const idStr = String(i.id);
        const idArg = PR.escAttrJs(idStr);
        const lbl = itemLabel(i);
        const rawNote = i.note || (i.food && i.food.name) || lbl;
        const isFreeform = IS_GROCY && i.in_db === false;
        const isAutomated = IS_GROCY && i.automated === true;
        if (isFreeform) cardHasFreeform = true;
        if (isAutomated) cardHasAutomated = true;
        const freeformIcon = isFreeform
          ? '<i class="bi bi-pencil text-secondary ms-2 shopping-freeform-icon" title="Custom entry (not in your inventory database yet)" aria-label="Custom entry"></i>'
          : '';
        const autoIcon = isAutomated
          ? '<i class="bi bi-arrow-repeat text-info ms-2 shopping-auto-icon" title="Added automatically by Shopping Automations" aria-label="Automated entry"></i>'
          : '';
        if (editMode) {
          const grip = IS_GROCY
            ? `<span class="shop-item-grip" data-drag-item="${PR.esc(idStr)}" title="Drag to reorder or move to another store" aria-label="Drag ${PR.esc(lbl)}"><i class="bi bi-grip-vertical"></i></span>`
            : '';
          const otherStores = (IS_GROCY && totalStores > 1)
            ? storeLists.filter(s => String(s.id) !== lid)
            : [];
          const moveBtn = otherStores.length
            ? `<div class="dropdown">
                 <button type="button" class="btn btn-sm btn-outline-secondary btn-icon"
                         data-bs-toggle="dropdown" aria-expanded="false"
                         title="Move to another store" aria-label="Move ${PR.esc(lbl)} to another store">
                   <i class="bi bi-arrow-left-right"></i>
                 </button>
                 <ul class="dropdown-menu dropdown-menu-end">
                   <li><h6 class="dropdown-header">Move to</h6></li>
                   ${otherStores.map(s => {
                     const sidArg = PR.escAttrJs(String(s.id));
                     return `<li><button type="button" class="dropdown-item" data-on-click="moveItemToStore(${idArg}, ${sidArg})">
                       <i class="bi bi-shop me-2 text-secondary"></i>${PR.esc(s.name)}
                     </button></li>`;
                   }).join('')}
                 </ul>
               </div>`
            : '';
          return `
            <div class="list-group-item shop-item-row" data-item-id="${PR.esc(idStr)}" data-list-id="${PR.esc(lid)}">
              <div class="shop-item-main">
                <input type="text" class="form-control form-control-sm shop-rename-input"
                       value="${PR.esc(rawNote)}" aria-label="Rename ${PR.esc(lbl)}"
                       data-on-change="renameItem(${idArg}, this)"
                       data-on-enter="this.blur()">
              </div>
              <div class="shop-item-actions">
                ${moveBtn}
                <button class="btn btn-sm btn-outline-danger btn-icon"
                        data-on-click="removeItem(${idArg})" title="Remove from the list"
                        aria-label="Remove ${PR.esc(lbl)}">
                  <i class="bi bi-x-lg"></i>
                </button>
                ${grip}
              </div>
            </div>`;
        }
        const mealTagsHtml = itemMealTagsHtml(i);
        return `
          <div class="list-group-item shop-item-row shop-item-swipeable" data-item-id="${PR.esc(idStr)}" data-list-id="${PR.esc(lid)}">
            <div class="shop-swipe-bg">
              <button type="button" class="shop-swipe-del" data-on-click="removeItem(${idArg})"
                      aria-label="Delete ${PR.esc(lbl)}">
                <i class="bi bi-trash"></i><span>Delete</span>
              </button>
            </div>
            <div class="shop-swipe-content">
              <div class="shop-item-main ${i.checked ? 'opacity-50' : ''}">
                <div class="form-check mb-0">
                  <input class="form-check-input" type="checkbox" ${i.checked ? 'checked' : ''}
                         data-on-change="toggleItem(${idArg}, this.checked)" id="chk-${PR.esc(idStr)}">
                  <label class="form-check-label d-block ${i.checked ? 'text-decoration-line-through' : ''}" for="chk-${PR.esc(idStr)}">
                    ${PR.esc(lbl)}${autoIcon}${freeformIcon}
                  </label>
                  ${mealTagsHtml}
                </div>
              </div>
            </div>
          </div>`;
      }).join('') + '</div>'
    : '<div class="shop-empty-drop">' + (editMode ? 'Drop items here or add one above.' : 'List is empty. Add an item above.') + '</div>';

  const storeGrip = (editMode && isAllMode && totalStores > 1)
    ? `<span class="shop-list-grip" data-drag-list="${PR.esc(lid)}" title="Drag to reorder stores" aria-label="Reorder ${PR.esc(lst.name)}"><i class="bi bi-grip-vertical"></i></span>`
    : '';

  const reorderBtns = (editMode && totalStores > 1)
    ? `<button type="button" class="btn btn-sm btn-outline-secondary btn-icon" ${canMoveLeft ? '' : 'disabled'}
               data-on-click="moveStore(${lidArg}, -1)" title="Move store earlier" aria-label="Move ${PR.esc(lst.name)} earlier">
         <i class="bi bi-chevron-left"></i>
       </button>
       <button type="button" class="btn btn-sm btn-outline-secondary btn-icon" ${canMoveRight ? '' : 'disabled'}
               data-on-click="moveStore(${lidArg}, 1)" title="Move store later" aria-label="Move ${PR.esc(lst.name)} later">
         <i class="bi bi-chevron-right"></i>
       </button>`
    : '';

  const copyCardBtn = (isAllMode && !editMode)
    ? `<button type="button" class="btn btn-sm btn-outline-secondary btn-icon"
               data-on-click="copyShoppingMarkdown(${lidArg}, this)" title="Copy ${PR.esc(lst.name)} as Markdown" aria-label="Copy ${PR.esc(lst.name)} as Markdown">
         <i class="bi bi-clipboard"></i>
       </button>`
    : '';

  const focusBtn = isAllMode
    ? `<button type="button" class="btn btn-sm btn-outline-primary btn-icon"
               data-on-click="selectStoreTab(${lidArg})" title="Focus on ${PR.esc(lst.name)}" aria-label="Focus on ${PR.esc(lst.name)}">
         <i class="bi bi-arrows-angle-expand"></i>
       </button>`
    : '';

  const isDefault = IS_GROCY && String(defaultListId) === lid;
  const defaultBtn = (editMode && IS_GROCY && totalStores > 1)
    ? `<button type="button" class="btn btn-sm ${isDefault ? 'btn-warning' : 'btn-outline-secondary'} btn-icon"
               data-on-click="setDefaultStore(${lidArg})"
               title="${isDefault ? 'Default store for quick-add & recipe ingredients' : 'Set as default store for quick-add & recipe ingredients'}"
               aria-label="${isDefault ? PR.esc(lst.name) + ' is the default store' : 'Set ' + PR.esc(lst.name) + ' as default store'}"
               aria-pressed="${isDefault ? 'true' : 'false'}">
         <i class="bi ${isDefault ? 'bi-star-fill' : 'bi-star'}"></i>
       </button>`
    : '';

  const manageBtns = (editMode && IS_GROCY)
    ? defaultBtn
      + `<button type="button" class="btn btn-sm btn-outline-secondary btn-icon"
               data-on-click="openStoreModal(${lidArg}, ${nameArg})" title="Rename store" aria-label="Rename ${PR.esc(lst.name)}">
         <i class="bi bi-pencil"></i>
       </button>`
      + (canDelete
        ? `<button type="button" class="btn btn-sm btn-outline-danger btn-icon"
                   data-on-click="deleteStore(${lidArg}, ${nameArg})" title="Delete store" aria-label="Delete ${PR.esc(lst.name)}">
             <i class="bi bi-trash"></i>
           </button>`
        : '')
    : '';

  const titleEl = isAllMode
    ? `<button type="button" class="shop-collapse-btn" aria-expanded="${collapsed ? 'false' : 'true'}"
               data-on-click="toggleStoreCollapse(${lidArg})">
         <i class="bi bi-chevron-right shop-chev" aria-hidden="true"></i>
         <i class="bi bi-shop text-secondary flex-shrink-0"></i>
         <span class="shop-store-title" title="${PR.esc(lst.name)}">${PR.esc(lst.name)}</span>
         <span class="badge rounded-pill text-bg-secondary ms-1">${uncheckedCount}</span>
       </button>`
    : `<i class="bi bi-shop text-secondary flex-shrink-0"></i>
       <span class="shop-store-title" title="${PR.esc(lst.name)}">${PR.esc(lst.name)}</span>
       <span class="badge rounded-pill text-bg-secondary ms-1">${uncheckedCount}</span>`;

  const footerHtml = (IS_GROCY && !collapsed)
    ? `<div class="shop-store-footer">
         <button type="button" class="btn btn-sm btn-primary" ${checkedCount === 0 ? 'disabled' : ''}
                 id="rec-btn-${PR.esc(lid)}" data-on-click="recordDone(${lidArg})"
                 title="Move checked items from this store into Pending and clear them">
           <i class="bi bi-box-arrow-in-down me-1"></i>Record checked${checkedCount ? ' (' + checkedCount + ')' : ''}
         </button>
         <button type="button" class="btn btn-sm btn-outline-secondary" ${checkedCount === 0 ? 'disabled' : ''}
                 id="clr-btn-${PR.esc(lid)}" data-on-click="clearDone(${lidArg})">
           <i class="bi bi-check2-all me-1"></i>Clear checked${checkedCount ? ' (' + checkedCount + ')' : ''}
         </button>
       </div>`
    : '';

  const bodyHtml = collapsed
    ? ''
    : `<div class="shop-store-body">
         <div class="shopping-ac-wrap" data-ac-wrap="${PR.esc(lid)}">
           <form class="input-group ${isAllMode ? 'input-group-sm' : ''}" data-on-submit="addItemToList(event, ${lidArg})">
             <input type="text" class="form-control" id="add-input-${PR.esc(lid)}"
                    placeholder="Add to ${PR.esc(lst.name)}…" autocomplete="off"
                    role="combobox" aria-autocomplete="list" aria-expanded="false"
                    aria-controls="ac-menu-${PR.esc(lid)}"
                    data-ac-list="${PR.esc(lid)}"
                    data-on-input="suggestForList(${lidArg}, this.value)">
             <button class="btn btn-primary" type="submit" aria-label="Add item to ${PR.esc(lst.name)}">
               <i class="bi bi-plus-lg"></i>
             </button>
           </form>
           <div id="ac-menu-${PR.esc(lid)}" class="shopping-ac-menu list-group shadow d-none" role="listbox"></div>
         </div>
         <div class="shop-items-list">${itemsHtml}</div>
       </div>`;

  const html = `
    <div class="card shop-store-card ${collapsed ? 'shop-store-collapsed' : ''}" data-store-card="${PR.esc(lid)}">
      <div class="shop-store-header">
        <div class="d-flex align-items-center gap-1 min-width-0">
          ${storeGrip}
          ${titleEl}
        </div>
        <div class="d-flex align-items-center gap-1 flex-shrink-0">
          ${copyCardBtn}
          ${focusBtn}
          ${reorderBtns}
          ${manageBtns}
        </div>
      </div>
      ${bodyHtml}
      ${footerHtml}
    </div>`;

  return { html, hasFreeform: cardHasFreeform, hasAutomated: cardHasAutomated };
}

function renderBoard() {
  const board = document.getElementById('shopping-board');
  const legend = document.getElementById('freeform-legend');
  const autoLegend = document.getElementById('automated-legend');
  if (!board) return;

  rebuildItemIndex();
  syncSuggestionStoreSelect();

  if (!storeLists.length) {
    renderStoreTabs();
    board.innerHTML = '<div class="alert alert-info">No shopping lists yet. Click <strong>Edit</strong> → <strong>Add store</strong> to create one.</div>';
    if (legend) legend.classList.add('d-none');
    if (autoLegend) autoLegend.classList.add('d-none');
    return;
  }

  // Default to All stores when multiple stores exist (tap any store pill to focus on one)
  if (!activeStoreTab) {
    activeStoreTab = storeLists.length > 1 ? '__all__' : String(storeLists[0].id);
  } else if (activeStoreTab !== '__all__' && !storeLists.some(l => String(l.id) === activeStoreTab)) {
    activeStoreTab = storeLists.length > 1 ? '__all__' : String(storeLists[0].id);
  }

  renderStoreTabs();

  const totalStores = storeLists.length;
  let hasFreeform = false;
  let hasAutomated = false;

  if (activeStoreTab === '__all__' && totalStores > 1) {
    const cols = storeLists.map((lst, idx) => {
      const rendered = renderStoreCard(lst, idx, totalStores, true);
      if (rendered.hasFreeform) hasFreeform = true;
      if (rendered.hasAutomated) hasAutomated = true;
      return `<div class="col" data-store-col="${PR.esc(String(lst.id))}">${rendered.html}</div>`;
    }).join('');
    board.innerHTML = `<div class="shop-all-wrap"><div class="row g-3 row-cols-1 row-cols-lg-2">${cols}</div></div>`;
  } else {
    const idx = Math.max(0, storeLists.findIndex(l => String(l.id) === activeStoreTab));
    const lst = storeLists[idx];
    const rendered = renderStoreCard(lst, idx, totalStores, false);
    if (rendered.hasFreeform) hasFreeform = true;
    if (rendered.hasAutomated) hasAutomated = true;
    board.innerHTML = `<div class="shop-focused-wrap">${rendered.html}</div>`;
  }

  if (legend) legend.classList.toggle('d-none', !hasFreeform);
  if (autoLegend) autoLegend.classList.toggle('d-none', !hasAutomated);
}

async function load(timeoutMs = FETCH_TIMEOUT_MS) {
  const board = document.getElementById('shopping-board');
  // If offline edits are pending, replay them first so fresh server data
  // never overwrites changes the user made while away from home.
  if (offlineQueue.length > 0) {
    if (serverSnapshot && !storeLists.length) {
      applyLocalViewAndRender();
    }
    const drained = await syncOfflineQueue(true);
    if (!drained) {
      if (serverSnapshot) applyLocalViewAndRender();
      return;
    }
    // syncOfflineQueue() already calls load() once the queue is empty.
    return;
  }

  try {
    const r = await fetchWithTimeout('mealie/shopping/all', {}, timeoutMs);
    if (isNetworkFailure(null, r)) {
      throw Object.assign(new Error('Server unreachable'), { name: 'TypeError' });
    }
    if (!r.ok) throw new Error(await prErrText(r));
    const data = await r.json();
    if (data.error) {
      const reason = shoppingLooksRaw(String(data.error)) ? SHOPPING_TROUBLE : String(data.error);
      if (reason !== data.error) console.error('Shopping list:', data.error);
      if (serverSnapshot && serverSnapshot.lists.length) {
        setOffline(true);
        applyLocalViewAndRender();
        return;
      }
      board.innerHTML = `<div class="col-12"><div class="alert alert-warning"><i class="bi bi-plug me-2"></i>${PR.esc(reason)}</div></div>`;
      return;
    }
    const freshLists = data.lists || [];
    const freshDefault = String(data.default_list_id || (freshLists[0] && freshLists[0].id) || '');
    saveServerSnapshot(freshLists, freshDefault);
    defaultListId = freshDefault;
    storeLists = applyOfflineQueue(freshLists, offlineQueue);
    setOffline(false);
    renderBoard();
  } catch (e) {
    if (isNetworkFailure(e, null) && (serverSnapshot || storeLists.length)) {
      if (!serverSnapshot && storeLists.length) {
        saveServerSnapshot(storeLists, defaultListId);
      }
      setOffline(true);
      applyLocalViewAndRender();
      return;
    }
    board.innerHTML = `<div class="col-12"><div class="alert alert-danger">Could not load the shopping lists. ${PR.esc(shoppingReason(e))}</div></div>`;
  }
}

// ── Store CRUD & Reordering ──────────────────────────────────────────────────
function openStoreModal(listId = null, currentName = '') {
  storeModalEditingId = listId ? String(listId) : null;
  document.getElementById('store-modal-title').textContent = storeModalEditingId ? 'Rename Store' : 'Add Store';
  const err = document.getElementById('store-modal-err');
  err.classList.add('d-none');
  err.textContent = '';
  const input = document.getElementById('store-name-input');
  input.value = currentName || '';
  bootstrap.Modal.getOrCreateInstance(document.getElementById('storeModal')).show();
  setTimeout(() => { input.focus(); input.select(); }, 180);
}

async function saveStoreModal(ev) {
  ev.preventDefault();
  const input = document.getElementById('store-name-input');
  const err = document.getElementById('store-modal-err');
  const btn = document.getElementById('store-modal-save');
  const name = input.value.trim();
  if (!name) {
    err.textContent = 'Enter a store name.';
    err.classList.remove('d-none');
    return;
  }
  if (isOffline) {
    err.textContent = 'Managing stores requires a connection to your Pantry Pal server.';
    err.classList.remove('d-none');
    return;
  }
  btn.disabled = true;
  err.classList.add('d-none');
  try {
    const url = storeModalEditingId
      ? 'mealie/shopping/lists/' + encodeURIComponent(storeModalEditingId)
      : 'mealie/shopping/lists';
    const r = await fetchWithTimeout(url, {
      method: storeModalEditingId ? 'PUT' : 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({name}),
    });
    if (isNetworkFailure(null, r)) {
      setOffline(true);
      err.textContent = 'Managing stores requires a connection to your Pantry Pal server.';
      err.classList.remove('d-none');
      return;
    }
    const d = await r.json();
    if (!r.ok) throw new Error(d.detail || d.message || r.statusText);
    if (!storeModalEditingId && d.list && d.list.id) {
      activeStoreTab = String(d.list.id);
    }
    bootstrap.Modal.getInstance(document.getElementById('storeModal')).hide();
    shoppingMsg('');
    await load();
  } catch (e) {
    if (isNetworkFailure(e, null)) {
      setOffline(true);
      err.textContent = 'Managing stores requires a connection to your Pantry Pal server.';
    } else {
      err.textContent = shoppingReason(e);
    }
    err.classList.remove('d-none');
  } finally {
    btn.disabled = false;
  }
}

async function deleteStore(listId, name) {
  if (isOffline) {
    shoppingMsg('Deleting stores requires a connection to your Pantry Pal server.', 'info');
    return;
  }
  const ok = await PR.confirmBox(
    `Delete "${name}" and any items currently on it?`,
    { title: 'Delete store list?', ok: 'Delete', danger: true }
  );
  if (!ok) return;
  try {
    const r = await fetchWithTimeout('mealie/shopping/lists/' + encodeURIComponent(listId), { method: 'DELETE' });
    if (isNetworkFailure(null, r)) {
      setOffline(true);
      shoppingMsg('Deleting stores requires a connection to your Pantry Pal server.', 'info');
      return;
    }
    const d = await r.json();
    if (!r.ok) throw new Error(d.detail || d.message || r.statusText);
    shoppingMsg('');
    await load();
  } catch (e) {
    if (isNetworkFailure(e, null)) {
      setOffline(true);
      shoppingMsg('Deleting stores requires a connection to your Pantry Pal server.', 'info');
    } else {
      shoppingMsg('Could not delete ' + name + '. ' + shoppingReason(e));
    }
  }
}

async function persistStoreOrder() {
  if (isOffline) {
    shoppingMsg('Reordering stores requires a connection to your Pantry Pal server.', 'info');
    applyLocalViewAndRender();
    return;
  }
  const order = storeLists.map(l => String(l.id));
  try {
    const r = await fetchWithTimeout('mealie/shopping/lists/order', {
      method: 'PUT',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({order}),
    });
    if (isNetworkFailure(null, r)) {
      setOffline(true);
      shoppingMsg('Reordering stores requires a connection to your Pantry Pal server.', 'info');
      applyLocalViewAndRender();
      return;
    }
    if (!r.ok) throw new Error(await prErrText(r));
    shoppingMsg('');
  } catch (e) {
    if (isNetworkFailure(e, null)) {
      setOffline(true);
      shoppingMsg('Reordering stores requires a connection to your Pantry Pal server.', 'info');
      applyLocalViewAndRender();
    } else {
      shoppingMsg('Could not save store order. ' + shoppingReason(e));
      await load();
    }
  }
}

async function moveStore(listId, delta) {
  if (isOffline) {
    shoppingMsg('Reordering stores requires a connection to your Pantry Pal server.', 'info');
    return;
  }
  const idx = storeLists.findIndex(l => String(l.id) === String(listId));
  const next = idx + delta;
  if (idx < 0 || next < 0 || next >= storeLists.length) return;
  const [moved] = storeLists.splice(idx, 1);
  storeLists.splice(next, 0, moved);
  renderBoard();
  await persistStoreOrder();
}

async function setDefaultStore(listId) {
  const lid = String(listId || '');
  if (!lid || lid === defaultListId) return;
  if (isOffline) {
    shoppingMsg('Changing the default store requires a connection to your Pantry Pal server.', 'info');
    return;
  }
  try {
    const r = await fetchWithTimeout('mealie/shopping/lists/default', {
      method: 'PUT',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({list_id: lid}),
    });
    if (isNetworkFailure(null, r)) {
      setOffline(true);
      shoppingMsg('Changing the default store requires a connection to your Pantry Pal server.', 'info');
      return;
    }
    const d = await r.json();
    if (!r.ok) throw new Error(d.detail || d.message || r.statusText);
    defaultListId = String(d.default_list_id || lid);
    const sel = document.getElementById('suggestions-store-select');
    if (sel && storeLists.some(l => String(l.id) === defaultListId)) sel.value = defaultListId;
    shoppingMsg('');
    renderBoard();
  } catch (e) {
    if (isNetworkFailure(e, null)) {
      setOffline(true);
      shoppingMsg('Changing the default store requires a connection to your Pantry Pal server.', 'info');
    } else {
      shoppingMsg('Could not set default store. ' + shoppingReason(e));
    }
  }
}

// ── Item Actions ─────────────────────────────────────────────────────────────
function shouldQueueOffline(id) {
  return isOffline || offlineQueue.length > 0 || (id != null && isLocalId(id));
}

async function toggleItem(id, checked) {
  const item = itemsById[String(id)];
  if (!item) return;
  if (!serverSnapshot && storeLists.length) {
    saveServerSnapshot(storeLists, defaultListId);
  }
  const mealieItem = IS_GROCY ? null : Object.assign({}, item);
  // Apply optimistically right away so checkboxes feel instant and never pop back.
  item.checked = !!checked;
  renderBoard();

  if (shouldQueueOffline(id)) {
    enqueueOfflineOp({ op: 'toggle', id: String(id), checked: !!checked, listId: String(item.list_id || ''), mealieItem });
    shoppingMsg('');
    return;
  }

  const payload = IS_GROCY ? {checked: !!checked} : Object.assign({}, mealieItem, {checked: !!checked});
  try {
    const r = await fetchWithTimeout('mealie/shopping/items/' + encodeURIComponent(id), {
      method: 'PUT', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(payload),
    });
    if (isNetworkFailure(null, r)) {
      setOffline(true);
      enqueueOfflineOp({ op: 'toggle', id: String(id), checked: !!checked, listId: String(item.list_id || ''), mealieItem });
      shoppingMsg('');
      return;
    }
    if (!r.ok) throw new Error(await prErrText(r));
    shoppingMsg('');
    load();
  } catch (e) {
    if (isNetworkFailure(e, null)) {
      setOffline(true);
      enqueueOfflineOp({ op: 'toggle', id: String(id), checked: !!checked, listId: String(item.list_id || ''), mealieItem });
      shoppingMsg('');
      return;
    }
    shoppingMsg('Could not check that off. ' + shoppingReason(e));
    load();
  }
}

async function renameItem(id, inputEl) {
  const item = itemsById[String(id)];
  if (!item || !inputEl) return;
  const nextNote = inputEl.value.trim();
  const prevNote = (item.note || (item.food && item.food.name) || '').trim();
  if (!nextNote) {
    inputEl.value = prevNote;
    return;
  }
  if (nextNote === prevNote) return;
  const mealieItem = IS_GROCY ? null : Object.assign({}, item);

  if (shouldQueueOffline(id)) {
    enqueueOfflineOp({ op: 'rename', id: String(id), note: nextNote, mealieItem });
    shoppingMsg('');
    return;
  }

  inputEl.disabled = true;
  try {
    const payload = IS_GROCY ? {note: nextNote} : Object.assign({}, mealieItem, {note: nextNote});
    const r = await fetchWithTimeout('mealie/shopping/items/' + encodeURIComponent(id), {
      method: 'PUT', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(payload),
    });
    if (isNetworkFailure(null, r)) {
      setOffline(true);
      enqueueOfflineOp({ op: 'rename', id: String(id), note: nextNote, mealieItem });
      shoppingMsg('');
      return;
    }
    if (!r.ok) throw new Error(await prErrText(r));
    shoppingMsg('');
    await load();
  } catch (e) {
    if (isNetworkFailure(e, null)) {
      setOffline(true);
      enqueueOfflineOp({ op: 'rename', id: String(id), note: nextNote, mealieItem });
      shoppingMsg('');
      return;
    }
    inputEl.disabled = false;
    inputEl.value = prevNote;
    shoppingMsg('Could not rename that item. ' + shoppingReason(e));
  }
}

async function removeItem(id) {
  if (shouldQueueOffline(id)) {
    enqueueOfflineOp({ op: 'remove', id: String(id) });
    shoppingMsg('');
    return;
  }
  try {
    const r = await fetchWithTimeout('mealie/shopping/items/' + encodeURIComponent(id), {method: 'DELETE'});
    if (isNetworkFailure(null, r)) {
      setOffline(true);
      enqueueOfflineOp({ op: 'remove', id: String(id) });
      shoppingMsg('');
      return;
    }
    if (!r.ok) throw new Error(await prErrText(r));
    shoppingMsg('');
    load();
  } catch (e) {
    if (isNetworkFailure(e, null)) {
      setOffline(true);
      enqueueOfflineOp({ op: 'remove', id: String(id) });
      shoppingMsg('');
      return;
    }
    shoppingMsg('Could not remove that item. ' + shoppingReason(e));
    load();
  }
}

async function moveItemToStore(id, targetListId) {
  const sid = String(id);
  const tid = String(targetListId || '');
  const item = itemsById[sid];
  if (!item || !tid || String(item.list_id) === tid) return;
  const src = storeLists.find(l => String(l.id) === String(item.list_id));
  const dst = storeLists.find(l => String(l.id) === tid);
  if (!src || !dst) return;

  if (!serverSnapshot && storeLists.length) {
    saveServerSnapshot(storeLists, defaultListId);
  }
  const lbl = itemLabel(item);
  const fromIdx = (src.items || []).findIndex(i => String(i.id) === sid);
  if (fromIdx < 0) return;

  if (shouldQueueOffline(sid)) {
    enqueueOfflineOp({ op: 'move', id: sid, targetListId: tid });
    shoppingMsg(`Moved ${lbl} to ${dst.name} (saved locally).`, 'info');
    return;
  }

  // Apply optimistically right away so the move feels instant on mobile.
  const [moved] = src.items.splice(fromIdx, 1);
  moved.list_id = tid;
  if (!Array.isArray(dst.items)) dst.items = [];
  dst.items.push(moved);
  renderBoard();

  try {
    const r = await fetchWithTimeout('mealie/shopping/items/' + encodeURIComponent(sid) + '/move', {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({list_id: tid}),
    });
    if (isNetworkFailure(null, r)) {
      setOffline(true);
      enqueueOfflineOp({ op: 'move', id: sid, targetListId: tid });
      shoppingMsg(`Moved ${lbl} to ${dst.name} (saved locally).`, 'info');
      return;
    }
    if (!r.ok) throw new Error(await prErrText(r));
    shoppingMsg('');
    load();
  } catch (e) {
    if (isNetworkFailure(e, null)) {
      setOffline(true);
      enqueueOfflineOp({ op: 'move', id: sid, targetListId: tid });
      shoppingMsg(`Moved ${lbl} to ${dst.name} (saved locally).`, 'info');
      return;
    }
    shoppingMsg('Could not move ' + lbl + '. ' + shoppingReason(e));
    load();
  }
}

async function addNoteToList(listId, note) {
  const clean = String(note || '').trim();
  if (!clean) return;
  const input = document.getElementById('add-input-' + listId);

  if (shouldQueueOffline(null)) {
    if (input) input.value = '';
    enqueueOfflineOp({ op: 'add', tempId: makeLocalId(), listId: String(listId || ''), note: clean });
    shoppingMsg('');
    const nextInput = document.getElementById('add-input-' + listId);
    if (nextInput) nextInput.focus();
    return;
  }

  try {
    const r = await fetchWithTimeout('mealie/shopping/items', {
      method: 'POST', headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({list_id: String(listId || ''), note: clean}),
    });
    if (isNetworkFailure(null, r)) {
      if (input) input.value = '';
      setOffline(true);
      enqueueOfflineOp({ op: 'add', tempId: makeLocalId(), listId: String(listId || ''), note: clean });
      shoppingMsg('');
      const nextInput = document.getElementById('add-input-' + listId);
      if (nextInput) nextInput.focus();
      return;
    }
    if (!r.ok) throw new Error(await prErrText(r));
    if (input) input.value = '';
    shoppingMsg('');
  } catch (e) {
    if (isNetworkFailure(e, null)) {
      if (input) input.value = '';
      setOffline(true);
      enqueueOfflineOp({ op: 'add', tempId: makeLocalId(), listId: String(listId || ''), note: clean });
      shoppingMsg('');
      const nextInput = document.getElementById('add-input-' + listId);
      if (nextInput) nextInput.focus();
      return;
    }
    shoppingMsg('Could not add ' + clean + '. ' + shoppingReason(e));
  }
  await load();
  const nextInput = document.getElementById('add-input-' + listId);
  if (nextInput) nextInput.focus();
}

async function addItemToList(ev, listId) {
  ev.preventDefault();
  closeAc(listId);
  const input = document.getElementById('add-input-' + listId);
  const note = input ? input.value.trim() : '';
  if (!note) return;
  await addNoteToList(listId, note);
}

async function recordDone(listId) {
  const lid = String(listId || '');
  if (shouldQueueOffline(null)) {
    enqueueOfflineOp({ op: 'recordDone', listId: lid });
    shoppingMsg('Checked items cleared locally — they will be recorded to Pending once you reconnect.', 'info');
    return;
  }
  const btn = document.getElementById('rec-btn-' + listId);
  if (btn) {
    btn.disabled = true;
    btn.innerHTML = '<span class="spinner-border spinner-border-sm me-1"></span>Recording…';
  }
  try {
    const r = await fetchWithTimeout('mealie/shopping/record-done', {
      method: 'POST', headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({list_id: lid}),
    });
    if (isNetworkFailure(null, r)) {
      setOffline(true);
      enqueueOfflineOp({ op: 'recordDone', listId: lid });
      shoppingMsg('Checked items cleared locally — they will be recorded to Pending once you reconnect.', 'info');
      return;
    }
    const d = await r.json();
    if (!r.ok) throw new Error(d.detail || d.message || r.statusText);
    const n = Number(d.recorded || 0);
    if (n === 0) {
      shoppingMsg('Check off the items you bought first, then tap Record checked.', 'info');
    } else {
      const store = storeLists.find(l => String(l.id) === lid);
      const storeLabel = store ? ` from ${store.name}` : '';
      const noun = n === 1 ? '1 item' : `${n} items`;
      shoppingMsg(
        `<i class="bi bi-check-circle me-1"></i>Recorded <strong>${PR.esc(noun)}</strong>${PR.esc(storeLabel)} to Pending.`
        + ' <a href="ui/pending" class="alert-link ms-2">Review Pending &rarr;</a>',
        'success',
        true,
      );
    }
  } catch (e) {
    if (isNetworkFailure(e, null)) {
      setOffline(true);
      enqueueOfflineOp({ op: 'recordDone', listId: lid });
      shoppingMsg('Checked items cleared locally — they will be recorded to Pending once you reconnect.', 'info');
      return;
    }
    shoppingMsg('Could not record checked items. ' + shoppingReason(e));
  }
  await load();
}

async function clearDone(listId) {
  const lid = String(listId || '');
  if (shouldQueueOffline(null)) {
    enqueueOfflineOp({ op: 'clearDone', listId: lid });
    shoppingMsg('');
    return;
  }
  try {
    const r = await fetchWithTimeout('mealie/shopping/clear-done', {
      method: 'POST', headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({list_id: lid}),
    });
    if (isNetworkFailure(null, r)) {
      setOffline(true);
      enqueueOfflineOp({ op: 'clearDone', listId: lid });
      shoppingMsg('');
      return;
    }
    if (!r.ok) throw new Error(await prErrText(r));
    shoppingMsg('');
    load();
  } catch (e) {
    if (isNetworkFailure(e, null)) {
      setOffline(true);
      enqueueOfflineOp({ op: 'clearDone', listId: lid });
      shoppingMsg('');
      return;
    }
    shoppingMsg('Could not clear the checked items. ' + shoppingReason(e));
    load();
  }
}

// ── Per-Store Interactive Autocomplete ───────────────────────────────────────
function getAc(listId) {
  const k = String(listId);
  if (!acState[k]) acState[k] = { timer: null, seq: 0, matches: [], idx: -1 };
  return acState[k];
}

function closeAc(listId) {
  const st = getAc(listId);
  clearTimeout(st.timer);
  st.matches = [];
  st.idx = -1;
  const menu = document.getElementById('ac-menu-' + listId);
  const input = document.getElementById('add-input-' + listId);
  if (menu) { menu.classList.add('d-none'); menu.innerHTML = ''; }
  if (input) input.setAttribute('aria-expanded', 'false');
}

function closeAllAc() {
  Object.keys(acState).forEach(closeAc);
}

function renderAc(listId) {
  const st = getAc(listId);
  const menu = document.getElementById('ac-menu-' + listId);
  const input = document.getElementById('add-input-' + listId);
  if (!menu || !input) return;
  if (!st.matches.length) {
    menu.classList.add('d-none');
    menu.innerHTML = '';
    input.setAttribute('aria-expanded', 'false');
    return;
  }
  const lidArg = PR.escAttrJs(String(listId));
  menu.innerHTML = st.matches.map((name, idx) => `
    <button type="button" role="option" aria-selected="${idx === st.idx ? 'true' : 'false'}"
            class="list-group-item list-group-item-action shopping-ac-item ${idx === st.idx ? 'active' : ''}"
            data-on-click="pickForList(${lidArg}, ${PR.escAttrJs(name)})">
      <i class="bi bi-box-seam text-info flex-shrink-0" aria-hidden="true"></i>
      <span class="text-truncate">${PR.esc(name)}</span>
    </button>`).join('');
  menu.classList.remove('d-none');
  input.setAttribute('aria-expanded', 'true');
}

function pickForList(listId, name) {
  closeAc(listId);
  addNoteToList(listId, name);
}

function suggestForList(listId, q) {
  const st = getAc(listId);
  clearTimeout(st.timer);
  q = (q || '').trim();
  if (!q || isOffline) { closeAc(listId); return; }
  const seq = ++st.seq;
  st.timer = setTimeout(async () => {
    try {
      const r = await fetchWithTimeout('mealie/foods/suggest?limit=10&q=' + encodeURIComponent(q), {}, PROBE_TIMEOUT_MS);
      if (!r.ok || seq !== st.seq) return;
      const d = await r.json();
      if (seq !== st.seq) return;
      st.matches = (d.suggestions || []).filter(Boolean);
      st.idx = -1;
      renderAc(listId);
    } catch (_) {}
  }, 120);
}

// Keyboard nav & outside-click close for all per-store autocomplete inputs
document.addEventListener('keydown', (e) => {
  const input = e.target && e.target.dataset && e.target.dataset.acList ? e.target : null;
  if (!input) return;
  const lid = input.dataset.acList;
  const st = getAc(lid);
  if (!st.matches.length) return;
  if (e.key === 'ArrowDown') {
    e.preventDefault();
    st.idx = (st.idx + 1) % st.matches.length;
    renderAc(lid);
  } else if (e.key === 'ArrowUp') {
    e.preventDefault();
    st.idx = (st.idx <= 0 ? st.matches.length : st.idx) - 1;
    renderAc(lid);
  } else if (e.key === 'Enter' && st.idx >= 0) {
    e.preventDefault();
    pickForList(lid, st.matches[st.idx]);
  } else if (e.key === 'Escape') {
    closeAc(lid);
  }
});

document.addEventListener('click', (e) => {
  const wrap = e.target.closest ? e.target.closest('[data-ac-wrap]') : null;
  if (!wrap) {
    closeAllAc();
  } else {
    const keepId = wrap.dataset.acWrap;
    Object.keys(acState).forEach(lid => { if (lid !== keepId) closeAc(lid); });
  }
});

async function persistItemOrder(listId) {
  if (isOffline) {
    shoppingMsg('Reordering items requires a connection to your Pantry Pal server.', 'info');
    applyLocalViewAndRender();
    return;
  }
  const lst = storeLists.find(l => String(l.id) === String(listId));
  if (!lst) return;
  const order = (lst.items || []).map(i => String(i.id));
  try {
    const r = await fetchWithTimeout('mealie/shopping/items/order', {
      method: 'PUT',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({list_id: String(listId), order}),
    });
    if (isNetworkFailure(null, r)) {
      setOffline(true);
      shoppingMsg('Reordering items requires a connection to your Pantry Pal server.', 'info');
      applyLocalViewAndRender();
      return;
    }
    if (!r.ok) throw new Error(await prErrText(r));
    shoppingMsg('');
  } catch (e) {
    if (isNetworkFailure(e, null)) {
      setOffline(true);
      shoppingMsg('Reordering items requires a connection to your Pantry Pal server.', 'info');
      applyLocalViewAndRender();
    } else {
      shoppingMsg('Could not save item order. ' + shoppingReason(e));
      await load();
    }
  }
}

// ── Unified Pointer Events Drag-and-Drop (Within-List Reorder + Cross-Store + Store Reorder) ─
let drag = null;

function hitUnderPoint(x, y, selector) {
  const els = document.elementsFromPoint ? document.elementsFromPoint(x, y) : [];
  for (let i = 0; i < els.length; i++) {
    const match = els[i].closest ? els[i].closest(selector) : null;
    if (match) return match;
  }
  return null;
}

function clearDropTargets() {
  document.querySelectorAll('.shop-drop-target').forEach(el => el.classList.remove('shop-drop-target'));
  document.querySelectorAll('.shop-drop-before').forEach(el => el.classList.remove('shop-drop-before'));
  document.querySelectorAll('.shop-drop-after').forEach(el => el.classList.remove('shop-drop-after'));
}

function ensureDragGhost() {
  let g = document.querySelector('.shop-drag-ghost');
  if (!g) {
    g = document.createElement('div');
    g.className = 'shop-drag-ghost';
    document.body.appendChild(g);
  }
  return g;
}

function removeDragGhost() {
  const g = document.querySelector('.shop-drag-ghost');
  if (g) g.remove();
}

(function bindBoardDrag() {
  const board = document.getElementById('shopping-board');
  const tabsBar = document.getElementById('store-tabs');
  if (!board) return;

  function startPointerDrag(e) {
    if (e.button !== undefined && e.button !== 0) return;
    const itemGrip = e.target.closest ? e.target.closest('[data-drag-item]') : null;
    const listGrip = e.target.closest ? e.target.closest('[data-drag-list]') : null;
    if (!itemGrip && !listGrip) return;

    if (itemGrip) {
      const itemId = itemGrip.dataset.dragItem;
      const item = itemsById[String(itemId)];
      if (!item) return;
      const rowEl = itemGrip.closest('.shop-item-row');
      drag = {
        kind: 'item',
        pointerId: e.pointerId,
        itemId: String(itemId),
        fromListId: String(item.list_id),
        targetListId: String(item.list_id),
        dropRowId: null,
        dropAfter: false,
        label: itemLabel(item),
        sourceEl: rowEl,
        startX: e.clientX,
        startY: e.clientY,
        moved: false,
      };
    } else if (listGrip) {
      const listId = listGrip.dataset.dragList;
      const lst = storeLists.find(l => String(l.id) === String(listId));
      if (!lst) return;
      const cardEl = listGrip.closest('.shop-store-card');
      drag = {
        kind: 'list',
        pointerId: e.pointerId,
        listId: String(listId),
        targetListId: String(listId),
        label: lst.name,
        sourceEl: cardEl,
        startX: e.clientX,
        startY: e.clientY,
        moved: false,
      };
    }
    if (e.target.setPointerCapture) {
      try { e.target.setPointerCapture(e.pointerId); } catch (_) {}
    }
    e.preventDefault();
  }

  board.addEventListener('pointerdown', startPointerDrag);

  window.addEventListener('pointermove', (e) => {
    if (!drag || e.pointerId !== drag.pointerId) return;
    if (!drag.moved) {
      if (Math.hypot(e.clientX - drag.startX, e.clientY - drag.startY) < 6) return;
      drag.moved = true;
      if (drag.sourceEl) {
        drag.sourceEl.classList.add(drag.kind === 'item' ? 'shop-dragging-item' : 'shop-dragging-card');
      }
    }

    clearDropTargets();

    if (drag.kind === 'item') {
      drag.dropRowId = null;
      drag.dropAfter = false;
      // 1. Check store pill tabs first (lets you drag items across stores even in focused single-store mode!)
      const tab = tabsBar ? hitUnderPoint(e.clientX, e.clientY, '[data-store-tab]') : null;
      if (tab) {
        const tabId = tab.dataset.storeTab;
        drag.targetListId = tabId;
        if (tabId !== drag.fromListId) tab.classList.add('shop-drop-target');
      } else {
        // 2. Check specific item row for within-list or cross-list insertion position
        const row = hitUnderPoint(e.clientX, e.clientY, '.shop-item-row');
        const card = hitUnderPoint(e.clientX, e.clientY, '[data-store-card]');
        if (row && row.dataset.itemId !== drag.itemId) {
          const rect = row.getBoundingClientRect();
          const after = e.clientY >= (rect.top + rect.height / 2);
          drag.targetListId = row.dataset.listId;
          drag.dropRowId = row.dataset.itemId;
          drag.dropAfter = after;
          row.classList.add(after ? 'shop-drop-after' : 'shop-drop-before');
          if (card && card.dataset.storeCard !== drag.fromListId) {
            card.classList.add('shop-drop-target');
          }
        } else if (card) {
          const overId = card.dataset.storeCard;
          drag.targetListId = overId;
          if (overId !== drag.fromListId) card.classList.add('shop-drop-target');
        } else {
          drag.targetListId = drag.fromListId;
        }
      }
    } else if (drag.kind === 'list') {
      const card = hitUnderPoint(e.clientX, e.clientY, '[data-store-card]');
      if (card) {
        const overId = card.dataset.storeCard;
        drag.targetListId = overId;
        if (overId !== drag.listId) card.classList.add('shop-drop-target');
      } else {
        drag.targetListId = drag.listId;
      }
    }

    const ghost = ensureDragGhost();
    ghost.textContent = drag.label;
    ghost.style.left = e.clientX + 'px';
    ghost.style.top = e.clientY + 'px';
  });

  async function finishDrag(e) {
    if (!drag || e.pointerId !== drag.pointerId) return;
    const state = drag;
    drag = null;

    clearDropTargets();
    removeDragGhost();
    if (state.sourceEl) {
      state.sourceEl.classList.remove('shop-dragging-item', 'shop-dragging-card');
    }
    if (!state.moved) return;

    if (state.kind === 'item') {
      const src = storeLists.find(l => String(l.id) === state.fromListId);
      const dst = storeLists.find(l => String(l.id) === state.targetListId);
      if (!src || !dst) return;
      const fromIdx = src.items.findIndex(i => String(i.id) === state.itemId);
      if (fromIdx < 0) return;

      if (state.targetListId === state.fromListId) {
        // Reorder within the same store
        if (!state.dropRowId || state.dropRowId === state.itemId) return;
        const [movedItem] = src.items.splice(fromIdx, 1);
        let toIdx = src.items.findIndex(i => String(i.id) === state.dropRowId);
        if (toIdx < 0) {
          src.items.splice(fromIdx, 0, movedItem);
          return;
        }
        if (state.dropAfter) toIdx += 1;
        src.items.splice(toIdx, 0, movedItem);
        renderBoard();
        await persistItemOrder(state.fromListId);
      } else {
        // Move to a different store (at specific row position if dropped on one)
        const [movedItem] = src.items.splice(fromIdx, 1);
        movedItem.list_id = state.targetListId;
        if (state.dropRowId) {
          let toIdx = dst.items.findIndex(i => String(i.id) === state.dropRowId);
          if (toIdx >= 0) {
            if (state.dropAfter) toIdx += 1;
            dst.items.splice(toIdx, 0, movedItem);
          } else {
            dst.items.push(movedItem);
          }
        } else {
          dst.items.push(movedItem);
        }
        renderBoard();
        if (shouldQueueOffline(state.itemId)) {
          enqueueOfflineOp({ op: 'move', id: String(state.itemId), targetListId: String(state.targetListId) });
          shoppingMsg('');
          return;
        }
        try {
          const r = await fetchWithTimeout('mealie/shopping/items/' + encodeURIComponent(state.itemId) + '/move', {
            method: 'POST',
            headers: {'Content-Type': 'application/json'},
            body: JSON.stringify({list_id: state.targetListId}),
          });
          if (isNetworkFailure(null, r)) {
            setOffline(true);
            enqueueOfflineOp({ op: 'move', id: String(state.itemId), targetListId: String(state.targetListId) });
            shoppingMsg('');
            return;
          }
          if (!r.ok) throw new Error(await prErrText(r));
          if (state.dropRowId) await persistItemOrder(state.targetListId);
          shoppingMsg('');
        } catch (err) {
          if (isNetworkFailure(err, null)) {
            setOffline(true);
            enqueueOfflineOp({ op: 'move', id: String(state.itemId), targetListId: String(state.targetListId) });
            shoppingMsg('');
            return;
          }
          shoppingMsg('Could not move ' + state.label + '. ' + shoppingReason(err));
          await load();
        }
      }
    } else if (state.kind === 'list' && state.targetListId && state.targetListId !== state.listId) {
      const fromIdx = storeLists.findIndex(l => String(l.id) === state.listId);
      const toIdx = storeLists.findIndex(l => String(l.id) === state.targetListId);
      if (fromIdx >= 0 && toIdx >= 0 && fromIdx !== toIdx) {
        const [movedList] = storeLists.splice(fromIdx, 1);
        storeLists.splice(toIdx, 0, movedList);
        renderBoard();
        await persistStoreOrder();
      }
    }
  }

  window.addEventListener('pointerup', finishDrag);
  window.addEventListener('pointercancel', finishDrag);
})();

// ── Swipe-Left-to-Reveal-Delete in Shopping Mode (Touch + Mouse) ─────────────
(function bindItemSwipe() {
  const board = document.getElementById('shopping-board');
  if (!board) return;
  const REVEAL_W = 84;
  let swipe = null;
  let suppressClickUntil = 0;

  function closeOtherSwipes(exceptRow) {
    document.querySelectorAll('.shop-item-swipeable.shop-swiped-open').forEach(r => {
      if (r !== exceptRow) {
        r.classList.remove('shop-swiped-open');
        const c = r.querySelector('.shop-swipe-content');
        const bg = r.querySelector('.shop-swipe-bg');
        if (c) c.style.transform = '';
        if (bg) bg.style.width = '';
      }
    });
  }

  board.addEventListener('pointerdown', (e) => {
    if (editMode) return;
    if (e.button !== undefined && e.button !== 0) return;
    if (e.target.closest && e.target.closest('a')) return;
    const content = e.target.closest ? e.target.closest('.shop-swipe-content') : null;
    if (!content) return;
    const row = content.closest('.shop-item-swipeable');
    if (!row) return;
    const bg = row.querySelector('.shop-swipe-bg');

    const alreadyOpen = row.classList.contains('shop-swiped-open');
    closeOtherSwipes(row);

    swipe = {
      pointerId: e.pointerId,
      row,
      content,
      bg,
      startX: e.clientX,
      startY: e.clientY,
      baseOffset: alreadyOpen ? -REVEAL_W : 0,
      offset: alreadyOpen ? -REVEAL_W : 0,
      locked: null, // 'x' | 'y'
    };
  });

  window.addEventListener('pointermove', (e) => {
    if (!swipe || e.pointerId !== swipe.pointerId) return;
    const dx = e.clientX - swipe.startX;
    const dy = e.clientY - swipe.startY;
    if (!swipe.locked) {
      if (Math.hypot(dx, dy) < 8) return;
      if (Math.abs(dy) > Math.abs(dx)) {
        // Vertical scroll: abort swipe immediately
        swipe = null;
        return;
      }
      swipe.locked = 'x';
      swipe.row.classList.add('shop-swiping');
    }
    const next = Math.max(-REVEAL_W - 8, Math.min(0, swipe.baseOffset + dx));
    swipe.offset = next;
    swipe.content.style.transform = `translateX(${next}px)`;
    if (swipe.bg) swipe.bg.style.width = `${Math.max(0, -next)}px`;
  });

  function endSwipe(e) {
    if (!swipe || e.pointerId !== swipe.pointerId) return;
    const st = swipe;
    swipe = null;
    st.row.classList.remove('shop-swiping');

    if (st.locked !== 'x') {
      // Quick tap on an already-open row closes it instead of toggling checkbox
      if (st.baseOffset < 0) {
        st.row.classList.remove('shop-swiped-open');
        st.content.style.transform = '';
        if (st.bg) st.bg.style.width = '';
        suppressClickUntil = Date.now() + 300;
      }
      return;
    }

    suppressClickUntil = Date.now() + 300;
    const open = st.offset <= -REVEAL_W * 0.42;
    st.content.style.transform = '';
    if (st.bg) st.bg.style.width = '';
    st.row.classList.toggle('shop-swiped-open', open);
  }

  window.addEventListener('pointerup', endSwipe);
  window.addEventListener('pointercancel', endSwipe);

  // Prevent a finished swipe gesture from also triggering the checkbox click
  board.addEventListener('click', (e) => {
    if (Date.now() < suppressClickUntil) {
      e.preventDefault();
      e.stopPropagation();
    }
  }, true);

  document.addEventListener('pointerdown', (e) => {
    if (!e.target.closest || !e.target.closest('.shop-item-swipeable')) {
      closeOtherSwipes(null);
    }
  });
})();

// ── Restock Suggestions & Running Low ────────────────────────────────────────
async function loadSuggestions() {
  if (isOffline) return;
  const card = document.getElementById('suggestions-card');
  const el = document.getElementById('suggestions');
  if (!card || !el) return;
  try {
    const r = await fetchWithTimeout('grocy/suggestions', {}, PROBE_TIMEOUT_MS);
    if (!r.ok) return;
    const data = await r.json();
    if (!data.items || !data.items.length) return;
    card.classList.remove('d-none');
    el.innerHTML = data.items.map(s => `
      <div class="list-group-item d-flex align-items-center justify-content-between">
        <span class="small">${PR.esc(s.product_name)}
          <span class="text-secondary ms-1">(used ${s.consume_count}x / ${s.days}d)</span>
        </span>
        <button class="btn btn-sm btn-outline-primary btn-icon"
                data-on-click="addSuggestion(${PR.escAttrJs(s.product_name)})"
                title="Add to list">
          <i class="bi bi-plus-lg"></i>
        </button>
      </div>`).join('');
  } catch (_) {}
}

function runoutText(days) {
  if (days <= 0) return 'about to run out';
  if (days === 1) return 'about 1 day left';
  return 'about ' + days + ' days left';
}

async function loadRunout() {
  if (isOffline) return;
  const card = document.getElementById('runout-card');
  const el = document.getElementById('runout');
  if (!card || !el) return;
  try {
    const r = await fetchWithTimeout('grocy/runout', {}, PROBE_TIMEOUT_MS);
    if (!r.ok) return;
    const data = await r.json();
    if (!data.items || !data.items.length) return;
    card.classList.remove('d-none');
    el.innerHTML = data.items.map(s => `
      <div class="list-group-item d-flex align-items-center justify-content-between">
        <span class="small">${PR.esc(s.product_name)}
          <span class="text-secondary ms-1">(${runoutText(s.days_left)})</span>
        </span>
        <button class="btn btn-sm btn-outline-primary btn-icon"
                data-on-click="addSuggestion(${PR.escAttrJs(s.product_name)})"
                title="Add to list">
          <i class="bi bi-plus-lg"></i>
        </button>
      </div>`).join('');
  } catch (_) {}
}

async function addSuggestion(name) {
  const sel = document.getElementById('suggestions-store-select');
  const targetListId = (sel && sel.value) || (storeLists[0] && String(storeLists[0].id)) || '';
  if (shouldQueueOffline(null)) {
    enqueueOfflineOp({ op: 'add', tempId: makeLocalId(), listId: String(targetListId), note: String(name || '').trim() });
    shoppingMsg('');
    return;
  }
  try {
    const r = await fetchWithTimeout('mealie/shopping/items', {
      method: 'POST', headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({list_id: targetListId, note: name}),
    });
    if (isNetworkFailure(null, r)) {
      setOffline(true);
      enqueueOfflineOp({ op: 'add', tempId: makeLocalId(), listId: String(targetListId), note: String(name || '').trim() });
      shoppingMsg('');
      return;
    }
    if (!r.ok) throw new Error(await prErrText(r));
    shoppingMsg('');
    load();
  } catch (e) {
    if (isNetworkFailure(e, null)) {
      setOffline(true);
      enqueueOfflineOp({ op: 'add', tempId: makeLocalId(), listId: String(targetListId), note: String(name || '').trim() });
      shoppingMsg('');
      return;
    }
    shoppingMsg('Could not add ' + name + '. ' + shoppingReason(e));
    load();
  }
}

if (IS_GROCY) { loadSuggestions(); loadRunout(); }

// ── Receipt Price Capture (AI) ───────────────────────────────────────────────
let receiptItems = [];
let receiptPollTimer = null;

function receiptStatus(html, kind) {
  const el = document.getElementById('receipt-status');
  el.className = 'alert alert-' + (kind || 'info') + ' py-2 mb-2';
  el.innerHTML = html;
}

function showReceiptDismiss(show) {
  document.getElementById('receipt-dismiss').classList.toggle('d-none', !show);
}

let receiptTick = null;
function startReceiptPolling() {
  if (receiptPollTimer) return;
  if (!receiptTick) receiptTick = PR.poller(checkReceiptStatus);
  receiptPollTimer = setInterval(() => { if (!document.hidden) receiptTick(); }, 5000);
}

function stopReceiptPolling() {
  if (receiptPollTimer) { clearInterval(receiptPollTimer); receiptPollTimer = null; }
}

function showReceiptReading(message) {
  document.getElementById('receipt-card').classList.remove('d-none');
  document.getElementById('receipt-review').classList.add('d-none');
  showReceiptDismiss(false);
  receiptStatus('<i class="bi bi-hourglass-split me-1"></i>' +
    PR.esc(message || 'Reading your receipt. This takes a minute or two. You can leave this page.'));
}

async function receiptSelected(input) {
  const file = input.files[0];
  input.value = '';
  if (!file) return;
  if (isOffline) {
    shoppingMsg('Reading a receipt requires a connection to your Pantry Pal server.', 'info');
    return;
  }
  document.getElementById('receipt-card').classList.remove('d-none');
  document.getElementById('receipt-review').classList.add('d-none');
  showReceiptDismiss(false);
  document.getElementById('receipt-btn').disabled = true;
  receiptStatus('Sending the photo…');
  const fd = new FormData();
  fd.append('file', file);
  try {
    const r = await fetch('receipt/analyze', { method: 'POST', body: fd });
    const data = await r.json();
    if (!r.ok) throw new Error(data.detail || r.statusText);
    showReceiptReading(data.message);
    startReceiptPolling();
  } catch (e) {
    receiptStatus('Could not read the receipt. ' + PR.esc(shoppingReason(e)), 'danger');
    showReceiptDismiss(true);
  } finally {
    document.getElementById('receipt-btn').disabled = false;
  }
}

async function checkReceiptStatus(signal) {
  let data = null;
  try {
    const r = await fetch('receipt/status', { cache: 'no-store', signal });
    if (!r.ok) return;
    data = await r.json();
  } catch (_) { return; }
  if (data.status === 'pending') {
    showReceiptReading(data.message);
    startReceiptPolling();
    return;
  }
  stopReceiptPolling();
  if (data.status === 'ready') {
    document.getElementById('receipt-card').classList.remove('d-none');
    renderReceiptReview(data);
  } else if (data.status === 'failed') {
    document.getElementById('receipt-card').classList.remove('d-none');
    document.getElementById('receipt-review').classList.add('d-none');
    receiptStatus(PR.esc(data.message || 'The receipt could not be read.'), 'warning');
    showReceiptDismiss(true);
  } else {
    closeReceiptCard();
  }
}

function renderReceiptReview(data) {
  receiptItems = data.items || [];
  showReceiptDismiss(false);
  if (!receiptItems.length) {
    receiptStatus('No priced items could be read from that photo. Try a sharper, straight-on shot.', 'warning');
    showReceiptDismiss(true);
    return;
  }
  document.getElementById('receipt-status').classList.add('d-none');
  document.getElementById('receipt-store').textContent =
    data.store ? 'Receipt from ' + data.store : 'Store name not readable on this receipt.';
  document.getElementById('receipt-rows').innerHTML = receiptItems.map((it, idx) => {
    const usable = it.product_id && it.price;
    const price = it.price ? Number(it.price).toFixed(2) : null;
    const target = it.product_id
      ? '<i class="bi bi-arrow-right mx-1"></i>' + PR.esc(it.product_name)
      : '<span class="text-secondary ms-1">(no match in your pantry)</span>';
    return `
    <label class="list-group-item d-flex align-items-center gap-2 ${usable ? '' : 'opacity-50'}">
      <input class="form-check-input receipt-check" type="checkbox" data-idx="${idx}"
             ${usable ? 'checked' : 'disabled'}>
      <span class="flex-grow-1">${PR.esc(it.name)}${target}</span>
      <span class="${price ? '' : 'text-secondary'}">${price ? price : 'no price'}</span>
    </label>`;
  }).join('');
  document.getElementById('receipt-review').classList.remove('d-none');
}

async function applyReceiptPrices() {
  const pairs = [...document.querySelectorAll('.receipt-check:checked')].map(cb => {
    const it = receiptItems[Number(cb.dataset.idx)];
    return { product_id: it.product_id, price: it.price, name: it.name };
  });
  if (!pairs.length) {
    receiptStatus('Nothing is checked, so there is nothing to apply.', 'warning');
    return;
  }
  const btn = document.getElementById('receipt-apply-btn');
  btn.disabled = true;
  try {
    const r = await fetch('receipt/apply', {
      method: 'POST', headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({ pairs }),
    });
    const data = await r.json();
    if (!r.ok) throw new Error(data.detail || r.statusText);
    document.getElementById('receipt-review').classList.add('d-none');
    receiptItems = [];
    let html = `Recorded <strong>${data.applied}</strong> price(s).`;
    if (data.failed && data.failed.length) {
      html += '<ul class="mb-0 mt-1">' + data.failed.map(f =>
        `<li>${PR.esc(f.name)}: ${PR.esc(f.reason)}</li>`).join('') + '</ul>';
    }
    receiptStatus(html, data.failed && data.failed.length ? 'warning' : 'success');
    showReceiptDismiss(true);
  } catch (e) {
    receiptStatus('Could not apply the prices. ' + PR.esc(shoppingReason(e)), 'danger');
  } finally {
    btn.disabled = false;
  }
}

async function dismissReceipt() {
  stopReceiptPolling();
  try { await fetch('receipt/dismiss', { method: 'POST' }); } catch (_) {}
  closeReceiptCard();
}

function closeReceiptCard() {
  stopReceiptPolling();
  document.getElementById('receipt-card').classList.add('d-none');
  document.getElementById('receipt-review').classList.add('d-none');
  showReceiptDismiss(false);
  receiptItems = [];
}

if (SHOPPING_DATA.ai) checkReceiptStatus();

// Paint cached snapshot + any queued offline edits immediately so the shopping
// list is usable right away even away from home Wi-Fi, then sync/refresh live.
if (serverSnapshot && serverSnapshot.lists.length) {
  defaultListId = serverSnapshot.defaultListId || (serverSnapshot.lists[0] && String(serverSnapshot.lists[0].id)) || '';
  storeLists = applyOfflineQueue(serverSnapshot.lists, offlineQueue);
  renderBoard();
  if (offlineQueue.length > 0 || (typeof navigator !== 'undefined' && navigator.onLine === false)) {
    renderOfflineBanner();
  }
}

load();
