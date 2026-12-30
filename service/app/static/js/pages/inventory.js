// Inventory page (templates/inventory.html).
// Whether label printing is turned on (FoodAssistant-fb8x). When off, no print
// affordance renders at all, so the feature is invisible until enabled.
const INVENTORY_DATA = JSON.parse(document.getElementById('inventory-data').textContent);
const PRINTING_ENABLED = INVENTORY_DATA.printing_enabled;
// A tablet in the wall tablet profile (static/css/wall.css): each row has two
// actions with their names on them, Used it and Edit, and More for the rest.
const WALL = document.documentElement.getAttribute('data-profile') === 'wall';

// Panels (built-in + custom + "other"), injected from the server-side registry.
const PANELS = INVENTORY_DATA.panels;
const PANEL_KEYS = PANELS.map(c => c.key);
const BUCKET_LABELS = Object.fromEntries(PANELS.map(c => [c.key, c.label]));

// Simulation view state (empty = live inventory; YYYY-MM-DD > today = simulated)
let simTargetDate = '';
let simMode = false;

function localTodayIso() {
  const d = new Date();
  const m = d.getMonth() + 1;
  const day = d.getDate();
  return `${d.getFullYear()}-${m < 10 ? '0' + m : m}-${day < 10 ? '0' + day : day}`;
}

function prettySimDate(iso) {
  if (!iso) return '';
  const d = new Date(`${iso}T00:00:00`);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' });
}

const URGENCY_BADGE = {
  expired: ['badge-expired', '⚠ Expired'],
  today:   ['badge-today',   'Expires today'],
  '3d':    ['badge-3d',      null],  // filled dynamically
  '7d':    ['badge-7d',      null],
  ok:      ['badge-ok',      null],
  unknown: ['badge-unknown', 'No date'],
};

// The best-by date Grocy gives stock that never expires.
const NEVER_EXPIRES = '2999-12-31';

function expiryBadge(item) {
  // Counted in days, stock that never expires would read several hundred
  // thousand of them.
  if (item.best_before_date === NEVER_EXPIRES) {
    return '<span class="expiry-badge badge-unknown">No expiry</span>';
  }
  const u = item.urgency;
  const cls = (URGENCY_BADGE[u] || URGENCY_BADGE.unknown)[0];
  let label;
  if (u === 'expired') {
    label = `⚠ ${Math.abs(item.days_remaining)}d ago`;
  } else if (u === 'today') {
    label = 'Today';
  } else if (item.days_remaining != null) {
    label = `${item.days_remaining}d`;
  } else {
    label = 'No date';
  }
  const tip = item.best_before_date && item.best_before_date !== NEVER_EXPIRES
    ? `Best by ${shortDate(item.best_before_date)}${item.shelf_life_days ? ` (est. ${item.shelf_life_days}d shelf life)` : ''}`
    : '';
  return `<span class="expiry-badge ${cls}"${tip ? ` title="${PR.esc(tip)}"` : ''}>${label}</span>`;
}

// A best-by date as "Oct 24", in the browser's own language. The year joins
// it only for a date more than 300 days away, so a freezer date next autumn
// does not read as this autumn's.
function shortDate(iso) {
  const day = new Date(`${iso}T00:00:00`);
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const opts = { month: 'short', day: 'numeric' };
  if (Math.abs(Math.round((day - today) / 86400000)) > 300) opts.year = 'numeric';
  return day.toLocaleDateString(undefined, opts);
}

// How much of a row's stock has one best-by date, the amount written the way
// the row's own is: "2 by Oct 24", "1 with no date", "3 with no expiry".
function bestByPart(entry) {
  const n = entry.amount % 1 === 0 ? entry.amount : entry.amount.toFixed(1);
  if (!entry.best_before_date) return `${n} with no date`;
  if (entry.best_before_date === NEVER_EXPIRES) return `${n} with no expiry`;
  return `${n} by ${shortDate(entry.best_before_date)}`;
}

// The line under the name of a row whose stock has more than one best-by
// date, earliest first. The first three show and the rest are counted; the
// title lists them all. Screen readers hear a comma where the dot is, and a
// line that wraps on a phone breaks between dates, never inside one.
function bestByLine(dates) {
  const parts = dates.map(bestByPart);
  const sep = '<span aria-hidden="true"> · </span><span class="visually-hidden">, </span>';
  let shown = parts.slice(0, 3).map(p => `<span class="text-nowrap">${PR.esc(p)}</span>`).join(sep);
  if (parts.length > 3) shown += ` <span class="text-nowrap">+${parts.length - 3} more</span>`;
  return `<div class="item-dates" title="${PR.esc(parts.join(' · '))}">`
    + '<i class="bi bi-calendar3 me-1" aria-hidden="true"></i>'
    + `<span class="visually-hidden">Best-by dates: </span>${shown}</div>`;
}

// The date of a row of one best-by date in words, for the names of its
// buttons, the windows they open and the question before Mark all consumed.
function bestByWords(bestBy) {
  if (bestBy === 'none') return 'with no best-by date';
  if (bestBy === NEVER_EXPIRES) return 'that never expires';
  return `best by ${shortDate(bestBy)}`;
}

// The row's unit, plural unless the amount as shown is one ("12 Units",
// "1 Unit"), so 0.999 shown as "1.0" reads "1.0 Unit", not "1.0 Units".
function unitLabel(item) {
  return (Number(amountText(item.amount)) === 1 ? item.unit : item.unit_plural || item.unit) || '';
}

// Generic count units where a single unit (0/1 default) is omitted on rows.
const _DEFAULT_UNITS = new Set(['', 'unit', 'units', 'piece', 'pieces', 'item', 'items']);

function rowQtyHtml(item, bbd) {
  const amtStr = amountText(item.amount);
  const unitLow = String(item.unit || '').trim().toLowerCase();
  if (Number(amtStr) === 1 && _DEFAULT_UNITS.has(unitLow)) return '';
  const titleAttr = (bbd && item.product_amount != null)
    ? ` title="${amountText(item.product_amount)} in all"`
    : '';
  return `<span class="item-qty"${titleAttr}>${amtStr}${item.unit ? ' ' + PR.esc(unitLabel(item)) : ''}</span>`;
}

// An amount written the way a row writes its own: whole, or to one decimal.
function amountText(x) {
  const n = Number(x) || 0;
  return n % 1 === 0 ? n : n.toFixed(1);
}


function renderPanel(panelId, countId, items, bucket) {
  const el = document.getElementById(panelId);
  const cnt = document.getElementById(countId);
  const showAdded = document.getElementById('sortSelect').value.startsWith('added');
  cnt.textContent = items.length;
  if (items.length === 0) {
    el.innerHTML = '<div class="panel-empty"><i class="bi bi-check-circle text-success me-1"></i>Empty</div>';
    return;
  }
  // Only show a row's Grocy location subtitle when it adds information:
  // in the catch-all "other" bucket (e.g. Spice Rack), or when a panel holds
  // items from more than one distinct Grocy location.
  const distinctLocs = new Set(
    items.map(i => (i.location_name || '').trim().toLowerCase()).filter(Boolean)
  );
  const showLocSubtitle = bucket === 'other' || distinctLocs.size > 1;
  el.innerHTML = items.map(item => {
    const loc = item.location_id || null;
    const where = showLocSubtitle ? rowPlace(item, bucket) : '';
    const showLoc = !!where;
    const isProjected = simMode && (item.sim_source === 'shopping_trip' || item.sim_source === 'automation');
    const isSimExpired = simMode && item.urgency === 'expired';
    const simSourceHtml = isProjected
      ? `<div class="inv-sim-source"><i class="bi bi-cart3" aria-hidden="true"></i>${PR.esc(item.sim_store || 'Trip')} · ${PR.esc(shortDate(item.sim_trip_date))}`
        + (item.sim_source === 'automation' ? '<i class="bi bi-arrow-repeat text-info ms-1" title="Added by Shopping Automation"></i>' : '')
        + '</div>'
      : '';
    // A row of one best-by date hands that date to every button, and the
    // buttons' names and tooltips say it ("Use one Milk, best by Oct 25").
    // Mid-sentence the date closes with a comma ("Mark Milk, best by Oct 25,
    // consumed").
    const bbd = rowBestBy(item);
    const bbdArg = bbd ? PR.escAttrJs(bbd) : 'null';
    const named = bbd ? `${item.name}, ${bestByWords(bbd)}` : item.name;
    const namedMid = bbd ? `${named},` : named;
    const rid = item.sim_row_id || (isSimExpired ? `sim-exp-${item.product_id || 'x'}-${loc || 'none'}-${item.best_before_date || 'none'}` : rowId(item.product_id, loc, bbd));
    const otherLocs = isSimExpired ? [] : otherLocationsFor(item.product_id, loc, bucket);
    const alsoInHtml = otherLocs.length
      ? `<div class="item-also-in" title="Also stored in: ${PR.esc(formatOtherLocations(otherLocs))}"><i class="bi bi-layers me-1" aria-hidden="true"></i>Also ${PR.esc(formatOtherLocations(otherLocs))}</div>`
      : '';
    const rowCls = 'item-row'
      + (!simMode ? ' inv-row-tappable' : '')
      + (isSimExpired ? ' inv-sim-row-expired' : (isProjected ? ' inv-sim-row-projected' : ''));
    return `
    <div class="${rowCls}" id="${PR.esc(rid)}" draggable="${simMode ? 'false' : 'true'}"
         data-product-id="${item.product_id || ''}" data-location-id="${loc || ''}"${bbd ? ` data-best-by="${PR.esc(bbd)}"` : ''}
         data-bucket="${bucket}" data-name="${PR.esc(item.name)}"
         data-search="${PR.esc(searchKey(item.name))}" data-group="${PR.esc(groupKey(item))}"
         ${simMode ? '' : `role="button" tabindex="0" aria-label="Edit ${PR.esc(named)}" data-on-click="openEditModal(${item.product_id}, ${loc}, ${bbdArg})" data-on-enter="openEditModal(${item.product_id}, ${loc}, ${bbdArg})" data-on-dragstart="dragStart(event)" data-on-dragend="dragEnd(event)"`}>
      <div class="item-name">
        <div class="item-name-text" title="${PR.esc(item.name)}${item.added_date ? ', added ' + PR.esc(item.added_date.slice(0,10)) : ''}">${PR.esc(item.name)}</div>
        ${simSourceHtml}
        ${showLoc ? `<div class="item-location"><i class="bi bi-geo-alt me-1"></i>${PR.esc(item.location_name)}</div>` : ''}
        ${alsoInHtml}
        ${item.best_by_dates && item.best_by_dates.length > 1 ? bestByLine(item.best_by_dates) : ''}
      </div>
      ${showAdded && item.added_date ? `<span class="item-qty">${PR.esc(item.added_date.slice(0,10))}</span>` : ''}
      ${rowQtyHtml(item, bbd)}
      ${item.amount_opened > 0 ? `<span class="expiry-badge badge-opened" title="${item.amount_opened % 1 === 0 ? item.amount_opened : item.amount_opened.toFixed(1)} of these ${PR.esc(item.name)} already open">Opened</span>` : ''}
      ${expiryBadge(item)}
      ${simMode ? '' : '<i class="bi bi-chevron-right inv-row-chevron" aria-hidden="true"></i>'}
    </div>
  `;
  }).join('');
}

// Where a row's stock sits, when the panel's name does not already say it.
function rowPlace(item, bucket) {
  const name = item.location_name;
  return name && name.trim().toLowerCase() !== (BUCKET_LABELS[bucket] || '').trim().toLowerCase()
    ? name : '';
}

// A wall tablet's row actions. Used it takes one out of stock (on a row of
// one, that is all of it), Edit opens the same window as the pencil, and More
// opens a window with the rest. Print is not offered there.
function wallRowActions(item, loc, bbdArg, named, where) {
  const name = PR.escAttrJs(item.name);
  const used = item.amount > 0
    ? `useOne(${item.product_id}, ${name}, ${loc}, ${bbdArg})`
    : `consume(${item.product_id}, ${item.amount}, ${name}, ${loc}, ${PR.escAttrJs(where)}, ${bbdArg})`;
  return `<div class="item-actions wall-actions">
      <button class="btn btn-outline-primary wall-act" aria-label="Used it: ${PR.esc(named)}"
              data-on-click="${used}"><i class="bi bi-check2-circle" aria-hidden="true"></i>Used it</button>
      <button class="btn btn-outline-secondary wall-act" aria-label="Edit ${PR.esc(named)}"
              data-on-click="openEditModal(${item.product_id}, ${loc}, ${bbdArg})"><i class="bi bi-pencil" aria-hidden="true"></i>Edit</button>
      <button class="btn btn-outline-secondary wall-act" aria-label="More for ${PR.esc(named)}" aria-haspopup="dialog"
              data-on-click="openRowMore(${item.product_id}, ${loc}, ${bbdArg})"><i class="bi bi-three-dots" aria-hidden="true"></i>More</button>
    </div>`;
}

// More on a wall tablet's row: the row's other actions in one window, each a
// big button with its name on it. The window closes before the action runs,
// so the Move window or the question before Used all of it opens cleanly.
function openRowMore(productId, locationId, bestBy) {
  const item = itemsByRow.get(rowId(productId, locationId, bestBy));
  const modalEl = document.getElementById('rowMoreModal');
  if (!item || !modalEl) return;
  const row = document.getElementById(rowId(productId, locationId, bestBy));
  const where = rowPlace(item, row ? row.dataset.bucket : '');
  document.getElementById('rowMoreName').textContent =
    bestBy ? `${item.name}, ${bestByWords(bestBy)}` : item.name;
  const box = document.getElementById('rowMoreActions');
  box.textContent = '';
  const modal = bootstrap.Modal.getOrCreateInstance(modalEl);
  const add = (icon, text, run) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'btn btn-outline-secondary d-flex align-items-center gap-2';
    b.innerHTML = `<i class="bi ${icon}" aria-hidden="true"></i>`;
    b.appendChild(document.createTextNode(text));
    b.addEventListener('click', () => {
      modalEl.addEventListener('hidden.bs.modal', () => run(), { once: true });
      modal.hide();
    });
    box.appendChild(b);
  };
  add('bi-arrow-left-right', 'Move to another place', () =>
    openMoveModal(productId, item.name, locationId, bestBy, item.amount, unitLabel(item)));
  if (item.amount > 0) {
    add('bi-box2', 'Mark one opened', () => markOpened(productId, item.name, locationId, bestBy));
    add('bi-check2-all', 'Used all of it', () =>
      consume(productId, item.amount, item.name, locationId, where, bestBy));
  }
  modal.show();
}

// A product kept in two Grocy locations has one row per location, so a row is
// addressed by product and location together, and a row of one best-by date
// by that date too.
function rowId(productId, locationId, bestBy) {
  const id = `row-${productId}-${locationId || 'none'}`;
  return bestBy ? `${id}-${bestBy}` : id;
}

// The best-by date a row stands for, on the rows the server gives each date of
// a place that holds more than one: the date, or "none" for stock without one.
// Such a row's buttons send it on, so they only touch that stock. Every other
// row gets null, and its buttons ask exactly what they always have.
function rowBestBy(item) {
  return item.by_date && item.location_id ? (item.best_before_date || 'none') : null;
}

// The rows on the page by row id, so the Edit window opens with the values of
// the row that was clicked: a product kept in two places can have a different
// best-by date in each. Rebuilt on every load, like the rows themselves.
const itemsByRow = new Map();
// Per-product stock grouped by storage location across all live panels so
// rows, the Edit modal, and consume toasts can tell you when more of the same
// item sits in another location (e.g. "Also 2 in Deep Freeze").
const productLocations = new Map();

function itemPlaceLabel(item) {
  const bucket = item.storage_bucket || '';
  if (bucket && bucket !== 'other' && BUCKET_LABELS[bucket]) {
    return BUCKET_LABELS[bucket];
  }
  return item.location_name || BUCKET_LABELS[bucket] || 'Other';
}

function storeItems(items) {
  itemsByRow.clear();
  productLocations.clear();
  items.forEach(i => {
    itemsByRow.set(rowId(i.product_id, i.location_id, rowBestBy(i)), i);
    if (!i.product_id) return;
    if (simMode && i.urgency === 'expired') return;
    const amt = Number(i.amount) || 0;
    if (amt <= 0) return;
    const locKey = i.location_id ? `loc:${i.location_id}` : `bkt:${i.storage_bucket || 'other'}`;
    let byLoc = productLocations.get(i.product_id);
    if (!byLoc) {
      byLoc = new Map();
      productLocations.set(i.product_id, byLoc);
    }
    const existing = byLoc.get(locKey);
    if (existing) {
      existing.amount += amt;
    } else {
      byLoc.set(locKey, {
        locKey,
        locationId: i.location_id || null,
        bucket: i.storage_bucket || 'other',
        label: itemPlaceLabel(i),
        amount: amt,
      });
    }
  });
}

function otherLocationsFor(productId, currentLocationId, currentBucket) {
  const byLoc = productLocations.get(productId);
  if (!byLoc || byLoc.size <= 1) return [];
  const curKey = currentLocationId ? `loc:${currentLocationId}` : `bkt:${currentBucket || 'other'}`;
  const out = [];
  byLoc.forEach(entry => {
    if (entry.locKey === curKey) return;
    if (entry.amount > 0) out.push(entry);
  });
  return out;
}

function formatOtherLocations(others) {
  return (others || []).map(o => `${amountText(o.amount)} in ${o.label}`).join(', ');
}

// A refused row action as an error in the server's own words, keeping the
// reply's status for rowIsStale below.
function refused(r, message) {
  const err = new Error(message);
  err.status = r.status;
  return err;
}

// A row of one best-by date no longer shows what is there once the server
// answers 404 (its stock is gone) or 409 (Grocy cannot act on that stock
// alone), so after the toast the list is read again.
function rowIsStale(e, bestBy) {
  return !!bestBy && (e.status === 404 || e.status === 409);
}

// Edit modal
let editTarget = null;  // { productId, locationId, fromBestBy, shownBestBy, origName, origUnit, origCategory, entriesLoaded }
let editDetailsSeq = 0;
let editEntries = [];   // [{ clientKey, id, amount, best_before_date, location_id, location_name, open, purchased_date, parentKey }]
let editEntrySeq = 0;
let editUnitsList = []; // [{ id, name, name_plural }]

// The template's built-in categories, read once so they stay on offer even
// before a Grocy group of that name exists (saving one creates it).
const BUILTIN_EDIT_CATEGORIES = [...document.getElementById('editCategory').options]
  .map(o => o.value).filter(Boolean);

// The template's help under the date, for a row whose date edit reaches every
// stock entry of the product. A row of one best-by date says its own.
const EDIT_DATE_HELP = document.getElementById('editBestByHelp').textContent;

// Grocy's own product groups (custom ones like Supplements too) join the
// built-ins, so the Edit menu offers every category the filter does.
function fillEditCategories(groupNames) {
  const sel = document.getElementById('editCategory');
  const byKey = new Map();
  [...BUILTIN_EDIT_CATEGORIES, ...groupNames].forEach(name => {
    const key = searchKey(name);
    if (name && !byKey.has(key)) byKey.set(key, name);
  });
  const names = [...byKey.values()].sort((a, b) => a.localeCompare(b));
  sel.innerHTML = '<option value="">(unchanged)</option>'
    + names.map(n => `<option value="${PR.esc(n)}">${PR.esc(n)}</option>`).join('');
}

function setEditError(msg) {
  const el = document.getElementById('editModalErr');
  if (!el) return;
  if (!msg) { el.classList.add('d-none'); el.textContent = ''; return; }
  el.textContent = msg;
  el.classList.remove('d-none');
}

function populateEditUnits(units, currentUnit) {
  const sel = document.getElementById('editUnit');
  const customEl = document.getElementById('editUnitCustom');
  if (!sel) return;
  const seen = new Map();
  (units || []).forEach(u => {
    const nm = String(u.name || '').trim();
    if (nm && !seen.has(nm.toLowerCase())) seen.set(nm.toLowerCase(), nm);
  });
  const cur = String(currentUnit || '').trim();
  if (cur && !seen.has(cur.toLowerCase())) seen.set(cur.toLowerCase(), cur);
  if (!seen.size) seen.set('unit', 'Unit');
  const sorted = [...seen.values()].sort((a, b) => a.localeCompare(b));
  sel.innerHTML = sorted.map(n => `<option value="${PR.esc(n)}">${PR.esc(n)}</option>`).join('')
    + '<option value="__custom__">+ Custom unit…</option>';
  const matched = sorted.find(n => n.toLowerCase() === cur.toLowerCase());
  sel.value = matched || sorted[0];
  if (customEl) {
    customEl.value = '';
    customEl.classList.add('d-none');
  }
}

function editUnitChanged(val) {
  const customEl = document.getElementById('editUnitCustom');
  if (!customEl) return;
  const isCustom = val === '__custom__';
  customEl.classList.toggle('d-none', !isCustom);
  if (isCustom) customEl.focus();
  updateEditEntriesTotal();
}

function resolvedEditUnitName() {
  const sel = document.getElementById('editUnit');
  const customEl = document.getElementById('editUnitCustom');
  if (!sel) return 'Unit';
  if (sel.value === '__custom__') {
    return (customEl && customEl.value.trim()) || 'Unit';
  }
  return sel.value || 'Unit';
}

function editLocationChanged(val) {
  const hint = document.getElementById('editLocationHint');
  if (!hint) return;
  const changed = !!(val && editTarget && val !== editTarget.origBucket);
  hint.classList.toggle('d-none', !changed);
}

function updateEditEntriesTotal() {
  const el = document.getElementById('editEntriesTotal');
  const addLbl = document.getElementById('editAddEntryLabel');
  const remLbl = document.getElementById('editRemoveAllLabel');
  const uName = resolvedEditUnitName();
  if (addLbl) addLbl.textContent = `Add another ${uName}`;
  const total = editEntries.reduce((sum, e) => sum + (e.removed ? 0 : (Number(e.amount) || 0)), 0);
  if (remLbl) {
    if (editTarget && editTarget.otherLocs && editTarget.otherLocs.length && editTarget.locationId) {
      remLbl.textContent = `Remove in ${editTarget.locLabel}`;
    } else {
      remLbl.textContent = total > 1 ? 'Remove all' : 'Remove';
    }
  }
  if (!el) return;
  if (total <= 0) {
    el.className = 'badge rounded-pill text-bg-danger';
    el.textContent = '0 — will remove item';
    return;
  }
  el.className = 'badge rounded-pill text-bg-secondary';
  const unitObj = editUnitsList.find(u => String(u.name || '').toLowerCase() === uName.toLowerCase());
  const plural = unitObj ? (unitObj.name_plural || uName) : (uName.endsWith('s') ? uName : uName + 's');
  const lbl = Number(amountText(total)) === 1 ? uName : plural;
  el.textContent = `${amountText(total)} ${lbl} total`;
}

function renderEditEntries() {
  const listEl = document.getElementById('editEntriesList');
  if (!listEl) return;
  updateEditEntriesTotal();
  if (!editEntries.length) {
    listEl.innerHTML = '<div class="text-secondary small text-center py-2">No open stock entries.</div>';
    return;
  }

  const focusLoc = editTarget && editTarget.locationId ? Number(editTarget.locationId) : null;
  const focusBbd = editTarget && editTarget.fromBestBy ? String(editTarget.fromBestBy) : null;
  const distinctLocs = new Set(editEntries.map(e => e.location_name).filter(Boolean));
  const showLocOnAll = distinctLocs.size > 1;
  const uName = resolvedEditUnitName();
  const unitObj = editUnitsList.find(u => String(u.name || '').toLowerCase() === uName.toLowerCase());
  const plural = unitObj ? (unitObj.name_plural || uName) : (uName.endsWith('s') ? uName : uName + 's');

  listEl.innerHTML = editEntries.map((e, idx) => {
    const isNew = e.id == null;
    const normBbd = e.best_before_date || 'none';
    const isFocused = !isNew && focusLoc && focusBbd
      && Number(e.location_id || 0) === focusLoc && normBbd === focusBbd;
    const amt = Number(e.amount) || 0;

    if (e.removed) {
      const prevAmt = Number(e.prevAmount || amt || 1);
      const uLbl = Number(amountText(prevAmt)) === 1 ? uName : plural;
      const dateBit = e.best_before_date ? ` · exp ${PR.esc(e.best_before_date)}` : '';
      const rsn = e.remove_reason || 'consumed';
      const rBtn = (val, label, activeCls) =>
        `<button type="button" class="btn btn-sm inv-edit-reason-btn ${rsn === val ? activeCls : 'btn-outline-secondary'}" `
        + `aria-pressed="${rsn === val ? 'true' : 'false'}" `
        + `data-on-click="editEntrySetRemoveReason(${idx}, '${val}')">${label}</button>`;
      return `<div class="inv-edit-entry-row inv-edit-entry-removed vstack gap-2" data-edit-idx="${idx}">`
        + `<div class="d-flex align-items-center justify-content-between gap-2">`
        + `<span class="small text-danger fw-semibold"><i class="bi bi-trash3 me-1"></i>Removing ${PR.esc(amountText(prevAmt))} ${PR.esc(uLbl)}${dateBit}</span>`
        + `<button type="button" class="btn btn-sm btn-outline-secondary" data-on-click="editEntryUndoRemove(${idx})">Undo</button>`
        + `</div>`
        + `<div class="inv-edit-reason-group" role="group" aria-label="Removal reason">`
        + rBtn('consumed', 'Consumed', 'btn-warning text-dark')
        + rBtn('spoiled', 'Thrown away', 'btn-danger')
        + rBtn('deleted', 'Deleted (fix)', 'btn-secondary')
        + `</div>`
        + `</div>`;
    }

    const metaBits = [];
    if (showLocOnAll && e.location_name) {
      metaBits.push(`<span class="text-secondary"><i class="bi bi-geo-alt me-1"></i>${PR.esc(e.location_name)}</span>`);
    }
    if (e.open) {
      metaBits.push('<span class="badge text-bg-info text-dark">Opened</span>');
    }
    if (isNew) {
      metaBits.push('<span class="badge text-bg-primary">New</span>');
    }
    const metaHtml = metaBits.length
      ? `<div class="d-flex align-items-center gap-2 flex-wrap mb-2 small">${metaBits.join('')}</div>`
      : '';

    return `<div class="inv-edit-entry-row${isFocused ? ' inv-edit-entry-focus' : ''}" data-edit-idx="${idx}">`
      + metaHtml
      + `<div class="inv-edit-entry-controls">`
      + `<div class="input-group input-group-sm inv-edit-amt-group">`
      + `<button type="button" class="btn btn-outline-secondary" data-on-click="editEntryStepAmount(${idx}, -1)" aria-label="Decrease quantity"><i class="bi bi-dash-lg"></i></button>`
      + `<input type="number" class="form-control text-center" min="0" step="any" inputmode="decimal" value="${amountText(amt)}" aria-label="Quantity" data-on-input="editEntryAmountInput(${idx}, this.value)">`
      + `<button type="button" class="btn btn-outline-secondary" data-on-click="editEntryStepAmount(${idx}, 1)" aria-label="Increase quantity"><i class="bi bi-plus-lg"></i></button>`
      + `</div>`
      + `<div class="input-group input-group-sm inv-edit-date-group">`
      + `<input type="text" class="form-control font-monospace" id="editEntryDateText-${idx}" value="${PR.esc(e.best_before_date || '')}" placeholder="YYYY-MM-DD" autocomplete="off" aria-label="Best by date" data-on-change="editEntryDateTextChange(${idx}, this)">`
      + `<span class="btn btn-outline-secondary inv-date-picker-btn" title="Pick from calendar">`
      + `<i class="bi bi-calendar3" aria-hidden="true"></i>`
      + `<input type="date" class="inv-date-native-overlay" id="editEntryDateNative-${idx}" value="${PR.esc(e.best_before_date || '')}" aria-label="Pick best by date from calendar" data-on-change="editEntryDatePickerChange(${idx}, this.value)">`
      + `</span>`
      + `</div>`
      + `<button type="button" class="btn btn-outline-danger inv-edit-del-btn" data-on-click="editEntryRemove(${idx})" title="Remove entry" aria-label="Remove entry"><i class="bi bi-trash3"></i></button>`
      + `</div>`
      + `</div>`;
  }).join('');
}

function editEntryStepAmount(idx, delta) {
  const e = editEntries[idx];
  if (!e) return;
  const cur = Number(e.amount) || 0;
  const next = Math.round((cur + delta) * 100) / 100;
  if (next <= 0) {
    editEntryRemove(idx);
    return;
  }
  e.amount = next;
  renderEditEntries();
}

function editEntryAmountInput(idx, val) {
  const e = editEntries[idx];
  if (!e) return;
  const parsed = parseFloat(val);
  if (!Number.isFinite(parsed) || parsed < 0) return;
  if (parsed === 0) {
    editEntryRemove(idx);
    return;
  }
  e.amount = parsed;
  updateEditEntriesTotal();
}

function editEntryRemove(idx) {
  const e = editEntries[idx];
  if (!e) return;
  if (e.id == null) {
    editEntries.splice(idx, 1);
  } else {
    e.prevAmount = Number(e.amount) || 1;
    e.removed = true;
    if (!e.remove_reason) e.remove_reason = 'consumed';
  }
  renderEditEntries();
}

function editEntrySetRemoveReason(idx, reason) {
  const e = editEntries[idx];
  if (!e) return;
  e.remove_reason = reason;
  renderEditEntries();
}

function editEntryUndoRemove(idx) {
  const e = editEntries[idx];
  if (!e) return;
  e.removed = false;
  if (!e.amount || Number(e.amount) <= 0) {
    e.amount = e.prevAmount || 1;
  }
  renderEditEntries();
}

function editEntryDateChange(idx, val) {
  const e = editEntries[idx];
  if (!e) return;
  e.best_before_date = String(val || '').trim();
}

function editEntryDateTextChange(idx, inputEl) {
  const e = editEntries[idx];
  if (!e || !inputEl) return;
  const raw = String(inputEl.value || '').trim();
  if (!raw) {
    e.best_before_date = '';
    const nativeEl = document.getElementById(`editEntryDateNative-${idx}`);
    if (nativeEl) nativeEl.value = '';
    inputEl.classList.remove('is-invalid');
    return;
  }
  const iso = parsePastedIsoDate(raw);
  if (!iso) {
    inputEl.classList.add('is-invalid');
    return;
  }
  inputEl.classList.remove('is-invalid');
  inputEl.value = iso;
  e.best_before_date = iso;
  const nativeEl = document.getElementById(`editEntryDateNative-${idx}`);
  if (nativeEl) nativeEl.value = iso;
}

function editEntryDatePickerChange(idx, val) {
  const e = editEntries[idx];
  if (!e) return;
  const iso = String(val || '').trim();
  e.best_before_date = iso;
  const textEl = document.getElementById(`editEntryDateText-${idx}`);
  if (textEl) {
    textEl.value = iso;
    textEl.classList.remove('is-invalid');
  }
}

function editEntryAdd() {
  const ref = editEntries.find(x => !x.removed) || editEntries[editEntries.length - 1] || null;
  const locId = (ref && ref.location_id) || (editTarget && editTarget.locationId) || null;
  const locName = (ref && ref.location_name) || '';
  const defaultBbd = (editTarget && editTarget.defaultNewBestBy) || '';
  editEntries.push({
    clientKey: 'n-' + (++editEntrySeq),
    id: null,
    amount: 1,
    best_before_date: defaultBbd,
    location_id: locId,
    location_name: locName,
    open: false,
    removed: false,
    purchased_date: localTodayIso(),
  });
  renderEditEntries();
}

function editEntryRemoveNew(idx) {
  editEntryRemove(idx);
}

async function openEditModal(productId, locationId, bestBy) {
  const rid = rowId(productId, locationId, bestBy);
  const item = itemsByRow.get(rid);
  if (!item) return;
  setEditError('');
  const rowEl = document.getElementById(rid);
  const origBucket = item.storage_bucket || (rowEl ? rowEl.dataset.bucket : '') || '';
  const oneDate = !(item.best_by_dates && item.best_by_dates.length > 1);
  const scope = bestBy || (locationId && oneDate ? (item.best_before_date || 'none') : null);

  document.getElementById('editModalName').textContent = item.name;
  const nameInput = document.getElementById('editName');
  if (nameInput) nameInput.value = item.name || '';

  const locSel = document.getElementById('editLocation');
  const locHint = document.getElementById('editLocationHint');
  if (locHint) locHint.classList.add('d-none');
  if (locSel) {
    // Remove any previously injected temporary option
    const tempOpt = locSel.querySelector('option[data-temp="1"]');
    if (tempOpt) tempOpt.remove();
    const hasBucket = [...locSel.options].some(o => o.value === origBucket);
    if (hasBucket) {
      locSel.value = origBucket;
    } else {
      const opt = new Option(item.location_name || '(unchanged)', origBucket, true, true);
      opt.dataset.temp = '1';
      locSel.insertBefore(opt, locSel.firstChild);
      locSel.value = origBucket;
    }
  }

  const catSel = document.getElementById('editCategory');
  catSel.value = item.category || '';
  if (!catSel.value && item.category) {
    const opt = new Option(item.category, item.category, true, true);
    catSel.add(opt);
  }

  populateEditUnits(editUnitsList, item.unit || 'Unit');

  const dateInput = document.getElementById('editBestBy');
  dateInput.value = item.best_before_date || '';
  document.getElementById('editBestByHelp').textContent =
    scope ? 'Changes the best-by date of just these items.' : EDIT_DATE_HELP;

  const entriesSec = document.getElementById('editEntriesSection');
  const entriesList = document.getElementById('editEntriesList');
  const fallbackWrap = document.getElementById('editFallbackDateWrap');
  const totalBadge = document.getElementById('editEntriesTotal');
  if (entriesSec) entriesSec.classList.remove('d-none');
  if (fallbackWrap) fallbackWrap.classList.add('d-none');
  if (totalBadge) totalBadge.textContent = '';
  if (entriesList) {
    entriesList.innerHTML = '<div class="text-secondary small text-center py-2">'
      + '<span class="spinner-border spinner-border-sm me-2"></span>Loading stock entries…</div>';
  }

  const otherLocs = otherLocationsFor(productId, locationId, origBucket);
  const locLabel = itemPlaceLabel(item);
  const alsoInEl = document.getElementById('editAlsoIn');
  if (alsoInEl) {
    if (otherLocs.length) {
      alsoInEl.innerHTML = `<i class="bi bi-layers me-1" aria-hidden="true"></i>Also stored in: ${PR.esc(formatOtherLocations(otherLocs))}`;
      alsoInEl.classList.remove('d-none');
    } else {
      alsoInEl.textContent = '';
      alsoInEl.classList.add('d-none');
    }
  }

  const moveSomeBtn = document.getElementById('editMoveSomeBtn');
  if (moveSomeBtn) {
    moveSomeBtn.classList.toggle('d-none', !(locationId && Number(item.amount || 0) > 1));
  }

  const remLbl = document.getElementById('editRemoveAllLabel');
  if (remLbl) {
    remLbl.textContent = (otherLocs.length && locationId)
      ? `Remove in ${locLabel}`
      : (Number(item.amount || 0) > 1 ? 'Remove all' : 'Remove');
  }
  toggleRemoveAllConfirm(false);

  editEntries = [];
  editTarget = {
    productId,
    locationId,
    locLabel,
    otherLocs,
    fromBestBy: scope,
    rowBestBy: bestBy || null,
    rowAmount: Number(item.amount) || 0,
    rowUnit: unitLabel(item),
    shownBestBy: dateInput.value,
    origName: item.name || '',
    origUnit: item.unit || 'Unit',
    origCategory: item.category || '',
    origBucket,
    origAmount: Number(item.product_amount || item.amount || 1),
    entriesLoaded: false,
  };
  bootstrap.Modal.getOrCreateInstance(document.getElementById('editModal')).show();

  const seq = ++editDetailsSeq;
  try {
    const r = await fetch(`inventory/product/${productId}/details`);
    if (seq !== editDetailsSeq || !editTarget || editTarget.productId !== productId) return;
    if (!r.ok) throw new Error(await prErrText(r));
    const d = await r.json();
    if (seq !== editDetailsSeq || !editTarget || editTarget.productId !== productId) return;

    editUnitsList = d.units || [];
    if (nameInput && d.name) {
      nameInput.value = d.name;
      editTarget.origName = d.name;
    }
    if (d.category) {
      catSel.value = d.category;
      if (!catSel.value) catSel.add(new Option(d.category, d.category, true, true));
      editTarget.origCategory = d.category;
    }
    populateEditUnits(editUnitsList, d.unit || editTarget.origUnit);
    editTarget.origUnit = d.unit || editTarget.origUnit;
    editTarget.defaultNewBestBy = d.default_new_best_before_date || '';

    editEntries = (d.entries || []).map(e => ({
      clientKey: 'e-' + (++editEntrySeq),
      id: e.id,
      amount: Number(e.amount) || 1,
      best_before_date: e.best_before_date || '',
      location_id: e.location_id || null,
      location_name: e.location_name || '',
      open: !!e.open,
      removed: false,
      purchased_date: e.purchased_date || '',
      parentKey: null,
    }));
    editTarget.entriesLoaded = true;
    renderEditEntries();
  } catch (_) {
    if (seq !== editDetailsSeq) return;
    // Degrade cleanly to the single date input if details cannot be fetched
    if (entriesSec) entriesSec.classList.add('d-none');
    if (fallbackWrap) fallbackWrap.classList.remove('d-none');
  }
}

function toggleRemoveAllConfirm(force) {
  const box = document.getElementById('editRemoveConfirm');
  if (!box) return;
  const show = typeof force === 'boolean' ? force : box.classList.contains('d-none');
  box.classList.toggle('d-none', !show);
  if (show && box.scrollIntoView) {
    box.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }
}

async function confirmRemoveAllFromEditModal(reason) {
  const target = editTarget;
  if (target == null) return;
  const normReason = reason || 'consumed';
  setEditError('');
  const btn = document.getElementById('editRemoveAllBtn');
  const saveBtn = document.getElementById('editSaveBtn');
  if (btn) btn.disabled = true;
  if (saveBtn) saveBtn.disabled = true;
  const scopedToLoc = !!(target.otherLocs && target.otherLocs.length && target.locationId);
  try {
    if (target.entriesLoaded && editEntries.some(e => e.id != null)) {
      const entriesPayload = editEntries
        .filter(e => e.id != null && (!scopedToLoc || Number(e.location_id || 0) === Number(target.locationId)))
        .map(e => ({
          id: e.id,
          amount: 0,
          best_before_date: e.best_before_date || '',
          location_id: e.location_id || null,
          remove_reason: normReason,
        }));
      const r = await fetch(`inventory/edit/${target.productId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ entries: entriesPayload }),
      });
      if (!r.ok) throw refused(r, await prErrText(r));
    } else {
      const amt = scopedToLoc
        ? (target.rowAmount > 0 ? target.rowAmount : 1)
        : (target.origAmount > 0 ? target.origAmount : 1);
      let url = `inventory/consume/${target.productId}?amount=${encodeURIComponent(amt)}&reason=${encodeURIComponent(normReason)}`;
      if (scopedToLoc && target.locationId) url += `&location_id=${encodeURIComponent(target.locationId)}`;
      const r = await fetch(url, { method: 'POST' });
      if (!r.ok) throw refused(r, await prErrText(r));
    }
    bootstrap.Modal.getInstance(document.getElementById('editModal')).hide();
    if (editTarget === target) editTarget = null;
    const verb = normReason === 'spoiled' ? 'Threw away' : (normReason === 'deleted' ? 'Deleted' : 'Consumed');
    if (target.otherLocs && target.otherLocs.length) {
      const still = formatOtherLocations(target.otherLocs);
      showToast(`✓ ${verb} ${target.origName} in ${target.locLabel} — still have ${still}`, false, 6000);
    } else {
      showToast(`✓ ${verb} ${target.origName}`);
    }
    await loadDashboard();
  } catch (e) {
    setEditError(e.message || 'Could not remove item.');
    showToast(`Remove failed: ${e.message}`, true);
  } finally {
    if (btn) btn.disabled = false;
    if (saveBtn) saveBtn.disabled = false;
  }
}

function printFromEditModal() {
  const target = editTarget;
  if (!target) return;
  printLabel(target.productId, target.origName, target.locationId, target.fromBestBy);
}

function openMoveFromEditModal() {
  const target = editTarget;
  if (!target || !target.locationId || !(target.rowAmount > 1)) return;
  const modalEl = document.getElementById('editModal');
  if (!modalEl) return;
  const modal = bootstrap.Modal.getOrCreateInstance(modalEl);
  modalEl.addEventListener('hidden.bs.modal', () => {
    openMoveModal(
      target.productId,
      target.origName,
      target.locationId,
      target.rowBestBy,
      target.rowAmount,
      target.rowUnit,
      { defaultAmount: 1, fromBucket: target.origBucket },
    );
  }, { once: true });
  modal.hide();
}

async function saveEdit() {
  const target = editTarget;
  if (target == null) return;
  setEditError('');

  const nameInput = document.getElementById('editName');
  const newName = nameInput ? nameInput.value.trim() : '';
  if (nameInput && !newName) {
    setEditError('Item name cannot be empty.');
    nameInput.focus();
    return;
  }

  const unitSel = document.getElementById('editUnit');
  const unitCustom = document.getElementById('editUnitCustom');
  let newUnit = unitSel ? unitSel.value : '';
  if (newUnit === '__custom__') {
    newUnit = unitCustom ? unitCustom.value.trim() : '';
    if (!newUnit) {
      setEditError('Enter a custom unit name (e.g. Carton, Can, Bottle).');
      if (unitCustom) unitCustom.focus();
      return;
    }
  }

  const locSel = document.getElementById('editLocation');
  const newBucket = locSel ? locSel.value : '';
  const wantMove = !!(newBucket && newBucket !== target.origBucket && newBucket !== 'other');

  const btn = document.getElementById('editSaveBtn');
  btn.disabled = true;
  btn.innerHTML = '<span class="spinner-border spinner-border-sm me-1"></span>Saving…';

  const category = document.getElementById('editCategory').value || null;
  const body = {};
  if (newName && newName !== target.origName) body.name = newName;
  if (newUnit && newUnit.toLowerCase() !== String(target.origUnit || '').toLowerCase()) {
    body.unit = newUnit;
  }
  if (category) body.category = category;

  let remainingTotal = target.origAmount;
  if (target.entriesLoaded) {
    // Sync any typed dates on non-removed entries in case Save was clicked before blur
    for (let i = 0; i < editEntries.length; i++) {
      if (editEntries[i].removed) continue;
      const textEl = document.getElementById(`editEntryDateText-${i}`);
      if (textEl) {
        const raw = textEl.value.trim();
        if (!raw) {
          editEntries[i].best_before_date = '';
          textEl.classList.remove('is-invalid');
        } else {
          const iso = parsePastedIsoDate(raw);
          if (!iso) {
            textEl.classList.add('is-invalid');
            setEditError(`"${raw}" is not a valid date (use YYYY-MM-DD or MM/DD/YYYY).`);
            textEl.focus();
            btn.disabled = false;
            btn.innerHTML = '<i class="bi bi-check2 me-1"></i>Save';
            return;
          }
          textEl.classList.remove('is-invalid');
          textEl.value = iso;
          editEntries[i].best_before_date = iso;
        }
      }
    }
    const payloadEntries = [];
    remainingTotal = 0;
    for (const e of editEntries) {
      if (e.removed) {
        if (e.id != null) {
          payloadEntries.push({
            id: e.id,
            amount: 0,
            best_before_date: e.best_before_date || '',
            location_id: e.location_id || null,
            remove_reason: e.remove_reason || 'consumed',
          });
        }
        continue;
      }
      const amt = Number(e.amount) || 1;
      remainingTotal += amt;
      payloadEntries.push({
        id: e.id,
        amount: amt,
        best_before_date: e.best_before_date || '',
        location_id: e.location_id || null,
        purchased_date: e.purchased_date || null,
      });
    }
    body.entries = payloadEntries;
  } else {
    const picked = document.getElementById('editBestBy').value;
    const bestBy = picked !== target.shownBestBy ? (picked || null) : null;
    body.best_before_date = bestBy;
    if (target.fromBestBy) {
      body.from_location_id = target.locationId;
      body.from_best_before_date = target.fromBestBy;
    }
  }

  try {
    const r = await fetch(`inventory/edit/${target.productId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (!r.ok) throw refused(r, await prErrText(r));

    let movedLabel = '';
    let moveDateNote = '';
    const remainingAtLoc = (target.entriesLoaded && target.locationId)
      ? editEntries.reduce((sum, e) => (
          !e.removed && Number(e.location_id || 0) === Number(target.locationId)
            ? sum + (Number(e.amount) || 0)
            : sum
        ), 0)
      : remainingTotal;
    if (wantMove && remainingAtLoc > 0) {
      const moveBody = { bucket: newBucket };
      if (target.locationId) moveBody.from_location_id = target.locationId;
      if (target.rowBestBy) moveBody.from_best_before_date = target.rowBestBy;
      const mr = await fetch(`inventory/move/${target.productId}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(moveBody),
      });
      if (!mr.ok) throw refused(mr, await prErrText(mr));
      const md = await mr.json().catch(() => ({}));
      movedLabel = BUCKET_LABELS[newBucket] || newBucket;
      if (md.new_best_by && md.best_by_change) {
        moveDateNote = `, best-by ${md.best_by_change} to ${shortDate(md.new_best_by)}`;
      }
    }

    bootstrap.Modal.getInstance(document.getElementById('editModal')).hide();
    if (editTarget === target) editTarget = null;
    if (remainingTotal <= 0) {
      showToast(`✓ Removed ${newName || target.origName}`);
    } else if (remainingAtLoc <= 0 && target.otherLocs && target.otherLocs.length) {
      const still = formatOtherLocations(target.otherLocs);
      showToast(`✓ Finished ${newName || target.origName} in ${target.locLabel} — still have ${still}`, false, 6000);
    } else if (movedLabel) {
      showToast(`✓ Updated & moved to ${movedLabel}${moveDateNote}`);
    } else {
      showToast('✓ Item updated');
    }
    await loadDashboard();
  } catch (e) {
    setEditError(e.message || 'Save failed.');
    showToast(`Save failed: ${e.message}`, true);
    if (rowIsStale(e, target.fromBestBy)) {
      bootstrap.Modal.getInstance(document.getElementById('editModal')).hide();
      if (editTarget === target) editTarget = null;
      await loadDashboard();
    }
  } finally {
    btn.disabled = false;
    btn.innerHTML = '<i class="bi bi-check2 me-1"></i>Save';
  }
}

// Drag & Drop
let dragged = null;  // { productId, locationId, bestBy, fromBucket, name }

function dragStart(e) {
  const row = e.currentTarget;
  dragged = {
    productId: parseInt(row.dataset.productId),
    locationId: parseInt(row.dataset.locationId) || null,
    bestBy: row.dataset.bestBy || null,
    fromBucket: row.dataset.bucket,
    name: row.dataset.name,
  };
  row.classList.add('dragging');
  e.dataTransfer.effectAllowed = 'move';
  e.dataTransfer.setData('text/plain', row.dataset.productId);
}

function dragEnd(e) {
  e.currentTarget.classList.remove('dragging');
  document.querySelectorAll('.drop-target').forEach(p => p.classList.remove('drop-target'));
}

function dragOver(e) {
  if (!dragged) return;
  const panel = e.currentTarget;
  if (panel.dataset.bucket !== dragged.fromBucket) {
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    panel.classList.add('drop-target');
  }
}

function dragLeave(e) {
  e.currentTarget.classList.remove('drop-target');
}

async function dropItem(e) {
  e.preventDefault();
  const panel = e.currentTarget;
  panel.classList.remove('drop-target');
  if (!dragged || panel.dataset.bucket === dragged.fromBucket) return;
  const { productId, locationId, bestBy, name } = dragged;
  dragged = null;
  await moveItem(productId, panel.dataset.bucket, name, locationId, bestBy);
}

// Move via modal (touch devices)
let moveTarget = null;  // { productId, name, locationId, bestBy, amount }

function openMoveModal(productId, name, locationId, bestBy, amount, unit, opts) {
  const o = opts || {};
  moveTarget = { productId, name, locationId, bestBy, amount: Number(amount) || 0 };
  // A row of one best-by date says which date moves.
  document.getElementById('moveModalName').textContent =
    bestBy ? `${name}, ${bestByWords(bestBy)},` : name;
  // Part of a row can move only from a known place, and only a row of more
  // than one has a part to choose.
  const group = document.getElementById('moveAmountGroup');
  group.hidden = !(locationId && moveTarget.amount > 1);
  if (!group.hidden) {
    const input = document.getElementById('moveAmount');
    input.max = moveTarget.amount;
    const initial = o.defaultAmount != null
      ? clampMoveAmount(Number(o.defaultAmount))
      : moveTarget.amount;
    input.value = amountText(initial);
    document.getElementById('moveAmountOf').textContent =
      `of ${amountText(moveTarget.amount)}${unit ? ' ' + unit : ''}`;
  }
  const modalEl = document.getElementById('moveModal');
  modalEl.querySelectorAll('[data-move-to]').forEach(btn => {
    const isSame = !!(o.fromBucket && btn.dataset.moveTo === o.fromBucket);
    btn.disabled = isSame;
    btn.classList.toggle('opacity-50', isSame);
  });
  bootstrap.Modal.getOrCreateInstance(modalEl).show();
}

// The amount in the Move window, kept between one unit (or less, for a row
// that holds less) and all of the row.
function clampMoveAmount(x) {
  if (!moveTarget) return 0;
  const all = moveTarget.amount;
  if (!(x > 0)) return Math.min(1, all);
  return Math.min(all, x);
}

function bumpMoveAmount(delta) {
  const input = document.getElementById('moveAmount');
  const now = clampMoveAmount(parseFloat(input.value));
  // A step from a part unit lands on a whole one: 2.5 goes to 2 or 3.
  const next = delta < 0 ? Math.ceil(now) - 1 : Math.floor(now) + 1;
  input.value = amountText(clampMoveAmount(next));
}

function moveAmountAll() {
  if (moveTarget) document.getElementById('moveAmount').value = amountText(moveTarget.amount);
}

async function moveFromModal(bucket) {
  bootstrap.Modal.getInstance(document.getElementById('moveModal')).hide();
  if (!moveTarget) return;
  const { productId, name, locationId, bestBy, amount } = moveTarget;
  let part = null;
  if (!document.getElementById('moveAmountGroup').hidden) {
    const chosen = clampMoveAmount(parseFloat(document.getElementById('moveAmount').value));
    // All of the row is sent as no amount at all: the move it always was. The
    // box shows the row to one decimal, as the list does, so a row of 1.04
    // reads 1.0, and leaving it there means all of it too.
    if (chosen < Math.min(amount, Number(amountText(amount)))) part = chosen;
  }
  moveTarget = null;
  await moveItem(productId, bucket, name, locationId, bestBy, part, amount);
}

async function moveItem(productId, bucket, name, locationId, bestBy, part, rowAmount) {
  try {
    // Only this row's stock moves; the same product kept elsewhere stays put,
    // and so does the stock with other best-by dates on a row of one date.
    // A part moves only that much of it.
    const body = { bucket };
    if (locationId) body.from_location_id = locationId;
    if (bestBy) body.from_best_before_date = bestBy;
    if (part) body.amount = part;
    const r = await fetch(`inventory/move/${productId}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (!r.ok) throw refused(r, await prErrText(r));
    // Crossing temperature natures adjusts the best-by (freezing extends,
    // thawing shortens, FoodAssistant-jty6); say so in the confirmation.
    const d = await r.json().catch(() => ({}));
    let msg = part
      ? `✓ Moved ${amountText(d.moved_amount ?? part)} of ${amountText(rowAmount)} ${name} to ${BUCKET_LABELS[bucket]}`
      : `✓ Moved ${name} to ${BUCKET_LABELS[bucket]}`;
    if (d.new_best_by && d.best_by_change) {
      msg += `, best-by ${d.best_by_change} to ${shortDate(d.new_best_by)}`;
    }
    // What Grocy keeps together with stock it would move first stays behind.
    const partial = d.left_behind > 0;
    if (partial) {
      msg = `Moved ${amountText(d.moved_amount)} of ${name} to ${BUCKET_LABELS[bucket]}. `
        + 'Grocy would move other stock with the rest.';
    }
    showToast(msg, partial);
    await loadDashboard();
  } catch(e) {
    showToast(`Move failed: ${e.message}`, true);
    if (rowIsStale(e, bestBy)) await loadDashboard();
  }
}

function syncSimToggleBtn() {
  const btn = document.getElementById('invSimToggle');
  const controls = document.getElementById('invSimControls');
  if (btn) {
    btn.setAttribute('aria-pressed', simMode ? 'true' : 'false');
    btn.classList.toggle('d-none', simMode);
  }
  if (controls) {
    controls.classList.toggle('d-none', !simMode);
  }
}

function renderSimulationChrome(sim) {
  const banner = document.getElementById('invSimBanner');
  syncSimToggleBtn();
  if (!sim || !simMode) {
    if (banner) banner.classList.add('d-none');
    return;
  }
  if (banner) banner.classList.remove('d-none');

  const targetLabel = prettySimDate(sim.target_date);
  const lbl = document.getElementById('invSimLabel');
  if (lbl) lbl.textContent = targetLabel;

  const s = sim.summary || {};
  const addBadge = document.getElementById('invSimAddedBadge');
  if (addBadge) {
    addBadge.textContent = `+${s.from_trips || 0} from trips`;
    addBadge.classList.toggle('d-none', !(s.from_trips > 0));
  }
  const expBadge = document.getElementById('invSimExpiredBadge');
  if (expBadge) {
    expBadge.textContent = `${s.expired_by_date || 0} expired`;
    expBadge.classList.toggle('d-none', !(s.expired_by_date > 0));
  }

  const tripsLine = document.getElementById('invSimTripsLine');
  if (tripsLine) {
    const trips = sim.trips_applied || [];
    if (trips.length) {
      tripsLine.innerHTML = '<span class="me-1">Trips applied:</span>' + trips.map(t => {
        const cnt = t.items_added ? ` (+${t.items_added})` : '';
        return `<span class="inv-sim-trip-chip"><i class="bi bi-cart3"></i>${PR.esc(t.store_name)} · ${PR.esc(shortDate(t.date))}${PR.esc(cnt)}</span>`;
      }).join('');
    } else {
      tripsLine.textContent = 'No shopping trips scheduled by this date — showing remaining current stock after expirations.';
    }
  }
}

function sortSimItems(items, sort) {
  const copy = items.slice();
  const num = (v, fallback) => (v == null || Number.isNaN(Number(v)) ? fallback : Number(v));
  const str = v => String(v || '').toLowerCase();
  copy.sort((a, b) => {
    if (sort === 'expiry_asc') {
      return num(a.days_remaining, 999999) - num(b.days_remaining, 999999) || str(a.name).localeCompare(str(b.name));
    }
    if (sort === 'expiry_desc') {
      return num(b.days_remaining, -999999) - num(a.days_remaining, -999999) || str(a.name).localeCompare(str(b.name));
    }
    if (sort === 'added_desc') return str(b.added_date).localeCompare(str(a.added_date));
    if (sort === 'added_asc') return str(a.added_date).localeCompare(str(b.added_date));
    if (sort === 'name_asc') return str(a.name).localeCompare(str(b.name));
    if (sort === 'name_desc') return str(b.name).localeCompare(str(a.name));
    if (sort === 'qty_desc') return num(b.amount, 0) - num(a.amount, 0);
    if (sort === 'qty_asc') return num(a.amount, 0) - num(b.amount, 0);
    return 0;
  });
  return copy;
}

function addDaysIso(baseIso, days) {
  const d = new Date(`${baseIso}T00:00:00`);
  d.setDate(d.getDate() + days);
  const m = d.getMonth() + 1;
  const day = d.getDate();
  return `${d.getFullYear()}-${m < 10 ? '0' + m : m}-${day < 10 ? '0' + day : day}`;
}

function toggleSimMode() {
  if (simMode) {
    resetSimDate();
    return;
  }
  const nextIso = addDaysIso(localTodayIso(), 7);
  const el = document.getElementById('invSimDate');
  if (el) el.value = nextIso;
  simDateChanged(nextIso);
}

function simDateChanged(val) {
  const today = localTodayIso();
  const clean = String(val || '').trim();
  if (!clean || clean <= today) {
    simTargetDate = '';
    simMode = false;
    const el = document.getElementById('invSimDate');
    if (el) el.value = today;
  } else {
    simTargetDate = clean;
    simMode = true;
  }
  syncSimToggleBtn();
  loadDashboard();
}

function resetSimDate() {
  simTargetDate = '';
  simMode = false;
  const el = document.getElementById('invSimDate');
  if (el) el.value = localTodayIso();
  syncSimToggleBtn();
  loadDashboard();
}

async function loadDashboard() {
  const sort = document.getElementById('sortSelect').value;
  document.getElementById('loading-spinner').style.display = '';
  const status = document.getElementById('inventory-status');
  try {
    // In simulation mode, project stock for simTargetDate; otherwise load live stock.
    const url = simMode && simTargetDate
      ? `inventory/simulate?date=${encodeURIComponent(simTargetDate)}&sort=${encodeURIComponent(sort)}`
      : `inventory/dashboard?sort=${encodeURIComponent(sort)}&dates=auto`;
    const r = await fetch(url);
    if (!r.ok) {
      // Outages answer with a JSON detail written for people ("Your inventory
      // is not reachable right now..."), so surface that, never a raw error
      // page. A Grocy setup problem (a config.php that needs an edit) brings
      // its fix hint and, on a Pi appliance, the one-click repair; the "comes
      // back on its own" line is only for a plain connection failure.
      const body = await r.json().catch(() => ({}));
      const err = new Error(body.detail || 'The inventory list did not load. It usually comes back on its own; Refresh retries now.');
      err.hint = body.hint || '';
      err.repairable = !!body.repairable;
      throw err;
    }
    const data = await r.json();
    status.classList.add('d-none');
    status.classList.remove('d-flex');
    renderSimulationChrome(data._simulation || null);
    // In simulation mode, fold expired items right back into their storage panels
    // so they display in place with a red strikethrough.
    const expiredByBucket = {};
    if (simMode && data._simulation && Array.isArray(data._simulation.expired_items)) {
      data._simulation.expired_items.forEach(it => {
        const b = PANEL_KEYS.includes(it.storage_bucket) ? it.storage_bucket : 'other';
        (expiredByBucket[b] = expiredByBucket[b] || []).push(it);
      });
    }
    const panelItems = {};
    PANEL_KEYS.forEach(k => {
      const base = data[k] || [];
      const exp = expiredByBucket[k] || [];
      panelItems[k] = exp.length ? sortSimItems(base.concat(exp), sort) : base;
    });
    const allItems = PANEL_KEYS.flatMap(k => panelItems[k]);
    storeItems(allItems);
    PANEL_KEYS.forEach(k => renderPanel(`panel-${k}`, `count-${k}`, panelItems[k], k));
    // The new rows go through the same filter the user left in place, so a
    // sort change or an edit, move or use never resets it.
    fillCategories(data._product_groups || [], allItems);
    applyFilter();
  } catch(e) {
    renderSimulationChrome(null);
    document.getElementById('inventory-status-text').textContent = e.message;
    const hint = document.getElementById('inventory-status-hint');
    hint.textContent = e.hint || '';
    hint.classList.toggle('d-none', !e.hint);
    document.getElementById('inventory-repair').classList.toggle('d-none', !e.repairable);
    status.classList.remove('d-none');
    status.classList.add('d-flex');
    PANEL_KEYS.forEach(b => {
      document.getElementById(`panel-${b}`).innerHTML =
        '<div class="panel-empty">Unavailable right now</div>';
      document.getElementById(`count-${b}`).textContent = '–';
    });
    showNoMatch(false);
  } finally {
    document.getElementById('loading-spinner').style.display = 'none';
  }
}

// Mark one unit opened (FoodAssistant-oyef). Grocy applies the product's
// after-opening shelf life, so the best-by date can move; reloading the
// dashboard shows the new date and the Opened badge together. On a row of one
// best-by date it opens one with that date, in that place.
async function markOpened(productId, name, locationId, bestBy) {
  try {
    let url = `inventory/open/${productId}`;
    if (bestBy) {
      url += `?location_id=${encodeURIComponent(locationId)}&best_before_date=${encodeURIComponent(bestBy)}`;
    }
    const r = await fetch(url, { method: 'POST' });
    if (!r.ok) {
      const detail = (await r.json().catch(() => ({}))).detail;
      throw refused(r, detail || r.statusText);
    }
    // The opened one can take an earlier date, and with it a row of its own
    // further up the list, so the toast says where it went.
    const d = await r.json().catch(() => ({}));
    if (d.complete === false) {
      // Something changed the row between the read and the open, so Grocy
      // opened less than one, or stock outside the row.
      showToast(`Grocy did not open exactly one ${name} from this row. The list now shows what it opened.`, true);
      await loadDashboard();
      return;
    }
    // A row holding less than one opens what it holds, so say how much.
    const opened = d.opened == null ? 1 : +Number(d.opened).toFixed(2);
    const what = opened === 1 ? `one ${name}` : `${opened} of a ${name}`;
    showToast(d.new_best_by && d.new_best_by !== bestBy
      ? `✓ Marked ${what} opened, now best by ${shortDate(d.new_best_by)}`
      : `✓ Marked ${what} opened`);
    await loadDashboard();
  } catch(e) {
    showToast(`Could not mark ${name} opened: ${e.message}`, true);
    if (rowIsStale(e, bestBy)) await loadDashboard();
  }
}

// A Use one or Mark all consumed that Grocy could only do in part: the rest
// of the row's stock sits with stock Grocy would use first.
function usedPart(d, name) {
  return `Used ${amountText(d.consumed)} of ${amountText(d.requested)} ${name}. `
    + 'Grocy would use other stock for the rest.';
}

// Use one unit, the way a Use stock scan does, for an item without a barcode.
// The check button next to it still consumes the row's whole amount; the
// reload shows the new count, and the row goes once the last one is used.
async function useOne(productId, name, locationId, bestBy) {
  try {
    let url = `inventory/consume/${productId}?amount=1`;
    if (locationId) url += `&location_id=${encodeURIComponent(locationId)}`;
    if (bestBy) url += `&best_before_date=${encodeURIComponent(bestBy)}`;
    const r = await fetch(url, { method: 'POST' });
    if (!r.ok) {
      const detail = (await r.json().catch(() => ({}))).detail;
      throw refused(r, detail || r.statusText);
    }
    const rowItem = itemsByRow.get(rowId(productId, locationId, bestBy));
    const others = otherLocationsFor(productId, locationId, rowItem ? rowItem.storage_bucket : '');
    const emptiedLoc = rowItem && Number(rowItem.amount || 0) <= 1;
    const d = await r.json().catch(() => ({}));
    if (d.complete === false) showToast(usedPart(d, name), true);
    else if (emptiedLoc && others.length) {
      showToast(`✓ Used last ${name} here — still have ${formatOtherLocations(others)}`, false, 6000);
    } else showToast(`✓ Used one ${name}`);
    await loadDashboard();
  } catch(e) {
    showToast(`Could not use one ${name}: ${e.message}`, true);
    if (rowIsStale(e, bestBy)) await loadDashboard();
  }
}

async function consume(productId, amount, name, locationId, where, bestBy) {
  // One tap takes the whole amount out of stock and there is no undo, so ask
  // first (the Expiring page asks the same question). A row for one of several
  // places only takes that place's stock, and a row of one best-by date only
  // that date's, and the question says which.
  let what = where ? `${name} in ${where}` : name;
  if (bestBy) what += `, ${bestByWords(bestBy)},`;
  const ok = await PR.confirmBox(`Mark all ${what} as consumed? This removes it from your stock.`,
                                 { ok: 'Mark consumed' });
  if (!ok) return;
  try {
    // The JSON endpoint, so a refusal from Grocy reaches the toast instead of
    // hiding behind the page redirect the Expiring form uses.
    let url = `inventory/consume/${productId}?amount=${encodeURIComponent(amount)}`;
    if (locationId) url += `&location_id=${encodeURIComponent(locationId)}`;
    if (bestBy) url += `&best_before_date=${encodeURIComponent(bestBy)}`;
    const r = await fetch(url, { method: 'POST' });
    if (!r.ok) {
      const detail = (await r.json().catch(() => ({}))).detail;
      throw refused(r, detail || r.statusText);
    }
    const rowItem = itemsByRow.get(rowId(productId, locationId, bestBy));
    const others = otherLocationsFor(productId, locationId, rowItem ? rowItem.storage_bucket : '');
    const stillSuffix = others.length ? ` — still have ${formatOtherLocations(others)}` : '';
    const toastDelay = others.length ? 6000 : undefined;
    if (bestBy) {
      // The place's other dates stay, and a place left with one date goes
      // back to one row, so the list is read again rather than trimmed here.
      const d = await r.json().catch(() => ({}));
      if (d.complete === false) showToast(usedPart(d, name), true);
      else showToast(`✓ Consumed: ${name}${stillSuffix}`, false, toastDelay);
      await loadDashboard();
      return;
    }
    const row = document.getElementById(rowId(productId, locationId));
    if (row) row.remove();
    showToast(`✓ Consumed: ${name}${stillSuffix}`, false, toastDelay);
    if (others.length) {
      await loadDashboard();
      return;
    }
    // Update panel counts, through the filter so a filtered list stays filtered
    PANEL_KEYS.forEach(b => {
      const panel = document.getElementById(`panel-${b}`);
      if (!panel.querySelector('.item-row')) renderPanel(`panel-${b}`, `count-${b}`, []);
    });
    applyFilter();
  } catch(e) {
    showToast(`Could not mark ${name} consumed: ${e.message}`, true);
    if (rowIsStale(e, bestBy)) await loadDashboard();
  }
}

// Print a food label for one item (FoodAssistant-fb8x). The server pulls the
// item's name, added date, and best-by date from Grocy, so the button only
// needs the product id. Those are the product's, though, so a row of one
// best-by date sends its own date, added date and stock entry.
async function printLabel(productId, name, locationId, bestBy) {
  let label = { product_id: productId };
  if (bestBy) {
    const item = itemsByRow.get(rowId(productId, locationId, bestBy)) || {};
    label = {
      product_id: productId,
      name,
      best_by: bestBy === 'none' ? 'No date' : bestBy === NEVER_EXPIRES ? 'No expiry' : bestBy,
      added: (item.added_date || '').slice(0, 10),
    };
    if (item.stock_entry_id) label.stock_entry_id = item.stock_entry_id;
  }
  try {
    const r = await fetch('printing/label', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(label),
    });
    const d = await r.json().catch(() => ({}));
    if (!r.ok || !d.ok) throw new Error(d.detail || d.error || r.statusText);
    showToast(`✓ Label sent for ${name}`);
  } catch(e) {
    showToast(`Print failed: ${e.message}`, true);
  }
}

function showToast(msg, isError = false, delayMs) {
  const toast = document.getElementById('consumeToast');
  toast.className = `toast align-items-center border-0 text-bg-${isError ? 'danger' : 'success'}`;
  document.getElementById('toastMsg').textContent = msg;
  // An error says why something did not happen, which takes longer to read
  // than a tick, so it stays up twice as long.
  const delay = delayMs != null ? delayMs : (isError ? 6000 : 3000);
  new bootstrap.Toast(toast, { delay }).show();
}

// Search and category filter (FoodAssistant-7xddm). Every row is already on
// the page, so filtering only hides and shows rows: no request per keystroke,
// and nothing moves between panels or changes in the inventory. The category
// choice is remembered in this browser; the search text is not.
const CATEGORY_STORE_KEY = 'inv_category';
const NO_GROUP = 'none';
const searchInput = document.getElementById('invSearch');
const searchClear = document.getElementById('invSearchClear');
const categorySelect = document.getElementById('invCategory');

// Lower case with accents dropped, so "creme" finds "Crème fraîche".
function searchKey(text) {
  return String(text || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
}

function groupKey(item) {
  return item.product_group_id != null ? String(item.product_group_id) : NO_GROUP;
}

function readSavedCategory() {
  try { return localStorage.getItem(CATEGORY_STORE_KEY) || ''; } catch (e) { return ''; }
}

function saveCategory(value) {
  try {
    if (value) localStorage.setItem(CATEGORY_STORE_KEY, value);
    else localStorage.removeItem(CATEGORY_STORE_KEY);
  } catch (e) { }
}

// Every Grocy product group (custom ones too), plus any group a stocked item
// names that the list missed, then "No category" when an item has none.
// The current choice survives the rebuild; a group that no longer exists falls
// back to All categories.
function fillCategories(groups, items) {
  const names = new Map();
  groups.forEach(g => { if (g && g.id != null && g.name) names.set(String(g.id), g.name); });
  let anyUngrouped = false;
  items.forEach(i => {
    if (i.product_group_id == null) anyUngrouped = true;
    else if (!names.has(String(i.product_group_id))) {
      names.set(String(i.product_group_id), i.product_group_name || i.category || 'Unnamed category');
    }
  });
  const wanted = categorySelect.value || readSavedCategory();
  const sorted = [...names.entries()].sort((a, b) => a[1].localeCompare(b[1]));
  let html = '<option value="">All categories</option>';
  html += sorted.map(([id, name]) => `<option value="${PR.esc(id)}">${PR.esc(name)}</option>`).join('');
  if (anyUngrouped) html += `<option value="${NO_GROUP}">No category</option>`;
  categorySelect.innerHTML = html;
  fillEditCategories([...names.values()]);
  const known = wanted === NO_GROUP ? anyUngrouped : names.has(wanted);
  categorySelect.value = known ? wanted : '';
}

function showNoMatch(on) {
  const box = document.getElementById('invNoMatch');
  box.classList.toggle('d-none', !on);
  box.classList.toggle('d-flex', on);
}

let filterAnnounceTimer = null;

function applyFilter() {
  const q = searchKey(searchInput.value.trim());
  const group = categorySelect.value;
  const active = !!(q || group);
  searchClear.classList.toggle('d-none', !searchInput.value);
  let shownTotal = 0;
  let rowsTotal = 0;
  PANEL_KEYS.forEach(k => {
    const body = document.getElementById(`panel-${k}`);
    const rows = body.querySelectorAll('.item-row');
    let shown = 0;
    rows.forEach(row => {
      const match = (!q || (row.dataset.search || '').includes(q))
        && (!group || row.dataset.group === group);
      row.classList.toggle('d-none', !match);
      if (match) shown += 1;
    });
    shownTotal += shown;
    rowsTotal += rows.length;
    // An empty panel keeps its own "Empty" line and plain count.
    if (!rows.length) return;
    const cnt = document.getElementById(`count-${k}`);
    cnt.textContent = active ? `${shown} of ${rows.length}` : rows.length;
    cnt.title = active ? `${shown} of ${rows.length} items match` : '';
    // A panel with no matches stays where it is, folded to one short line.
    let note = body.querySelector('.panel-nomatch');
    if (active && shown === 0) {
      if (!note) {
        note = document.createElement('div');
        note.className = 'panel-nomatch';
        note.textContent = 'No matches here';
        body.prepend(note);
      }
    } else if (note) {
      note.remove();
    }
  });
  showNoMatch(active && rowsTotal > 0 && shownTotal === 0);
  // One spoken summary once typing pauses, not one per keystroke.
  clearTimeout(filterAnnounceTimer);
  filterAnnounceTimer = setTimeout(() => {
    document.getElementById('invFilterStatus').textContent = !active ? ''
      : shownTotal === 0 ? 'No matching items'
      : `${shownTotal} ${shownTotal === 1 ? 'item matches' : 'items match'}`;
  }, 500);
}

function clearSearch() {
  searchInput.value = '';
  applyFilter();
}

function clearFilters() {
  searchInput.value = '';
  categorySelect.value = '';
  saveCategory('');
  applyFilter();
  searchInput.focus();
}

searchInput.addEventListener('input', applyFilter);
searchInput.addEventListener('keydown', ev => {
  if (ev.key === 'Escape' && searchInput.value) {
    ev.preventDefault();
    clearSearch();
  } else if (ev.key === 'Enter') {
    // The list is already filtered; Enter just puts the keyboard away so the
    // results are not hidden behind it (on a phone or the kitchen screen).
    ev.preventDefault();
    searchInput.blur();
  }
});
searchClear.addEventListener('click', () => { clearSearch(); searchInput.focus(); });
categorySelect.addEventListener('change', () => {
  saveCategory(categorySelect.value);
  applyFilter();
});
document.getElementById('invClearFilters').addEventListener('click', clearFilters);

// Collapsible panels. The open/closed state is remembered in this browser;
// when site data is blocked (or the saved value is damaged) the panels just
// start open each visit.
function readCollapsed() {
  try {
    const v = JSON.parse(localStorage.getItem('inv_collapsed') || '[]');
    return Array.isArray(v) ? v : [];
  } catch (e) { return []; }
}

function togglePanel(bucket) {
  const panel = document.querySelector(`[data-bucket="${bucket}"]`);
  const isCollapsed = panel.classList.toggle('panel-collapsed');
  syncPanelExpanded(panel);
  const collapsed = readCollapsed();
  const updated = isCollapsed
    ? [...new Set([...collapsed, bucket])]
    : collapsed.filter(b => b !== bucket);
  try { localStorage.setItem('inv_collapsed', JSON.stringify(updated)); } catch (e) { }
}

function syncPanelExpanded(panel) {
  const header = panel.querySelector('[data-toggle-panel]');
  if (header) header.setAttribute('aria-expanded', panel.classList.contains('panel-collapsed') ? 'false' : 'true');
}

function restoreCollapsed() {
  readCollapsed().forEach(bucket => {
    const panel = document.querySelector(`[data-bucket="${bucket}"]`);
    if (panel) panel.classList.add('panel-collapsed');
  });
  document.querySelectorAll('#panels [data-bucket]').forEach(syncPanelExpanded);
}

// Panel headers and move buttons carry their bucket id as data, never as code
// spliced into an inline handler.
// The headers are buttons for the keyboard too: Enter or Space toggles one.
// Allow copying/pasting a full YYYY-MM-DD (or MM/DD/YYYY) date on native date
// inputs inside #editModal instead of only one segment (MM / DD / YYYY) at a time.
function parsePastedIsoDate(raw) {
  const s = String(raw || '').trim();
  if (!s) return null;
  let m = s.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})$/);
  if (m) {
    const y = Number(m[1]), mo = Number(m[2]), d = Number(m[3]);
    if (mo >= 1 && mo <= 12 && d >= 1 && d <= 31) {
      return `${y}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
    }
  }
  m = s.match(/^(\d{1,2})[-/](\d{1,2})[-/](\d{2,4})$/);
  if (m) {
    const mo = Number(m[1]), d = Number(m[2]);
    let y = Number(m[3]);
    if (y < 100) y += 2000;
    if (mo >= 1 && mo <= 12 && d >= 1 && d <= 31 && y >= 2000 && y <= 2100) {
      return `${y}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
    }
  }
  const parsed = new Date(s);
  if (!Number.isNaN(parsed.getTime())) {
    const y = parsed.getFullYear();
    if (y >= 2000 && y <= 2100) {
      return `${y}-${String(parsed.getMonth() + 1).padStart(2, '0')}-${String(parsed.getDate()).padStart(2, '0')}`;
    }
  }
  return null;
}

document.addEventListener('copy', function (ev) {
  const el = ev.target;
  if (!el || el.tagName !== 'INPUT' || el.type !== 'date') return;
  if (!el.closest('#editModal') || !el.value) return;
  if (ev.clipboardData) {
    ev.preventDefault();
    ev.clipboardData.setData('text/plain', el.value);
  }
});

document.addEventListener('paste', function (ev) {
  const el = ev.target;
  if (!el || el.tagName !== 'INPUT' || el.type !== 'date') return;
  if (!el.closest('#editModal') || !ev.clipboardData) return;
  const iso = parsePastedIsoDate(ev.clipboardData.getData('text/plain'));
  if (!iso) return;
  ev.preventDefault();
  el.value = iso;
  const row = el.closest('[data-edit-idx]');
  if (row) {
    editEntryDateChange(parseInt(row.dataset.editIdx, 10), iso);
  } else {
    el.dispatchEvent(new Event('change', { bubbles: true }));
  }
});

document.addEventListener('keydown', function (ev) {
  if (ev.key !== 'Enter' && ev.key !== ' ') return;
  const header = ev.target.closest('[data-toggle-panel]');
  if (!header || ev.target !== header) return;
  ev.preventDefault();
  togglePanel(header.dataset.togglePanel);
});
document.addEventListener('click', function (ev) {
  const header = ev.target.closest('[data-toggle-panel]');
  if (header) { togglePanel(header.dataset.togglePanel); return; }
  const moveBtn = ev.target.closest('[data-move-to]');
  if (moveBtn && !moveBtn.disabled) moveFromModal(moveBtn.dataset.moveTo);
});

// A wall tablet has no Refresh button (wall.css hides it), so the list brings
// itself up to date: when the page comes back into view, and when someone
// touches it again after it sat untouched for two minutes. A touch on a
// button or a field is left to do what it does (every action reloads the
// list itself), so a reload never lands between a finger and its button.
// Nothing runs on a timer.
if (WALL) {
  const IDLE_MS = 2 * 60 * 1000;
  let lastTouch = Date.now();
  document.addEventListener('visibilitychange', () => { if (!document.hidden) loadDashboard(); });
  window.addEventListener('pageshow', ev => { if (ev.persisted) loadDashboard(); });
  document.addEventListener('pointerdown', ev => {
    const now = Date.now();
    const idle = now - lastTouch > IDLE_MS;
    lastTouch = now;
    const onControl = ev.target.closest && ev.target.closest(
      'button, a, input, select, textarea, label, [data-toggle-panel], .modal');
    if (idle && !onControl) loadDashboard();
  }, true);
}

// Initial load — initialize simulation date picker (optional ?sim=YYYY-MM-DD deep link)
(function initSimPicker() {
  const el = document.getElementById('invSimDate');
  const today = localTodayIso();
  if (el) {
    el.min = today;
    const qSim = new URLSearchParams(window.location.search).get('sim') || '';
    if (/^\d{4}-\d{2}-\d{2}$/.test(qSim) && qSim > today) {
      simTargetDate = qSim;
      simMode = true;
      el.value = qSim;
    } else {
      el.value = today;
    }
  }
})();
restoreCollapsed();
loadDashboard();
