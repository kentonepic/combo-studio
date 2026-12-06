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
  SLOT_ORDER, esc, plural, randomId, isDataPath, isHttpsUrl, counts, mixText, ideaPiece,
  nextIdea as pickNextIdea, createCombo, sortPieces, slotFacts as factsFor, buildPackText, makeZip, packNames, timeAgo,
  chatgptMessage, naturalSort, applyPictures, picturePath,
  isHatSet, createHatSet, setHatCount, syncHatStatus, cleanTheme, MAX_HATS,
} from './logic.js';
import { GitHubStore, DemoStore, ArtifactStore, loadSettings, saveSettings, forgetToken } from './store.js';

/* ---------------------------------------------------------------- 1. constants + state */

const SLOT_FILTER_LABEL = { Hat: 'Hats' };
const COLOR = { bone: '#e4dfd0', orange: '#f0a35e', blue: '#7fb2ff', muted: '#a3a5ad', grey: '#5d6069' };
const STATUS_WORDS = {
  draft: { text: 'Draft', color: COLOR.muted },
  queued: { text: 'Pictures to make', color: COLOR.orange },
  asked: { text: 'Waiting for Claude', color: COLOR.orange },     // queued with a change request
  ready: { text: 'Sheet ready', color: COLOR.blue },
};
const PIECE_STATUS_WORDS = { idea: 'No picture yet', ready: 'Ready to model', modeling: 'Being modeled', uploaded: 'Uploaded' };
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
  hatForm: freshHatForm(),                         // "New hat concepts" form
  fill: { editing: null, draft: null, adding: null, facts: false },
  sheet: freshSheet(),
  setup: freshSetup(),
};

function freshSheet() {
  return { piece: null, details: false, asking: false, askText: '', renaming: false, nameText: '', confirmDelete: false, copied: false, copyFallback: false, packing: false,
    // ChatGPT card: message copied / shown, chosen picture files [{file, url, n}], save progress {done, total}, plain error
    msgCopied: false, msgOpen: false, picks: [], saving: null, picError: '', picNote: '', dragging: false };
}

function freshHatForm() { return { theme: '', count: 3, styleItemId: null, withFace: false }; }

const FACE_HELP = 'Sold as a hat. Roblox’s rules don’t clearly cover hats with faces, so treat it as your call.';

/** Let go of the previews of chosen pictures (object URLs). */
function dropPicks(list) { (list || []).forEach((p) => { try { URL.revokeObjectURL(p.url); } catch (e) { /* ignore */ } }); }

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

function itemsMap() { return new Map(S.data.items.map((it) => [it.id, it])); }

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
  if (isHatSet(combo)) syncHatStatus(combo, itemsMap());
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
    (S.data ? navLink('#/', 'Combos', active === 'main') + navLink('#/hats', 'Hat concepts', active === 'hats') + navLink('#/items', 'Our items', active === 'items') : '') +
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

function comboCardsHtml(list) {
  return '<div class="card-grid">' + list.map((c) => {
    const st = (c.status === 'queued' && c.changeRequest ? STATUS_WORDS.asked : STATUS_WORDS[c.status]) || STATUS_WORDS.draft;
    const href = c.status === 'draft' ? '#/combo/' + encodeURIComponent(c.id) + '/fill' : '#/combo/' + encodeURIComponent(c.id);
    return '<a class="combo-card" href="' + esc(href) + '">' + comboPicture(c) +
      '<div class="card-name">' + esc(c.name) + '</div>' +
      '<div class="card-mix">' + esc(mixText(c)) + '</div>' +
      '<div class="card-status" style="color:' + st.color + '">' + esc(st.text) + '</div></a>';
    }).join('') + '</div>';
}

function newestFirst(list) { return list.slice().sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt))); }

function renderMain() {
  const list = newestFirst(combos().filter((c) => !isHatSet(c)));
  const body = list.length ? comboCardsHtml(list)
    : '<div class="empty"><div class="big">No combos yet</div>' +
      '<div class="muted">Start with “+ New combo”: pick the items you own and Claude suggests the rest.</div>' +
      '<a class="btn-primary" href="#/new">+ New combo</a></div>';
  return navMain('main') + '<main class="page narrow">' +
    '<div class="head-row"><div><h1>Combos</h1>' +
    '<div class="lead">A combo is a full outfit: items you already sell, plus new pieces for the empty spots.</div></div>' +
    '<a class="btn-primary" href="#/new" style="margin-left:auto">+ New combo</a></div>' +
    body +
    '<div class="strip">' +
    '<div><div class="strip-n">1</div><div class="strip-t">Pick items you own</div><div class="strip-d">Any of them, as many as you like. The same item can be in lots of combos.</div></div>' +
    '<div><div class="strip-n">2</div><div class="strip-t">Fill the empty spots</div><div class="strip-d">Claude suggests a new piece for each spot. Keep it, swap it or skip it.</div></div>' +
    '<div><div class="strip-n">3</div><div class="strip-t">Make the pictures</div><div class="strip-d">Copy one message into ChatGPT, then add the pictures it makes to the combo.</div></div>' +
    '</div></main>';
}

function comboPicture(c) {
  const first = (c.images || []).find(hasPicture);
  if (first) return '<div class="combo-pic">' + imgTag(first, '') + '</div>';
  const thumbs = [];
  c.pieces.forEach((p) => {
    if (thumbs.length >= 4) return;
    if (isHatSet(c)) { const src = (p.images || []).find(hasPicture); if (src) thumbs.push(src); return; }
    if (p.kind !== 'owned') return;
    const it = itemById(p.itemId);
    if (it && hasPicture(it.thumb) && !thumbs.includes(it.thumb)) thumbs.push(it.thumb);
  });
  if (thumbs.length) {
    return '<div class="combo-pic"><div class="mosaic n' + thumbs.length + '">' + thumbs.map((t) => imgTag(t, '')).join('') + '</div></div>';
  }
  return '<div class="combo-pic">' + avatarSvg({ label: 'No picture yet' }) + '</div>';
}

/* ---- hat concepts: sets of brand-new hats (combos with type "hats") ---- */

function renderHats() {
  const list = newestFirst(combos().filter(isHatSet));
  const body = list.length ? comboCardsHtml(list)
    : '<div class="empty"><div class="big">No hat concepts yet</div>' +
      '<div class="muted">Start with “+ New hat concepts”: choose a theme and how many hats, then make the pictures in ChatGPT.</div>' +
      '<a class="btn-primary" href="#/hats/new">+ New hat concepts</a></div>';
  return navMain('hats') + '<main class="page narrow">' +
    '<div class="head-row"><div><h1>Hat concepts</h1>' +
    '<div class="lead">Pictures of brand-new hats for the store, made in ChatGPT.</div></div>' +
    '<a class="btn-primary" href="#/hats/new" style="margin-left:auto">+ New hat concepts</a></div>' + body + '</main>';
}

function styleItems() {
  return S.data.items.filter((it) => it.slot === 'Hat' || it.slot === 'Hair')
    .sort((a, b) => String(a.name).localeCompare(String(b.name)));
}

/** Theme, count, style item and face switch. `pre` is 'hf' (the new form) or 'hs' (a set's page). */
function hatFieldsHtml(v, pre) {
  const style = v.styleItemId ? itemById(v.styleItemId) : null;
  const chips = Array.from({ length: MAX_HATS }, (_, i) => i + 1).map((n) =>
    '<button type="button" class="chip count-chip" data-act="' + pre + '-count" data-n="' + n + '" data-key="' + pre + '-count-' + n + '" aria-pressed="' + (v.count === n) + '">' + n + '</button>').join('');
  return '<div class="hat-fields">' +
    '<div class="hat-field"><label class="field-label" for="' + pre + '-theme">Theme (you can leave this empty)</label>' +
    '<input id="' + pre + '-theme" class="input" maxlength="80" autocomplete="off" placeholder="For example: gas mask, bunny hood, biker" data-bind="' + pre + '-theme" data-key="' + pre + '-theme" value="' + esc(v.theme) + '"></div>' +
    '<div class="hat-field"><span class="field-label" id="' + pre + '-count-label">How many hats</span>' +
    '<div class="row-btns" role="group" aria-labelledby="' + pre + '-count-label">' + chips + '</div></div>' +
    '<div class="hat-field"><label class="field-label" for="' + pre + '-style">Match the style of one of our items (you can leave this empty)</label>' +
    '<div class="style-pick">' + (style && hasPicture(style.thumb) ? '<span class="attach-pic">' + imgTag(style.thumb, '') + '</span>' : '') +
    '<select id="' + pre + '-style" class="select" data-bind="' + pre + '-style" data-key="' + pre + '-style">' +
    '<option value="">None</option>' + styleItems().map((it) => '<option value="' + esc(it.id) + '"' + (it.id === v.styleItemId ? ' selected' : '') + '>' + esc(it.name) + '</option>').join('') +
    '</select></div></div>' +
    '<div class="hat-field"><label class="switch"><input type="checkbox" role="switch" data-bind="' + pre + '-face" data-key="' + pre + '-face"' + (v.withFace ? ' checked' : '') + '>' +
    '<span class="switch-track" aria-hidden="true"></span><span>Include a face on each hat</span></label>' +
    '<div class="muted small">' + esc(FACE_HELP) + '</div></div></div>';
}

function renderHatNew() {
  return navMain('hats') + '<main class="page narrow">' +
    '<h1>New hat concepts</h1>' +
    '<div class="lead">Each hat starts from an idea you can swap or change. Everything here can be changed later.</div>' +
    '<div class="panel hat-form">' + hatFieldsHtml(S.hatForm, 'hf') +
    '<div class="row-btns"><button type="button" class="btn-primary" data-act="hats-create" data-key="hats-create">Make the hat concepts</button>' +
    '<a class="btn-line" href="#/hats">Cancel</a></div></div></main>';
}

/** The set's own settings on its page. Changing them updates the message for ChatGPT. */
function hatSettingsHtml(set) {
  const v = { theme: set.theme || '', count: set.pieces.filter((p) => p.kind === 'new').length, styleItemId: set.styleItemId || null, withFace: !!set.withFace };
  return '<section class="panel hat-settings" aria-label="About these hats">' + hatFieldsHtml(v, 'hs') + '</section>';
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
  const intro = ownedCount
    ? (ownedCount === 1 ? 'Your item is in place. ' : 'Your ' + ownedCount + ' items are in place. ') + 'Each empty spot has a starting idea. ChatGPT matches it to the style of your items when it makes the pictures.'
    : 'Each spot has a starting idea for a new piece. Keep it, swap it or skip it.';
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
    '<div class="bottom-big">' + esc(plural(fresh, 'new piece', 'new pieces')) + ' to make</div>' +
    '<div class="muted small">Next you get a message to paste into ChatGPT. It makes the pictures, free with your membership.</div></div>' +
    '<button type="button" class="btn-primary" data-act="make" data-key="make"' + (S.busy ? ' disabled' : '') + '>Make this combo</button></div>' +
    '<div class="muted" style="font-size:14px">' +
    '<button type="button" class="link-btn" data-act="facts" data-key="facts" aria-expanded="' + S.fill.facts + '">' +
    (S.fill.facts ? 'Hide size and placement details' : 'Show size and placement details') + '</button></div>' +
    '</div></div></main>';
}

/** Change the name and parts of a new piece (used on Fill and for hats on their page). */
function editorHtml(p) {
  const key = esc(p.id);
  return '<div class="editor">' +
      '<label class="field-label" for="ed-title">What is it?</label>' +
      '<input id="ed-title" class="input" maxlength="200" data-bind="ed-title" data-key="ed-title" value="' + esc(S.fill.draft.title) + '">' +
      '<label class="field-label" for="ed-assets">What’s in it (one thing per line)</label>' +
      '<textarea id="ed-assets" class="input" data-bind="ed-assets" data-key="ed-assets">' + esc(S.fill.draft.assets) + '</textarea>' +
      '<div class="row-btns"><button type="button" class="btn-primary compact" data-act="edit-save" data-id="' + key + '" data-key="edit-save">Save</button>' +
      '<button type="button" class="btn-line" data-act="edit-cancel" data-key="edit-cancel">Cancel</button></div></div>';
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
  if (S.fill.editing === p.id && S.fill.draft) extra = editorHtml(p);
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
  const hats = isHatSet(combo);
  const visible = combo.pieces.filter((p) => p.kind !== 'skipped');
  if (!visible.some((p) => p.id === S.sheet.piece)) {
    const firstNew = visible.find((p) => p.kind === 'new');
    S.sheet.piece = (firstNew || visible[0] || {}).id || null;
  }
  const images = (combo.images || []).filter(hasPicture);
  let views;
  if (!images.length) {
    views = ['Whole combo, front', 'Whole combo, back'].map((label) =>
      '<figure class="view">' + avatarSvg({ label: label + ' (no picture yet)' }) + '<figcaption>' + esc(label) + ' · no picture yet</figcaption></figure>').join('');
  } else if (images.length === 1) {
    views = '<figure class="view wide">' + imgTag(images[0], 'The whole combo on a Roblox character') + '<figcaption>Whole combo</figcaption></figure>';
  } else {
    views = images.map((src, i) => '<figure class="view">' + imgTag(src, 'The whole combo, picture ' + (i + 1)) + '<figcaption>Whole combo, picture ' + (i + 1) + '</figcaption></figure>').join('');
  }
  const cards = visible.map((p, idx) => {
    const isNew = p.kind === 'new';
    const sel = p.id === S.sheet.piece;
    let pic;
    const src = (p.images || []).find(hasPicture);
    if (src) pic = imgTag(src, '');
    else if (isNew) pic = 'No picture yet';
    else {
      const it = itemById(p.itemId);
      pic = it && hasPicture(it.thumb) ? imgTag(it.thumb, '') : 'In the store';
    }
    return '<button type="button" class="piece-card" data-act="piece" data-id="' + esc(p.id) + '" data-key="piece-' + esc(p.id) + '" aria-current="' + sel + '">' +
      '<span class="piece-pic">' + pic + '</span>' +
      '<span class="pk" style="color:' + (isNew ? COLOR.orange : COLOR.bone) + '">' + (hats ? 'Hat ' + (idx + 1) : (isNew ? 'New' : 'Yours') + ' · ' + esc(p.slot)) + '</span>' +
      '<span class="pn">' + esc(pieceName(p)) + '</span></button>';
  }).join('');
  const piece = visible.find((p) => p.id === S.sheet.piece);
  return '<nav class="nav" aria-label="Main"><div class="brand">Combo Studio</div><a class="nav-link" href="#/">All combos</a>' +
    '<a class="nav-link" href="#/hats">Hat concepts</a>' +
    '<span class="save-state" data-save aria-live="polite">' + saveStateHtml() + '</span></nav>' +
    '<main class="page">' +
    '<div class="head-row" style="margin-bottom:24px">' + sheetTitle(combo) +
    '<div class="head-actions">' +
    '<button type="button" class="btn-line" data-act="ask" data-key="ask" aria-expanded="' + S.sheet.asking + '">Ask Claude for changes</button>' +
    '<button type="button" class="btn-primary compact" data-act="download" data-key="download"' + (S.sheet.packing ? ' disabled' : '') + '>' +
    (S.sheet.packing ? '<span class="spinner" aria-hidden="true"></span>Preparing…' : 'Download for modelers') + '</button>' +
    '</div></div>' +
    askPanel(combo) + waitingPanel(combo, images.length) + (hats ? hatSettingsHtml(combo) : '') + handoffCard(combo) +
    (hats ? '' : '<div class="views">' + views + '</div>') +
    '<h2>' + (hats ? 'The hats' : 'In this combo') + '</h2>' +
    (cards ? '<div class="item-grid">' + cards + '</div>' : '<div class="muted">Every spot was skipped.</div>') +
    (piece ? piecePanel(piece, hats ? visible.indexOf(piece) + 1 : 0) : '') +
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

/* ---- the ChatGPT card: save the item pictures, copy the message, add the pictures it made ---- */

/** True when the combo already has a picture for this entry of the message's picture list. */
function pictureDone(combo, pic) {
  if (pic.pieceId == null) return (combo.images || []).some(hasPicture);
  const p = combo.pieces.find((q) => q.id === pic.pieceId);
  return !!p && (p.images || []).some(hasPicture);
}

function saveName(name, thumb) {
  const ext = /^data:image\/jpeg|\.jpe?g($|\?)/i.test(String(thumb)) ? '.jpg' : '.png';
  return (String(name).replace(/[^\w\- ]+/g, '').trim().slice(0, 80) || 'item') + ext;
}

function handoffCard(combo) {
  const msg = chatgptMessage(combo, itemsMap());
  const total = msg.pictures.length;
  const done = msg.pictures.filter((pic) => pictureDone(combo, pic)).length;
  const steps = [];
  if (msg.attach.length) {
    steps.push(['Save these pictures', '<div class="attach-list">' + msg.attach.map((a) => {
      const ok = hasPicture(a.thumb);
      return '<div class="attach-row"><span class="attach-pic">' + (ok ? imgTag(a.thumb, '') : '') + '</span>' +
        '<span class="attach-name">' + esc(a.name) + '</span>' +
        (ok ? '<a class="btn-sm" href="' + esc(a.thumb) + '" download="' + esc(saveName(a.name, a.thumb)) + '" target="_blank" rel="noopener">Save</a>'
          : '<span class="muted small">No picture yet</span>') + '</div>';
    }).join('') + '</div>']);
  }
  steps.push(['Copy the message',
    '<div class="row-btns"><button type="button" class="btn-primary compact" data-act="copy-msg" data-key="copy-msg">' + (S.sheet.msgCopied ? 'Copied ✓' : 'Copy the message') + '</button></div>' +
    '<details class="msg"' + (S.sheet.msgOpen ? ' open' : '') + '><summary data-act="msg-toggle" data-key="msg-toggle">' + (S.sheet.msgOpen ? 'Hide the message' : 'See the message') + '</summary>' +
    '<label for="msg-text" class="sr-only">The message for ChatGPT</label>' +
    '<textarea id="msg-text" class="input msg-text" readonly rows="12">' + esc(msg.text) + '</textarea></details>' +
    '<div class="muted small">' + (msg.attach.length ? 'Paste it into ChatGPT with the pictures from step 1 attached.' : 'Paste it into ChatGPT.') +
    ' If it stops early, reply Continue.</div>']);
  steps.push(['Add the pictures it made', addPicturesHtml(combo, msg)]);
  return '<section class="panel handoff" aria-labelledby="handoff-title">' +
    '<div class="handoff-head"><h2 id="handoff-title">Make the pictures in ChatGPT</h2>' +
    '<span class="handoff-count' + (done === total ? ' all' : '') + '">' + (done === total ? 'All ' + total + ' pictures added ✓' : done + ' of ' + total + ' pictures added') + '</span></div>' +
    '<ol class="handoff-steps">' + steps.map((st, i) =>
      '<li><span class="hs-n" aria-hidden="true">' + (i + 1) + '</span><div class="hs-body"><div class="hs-title">' + esc(st[0]) + '</div>' + st[1] + '</div></li>').join('') +
    '</ol></section>';
}

function addPicturesHtml(combo, msg) {
  const sh = S.sheet;
  const err = (sh.picError ? '<div class="error-text" role="alert">' + esc(sh.picError) + '</div>' : '') +
    (sh.picNote ? '<div class="muted small" role="status">' + esc(sh.picNote) + '</div>' : '');
  if (!sh.picks.length) {
    const list = '<ul class="pic-status">' + msg.pictures.map((pic) => {
      const ok = pictureDone(combo, pic);
      return '<li' + (ok ? ' class="done"' : '') + '><span>' + esc(pic.label) + '</span><span class="pic-state">' + (ok ? 'Added ✓' : 'Not yet') + '</span></li>';
    }).join('') + '</ul>';
    return '<label class="drop' + (sh.dragging ? ' over' : '') + '" data-drop>' +
      '<input id="pic-files" class="sr-only" type="file" accept="image/*" multiple data-bind="pic-files" data-key="pic-files">' +
      '<span class="drop-big">Drop the pictures here</span><span class="muted small">or tap to choose them. You can pick several at once.</span></label>' +
      err + list;
  }
  const saving = sh.saving;
  const cards = sh.picks.map((pk, i) => {
    const pic = msg.pictures.find((x) => x.n === pk.n);
    const replaces = pic && pictureDone(combo, pic);
    return '<div class="pick-card"><span class="pick-pic"><img src="' + esc(pk.url) + '" alt="' + esc(pk.file.name) + '"></span>' +
      '<label class="sr-only" for="pick-' + i + '">Which picture is ' + esc(pk.file.name) + '?</label>' +
      '<select id="pick-' + i + '" class="select" data-bind="pic-assign" data-i="' + i + '" data-key="pick-' + i + '"' + (saving ? ' disabled' : '') + '>' +
      '<option value=""' + (pk.n ? '' : ' selected') + '>Do not use this one</option>' +
      msg.pictures.map((x) => '<option value="' + x.n + '"' + (x.n === pk.n ? ' selected' : '') + '>' + esc(x.label) + '</option>').join('') + '</select>' +
      (replaces ? '<span class="muted small">Replaces the one already added</span>' : '') + '</div>';
  }).join('');
  const using = sh.picks.filter((pk) => pk.n).length;
  const btn = saving
    ? '<button type="button" class="btn-primary compact" disabled><span class="spinner" aria-hidden="true"></span>Saving ' + Math.min(saving.done + 1, saving.total) + ' of ' + saving.total + '…</button>'
    : '<button type="button" class="btn-primary compact" data-act="pic-save" data-key="pic-save"' + (using ? '' : ' disabled') + '>' +
      (using === 1 ? 'Save 1 picture' : 'Save ' + using + ' pictures') + '</button>' +
      '<button type="button" class="btn-line" data-act="pic-clear" data-key="pic-clear">Choose different pictures</button>';
  return '<div class="muted small">Check each one is matched to the right picture, then save.</div>' +
    '<div class="pick-grid">' + cards + '</div>' + err +
    '<div class="row-btns" aria-live="polite">' + btn + '</div>';
}

/** Chosen files become previews with a default picture number each. */
function addPictureFiles(fileList) {
  const files = Array.from(fileList || []).filter((f) => /^image\//.test(f.type));
  const skipped = (fileList ? fileList.length : 0) - files.length;
  const combo = comboById(S.route.id);
  if (!combo || S.sheet.saving) return;
  S.sheet.dragging = false;
  S.sheet.picNote = '';
  if (!files.length) { S.sheet.picError = skipped ? 'Those files are not pictures. Choose the pictures ChatGPT made.' : ''; render(); return; }
  const msg = chatgptMessage(combo, itemsMap());
  const taken = new Set(S.sheet.picks.map((pk) => pk.n).filter(Boolean));
  const missing = msg.pictures.filter((pic) => !pictureDone(combo, pic)).map((pic) => pic.n);
  // First time with nothing added yet: in order 1..N. Topping up: the pictures still missing first.
  let order = msg.pictures.map((pic) => pic.n);
  if (missing.length && missing.length < order.length && files.length <= missing.length) order = missing;
  const free = order.filter((n) => !taken.has(n));
  const byName = new Map(files.map((f) => [f.name, []]));
  files.forEach((f) => byName.get(f.name).push(f));
  const sorted = naturalSort(Array.from(byName.keys())).flatMap((name) => byName.get(name));
  sorted.forEach((file, i) => S.sheet.picks.push({ file, url: URL.createObjectURL(file), n: free[i] || 0 }));
  S.sheet.picError = '';
  S.sheet.picNote = skipped ? plural(skipped, 'file was', 'files were') + ' left out because ' + (skipped === 1 ? 'it is' : 'they are') + ' not a picture.' : '';
  render();
}

function loadPicture(file) {
  if (typeof createImageBitmap === 'function') return createImageBitmap(file);
  return new Promise((resolve, reject) => {
    const img = new Image();
    const url = URL.createObjectURL(file);
    img.onload = () => { URL.revokeObjectURL(url); resolve(img); };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('bad')); };
    img.src = url;
  });
}

/** Shrink a picture in the browser to the store's limits (long side, JPEG quality, and a size cap where there is one). */
async function shrinkPicture(file, limits) {
  let pic;
  try { pic = await loadPicture(file); } catch (e) { throw new Error('“' + file.name + '” could not be opened as a picture.'); }
  const w0 = pic.width, h0 = pic.height;
  let scale = Math.min(1, limits.px / Math.max(w0, h0, 1));
  let quality = limits.quality;
  for (let attempt = 0; attempt < 6; attempt++) {
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(w0 * scale));
    canvas.height = Math.max(1, Math.round(h0 * scale));
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(pic, 0, 0, canvas.width, canvas.height);
    const blob = await new Promise((r) => canvas.toBlob(r, 'image/jpeg', quality));
    if (!blob) throw new Error('“' + file.name + '” could not be prepared.');
    if (!limits.maxChars || Math.ceil(blob.size / 3) * 4 + 30 < limits.maxChars) { if (pic.close) pic.close(); return blob; }
    if (quality > 0.6) quality -= 0.1; else scale *= 0.8;
  }
  if (pic.close) pic.close();
  throw new Error('“' + file.name + '” is too big to keep here.');
}

async function savePictures() {
  const sh = S.sheet;
  const comboId = S.route.id;
  const combo = comboById(comboId);
  if (!combo || sh.saving) return;
  const msg = chatgptMessage(combo, itemsMap());
  const chosen = sh.picks.filter((pk) => pk.n && msg.pictures.some((x) => x.n === pk.n));
  if (!chosen.length) { sh.picError = 'Choose which picture each one is first.'; render(); return; }
  const seen = new Map();
  for (const pk of chosen) {
    if (seen.has(pk.n)) { sh.picError = 'Two of them are set to picture ' + pk.n + '. Change one of them.'; render(); return; }
    seen.set(pk.n, pk);
  }
  const limits = (S.store && S.store.imageLimits) || { px: 1600, quality: 0.9 };
  sh.saving = { done: 0, total: chosen.length };
  sh.picError = '';
  render();
  const saved = [];
  let failed = null;
  for (const pk of chosen) {
    const pic = msg.pictures.find((x) => x.n === pk.n);
    try {
      const blob = await shrinkPicture(pk.file, limits);
      const path = picturePath(comboId, pic.pieceId, Date.now().toString(36) + randomId('', Math.random).slice(0, 3));
      const ref = await S.store.saveImage(path, blob);
      saved.push({ pieceId: pic.pieceId, ref, pk });
    } catch (e) { failed = e; break; }
    sh.saving.done++;
    render();
  }
  if (saved.length) {
    const latest = comboById(comboId);
    if (latest) {
      const next = applyPictures(latest, saved, itemsMap(), nowIso());
      next.pieces = sortPieces(next.pieces);
      S.store.putCombo(next);
    }
  }
  const savedPicks = new Set(saved.map((x) => x.pk));
  dropPicks(sh.picks.filter((pk) => savedPicks.has(pk)));
  sh.picks = sh.picks.filter((pk) => !savedPicks.has(pk));
  sh.saving = null;
  if (failed) {
    sh.picError = (saved.length ? plural(saved.length, 'picture was', 'pictures were') + ' saved. ' : '') +
      'The next one did not save: ' + String(failed.message || 'something went wrong').replace(/[.\s]*$/, '.') + ' The rest are still here. Press Save to try again.';
  } else if (sh !== S.sheet) {
    dropPicks(sh.picks);
  }
  render();
}

function copyMessage() {
  const combo = comboById(S.route.id);
  if (!combo) return;
  const text = chatgptMessage(combo, itemsMap()).text;
  const done = () => {
    S.sheet.msgCopied = true; render();
    setTimeout(() => { S.sheet.msgCopied = false; render(); }, 2000);
  };
  const fallback = () => {
    S.sheet.msgOpen = true; render();
    const t = document.getElementById('msg-text');
    if (!t) return;
    t.focus(); t.select();
    let ok = false;
    try { ok = document.execCommand && document.execCommand('copy'); } catch (e) { ok = false; }
    if (ok) done(); else showNotice('Select all the text in the message and copy it.');
  };
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(text).then(done, fallback);
    else fallback();
  } catch (e) { fallback(); }
}

function waitingPanel(combo, imageCount) {
  // New combos get their pictures from ChatGPT (card below); this panel is only for change requests to Claude.
  if (combo.status !== 'queued' || !combo.changeRequest) return '';
  const intro = 'Your change request is waiting for Claude. Here is what happens next:';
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

function piecePanel(p, hatNo) {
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
        '<figure>' + avatarSvg({ box, label: 'Where the piece sits, ' + label.toLowerCase() }) + '<figcaption class="muted small">' + label + ' · no picture yet</figcaption></figure>').join('') + '</div>';
    }
  } else {
    const it = itemById(p.itemId);
    const imgs = (p.images || []).filter(hasPicture);
    const store = it && hasPicture(it.thumb) ? '<figure>' + imgTag(it.thumb, pieceName(p)) + (imgs.length ? '<figcaption class="muted small">In the store</figcaption>' : '') + '</figure>' : '';
    if (imgs.length) {
      const figs = imgs.map((src) => '<figure>' + imgTag(src, pieceName(p) + ' on a Roblox character') + '</figure>').join('') + store;
      shots = '<div class="shots" style="grid-template-columns:' + (store ? 'minmax(0,3fr) minmax(0,1fr)' : 'minmax(0,1fr)') + '">' + figs + '</div>';
    } else {
      shots = '<div class="shots one">' + (store || '<figure>' + avatarSvg({ box, label: 'Where the item sits' }) + '</figure>') + '</div>';
    }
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
    : '<div class="muted">' + (isNew ? 'Nothing yet. Claude may add notes here later.' : 'Nothing extra. It is already made.') + '</div>';
  return '<section class="panel" style="margin-top:40px" aria-label="Selected piece">' +
    '<div class="piece-head"><div><div class="piece-kind" style="color:' + (isNew ? COLOR.orange : COLOR.bone) + '">' + (hatNo ? 'Hat ' + hatNo : (isNew ? 'New' : 'Yours') + ' · ' + esc(p.slot)) + '</div>' +
    '<h2>' + esc(pieceName(p)) + '</h2></div>' + select + '</div>' +
    (hatNo ? '<div class="row-btns hat-edit">' +
      '<button type="button" class="btn-sm" data-act="swap" data-id="' + esc(p.id) + '" data-key="swap-' + esc(p.id) + '">Swap idea</button>' +
      '<button type="button" class="btn-sm" data-act="edit" data-id="' + esc(p.id) + '" data-key="edit-' + esc(p.id) + '">Change</button>' +
      ((p.images || []).some(hasPicture) ? '<span class="muted small hat-edit-note">Swapping removes this hat’s picture.</span>' : '') + '</div>' +
      (S.fill.editing === p.id && S.fill.draft ? editorHtml(p) : '') : '') +
    shots +
    '<div class="two-col"><div><div class="sub-title">What’s in it</div>' + whatsIn + '</div>' +
    '<div><div class="sub-title">Keep in mind</div>' + keep + '</div></div>' +
    '<button type="button" class="btn-line" style="margin-top:18px" data-act="details" data-key="details" aria-expanded="' + S.sheet.details + '">' +
    (S.sheet.details ? 'Hide details for modelers' : 'Show details for modelers (size, attachment, colours, listing text)') + '</button>' +
    (S.sheet.details ? factsHtml(p.slot, p.details) : '') + '</section>';
}

function manageRow(combo) {
  if (S.sheet.confirmDelete) {
    return '<div class="manage"><div class="confirm" role="alert"><span>Delete “' + esc(combo.name) + '”? Its pictures stay in the repository, but it is gone from this list.</span>' +
      '<button type="button" class="btn-danger" data-act="delete-yes" data-key="delete-yes">Delete it</button>' +
      '<button type="button" class="btn-line" data-act="delete-no" data-key="delete-no">Keep it</button></div></div>';
  }
  return '<div class="manage">' +
    (combo.status === 'draft' ? '<a class="btn-line" href="#/combo/' + esc(encodeURIComponent(combo.id)) + '/fill">Back to filling the spots</a>' : '') +
    '<button type="button" class="btn-line" data-act="rename" data-key="rename-btn">Rename</button>' +
    '<button type="button" class="btn-line" data-act="delete" data-key="delete-btn">' + (isHatSet(combo) ? 'Delete these hats' : 'Delete combo') + '</button></div>';
}

function renderSettings() {
  const st = S.setup;
  const connected = !!S.settings.token;
  const result = st.result ? '<div class="' + (st.ok ? 'ok-text' : 'error-text') + '" role="status">' + esc(st.result) + '</div>' : '';
  const adv = st.advanced ? '<div class="adv">' +
    field('set-owner', 'Repository owner', st.owner, 'text') +
    field('set-repo', 'Repository name', st.repo, 'text') +
    field('set-branch', 'Data branch', st.branch, 'text') + '</div>' : '';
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
  else if (r.screen === 'hats') html = renderHats();
  else if (r.screen === 'hatnew') html = renderHatNew();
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
  if (h === '/hats') return { screen: 'hats', id: null };
  if (h === '/hats/new') return { screen: 'hatnew', id: null };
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
    if (!S.sheet.saving) dropPicks(S.sheet.picks);   // a save in progress finishes and tidies up itself
    S.sheet = freshSheet();
    if (next.screen === 'settings') S.setup = freshSetup();
    if (next.screen === 'new' && S.route.screen !== 'new') S.pick = { sel: [], name: '' };
    if (next.screen === 'hatnew' && S.route.screen !== 'hatnew') S.hatForm = freshHatForm();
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
    if (p.images && p.images.length) { delete p.images; p.status = 'idea'; }   // the old picture shows the old idea
    delete p.prompt;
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
  'copy-msg'() { copyMessage(); },
  'msg-toggle'() { S.sheet.msgOpen = !S.sheet.msgOpen; render(); },
  'pic-save'() { savePictures(); },
  'pic-clear'() {
    if (S.sheet.saving) return;
    dropPicks(S.sheet.picks);
    S.sheet.picks = []; S.sheet.picError = ''; S.sheet.picNote = '';
    render();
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
    const wasHats = isHatSet(comboById(S.route.id));
    S.store.removeCombo(S.route.id);
    go(wasHats ? '#/hats' : '#/');
  },

  /* Hat concepts */
  'hf-count'(el) { S.hatForm.count = Number(el.dataset.n); render(); },
  'hs-count'(el) {
    const set = currentCombo(); if (!set) return;
    const keep = Number(el.dataset.n);
    const losing = set.pieces.filter((q) => q.kind === 'new').slice(keep).filter((q) => (q.images || []).length);
    if (losing.length) { showNotice('The hats you would remove already have pictures, so the number was kept. Delete the whole set if you no longer want them.'); return; }
    setHatCount(set, Number(el.dataset.n), { ideas: S.data.ideas, combos: combos(), makeId: newId });
    saveCombo(set);
  },
  'hats-create'() {
    const f = S.hatForm;
    const set = createHatSet({ ideas: S.data.ideas, combos: combos(), count: f.count, theme: f.theme, withFace: f.withFace, styleItemId: f.styleItemId, makeId: newId });
    if (!set.pieces.length) { showNotice('There are no hat ideas yet.'); return; }
    S.store.putCombo(set);
    S.hatForm = freshHatForm();
    go('#/combo/' + encodeURIComponent(set.id));
  },
};

/** A set's theme saves shortly after typing stops, without redrawing (the message is rebuilt from the saved set). */
let themeTimer = null;
function saveThemeSoon(value) {
  clearTimeout(themeTimer);
  const id = S.route.id;
  themeTimer = setTimeout(() => {
    const set = comboById(id);
    if (!set || !isHatSet(set) || cleanTheme(value) === (set.theme || '')) return;
    const next = JSON.parse(JSON.stringify(set));
    next.theme = cleanTheme(value);
    next.updatedAt = nowIso();
    S.store.putCombo(next);
    const box = document.getElementById('msg-text');
    if (box && S.route.id === id) box.value = chatgptMessage(next, itemsMap()).text;
  }, 500);
}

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
    case 'hf-theme': S.hatForm.theme = el.value; break;
    case 'hs-theme': saveThemeSoon(el.value); break;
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
  if (el.dataset.bind === 'pic-files') { addPictureFiles(el.files); return; }
  const bind = el.dataset.bind || '';
  if (bind === 'hf-style') { S.hatForm.styleItemId = Number(el.value) || null; render(); return; }
  if (bind === 'hf-face') { S.hatForm.withFace = el.checked; return; }
  if (bind.startsWith('hs-')) {
    const set = currentCombo(); if (!set || !isHatSet(set)) return;
    if (bind === 'hs-theme') { const t = cleanTheme(el.value); if (t === (set.theme || '')) return; set.theme = t; }
    else if (bind === 'hs-style') set.styleItemId = Number(el.value) || null;
    else if (bind === 'hs-face') set.withFace = el.checked;
    else return;
    saveCombo(set);
    return;
  }
  if (el.dataset.bind === 'pic-assign') {
    const pk = S.sheet.picks[Number(el.dataset.i)];
    if (pk) { pk.n = Number(el.value) || 0; S.sheet.picError = ''; render(); }
    return;
  }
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
  else if (bind === 'hf-theme') actions['hats-create']();
  else if (bind === 'hs-theme') e.target.blur();
  else if (bind === 'ed-title') actions['edit-save']({ dataset: { id: S.fill.editing } });
  else if (bind && bind.startsWith('set-')) actions.connect();
}

app.addEventListener('click', onClick);
noticeEl.addEventListener('click', onClick);
app.addEventListener('input', onInput);
app.addEventListener('change', onChange);
app.addEventListener('keydown', onKey);
// Drop zone for the pictures ChatGPT made. Files dropped anywhere else are ignored (the page is not replaced).
function isFileDrag(e) { return e.dataTransfer && Array.from(e.dataTransfer.types || []).includes('Files'); }
window.addEventListener('dragover', (e) => {
  if (!isFileDrag(e)) return;
  e.preventDefault();
  const over = !!(e.target.closest && e.target.closest('[data-drop]'));
  e.dataTransfer.dropEffect = over ? 'copy' : 'none';
  if (over !== S.sheet.dragging) {
    S.sheet.dragging = over;
    const zone = app.querySelector('[data-drop]');
    if (zone) zone.classList.toggle('over', over);
  }
});
window.addEventListener('dragleave', (e) => {
  if (!S.sheet.dragging || (e.relatedTarget && e.relatedTarget.closest && e.relatedTarget.closest('[data-drop]'))) return;
  S.sheet.dragging = false;
  const zone = app.querySelector('[data-drop]');
  if (zone) zone.classList.remove('over');
});
window.addEventListener('drop', (e) => {
  if (!isFileDrag(e)) return;
  e.preventDefault();
  if (e.target.closest && e.target.closest('[data-drop]')) addPictureFiles(e.dataTransfer.files);
  else if (S.sheet.dragging) { S.sheet.dragging = false; render(); }
});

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
