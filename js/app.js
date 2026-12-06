/* Combo Studio front end: vanilla JS (ES module), hash routing, static site.
 * Layout of this file:
 *   1. constants and the one state object (S)
 *   2. small helpers (lookups, wording, pictures)
 *   3. store glue (load, save state, notices)
 *   4. shared pieces of markup (nav, avatar diagram, item grid)
 *   5. one render function per screen
 *   6. actions (what each button does) and event wiring
 * Pure logic lives in logic.js, GitHub/demo storage in store.js.
 */
import {
  SLOT_ORDER, esc, plural, randomId, isDataPath, isHttpsUrl, counts, credits, mixText, ideaPiece,
  nextIdea as pickNextIdea, createCombo, sortPieces, slotFacts as factsFor, buildPackText, makeZip, packNames, timeAgo,
} from './logic.js';
import { GitHubStore, DemoStore, ArtifactStore, loadSettings, saveSettings, forgetToken } from './store.js';

/* ---------------------------------------------------------------- 1. constants + state */

const SLOT_FILTER_LABEL = { Hat: 'Hats' };
const COLOR = { bone: '#e4dfd0', orange: '#f0a35e', blue: '#7fb2ff', muted: '#a3a5ad', grey: '#5d6069' };
const STATUS_WORDS = {
  draft: { text: 'Draft', color: COLOR.muted },
  queued: { text: 'Waiting for Claude', color: COLOR.orange },
  ready: { text: 'Sheet ready', color: COLOR.blue },
};
const PIECE_STATUS_WORDS = { idea: 'Not drawn yet', ready: 'Ready to model', modeling: 'Being modeled', uploaded: 'Uploaded' };
const QUEUE_MESSAGE = 'Run the combo queue';
const TOKEN_PAGE = 'https://github.com/settings/personal-access-tokens/new';
const DEMO = new URLSearchParams(location.search).has('demo');
// claude.ai artifact: data in the artifact's own files and database; no GitHub, no address-bar routes.
const ARTIFACT = !DEMO && typeof window.claude === 'object' && window.claude !== null && typeof window.claude.use === 'function';
const LOAD_PATIENCE_MS = 10000;

const S = {
  data: null,          // {items, itemsMissing, sync, slots, ideas} once loaded
  slow: false,         // loading has taken longer than LOAD_PATIENCE_MS
  settings: loadSettings(),
  store: null,         // GitHubStore or DemoStore
  loadError: '',       // why loading failed, in plain words
  saveState: '',       // 'saving' | 'saved' | 'error' | ''
  route: { screen: 'main', id: null },
  notice: '',          // plain-words error shown in the bar at the top
  busy: false,         // a create/queue/download step is running
  filter: { q: '', slot: 'All' },                 // shared by Pick and Our items
  pick: { sel: [], name: '' },
  fill: { editing: null, draft: null, adding: null, facts: false },
  sheet: freshSheet(),
  setup: freshSetup(),
};

function freshSheet() {
  return { piece: null, details: false, asking: false, askText: '', renaming: false, nameText: '', confirmDelete: false, copied: false, copyFallback: false, packing: false };
}

function freshSetup() {
  const st = loadSettings();
  return { token: '', owner: st.owner, repo: st.repo, branch: st.branch, credits: String(st.creditsPerImage), advanced: false, testing: false, result: '', ok: false };
}

const app = document.getElementById('app');
const noticeEl = document.getElementById('notice');

/* ---------------------------------------------------------------- 2. helpers */

const newId = () => randomId('p');
const nowIso = () => new Date().toISOString();

function combos() { return S.store ? S.store.doc().combos : []; }

function itemById(id) { return S.data.items.find((it) => it.id === id) || null; }

function comboById(id) { return combos().find((c) => c.id === id) || null; }

function slotFacts(slot) { return factsFor(S.data.slots, slot); }

function combosUsing(itemId) {
  return combos().filter((c) => c.pieces.some((p) => p.kind === 'owned' && p.itemId === itemId)).length;
}

function pieceName(piece) {
  if (piece.kind === 'owned') {
    const it = itemById(piece.itemId);
    return it ? it.name : 'An item no longer in the store';
  }
  return piece.title || 'Untitled piece';
}

function nextIdea(combo, slot, currentId, exceptPieceId) {
  return pickNextIdea(S.data.ideas, combos(), combo, slot, currentId, exceptPieceId);
}

function filteredItems() {
  const q = S.filter.q.trim().toLowerCase();
  return S.data.items.filter((it) =>
    (S.filter.slot === 'All' || it.slot === S.filter.slot) &&
    (!q || (it.name || '').toLowerCase().includes(q)));
}

/** <img> for a picture: https URLs load directly, data-branch paths are fetched by the store after render. */
function imgTag(src, alt) {
  if (ARTIFACT) return (isDataPath(src) || isInlineImage(src)) ? '<img src="' + esc(src) + '" alt="' + esc(alt || '') + '" loading="lazy">' : '';
  if (isHttpsUrl(src)) return '<img src="' + esc(src) + '" alt="' + esc(alt || '') + '" loading="lazy">';
  if (isDataPath(src)) return '<img data-img="' + esc(src) + '" alt="' + esc(alt || '') + '">';
  return '';
}

/** In artifact mode only the artifact's own files load (remote images are blocked there). */
function hasPicture(src) { return ARTIFACT ? (isDataPath(src) || isInlineImage(src)) : isHttpsUrl(src) || isDataPath(src); }

/** Item pictures shipped inside the artifact's own items.json as base64 JPEG/PNG/WebP. */
function isInlineImage(src) { return typeof src === 'string' && src.length < 400000 && /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(src); }

function actionsUrl() {
  return 'https://github.com/' + encodeURIComponent(S.settings.owner) + '/' + encodeURIComponent(S.settings.repo) + '/actions/workflows/sync.yml';
}

/* ---------------------------------------------------------------- 3. store glue */

function showNotice(text) {
  S.notice = text || '';
  if (!S.notice) { noticeEl.hidden = true; noticeEl.innerHTML = ''; return; }
  noticeEl.hidden = false;
  noticeEl.innerHTML = '<span>' + esc(S.notice) + '</span><button type="button" data-act="dismiss">Close</button>';
}

function saveStateHtml() {
  if (S.saveState === 'saving') return 'Saving…';
  if (S.saveState === 'saved') return 'Saved';
  if (S.saveState === 'error') return 'Could not save <button type="button" class="btn-sm" data-act="retry-save" data-key="retry-save">Retry</button>';
  return '';
}

function onSaveState(state) {
  S.saveState = state;
  if (state === 'error' && S.store && S.store.lastError) showNotice('Could not save: ' + S.store.lastError.message);
  document.querySelectorAll('[data-save]').forEach((el) => { el.innerHTML = saveStateHtml(); });
}

async function loadLibrary() {
  const get = async (path) => {
    const res = await fetch(path, { cache: 'no-cache' });
    if (!res.ok) throw new Error('missing ' + path);
    return res.json();
  };
  const [slots, ideas] = await Promise.all([get('library/slots.json'), get('library/ideas.json')]);
  return { slots, ideas };
}

function makeStore() {
  if (ARTIFACT) {
    const store = new ArtifactStore(window.claude);
    store.onChange(() => { if (!S.fill.editing && !S.sheet.asking && !S.sheet.renaming) render(); });
    store.onLiveError((msg) => showNotice(msg));
    return store;
  }
  return DEMO ? new DemoStore() : new GitHubStore(S.settings);
}

/** Load everything. With no token (GitHub mode) the Settings screen is shown instead. */
async function boot() {
  S.settings = loadSettings();
  S.loadError = '';
  S.slow = false;
  if (!DEMO && !ARTIFACT && !S.settings.token) { S.store = null; S.data = null; render(); return; }
  const store = makeStore();
  store.onState(onSaveState);
  // Calm loading: after a while say it is still coming; never reload.
  const patience = setTimeout(() => { S.slow = true; render(); }, LOAD_PATIENCE_MS);
  try {
    const [lib, got] = await Promise.all([loadLibrary(), store.init()]);
    S.store = store;
    S.data = { items: got.items, itemsMissing: got.itemsMissing, sync: got.sync, slots: lib.slots, ideas: lib.ideas };
  } catch (e) {
    S.store = null; S.data = null;
    S.loadError = e && e.message ? e.message : 'Could not load Combo Studio.';
  } finally {
    clearTimeout(patience);
    S.slow = false;
  }
  render();
}

/** Save a changed copy of a combo: draw at once, the store saves it shortly after. */
function saveCombo(combo) {
  combo.updatedAt = nowIso();
  combo.pieces = sortPieces(combo.pieces);
  S.store.putCombo(combo);
  render();
}

/* ---------------------------------------------------------------- 4. shared markup */

function navLink(href, label, on) {
  return '<a class="nav-link' + (on ? ' on' : '') + '" href="' + href + '"' + (on ? ' aria-current="page"' : '') + '>' + esc(label) + '</a>';
}

function navMain(active) {
  let right = '';
  if (S.data) {
    const sync = S.data.sync || {};
    const when = sync.at ? 'updated ' + timeAgo(sync.at) : 'not updated from the store yet';
    right = plural(S.data.items.length, 'item', 'items') + ' from grail.rbxm · ' + when;
  }
  return '<nav class="nav" aria-label="Main">' +
    '<div class="brand">Combo Studio</div>' +
    (S.data ? navLink('#/', 'Combos', active === 'main') + navLink('#/items', 'Our items', active === 'items') : '') +
    '<div class="nav-right"><span class="save-state" data-save aria-live="polite">' + saveStateHtml() + '</span>' +
    (right ? '<span>' + esc(right) + '</span>' : '') +
    (DEMO || ARTIFACT ? '' : navLink('#/settings', 'Settings', active === 'settings')) + '</div>' +
    '</nav>';
}

function navSteps(backHref, backText, step) {
  const one = step === 1 ? '<span class="step on">1 Pick items</span>' : '<span class="step done">1 Pick items ✓</span>';
  const two = '<span class="step' + (step === 2 ? ' on' : '') + '">2 Fill the empty spots</span>';
  return '<nav class="nav" aria-label="Steps">' +
    '<div class="brand">Combo Studio</div>' +
    '<a class="nav-link" href="' + esc(backHref) + '">' + esc(backText) + '</a>' +
    '<span class="save-state" data-save aria-live="polite">' + saveStateHtml() + '</span>' +
    '<div class="steps">' + one + two + '</div></nav>';
}

/** The blocky character (viewBox 0 0 200 250), with optional slot dots and a highlight box. */
function avatarSvg(opts) {
  const o = opts || {};
  let extra = '';
  (o.dots || []).forEach((d) => {
    extra += '<circle cx="' + Number(d.x) + '" cy="' + Number(d.y) + '" r="7" fill="' + esc(d.color) + '"><title>' + esc(d.title) + '</title></circle>';
  });
  if (o.box) {
    const b = o.box.map(Number);
    extra += '<rect x="' + b[0] + '" y="' + b[1] + '" width="' + b[2] + '" height="' + b[3] + '" rx="8" fill="rgba(240,163,94,0.18)" stroke="#f0a35e" stroke-width="2"></rect>';
  }
  return '<svg viewBox="0 0 200 250" role="img" aria-label="' + esc(o.label || 'Roblox character') + '">' +
    '<rect x="76" y="14" width="48" height="46" rx="10" fill="#3a3d45"></rect>' +
    '<rect x="60" y="64" width="80" height="80" fill="#3a3d45"></rect>' +
    '<rect x="20" y="64" width="38" height="80" fill="#30333a"></rect>' +
    '<rect x="142" y="64" width="38" height="80" fill="#30333a"></rect>' +
    '<rect x="60" y="146" width="39" height="80" fill="#30333a"></rect>' +
    '<rect x="101" y="146" width="39" height="80" fill="#30333a"></rect>' +
    extra + '</svg>';
}

function filtersHtml() {
  const present = SLOT_ORDER.filter((s) => S.data.items.some((it) => it.slot === s));
  const chip = (value, label) => '<button type="button" class="chip" data-act="filter" data-slot="' + esc(value) +
    '" data-key="filter-' + esc(value) + '" aria-pressed="' + (S.filter.slot === value) + '">' + esc(label) + '</button>';
  return '<div class="filters">' +
    '<label for="q" class="sr-only">Search items</label>' +
    '<input id="q" class="search" type="search" placeholder="Search items" autocomplete="off" data-bind="search" data-key="search" value="' + esc(S.filter.q) + '">' +
    chip('All', 'All') + present.map((s) => chip(s, SLOT_FILTER_LABEL[s] || s)).join('') +
    '</div>';
}

/** Item cards. `selectable` makes them toggle buttons (Pick); otherwise plain cards (Our items). */
function itemGridHtml(selectable) {
  const list = filteredItems();
  if (!S.data.items.length) return '<div class="empty"><div class="big">No items yet</div><div class="muted">They appear after the first daily update from the store (see Our items).</div></div>';
  if (!list.length) return '<div class="muted">No items match.</div>';
  return '<div class="item-grid">' + list.map((it) => {
    const on = selectable && S.pick.sel.includes(it.id);
    const used = combosUsing(it.id);
    const note = it.slot + (used ? ' · In ' + plural(used, 'combo', 'combos') : '');
    const pic = hasPicture(it.thumb)
      ? imgTag(it.thumb, '') + (on ? '<span class="added">Added ✓</span>' : '')
      : (on ? 'Added ✓' : 'No picture yet');
    const inner = '<span class="item-pic">' + pic + '</span>' +
      '<span class="item-name">' + esc(it.name) + '</span><span class="item-note">' + esc(note) + '</span>';
    return selectable
      ? '<button type="button" class="item-card" data-act="toggle-item" data-id="' + esc(it.id) + '" data-key="item-' + esc(it.id) + '" aria-pressed="' + on + '">' + inner + '</button>'
      : '<div class="item-card">' + inner + '</div>';
  }).join('') + '</div>';
}

function factsHtml(slot, extraDetails) {
  const f = slotFacts(slot);
  if (!f) return '';
  const sizes = f.sizes || {};
  const sizeText = Object.keys(sizes).map((k) => k + ' ' + sizes[k]).join(' · ');
  return '<dl class="facts">' +
    '<dt>Attaches to</dt><dd>' + esc(f.attachment) + '</dd>' +
    '<dt>Moves with</dt><dd>' + esc(f.movesWith) + '</dd>' +
    '<dt>Size box</dt><dd>' + esc(sizeText) + '</dd>' +
    '<dt>Goes well with</dt><dd>' + esc(f.combinesWell) + '</dd>' +
    '<dt>Keep out</dt><dd>' + esc(f.keepOut) + '</dd>' +
    (S.data.slots.budget ? '<dt>Budget</dt><dd>' + esc(S.data.slots.budget) + '</dd>' : '') +
    '</dl>' + (extraDetails ? '<div class="details-text">' + esc(extraDetails) + '</div>' : '');
}

function notFound() {
  return navMain('') + '<main class="page"><h1>This combo is gone</h1><p class="lead">It may have been deleted.</p><a class="btn-primary" href="#/">All combos</a></main>';
}

/* ---------------------------------------------------------------- 5. screens */

function renderMain() {
  const list = combos().slice().sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
  let body;
  if (!list.length) {
    body = '<div class="empty"><div class="big">No combos yet</div>' +
      '<div class="muted">Start with “+ New combo”: pick the items you own and Claude suggests the rest.</div>' +
      '<a class="btn-primary" href="#/new">+ New combo</a></div>';
  } else {
    body = '<div class="card-grid">' + list.map((c) => {
      const st = STATUS_WORDS[c.status] || STATUS_WORDS.draft;
      const href = c.status === 'draft' ? '#/combo/' + encodeURIComponent(c.id) + '/fill' : '#/combo/' + encodeURIComponent(c.id);
      return '<a class="combo-card" href="' + esc(href) + '">' + comboPicture(c) +
        '<div class="card-name">' + esc(c.name) + '</div>' +
        '<div class="card-mix">' + esc(mixText(c)) + '</div>' +
        '<div class="card-status" style="color:' + st.color + '">' + esc(st.text) + '</div></a>';
    }).join('') + '</div>';
  }
  return navMain('main') + '<main class="page narrow">' +
    '<div class="head-row"><div><h1>Combos</h1>' +
    '<div class="lead">A combo is a full outfit: items you already sell, plus new pieces for the empty spots.</div></div>' +
    '<a class="btn-primary" href="#/new" style="margin-left:auto">+ New combo</a></div>' +
    body +
    '<div class="strip">' +
    '<div><div class="strip-n">1</div><div class="strip-t">Pick items you own</div><div class="strip-d">Any of them, as many as you like. The same item can be in lots of combos.</div></div>' +
    '<div><div class="strip-n">2</div><div class="strip-t">Fill the empty spots</div><div class="strip-d">Claude suggests a new piece for each spot. Keep it, swap it or skip it.</div></div>' +
    '<div><div class="strip-n">3</div><div class="strip-t">Get the reference sheet</div><div class="strip-d">The whole combo and each new piece, shown on a Roblox character.</div></div>' +
    '</div></main>';
}

function comboPicture(c) {
  const first = (c.images || []).find(hasPicture);
  if (first) return '<div class="combo-pic">' + imgTag(first, '') + '</div>';
  const thumbs = [];
  c.pieces.forEach((p) => {
    if (p.kind !== 'owned' || thumbs.length >= 4) return;
    const it = itemById(p.itemId);
    if (it && hasPicture(it.thumb) && !thumbs.includes(it.thumb)) thumbs.push(it.thumb);
  });
  if (thumbs.length) {
    return '<div class="combo-pic"><div class="mosaic n' + thumbs.length + '">' + thumbs.map((t) => imgTag(t, '')).join('') + '</div></div>';
  }
  return '<div class="combo-pic">' + avatarSvg({ label: 'No picture yet' }) + '</div>';
}

function renderItems() {
  const sync = S.data.sync || {};
  const update = '';
  let status;
  if (S.data.itemsMissing) {
    status = '<div class="muted small">No items yet. Ask Claude to “Update our items” and it will read your store.</div>';
  } else {
    status = '<div class="muted small">' +
      esc(sync.at ? 'Last updated ' + timeAgo(sync.at) + '. ' : '') + 'Uploaded something new? Ask Claude to “Update our items”.</div>';
  }
  const err = '';
  return navMain('items') + '<main class="page">' +
    '<div class="head-row"><div><h1>Our items</h1><div class="lead">Everything grail.rbxm sells that fits a spot on the character.</div></div>' +
    '<div class="head-actions sync-box">' + status + update + '</div></div>' +
    err + filtersHtml() + '<div id="grid">' + itemGridHtml(false) + '</div></main>';
}

function renderPick() {
  const picks = S.pick.sel.map(itemById).filter(Boolean);
  const n = picks.length;
  const summary = n === 0 ? 'Nothing picked yet.' : plural(n, 'item', 'items') + ' picked. Next, Claude suggests new pieces for the empty spots.';
  const tray = (n ? '<div class="tray-list">' + picks.map((it) =>
    '<div class="tray-row"><span>' + esc(it.name) + '</span><span>' + esc(it.slot) + '</span></div>').join('') + '</div>' : '');
  return navSteps('#/', 'Cancel', 1) + '<main class="page">' +
    '<h1>Pick the items you own</h1>' +
    '<div class="lead">Tap any item to add it. Pick as many as you like, even ones already used in other combos.</div>' +
    '<div class="split"><div class="split-main">' + filtersHtml() + '<div id="grid">' + itemGridHtml(true) + '</div></div>' +
    '<aside class="tray" aria-label="Your combo so far"><div class="tray-title">Your combo so far</div>' + tray +
    '<div class="muted small">' + esc(summary) + '</div>' +
    '<label class="field-label" for="combo-name">Name (you can leave this empty)</label>' +
    '<input id="combo-name" class="input" data-bind="pick-name" data-key="pick-name" maxlength="120" placeholder="Combo ' + (combos().length + 1) + '" value="' + esc(S.pick.name) + '">' +
    '<button type="button" class="btn-primary" data-act="create" data-key="create"' + (S.busy ? ' disabled' : '') + '>Next</button>' +
    '<div class="center-note">No items? Press Next and Claude suggests a piece for every spot.</div>' +
    '</aside></div></main>';
}

function renderFill(combo) {
  const ownedCount = counts(combo).owned;
  const fresh = counts(combo).fresh;
  const creditCount = credits(S.settings.creditsPerImage, combo);
  const intro = ownedCount
    ? (ownedCount === 1 ? 'Your item is in place. ' : 'Your ' + ownedCount + ' items are in place. ') + 'Each empty spot has a starting idea. Claude matches it to the style of your items when it draws it.'
    : 'Claude suggested a new piece for each spot. Keep it, swap it or skip it.';
  const dots = SLOT_ORDER.map((slot) => {
    const f = slotFacts(slot);
    if (!f || !f.dot) return null;
    const ps = combo.pieces.filter((p) => p.slot === slot);
    const kind = ps.some((p) => p.kind === 'owned') ? 'owned' : ps.some((p) => p.kind === 'new') ? 'new' : 'skipped';
    const color = kind === 'owned' ? COLOR.bone : kind === 'new' ? COLOR.orange : COLOR.grey;
    const word = kind === 'owned' ? 'yours' : kind === 'new' ? 'new piece' : 'left empty';
    return { x: f.dot[0], y: f.dot[1], color, title: slot + ': ' + word };
  }).filter(Boolean);
  const anySkipped = combo.pieces.some((p) => p.kind === 'skipped');
  const rows = SLOT_ORDER.map((slot) => combo.pieces.filter((p) => p.slot === slot).map((p) => fillRow(combo, p)).join('')).join('');
  return navSteps('#/', 'Back', 2) + '<main class="page">' +
    '<h1>Fill the empty spots</h1>' +
    '<div class="lead">' + esc(combo.name) + ' · ' + esc(intro) + '</div>' +
    '<div class="split">' +
    '<div class="diagram-box">' + avatarSvg({ dots, label: 'Roblox character showing which spots are filled' }) +
    '<div class="legend">' +
    '<div><i style="background:' + COLOR.bone + '"></i>Yours, already in the store</div>' +
    '<div><i style="background:' + COLOR.orange + '"></i>New piece to make</div>' +
    (anySkipped ? '<div><i style="background:' + COLOR.grey + '"></i>Left empty</div>' : '') +
    '</div></div>' +
    '<div class="rows">' + rows +
    '<div class="bottom-bar"><div>' +
    '<div class="bottom-big">' + esc(plural(fresh, 'new piece', 'new pieces')) + ' to draw</div>' +
    '<div class="muted small">About ' + esc(creditCount.toLocaleString('en-US')) + ' image credits. Nothing is drawn until you press the button.</div></div>' +
    '<button type="button" class="btn-primary" data-act="make" data-key="make"' + (S.busy ? ' disabled' : '') + '>Make this combo</button></div>' +
    '<div class="muted" style="font-size:14px">Claude draws queued combos the next time you tell it “run the combo queue”. ' +
    '<button type="button" class="link-btn" data-act="facts" data-key="facts" aria-expanded="' + S.fill.facts + '">' +
    (S.fill.facts ? 'Hide size and placement details' : 'Show size and placement details') + '</button></div>' +
    '</div></div></main>';
}

function fillRow(combo, p) {
  let kind, color, text, buttons;
  const key = esc(p.id);
  const b = (act, label, quiet) => '<button type="button" class="btn-sm' + (quiet ? ' quiet' : '') + '" data-act="' + act +
    '" data-id="' + key + '" data-key="' + act + '-' + key + '">' + esc(label) + '</button>';
  if (p.kind === 'owned') {
    kind = 'Yours'; color = COLOR.bone; text = esc(pieceName(p));
    buttons = b('remove', 'Remove', true) + '<button type="button" class="btn-sm quiet" data-act="add-second" data-slot="' + esc(p.slot) +
      '" data-key="add-' + esc(p.slot) + '" aria-expanded="' + (S.fill.adding === p.slot) + '">Add a second</button>';
  } else if (p.kind === 'new') {
    kind = 'New idea'; color = COLOR.orange;
    text = esc(pieceName(p)) + (p.assets && p.assets.length ? '<div class="piece-assets">' + esc(p.assets.join(' · ')) + '</div>' : '');
    buttons = b('swap', 'Swap idea') + b('edit', 'Change') + b('skip', 'Skip', true);
  } else {
    kind = 'Skipped'; color = COLOR.muted; text = '<span class="skipped-text">Left empty' + (p.title ? ': ' + esc(p.title) : '') + '</span>';
    buttons = b('bring-back', 'Bring back');
  }
  let extra = '';
  if (S.fill.editing === p.id && S.fill.draft) {
    extra = '<div class="editor">' +
      '<label class="field-label" for="ed-title">What is it?</label>' +
      '<input id="ed-title" class="input" maxlength="200" data-bind="ed-title" data-key="ed-title" value="' + esc(S.fill.draft.title) + '">' +
      '<label class="field-label" for="ed-assets">What’s in it (one thing per line)</label>' +
      '<textarea id="ed-assets" class="input" data-bind="ed-assets" data-key="ed-assets">' + esc(S.fill.draft.assets) + '</textarea>' +
      '<div class="row-btns"><button type="button" class="btn-primary compact" data-act="edit-save" data-id="' + key + '" data-key="edit-save">Save</button>' +
      '<button type="button" class="btn-line" data-act="edit-cancel" data-key="edit-cancel">Cancel</button></div></div>';
  }
  if (p.kind === 'owned' && S.fill.adding === p.slot && combo.pieces.filter((q) => q.slot === p.slot && q.kind === 'owned').pop() === p) {
    const inCombo = new Set(combo.pieces.filter((q) => q.kind === 'owned').map((q) => q.itemId));
    const choices = S.data.items.filter((it) => it.slot === p.slot && !inCombo.has(it.id));
    extra += '<div class="adder"><div class="sub-title">Add a second ' + esc(p.slot.toLowerCase()) + ' piece</div>' +
      (choices.length ? '<div class="adder-grid">' + choices.map((it) => {
        return '<button type="button" class="adder-item" data-act="add-owned" data-slot="' + esc(p.slot) + '" data-id="' + esc(it.id) + '" data-key="add-owned-' + esc(it.id) + '">' +
          imgTag(it.thumb, '') + '<span>' + esc(it.name) + '</span></button>';
      }).join('') + '</div>' : '<div class="muted small">You have no other items for this spot.</div>') +
      '<div class="row-btns"><button type="button" class="btn-line" data-act="add-idea" data-slot="' + esc(p.slot) + '" data-key="add-idea">Add a new idea instead</button>' +
      '<button type="button" class="btn-line" data-act="add-cancel" data-key="add-cancel">Cancel</button></div></div>';
  }
  if (S.fill.facts) extra += factsHtml(p.slot);
  return '<div class="piece-row"><div class="piece-main">' +
    '<div class="piece-slot">' + esc(p.slot) + '</div>' +
    '<div class="piece-text"><div class="piece-kind" style="color:' + color + '">' + esc(kind) + '</div><div>' + text + '</div></div>' +
    '<div class="row-btns">' + buttons + '</div></div>' + extra + '</div>';
}

function renderSheet(combo) {
  const visible = combo.pieces.filter((p) => p.kind !== 'skipped');
  if (!visible.some((p) => p.id === S.sheet.piece)) {
    const firstNew = visible.find((p) => p.kind === 'new');
    S.sheet.piece = (firstNew || visible[0] || {}).id || null;
  }
  const images = (combo.images || []).filter(hasPicture);
  let views;
  if (!images.length) {
    views = ['Whole combo, front', 'Whole combo, back'].map((label) =>
      '<figure class="view">' + avatarSvg({ label: label + ' (not drawn yet)' }) + '<figcaption>' + esc(label) + ' · not drawn yet</figcaption></figure>').join('');
  } else if (images.length === 1) {
    views = '<figure class="view wide">' + imgTag(images[0], 'The whole combo on a Roblox character') + '<figcaption>Whole combo</figcaption></figure>';
  } else {
    views = images.map((src, i) => '<figure class="view">' + imgTag(src, 'The whole combo, picture ' + (i + 1)) + '<figcaption>Whole combo, picture ' + (i + 1) + '</figcaption></figure>').join('');
  }
  const cards = visible.map((p) => {
    const isNew = p.kind === 'new';
    const sel = p.id === S.sheet.piece;
    let pic;
    if (isNew) {
      const src = (p.images || []).find(hasPicture);
      pic = src ? imgTag(src, '') : 'Not drawn yet';
    } else {
      const it = itemById(p.itemId);
      pic = it && hasPicture(it.thumb) ? imgTag(it.thumb, '') : 'In the store';
    }
    return '<button type="button" class="piece-card" data-act="piece" data-id="' + esc(p.id) + '" data-key="piece-' + esc(p.id) + '" aria-current="' + sel + '">' +
      '<span class="piece-pic">' + pic + '</span>' +
      '<span class="pk" style="color:' + (isNew ? COLOR.orange : COLOR.bone) + '">' + (isNew ? 'New' : 'Yours') + ' · ' + esc(p.slot) + '</span>' +
      '<span class="pn">' + esc(pieceName(p)) + '</span></button>';
  }).join('');
  const piece = visible.find((p) => p.id === S.sheet.piece);
  return '<nav class="nav" aria-label="Main"><div class="brand">Combo Studio</div><a class="nav-link" href="#/">All combos</a>' +
    '<span class="save-state" data-save aria-live="polite">' + saveStateHtml() + '</span></nav>' +
    '<main class="page">' +
    '<div class="head-row" style="margin-bottom:24px">' + sheetTitle(combo) +
    '<div class="head-actions">' +
    '<button type="button" class="btn-line" data-act="ask" data-key="ask" aria-expanded="' + S.sheet.asking + '">Ask Claude for changes</button>' +
    '<button type="button" class="btn-primary compact" data-act="download" data-key="download"' + (S.sheet.packing ? ' disabled' : '') + '>' +
    (S.sheet.packing ? '<span class="spinner" aria-hidden="true"></span>Preparing…' : 'Download for modelers') + '</button>' +
    '</div></div>' +
    askPanel(combo) + waitingPanel(combo, images.length) +
    '<div class="views">' + views + '</div>' +
    '<h2>In this combo</h2>' +
    (cards ? '<div class="item-grid">' + cards + '</div>' : '<div class="muted">Every spot was skipped.</div>') +
    (piece ? piecePanel(piece) : '') +
    manageRow(combo) + '</main>';
}

function sheetTitle(combo) {
  if (S.sheet.renaming) {
    return '<div style="display:flex;flex-wrap:wrap;gap:10px;align-items:center">' +
      '<label for="rename" class="sr-only">Combo name</label>' +
      '<input id="rename" class="input" style="width:320px" maxlength="120" data-bind="rename" data-key="rename" value="' + esc(S.sheet.nameText) + '">' +
      '<button type="button" class="btn-primary compact" data-act="rename-save" data-key="rename-save">Save name</button>' +
      '<button type="button" class="btn-line" data-act="rename-cancel" data-key="rename-cancel">Cancel</button></div>';
  }
  return '<div><h1>' + esc(combo.name) + '</h1><div class="muted">' + esc(mixText(combo)) + '</div></div>';
}

function askPanel(combo) {
  if (!S.sheet.asking) return '';
  return '<div class="panel ask" style="margin-bottom:24px">' +
    '<label class="sub-title" for="ask-text">What should Claude change?</label>' +
    '<textarea id="ask-text" class="input" data-bind="ask" data-key="ask-text" placeholder="For example: make the bag smaller and use the same silver as the cap.">' + esc(S.sheet.askText) + '</textarea>' +
    '<div class="row-btns"><button type="button" class="btn-primary compact" data-act="ask-send" data-key="ask-send"' + (S.busy ? ' disabled' : '') + '>Save and send to Claude</button>' +
    '<button type="button" class="btn-line" data-act="ask-cancel" data-key="ask-cancel">Cancel</button></div>' +
    '<div class="muted small">Claude makes the changes the next time you tell it “run the combo queue”.</div></div>';
}

function waitingPanel(combo, imageCount) {
  if (combo.status !== 'queued') return '';
  const intro = imageCount
    ? 'Your change request is waiting. The pictures below are the last ones Claude made.'
    : 'Nothing has been drawn yet. Here is what happens next:';
  return '<section class="wait" aria-label="Waiting for Claude"><div>' +
    '<div class="wait-title">Waiting for Claude</div>' +
    '<div class="muted">' + esc(intro) + '</div>' +
    '<ol><li>Open Claude.</li><li>Send it the message “' + esc(QUEUE_MESSAGE) + '”.</li>' +
    '<li>Come back here when it says it is done.</li></ol>' +
    (combo.changeRequest ? '<blockquote>You asked for: ' + esc(combo.changeRequest) + '</blockquote>' : '') +
    '</div><div class="copy-box"><button type="button" class="btn-primary compact" data-act="copy" data-key="copy">' + (S.sheet.copied ? 'Copied ✓' : 'Copy the message for Claude') + '</button>' +
    (S.sheet.copyFallback ? '<label class="field-label" for="copy-text">Copy this text:</label><input id="copy-text" class="input" readonly value="' + esc(QUEUE_MESSAGE) + '">' : '') +
    '</div></section>';
}

function piecePanel(p) {
  const isNew = p.kind === 'new';
  const facts = slotFacts(p.slot);
  const box = facts && facts.box;
  let shots;
  if (isNew) {
    const imgs = (p.images || []).filter(hasPicture);
    if (imgs.length) {
      shots = '<div class="shots' + (imgs.length === 1 ? ' one' : '') + '" style="grid-template-columns:repeat(' + imgs.length + ',minmax(0,1fr))">' +
        imgs.map((src) => '<figure>' + imgTag(src, pieceName(p) + ' on a Roblox character') + '</figure>').join('') + '</div>';
    } else {
      shots = '<div class="shots" style="grid-template-columns:repeat(3,minmax(0,1fr))">' + ['Front', 'Side', 'Back'].map((label) =>
        '<figure>' + avatarSvg({ box, label: 'Where the piece sits, ' + label.toLowerCase() }) + '<figcaption class="muted small">' + label + ' · not drawn yet</figcaption></figure>').join('') + '</div>';
    }
  } else {
    const it = itemById(p.itemId);
    shots = '<div class="shots one">' + (it && hasPicture(it.thumb) ? '<figure>' + imgTag(it.thumb, pieceName(p)) + '</figure>'
      : '<figure>' + avatarSvg({ box, label: 'Where the item sits' }) + '</figure>') + '</div>';
  }
  let select = '';
  if (isNew) {
    const opts = (p.status === 'idea' ? ['idea'] : []).concat(['ready', 'modeling', 'uploaded']);
    select = '<label for="piece-status">Status</label><select id="piece-status" class="select" data-bind="piece-status" data-id="' + esc(p.id) + '" data-key="piece-status">' +
      opts.map((v) => '<option value="' + v + '"' + (p.status === v ? ' selected' : '') + '>' + esc(PIECE_STATUS_WORDS[v]) + '</option>').join('') + '</select>';
  }
  let whatsIn;
  if (isNew) {
    whatsIn = (p.assets && p.assets.length) ? '<ul>' + p.assets.map((a) => '<li>' + esc(a) + '</li>').join('') + '</ul>' : '<div class="muted">Not set yet.</div>';
  } else {
    const it = itemById(p.itemId);
    whatsIn = '<div>' + esc((it && it.description) || 'Already in the store.') + '</div>';
  }
  const keep = (p.keepInMind && p.keepInMind.length)
    ? '<ul>' + p.keepInMind.map((a) => '<li>' + esc(a) + '</li>').join('') + '</ul>'
    : '<div class="muted">' + (isNew ? 'Claude adds notes here when it draws this piece.' : 'Nothing extra. It is already made.') + '</div>';
  return '<section class="panel" style="margin-top:40px" aria-label="Selected piece">' +
    '<div class="piece-head"><div><div class="piece-kind" style="color:' + (isNew ? COLOR.orange : COLOR.bone) + '">' + (isNew ? 'New' : 'Yours') + ' · ' + esc(p.slot) + '</div>' +
    '<h2>' + esc(pieceName(p)) + '</h2></div>' + select + '</div>' +
    shots +
    '<div class="two-col"><div><div class="sub-title">What’s in it</div>' + whatsIn + '</div>' +
    '<div><div class="sub-title">Keep in mind</div>' + keep + '</div></div>' +
    '<button type="button" class="btn-line" style="margin-top:18px" data-act="details" data-key="details" aria-expanded="' + S.sheet.details + '">' +
    (S.sheet.details ? 'Hide details for modelers' : 'Show details for modelers (size, attachment, colours, listing text)') + '</button>' +
    (S.sheet.details ? factsHtml(p.slot, p.details) : '') + '</section>';
}

function manageRow(combo) {
  if (S.sheet.confirmDelete) {
    return '<div class="manage"><div class="confirm" role="alert"><span>Delete “' + esc(combo.name) + '”? Its pictures stay in the repository, but the combo is gone from this list.</span>' +
      '<button type="button" class="btn-danger" data-act="delete-yes" data-key="delete-yes">Delete it</button>' +
      '<button type="button" class="btn-line" data-act="delete-no" data-key="delete-no">Keep it</button></div></div>';
  }
  return '<div class="manage">' +
    (combo.status === 'draft' ? '<a class="btn-line" href="#/combo/' + esc(encodeURIComponent(combo.id)) + '/fill">Back to filling the spots</a>' : '') +
    '<button type="button" class="btn-line" data-act="rename" data-key="rename-btn">Rename</button>' +
    '<button type="button" class="btn-line" data-act="delete" data-key="delete-btn">Delete combo</button></div>';
}

function renderSettings() {
  const st = S.setup;
  const connected = !!S.settings.token;
  const result = st.result ? '<div class="' + (st.ok ? 'ok-text' : 'error-text') + '" role="status">' + esc(st.result) + '</div>' : '';
  const adv = st.advanced ? '<div class="adv">' +
    field('set-owner', 'Repository owner', st.owner, 'text') +
    field('set-repo', 'Repository name', st.repo, 'text') +
    field('set-branch', 'Data branch', st.branch, 'text') +
    field('set-credits', 'Image credits per picture', st.credits, 'number') + '</div>' : '';
  return navMain('settings') + '<main class="page narrow settings">' +
    '<h1>' + (connected ? 'Settings' : 'Connect to GitHub') + '</h1>' +
    '<div class="lead">Combo Studio keeps your combos in your private GitHub repository. It needs a key (a “token”) to open it.</div>' +
    '<div class="panel"><ol class="setup-steps">' +
    '<li>Open <a href="' + TOKEN_PAGE + '" target="_blank" rel="noopener">GitHub’s new token page</a> (sign in if asked).</li>' +
    '<li>Give it a name like “Combo Studio” and pick how long it should last.</li>' +
    '<li>Under <b>Repository access</b>, choose <b>Only select repositories</b> and pick <b>' + esc(st.repo || 'combos') + '</b>.</li>' +
    '<li>Under <b>Permissions</b>, set <b>Contents</b> to <b>Read and write</b>.</li>' +
    '<li>Press <b>Generate token</b>, copy it and paste it below.</li></ol>' +
    '<div class="form">' +
    field('set-token', connected ? 'New token (leave empty to keep the current one)' : 'Your token', st.token, 'password') +
    '<div class="muted small">The token is stored only in this browser and is sent only to GitHub.</div>' +
    '<button type="button" class="link-btn" data-act="advanced" data-key="advanced" aria-expanded="' + st.advanced + '">' + (st.advanced ? 'Hide advanced' : 'Advanced') + '</button>' +
    adv + result +
    '<div class="row-btns"><button type="button" class="btn-primary compact" data-act="connect" data-key="connect"' + (st.testing ? ' disabled' : '') + '>' +
    (st.testing ? '<span class="spinner" aria-hidden="true"></span>Checking…' : 'Connect') + '</button>' +
    (connected ? '<button type="button" class="btn-line" data-act="forget" data-key="forget">Forget token on this device</button>' : '') +
    '</div></div></div></main>';
}

function field(id, label, value, type) {
  return '<label class="field-label" for="' + id + '">' + esc(label) + '</label>' +
    '<input id="' + id + '" class="input" type="' + type + '" autocomplete="off" spellcheck="false" data-bind="' + id + '" data-key="' + id + '" value="' + esc(value) + '">';
}

function renderLoadError() {
  return navMain('') + '<main class="page narrow"><h1>Could not open your combos</h1>' +
    '<p class="lead">' + esc(S.loadError) + '</p>' +
    '<div class="row-btns"><button type="button" class="btn-primary compact" data-act="reload" data-key="reload">Try again</button>' +
    (DEMO || ARTIFACT ? '' : '<a class="btn-line" href="#/settings">Open Settings</a>') + '</div></main>';
}

/** Draws the current route. Keeps keyboard focus on the same control across redraws. */
function render() {
  const active = document.activeElement;
  const focusKey = active && active.dataset ? active.dataset.key : null;
  const r = S.route;
  let html;
  if (!ARTIFACT && (r.screen === 'settings' || (!DEMO && !S.settings.token))) html = renderSettings();
  else if (S.loadError) html = renderLoadError();
  else if (!S.data) html = '<div class="loading" role="status">' + (S.slow ? 'Still loading. Your combos cannot be reached yet; they will appear here when they can.' : 'Loading…') + '</div>';
  else if (r.screen === 'items') html = renderItems();
  else if (r.screen === 'new') html = renderPick();
  else if (r.screen === 'fill' || r.screen === 'sheet') {
    const combo = comboById(r.id);
    html = !combo ? notFound() : r.screen === 'fill' ? renderFill(combo) : renderSheet(combo);
  } else html = renderMain();
  app.innerHTML = (DEMO ? '<div class="demo-banner">Demo data, nothing is saved.</div>' : '') + html;
  hydrateImages();
  if (focusKey) {
    const again = app.querySelector('[data-key="' + CSS.escape(focusKey) + '"]');
    if (again) again.focus();
  }
}

/** Pictures stored on the data branch are fetched through the store, then shown. */
function hydrateImages(root) {
  (root || app).querySelectorAll('img[data-img]').forEach((img) => {
    const path = img.getAttribute('data-img');
    img.removeAttribute('data-img');
    if (!S.store) return;
    S.store.imageUrl(path).then((url) => { if (url) img.src = url; else brokenImage(img); }, () => brokenImage(img));
  });
}

function brokenImage(img) {
  if (!img.parentNode) return;
  const span = document.createElement('span');
  span.className = 'img-missing';
  span.textContent = 'No picture';
  img.replaceWith(span);
}

/* ---------------------------------------------------------------- 6. actions + events */

function parseRoute(hash) {
  const h = String(hash || '#/').replace(/^#/, '');
  let m;
  if (h === '/items') return { screen: 'items', id: null };
  if (h === '/new') return { screen: 'new', id: null };
  if (h === '/settings') return { screen: 'settings', id: null };
  if ((m = h.match(/^\/combo\/([^/]+)\/fill$/))) return { screen: 'fill', id: decodeURIComponent(m[1]) };
  if ((m = h.match(/^\/combo\/([^/]+)$/))) return { screen: 'sheet', id: decodeURIComponent(m[1]) };
  return { screen: 'main', id: null };
}

/** Go to a route like '#/combo/c1'. Hash mode uses the address bar; artifact mode keeps it in memory. */
function go(hash) {
  if (ARTIFACT) onRoute(hash);
  else location.hash = hash;
}

function onRoute(hash) {
  const next = parseRoute(typeof hash === 'string' ? hash : location.hash);
  if (next.screen !== S.route.screen || next.id !== S.route.id) {
    S.fill = { editing: null, draft: null, adding: null, facts: S.fill.facts };
    S.sheet = freshSheet();
    if (next.screen === 'settings') S.setup = freshSetup();
    if (next.screen === 'new' && S.route.screen !== 'new') S.pick = { sel: [], name: '' };
    if (next.screen !== S.route.screen) S.filter = { q: '', slot: 'All' };
    window.scrollTo(0, 0);
  }
  S.route = next;
  render();
}

/** Copy of the current combo to change. */
function currentCombo() {
  const c = comboById(S.route.id);
  return c ? JSON.parse(JSON.stringify(c)) : null;
}

function findPiece(combo, id) { return combo.pieces.find((p) => p.id === id); }

function removePiece(combo, piece) {
  const others = combo.pieces.filter((p) => p.slot === piece.slot && p.id !== piece.id && p.kind !== 'skipped');
  combo.pieces = combo.pieces.filter((p) => p.id !== piece.id);
  if (!others.length && !combo.pieces.some((p) => p.slot === piece.slot)) {
    combo.pieces.push({ id: newId(), slot: piece.slot, kind: 'skipped', status: 'idea' });
  }
}

/** Fallback when the clipboard is not available: show the text selected, ready to copy. */
function showCopyFallback() {
  S.sheet.copyFallback = true;
  render();
  const input = document.getElementById('copy-text');
  if (input) { input.focus(); input.select(); }
}

/** Build the modelers' zip in the browser and hand it over as a download. */
async function downloadPack(combo) {
  const paths = (combo.images || []).concat(...combo.pieces.map((p) => p.images || [])).filter(hasPicture);
  const names = packNames(paths);
  const files = [{ name: 'combo.txt', data: buildPackText(combo, S.data.items, S.data.slots) }];
  let missed = 0;
  for (let i = 0; i < paths.length; i++) {
    try { files.push({ name: names[i], data: await S.store.imageBytes(paths[i]) }); } catch (e) { missed++; }
  }
  const blob = new Blob([makeZip(files)], { type: 'application/zip' });
  const filename = (combo.name.replace(/[^\w\- ]+/g, '_').trim() || 'combo') + '.zip';
  if (missed) showNotice(plural(missed, 'picture', 'pictures') + ' could not be added to the download. Try again in a minute.');
  if (ARTIFACT) { await saveThroughClaude(filename, blob); return; }
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
}

/** Artifact frames refuse ordinary downloads: hand the file to Claude's downloads capability. */
async function saveThroughClaude(filename, blob) {
  let downloads = null;
  try { downloads = await window.claude.use('downloads'); } catch (e) { downloads = null; }
  if (!downloads) { showNotice('Downloading is not available here. Open Combo Studio in claude.ai in a browser to download.'); return; }
  try {
    await downloads.save({ filename, data: blob });
  } catch (e) {
    const code = e && e.code;
    if (code === 'declined') return;
    if (code === 'rate_limited') showNotice('A download is already waiting for your answer. Finish that one first.');
    else if (code === 'host_unavailable') showNotice('This app cannot save files. Open Combo Studio in a browser or on a computer to download.');
    else showNotice('The download did not go through. Try again in a moment.');
  }
}

const actions = {
  dismiss() { showNotice(''); },

  filter(el) { S.filter.slot = el.dataset.slot; render(); },

  'toggle-item'(el) {
    const id = Number(el.dataset.id);
    const i = S.pick.sel.indexOf(id);
    if (i >= 0) S.pick.sel.splice(i, 1); else S.pick.sel.push(id);
    render();
  },

  create() {
    let combo;
    try {
      combo = createCombo({ items: S.data.items, combos: combos(), ideas: S.data.ideas, itemIds: S.pick.sel, name: S.pick.name, makeId: newId });
    } catch (e) {
      showNotice('Could not make the combo: ' + e.message);
      return;
    }
    S.store.putCombo(combo);
    S.pick = { sel: [], name: '' };
    go('#/combo/' + encodeURIComponent(combo.id) + '/fill');
  },

  'retry-save'() { showNotice(''); if (S.store) S.store.retry(); },
  reload() { boot(); },

  /* Settings */
  advanced() { S.setup.advanced = !S.setup.advanced; render(); },
  async connect() {
    const st = S.setup;
    const next = Object.assign({}, S.settings, {
      owner: st.owner.trim() || 'kentonepic', repo: st.repo.trim() || 'combos', branch: st.branch.trim() || 'data',
      creditsPerImage: Math.max(0, Number(st.credits) || 0),
    });
    if (st.token.trim()) next.token = st.token.trim();
    if (!next.token) { st.ok = false; st.result = 'Paste your token first.'; render(); return; }
    st.testing = true; st.result = ''; render();
    try {
      await new GitHubStore(next).checkAccess();
      saveSettings(next);
      st.ok = true; st.token = '';
      st.result = 'Connected to ' + next.owner + '/' + next.repo + '. Your combos are loading.';
      S.settings = next;
      await boot();
      if (!S.loadError) go('#/');
    } catch (e) {
      st.ok = false;
      st.result = e && e.message ? e.message : 'Could not connect.';
    } finally {
      st.testing = false; render();
    }
  },
  forget() {
    S.settings = forgetToken();
    S.store = null; S.data = null; S.saveState = '';
    S.setup = freshSetup();
    S.setup.ok = true; S.setup.result = 'The token is gone from this browser.';
    render();
  },

  /* Fill */
  swap(el) {
    const combo = currentCombo(); const p = combo && findPiece(combo, el.dataset.id);
    if (!p) return;
    const idea = nextIdea(combo, p.slot, p.ideaId, p.id);
    if (!idea) { showNotice('There are no other ideas for this spot yet.'); return; }
    Object.assign(p, { ideaId: idea.id, title: idea.title, assets: (idea.assets || []).slice() });
    if (S.fill.editing === p.id) S.fill.editing = null;
    saveCombo(combo);
  },
  edit(el) {
    const combo = currentCombo(); const p = combo && findPiece(combo, el.dataset.id);
    if (!p) return;
    S.fill.editing = p.id;
    S.fill.draft = { title: p.title || '', assets: (p.assets || []).join('\n') };
    render();
    const t = document.getElementById('ed-title'); if (t) t.focus();
  },
  'edit-cancel'() { S.fill.editing = null; S.fill.draft = null; render(); },
  'edit-save'(el) {
    const combo = currentCombo(); const p = combo && findPiece(combo, el.dataset.id);
    if (!p || !S.fill.draft) return;
    const title = S.fill.draft.title.trim();
    if (!title) { showNotice('Give the piece a short name first.'); return; }
    p.title = title;
    p.assets = S.fill.draft.assets.split('\n').map((s) => s.trim()).filter(Boolean);
    S.fill.editing = null; S.fill.draft = null;
    saveCombo(combo);
  },
  skip(el) {
    const combo = currentCombo(); const p = combo && findPiece(combo, el.dataset.id);
    if (!p) return;
    const others = combo.pieces.filter((q) => q.slot === p.slot && q.id !== p.id && q.kind !== 'skipped');
    if (others.length) combo.pieces = combo.pieces.filter((q) => q.id !== p.id);
    else p.kind = 'skipped';
    if (S.fill.editing === p.id) S.fill.editing = null;
    saveCombo(combo);
  },
  'bring-back'(el) {
    const combo = currentCombo(); const p = combo && findPiece(combo, el.dataset.id);
    if (!p) return;
    if (!p.title) {
      const idea = nextIdea(combo, p.slot, null, p.id);
      if (!idea) { showNotice('There are no ideas for this spot yet.'); return; }
      Object.assign(p, { ideaId: idea.id, title: idea.title, assets: (idea.assets || []).slice() });
    }
    p.kind = 'new';
    p.status = 'idea';
    saveCombo(combo);
  },
  remove(el) {
    const combo = currentCombo(); const p = combo && findPiece(combo, el.dataset.id);
    if (!p) return;
    removePiece(combo, p);
    if (S.fill.adding === p.slot) S.fill.adding = null;
    saveCombo(combo);
  },
  'add-second'(el) { S.fill.adding = S.fill.adding === el.dataset.slot ? null : el.dataset.slot; render(); },
  'add-cancel'() { S.fill.adding = null; render(); },
  'add-owned'(el) {
    const combo = currentCombo(); if (!combo) return;
    combo.pieces.push({ id: newId(), slot: el.dataset.slot, kind: 'owned', itemId: Number(el.dataset.id), status: 'uploaded' });
    S.fill.adding = null;
    saveCombo(combo);
  },
  'add-idea'(el) {
    const combo = currentCombo(); if (!combo) return;
    const idea = nextIdea(combo, el.dataset.slot, null, null);
    if (!idea) { showNotice('There are no ideas for this spot yet.'); return; }
    combo.pieces.push(ideaPiece(idea, newId));
    S.fill.adding = null;
    saveCombo(combo);
  },
  facts() { S.fill.facts = !S.fill.facts; render(); },
  make() {
    const combo = currentCombo(); if (!combo) return;
    combo.status = 'queued';
    combo.queuedAt = nowIso();
    saveCombo(combo);
    go('#/combo/' + encodeURIComponent(combo.id));
  },

  /* Sheet */
  piece(el) { S.sheet.piece = el.dataset.id; render(); },
  details() { S.sheet.details = !S.sheet.details; render(); },
  ask() {
    const combo = comboById(S.route.id);
    S.sheet.asking = !S.sheet.asking;
    if (S.sheet.asking) S.sheet.askText = (combo && combo.changeRequest) || '';
    render();
    const t = document.getElementById('ask-text'); if (t) t.focus();
  },
  'ask-cancel'() { S.sheet.asking = false; render(); },
  'ask-send'() {
    const combo = currentCombo(); if (!combo) return;
    const text = S.sheet.askText.trim();
    if (!text) { showNotice('Write what you would like changed first.'); return; }
    combo.changeRequest = text;
    combo.status = 'queued';
    combo.queuedAt = nowIso();
    S.sheet.asking = false;
    saveCombo(combo);
  },
  copy() {
    // Called straight from the click, so the browser allows the clipboard.
    const done = () => {
      S.sheet.copied = true; S.sheet.copyFallback = false; render();
      setTimeout(() => { S.sheet.copied = false; render(); }, 2000);
    };
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(QUEUE_MESSAGE).then(done, showCopyFallback);
      else showCopyFallback();
    } catch (e) { showCopyFallback(); }
  },
  async download() {
    const combo = comboById(S.route.id);
    if (!combo || S.sheet.packing) return;
    S.sheet.packing = true; render();
    try { await downloadPack(combo); } catch (e) { showNotice('Could not prepare the download: ' + e.message); }
    S.sheet.packing = false; render();
  },
  rename() {
    const combo = comboById(S.route.id);
    S.sheet.renaming = true; S.sheet.nameText = combo ? combo.name : '';
    render();
    const t = document.getElementById('rename'); if (t) { t.focus(); t.select(); }
  },
  'rename-cancel'() { S.sheet.renaming = false; render(); },
  'rename-save'() {
    const combo = currentCombo(); if (!combo) return;
    const name = S.sheet.nameText.trim();
    if (!name) { showNotice('The combo needs a name.'); return; }
    combo.name = name;
    S.sheet.renaming = false;
    saveCombo(combo);
  },
  delete() { S.sheet.confirmDelete = true; render(); },
  'delete-no'() { S.sheet.confirmDelete = false; render(); },
  'delete-yes'() {
    S.store.removeCombo(S.route.id);
    go('#/');
  },
};

/** Text fields: keep what is typed in S without redrawing (except search, which redraws the grid). */
function onInput(e) {
  const el = e.target;
  switch (el.dataset.bind) {
    case 'search': {
      S.filter.q = el.value;
      const grid = document.getElementById('grid');
      if (grid) grid.innerHTML = itemGridHtml(S.route.screen === 'new');
      break;
    }
    case 'pick-name': S.pick.name = el.value; break;
    case 'ed-title': if (S.fill.draft) S.fill.draft.title = el.value; break;
    case 'ed-assets': if (S.fill.draft) S.fill.draft.assets = el.value; break;
    case 'ask': S.sheet.askText = el.value; break;
    case 'rename': S.sheet.nameText = el.value; break;
    case 'set-token': S.setup.token = el.value; break;
    case 'set-owner': S.setup.owner = el.value; break;
    case 'set-repo': S.setup.repo = el.value; break;
    case 'set-branch': S.setup.branch = el.value; break;
    case 'set-credits': S.setup.credits = el.value; break;
    default: break;
  }
}

function onChange(e) {
  const el = e.target;
  if (el.dataset.bind !== 'piece-status') return;
  const combo = currentCombo(); const p = combo && findPiece(combo, el.dataset.id);
  if (!p) return;
  p.status = el.value;
  saveCombo(combo);
}

function onClick(e) {
  if (ARTIFACT) {
    const link = e.target.closest('a[href^="#/"]');
    if (link) { e.preventDefault(); go(link.getAttribute('href')); return; }
  }
  const el = e.target.closest('[data-act]');
  if (!el || el.disabled) return;
  const fn = actions[el.dataset.act];
  if (fn) { e.preventDefault(); fn(el); }
}

function onKey(e) {
  if (e.key !== 'Enter' || e.target.tagName !== 'INPUT') return;
  const bind = e.target.dataset.bind;
  if (bind === 'rename') actions['rename-save']();
  else if (bind === 'pick-name') actions.create();
  else if (bind === 'ed-title') actions['edit-save']({ dataset: { id: S.fill.editing } });
  else if (bind && bind.startsWith('set-')) actions.connect();
}

app.addEventListener('click', onClick);
noticeEl.addEventListener('click', onClick);
app.addEventListener('input', onInput);
app.addEventListener('change', onChange);
app.addEventListener('keydown', onKey);
if (!ARTIFACT) window.addEventListener('hashchange', () => onRoute());
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible' || !S.store || !S.data) return;
  S.store.refreshCombos().then(() => { if (!S.fill.editing && !S.sheet.asking && !S.sheet.renaming) render(); }, () => {});
});
// Images that fail to load (bad link, offline) get a neutral placeholder.
app.addEventListener('error', (e) => { if (e.target && e.target.tagName === 'IMG') brokenImage(e.target); }, true);
window.addEventListener('beforeunload', () => { if (S.store && S.store.flush) S.store.flush(); });

S.route = parseRoute(ARTIFACT ? '#/' : location.hash);
render();
boot();
