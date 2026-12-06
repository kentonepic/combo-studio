/* Combo Studio storage.
 *   Settings: kept in localStorage on this device only.
 *   GitHubStore: reads and writes the `data` branch of the private repo through the GitHub REST API.
 *   DemoStore: in memory, seeded from library/demo_items.json (used with ?demo).
 * ArtifactStore: claude.ai artifact (own files + the artifact database).
 * All stores have the same interface:
 *   init() -> {items, sync, itemsMissing}; doc() -> {combos, deleted}; putCombo(c); removeCombo(id);
 *   refreshCombos(); onState(fn) with 'saving'|'saved'|'error'|''; retry(); imageUrl(path); imageBytes(path);
 *   saveImage(path, blob) -> the reference to keep in the combo; imageLimits {px, quality, maxChars?}
 */
import { mergeCombos, normalizeDoc, isDataPath, isHttpsUrl } from './logic.js';

const API = 'https://api.github.com';
const SETTINGS_KEY = 'comboStudio.settings';
export const DEFAULT_SETTINGS = { owner: 'kentonepic', repo: 'combos', branch: 'data', token: '', creditsPerImage: 190 };
export const SAVE_DELAY_MS = 800;
export const MAX_SAVE_ATTEMPTS = 3;

/* ---------------------------------------------------------------- settings */

function storage(s) {
  if (s) return s;
  try { return globalThis.localStorage || null; } catch (e) { return null; }
}

export function loadSettings(store) {
  const out = Object.assign({}, DEFAULT_SETTINGS);
  try {
    const raw = storage(store) && storage(store).getItem(SETTINGS_KEY);
    const saved = raw ? JSON.parse(raw) : null;
    if (saved && typeof saved === 'object') {
      ['owner', 'repo', 'branch', 'token'].forEach((k) => { if (typeof saved[k] === 'string') out[k] = saved[k]; });
      const c = Number(saved.creditsPerImage);
      if (isFinite(c) && c >= 0) out.creditsPerImage = c;
    }
  } catch (e) { /* unreadable settings: use defaults */ }
  return out;
}

export function saveSettings(settings, store) {
  try {
    const s = storage(store);
    if (s) s.setItem(SETTINGS_KEY, JSON.stringify(settings));
    return true;
  } catch (e) { return false; }
}

export function forgetToken(store) {
  const s = loadSettings(store);
  s.token = '';
  saveSettings(s, store);
  return s;
}

/* ---------------------------------------------------------------- errors + base64 */

export class StoreError extends Error {
  constructor(kind, message, status) { super(message); this.kind = kind; this.status = status || 0; }
}

function repoName(st) { return st.owner + '/' + st.repo; }

export function messageFor(kind, st) {
  switch (kind) {
    case 'offline': return 'Could not reach GitHub. Check the internet connection and try again.';
    case 'token': return 'GitHub did not accept the token. It may be mistyped, expired or deleted. Paste a new one in Settings.';
    case 'rate': return 'GitHub has had too many requests from this token for now. Wait a few minutes and try again.';
    case 'access': return 'The token cannot open ' + repoName(st) + '. Check the token has access to that repository with Contents set to Read and write.';
    case 'repo': return 'Could not find the repository ' + repoName(st) + ', or the token has no access to it. Check the owner and name in Settings.';
    case 'branch': return 'The “' + st.branch + '” branch does not exist yet. Run the daily store update once (the “Update now” link on Our items) to create it.';
    default: return 'GitHub answered with an error. Try again in a minute.';
  }
}

export function utf8ToBase64(text) {
  const bytes = new TextEncoder().encode(text);
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

export function base64ToUtf8(b64) {
  const bin = atob(String(b64).replace(/\s+/g, ''));
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}

export function bytesToBase64(bytes) {
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

async function blobBase64(blob) { return bytesToBase64(new Uint8Array(await blob.arrayBuffer())); }

function dataUrlBytes(src) {
  const bin = atob(String(src).split(',')[1] || '');
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function encodePath(path) { return path.split('/').map(encodeURIComponent).join('/'); }

/* ---------------------------------------------------------------- GitHub */

export class GitHubStore {
  /**
   * @param settings {owner, repo, branch, token}
   * @param deps optional {fetch, setTimeout, clearTimeout, createObjectURL, now} for tests
   */
  constructor(settings, deps) {
    const d = deps || {};
    this.mode = 'github';
    this.st = Object.assign({}, DEFAULT_SETTINGS, settings);
    this.fetch = d.fetch || ((...a) => globalThis.fetch(...a));
    this.setTimeout = d.setTimeout || ((f, ms) => globalThis.setTimeout(f, ms));
    this.clearTimeout = d.clearTimeout || ((t) => globalThis.clearTimeout(t));
    this.createObjectURL = d.createObjectURL || ((b) => URL.createObjectURL(b));
    this.saveDelay = d.saveDelay == null ? SAVE_DELAY_MS : d.saveDelay;
    this._doc = { combos: [], deleted: [] };
    this.sha = null;          // sha of combos.json on the branch (null = file not there yet)
    this.dirty = false;       // local changes not yet saved
    this.saving = null;       // promise of the save in flight
    this.timer = null;
    this.state = '';
    this.listeners = [];
    this.images = new Map();  // path -> Promise<object URL>
    this.imageLimits = { px: 1600, quality: 0.9 };
  }

  headers(accept) {
    return { Authorization: 'Bearer ' + this.st.token, Accept: accept || 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28' };
  }

  repoPath() { return '/repos/' + encodeURIComponent(this.st.owner) + '/' + encodeURIComponent(this.st.repo); }

  /** One request. Never retries. Throws StoreError with a plain message. */
  async request(method, path, { accept, body, where } = {}) {
    const opts = { method, headers: this.headers(accept), cache: 'no-store' };
    if (body !== undefined) { opts.headers['Content-Type'] = 'application/json'; opts.body = JSON.stringify(body); }
    let res;
    try { res = await this.fetch(API + path, opts); } catch (e) { throw this.err('offline'); }
    if (res.ok) return res;
    const remaining = res.headers && res.headers.get ? res.headers.get('x-ratelimit-remaining') : null;
    if (res.status === 401) throw this.err('token', 401);
    if (res.status === 429 || (res.status === 403 && remaining === '0')) throw this.err('rate', res.status);
    if (res.status === 403) throw this.err('access', 403);
    if (res.status === 404 && where === 'repo') throw this.err('repo', 404);
    if (res.status === 404 && where === 'branch') throw this.err('branch', 404);
    if (res.status === 404) throw new StoreError('missing', 'Not found.', 404);
    if (res.status === 409 || res.status === 422) throw new StoreError('conflict', 'Someone else saved at the same time.', res.status);
    throw this.err('other', res.status);
  }

  err(kind, status) { return new StoreError(kind, messageFor(kind, this.st), status); }

  /** Repo and branch reachable with this token? Used by Connect and at start. */
  async checkAccess() {
    try {
      await this.request('GET', this.repoPath() + '/branches/' + encodeURIComponent(this.st.branch), { where: 'branch' });
    } catch (e) {
      if (e.kind !== 'branch') throw e;
      await this.request('GET', this.repoPath(), { where: 'repo' }); // repo itself missing -> 'repo'
      throw e;                                                         // repo fine -> branch missing
    }
    return true;
  }

  /** Read a JSON file from the branch. Returns {data, sha} or null when the file does not exist. */
  async readJson(path) {
    const url = this.repoPath() + '/contents/' + encodePath(path) + '?ref=' + encodeURIComponent(this.st.branch);
    let res;
    try { res = await this.request('GET', url); } catch (e) { if (e.kind === 'missing') return null; throw e; }
    const meta = await res.json();
    let text;
    if (meta.content) text = base64ToUtf8(meta.content);
    else if (meta.size > 0) text = await (await this.request('GET', url, { accept: 'application/vnd.github.raw' })).text();
    else text = '';
    try {
      return { data: text ? JSON.parse(text) : null, sha: meta.sha || null };
    } catch (e) {
      throw new StoreError('other', path + ' on GitHub is not valid JSON. Ask Claude to fix it.');
    }
  }

  async init() {
    await this.checkAccess();
    const [items, sync, combos] = await Promise.all([
      this.readJson('items.json'), this.readJson('sync.json'), this.readJson('combos.json')]);
    this._doc = normalizeDoc(combos && combos.data);
    this.sha = combos ? combos.sha : null;
    return {
      items: items && Array.isArray(items.data) ? items.data : [],
      itemsMissing: !items,
      sync: (sync && sync.data) || { at: null, count: 0, error: null },
    };
  }

  doc() { return this._doc; }

  onState(fn) { this.listeners.push(fn); }

  setState(s) { this.state = s; this.listeners.forEach((fn) => { try { fn(s); } catch (e) { /* ignore */ } }); }

  putCombo(combo) {
    const i = this._doc.combos.findIndex((c) => c.id === combo.id);
    if (i >= 0) this._doc.combos[i] = combo; else this._doc.combos.push(combo);
    this.schedule();
  }

  removeCombo(id) {
    this._doc.combos = this._doc.combos.filter((c) => c.id !== id);
    if (!this._doc.deleted.includes(id)) this._doc.deleted.push(id);
    this.schedule();
  }

  /** Debounce: save ~800 ms after the last change. */
  schedule() {
    this.dirty = true;
    this.setState('saving');
    if (this.timer) this.clearTimeout(this.timer);
    this.timer = this.setTimeout(() => { this.timer = null; this.flush(); }, this.saveDelay);
  }

  retry() { this.dirty = true; return this.flush(); }

  /** Save now. Saves never overlap: a change during a save is saved right after it. */
  flush() {
    if (this.saving) { this.again = true; return this.saving; }
    this.saving = (async () => {
      let rounds = 0;
      try {
        do {
          this.again = false;
          if (!this.dirty) break;
          this.setState('saving');
          await this.saveOnce();
          rounds++;
        } while (this.again && rounds < 20);
        if (!this.dirty) this.setState('saved');
      } catch (e) {
        this.lastError = e;
        this.setState('error');
      } finally {
        this.saving = null;
      }
    })();
    return this.saving;
  }

  async saveOnce() {
    const url = this.repoPath() + '/contents/combos.json';
    for (let attempt = 1; attempt <= MAX_SAVE_ATTEMPTS; attempt++) {
      this.dirty = false;
      const body = { message: 'Combo Studio: update combos', branch: this.st.branch,
        content: utf8ToBase64(JSON.stringify(this._doc, null, 1) + '\n') };
      if (this.sha) body.sha = this.sha;
      try {
        const res = await this.request('PUT', url, { body });
        const out = await res.json();
        this.sha = (out && out.content && out.content.sha) || this.sha;
        return;
      } catch (e) {
        this.dirty = true;
        if (e.kind !== 'conflict' || attempt === MAX_SAVE_ATTEMPTS) throw e;
        const remote = await this.readJson('combos.json');
        this._doc = mergeCombos(this._doc, remote && remote.data);
        this.sha = remote ? remote.sha : null;
      }
    }
  }

  /** Pull the latest combos.json and merge it in (newer edit of each combo wins). */
  async refreshCombos() {
    if (this.saving) await this.saving;
    const remote = await this.readJson('combos.json');
    if (!remote) return this._doc;
    this._doc = this.dirty ? mergeCombos(this._doc, remote.data) : normalizeDoc(remote.data);
    this.sha = remote.sha;
    return this._doc;
  }

  /**
   * Write a picture to the data branch (its own commit). Replacing an existing file sends its sha;
   * a clash with another save is retried a few times. Returns the path to keep in the combo.
   */
  async saveImage(path, blob) {
    if (!isDataPath(path)) throw new StoreError('other', 'Bad picture path.');
    const url = this.repoPath() + '/contents/' + encodePath(path);
    const content = await blobBase64(blob);
    let sha = null;
    for (let attempt = 1; attempt <= MAX_SAVE_ATTEMPTS; attempt++) {
      const body = { message: 'Combo Studio: add a picture', branch: this.st.branch, content };
      if (sha) body.sha = sha;
      try {
        await this.request('PUT', url, { body });
        break;
      } catch (e) {
        if (e.kind !== 'conflict' || attempt === MAX_SAVE_ATTEMPTS) throw e;
        await new Promise((r) => this.setTimeout(r, 300 * attempt));
        sha = await this.fileSha(path);
      }
    }
    this.images.set(path, Promise.resolve(this.createObjectURL(blob)));
    return path;
  }

  async fileSha(path) {
    try {
      const res = await this.request('GET', this.repoPath() + '/contents/' + encodePath(path) + '?ref=' + encodeURIComponent(this.st.branch));
      const meta = await res.json();
      return (meta && meta.sha) || null;
    } catch (e) { if (e.kind === 'missing') return null; throw e; }
  }

  /** URL usable in <img>: https URLs as they are, branch paths via the API as object URLs. */
  imageUrl(path) {
    if (isHttpsUrl(path)) return Promise.resolve(path);
    if (!isDataPath(path)) return Promise.resolve(null);
    if (!this.images.has(path)) {
      const p = this.rawBlob(path).then((b) => this.createObjectURL(b));
      p.catch(() => this.images.delete(path));
      this.images.set(path, p);
    }
    return this.images.get(path);
  }

  async rawBlob(path) {
    const res = await this.request('GET', this.repoPath() + '/contents/' + encodePath(path) + '?ref=' + encodeURIComponent(this.st.branch),
      { accept: 'application/vnd.github.raw' });
    return res.blob();
  }

  async imageBytes(path) {
    if (isHttpsUrl(path)) {
      const res = await this.fetch(path);
      if (!res.ok) throw new StoreError('other', 'Could not download a picture.');
      return new Uint8Array(await res.arrayBuffer());
    }
    if (!isDataPath(path)) throw new StoreError('other', 'Bad picture path.');
    return new Uint8Array(await (await this.rawBlob(path)).arrayBuffer());
  }
}

/* ---------------------------------------------------------------- demo */

export class DemoStore {
  constructor(deps) {
    const d = deps || {};
    this.mode = 'demo';
    this.fetch = d.fetch || ((...a) => globalThis.fetch(...a));
    this.createObjectURL = d.createObjectURL || ((b) => URL.createObjectURL(b));
    this._doc = { combos: [], deleted: [] };
    this.listeners = [];
    this.state = '';
    this.pictures = new Map();   // path -> {blob, url}, this visit only
    this.imageLimits = { px: 1600, quality: 0.9 };
  }

  async init() {
    let items = [];
    try {
      const res = await this.fetch('library/demo_items.json');
      if (res.ok) items = await res.json();
    } catch (e) { items = []; }
    return { items, itemsMissing: false, sync: { at: null, count: items.length, error: null } };
  }

  doc() { return this._doc; }
  onState(fn) { this.listeners.push(fn); }
  setState(s) { this.state = s; this.listeners.forEach((fn) => fn(s)); }
  putCombo(combo) {
    const i = this._doc.combos.findIndex((c) => c.id === combo.id);
    if (i >= 0) this._doc.combos[i] = combo; else this._doc.combos.push(combo);
    this.setState('saved');
  }
  removeCombo(id) {
    this._doc.combos = this._doc.combos.filter((c) => c.id !== id);
    this._doc.deleted.push(id);
    this.setState('saved');
  }
  retry() { this.setState('saved'); return Promise.resolve(); }
  flush() { return Promise.resolve(); }
  async refreshCombos() { return this._doc; }
  async saveImage(path, blob) {
    if (!isDataPath(path)) throw new StoreError('other', 'Bad picture path.');
    this.pictures.set(path, { blob, url: this.createObjectURL(blob) });
    return path;
  }
  imageUrl(path) {
    if (this.pictures.has(path)) return Promise.resolve(this.pictures.get(path).url);
    return Promise.resolve(isHttpsUrl(path) ? path : null);
  }
  async imageBytes(path) {
    if (this.pictures.has(path)) return new Uint8Array(await this.pictures.get(path).blob.arrayBuffer());
    if (!isHttpsUrl(path)) throw new StoreError('other', 'Demo combos have no pictures.');
    const res = await this.fetch(path);
    if (!res.ok) throw new StoreError('other', 'Could not download a picture.');
    return new Uint8Array(await res.arrayBuffer());
  }
}

/* ---------------------------------------------------------------- claude.ai artifact */

export const ARTIFACT_SAVE_DELAY_MS = 600;

function isInlineDataUrl(src) { return typeof src === 'string' && /^data:image\/(jpeg|png|webp);base64,/.test(src); }

function dbMessage(code) {
  switch (code) {
    case 'invalid_argument': return 'Your access lets you look at combos here, but not change them.';
    case 'quota_exceeded': return 'The combo storage is full. Delete some old combos, then try again.';
    case 'resource_exhausted': return 'Too many changes at once. Wait a moment, then press Retry.';
    case 'revoked': case 'not_granted': case 'capability_disabled': case 'capability_removed':
      return 'This page lost its connection to the saved combos. Reopen it to keep working.';
    default: return 'Could not reach the saved combos. Press Retry in a moment.';
  }
}

/**
 * Artifact mode: items/sync from the artifact's own files (data/items.json, data/sync.json),
 * combos as one database document each at combos/<id>. Live updates through one onSnapshot.
 * Writes: debounced per combo, one at a time per document, only when the combo changed.
 */
export class ArtifactStore {
  constructor(claude, deps) {
    const d = deps || {};
    this.mode = 'artifact';
    this.claude = claude;
    this.fetch = d.fetch || ((...a) => globalThis.fetch(...a));
    this.setTimeout = d.setTimeout || ((f, ms) => globalThis.setTimeout(f, ms));
    this.clearTimeout = d.clearTimeout || ((t) => globalThis.clearTimeout(t));
    this.saveDelay = d.saveDelay == null ? ARTIFACT_SAVE_DELAY_MS : d.saveDelay;
    this.retryDelay = d.retryDelay == null ? 400 + Math.random() * 600 : d.retryDelay;
    this.db = null;
    this.combos = new Map();     // id -> combo (local, editable copies)
    this.saved = new Map();      // id -> JSON last written or read from the database
    this.timers = new Map();     // id -> debounce timer
    this.queues = new Map();     // id -> promise chain (one write at a time per document)
    this.failed = new Set();     // ids whose last write failed
    this.busy = 0;
    this.state = '';
    this.listeners = [];
    this.changeListeners = [];
    this.liveErrorListeners = [];
    this.unsub = null;
    // Pictures go inside the combo document as data URLs (a page cannot add files to the artifact).
    this.imageLimits = { px: 1200, quality: 0.8, maxChars: 380000 };
  }

  async readFile(path) {
    try {
      const res = await this.fetch(path, { cache: 'no-cache' });
      if (!res.ok) return null;
      return await res.json();
    } catch (e) { return null; }
  }

  async init() {
    const [items, sync, db] = await Promise.all([
      this.readFile('data/items.json'), this.readFile('data/sync.json'),
      Promise.resolve(this.claude.use('db')).catch(() => null)]);
    if (!db) throw new StoreError('signin', 'Sign in to Claude to use Combo Studio.');
    this.db = db;
    const col = db.collection('combos');
    let snap;
    try { snap = await col.get(); } catch (e) { throw new StoreError('db', dbMessage(e && e.code)); }
    this.apply(snap);
    // Subscribe once for the life of the page.
    this.unsub = col.onSnapshot((s) => { this.apply(s); this.changeListeners.forEach((fn) => fn()); },
      (e) => { this.liveErrorListeners.forEach((fn) => fn(dbMessage(e && e.code))); });
    return {
      items: Array.isArray(items) ? items : [],
      itemsMissing: !Array.isArray(items),
      sync: (sync && typeof sync === 'object') ? sync : { at: null, count: 0, error: null },
    };
  }

  /** Take the database's view, keeping local combos that have unsaved changes. */
  apply(snap) {
    const seen = new Set();
    (snap && snap.docs || []).forEach((d) => {
      if (!d || !d.exists) return;
      const body = d.data();
      if (!body || typeof body !== 'object' || !Array.isArray(body.pieces)) return;
      const combo = JSON.parse(JSON.stringify(body));   // snapshots are frozen; keep our own copy
      combo.id = d.id;
      seen.add(d.id);
      const json = JSON.stringify(combo);
      if (this.isDirty(d.id)) return;
      this.saved.set(d.id, json);
      this.combos.set(d.id, combo);
    });
    Array.from(this.combos.keys()).forEach((id) => {
      if (!seen.has(id) && !this.isDirty(id)) { this.combos.delete(id); this.saved.delete(id); }
    });
  }

  isDirty(id) {
    return this.timers.has(id) || this.queues.has(id) || this.failed.has(id);
  }

  doc() { return { combos: Array.from(this.combos.values()), deleted: [] }; }
  onState(fn) { this.listeners.push(fn); }
  onChange(fn) { this.changeListeners.push(fn); }
  onLiveError(fn) { this.liveErrorListeners.push(fn); }

  setState(s) {
    if (s === this.state) return;
    this.state = s;
    this.listeners.forEach((fn) => { try { fn(s); } catch (e) { /* ignore */ } });
  }

  updateState() {
    if (this.timers.size || this.busy) this.setState('saving');
    else this.setState(this.failed.size ? 'error' : 'saved');
  }

  putCombo(combo) {
    this.combos.set(combo.id, combo);
    this.schedule(combo.id);
  }

  removeCombo(id) {
    this.cancelTimer(id);
    this.combos.delete(id);
    this.enqueue(id, async () => {
      await this.docRef(id).delete();
      this.saved.delete(id);
    });
  }

  schedule(id) {
    this.cancelTimer(id);
    this.timers.set(id, this.setTimeout(() => { this.timers.delete(id); this.saveNow(id); }, this.saveDelay));
    this.updateState();
  }

  cancelTimer(id) {
    if (this.timers.has(id)) { this.clearTimeout(this.timers.get(id)); this.timers.delete(id); }
  }

  docRef(id) { return this.db.doc('combos/' + id); }

  /** Write the combo if it differs from what was last saved. */
  saveNow(id) {
    return this.enqueue(id, async () => {
      const c = this.combos.get(id);
      if (!c) return;
      const json = JSON.stringify(c);
      if (json === this.saved.get(id)) return;
      await this.docRef(id).set(JSON.parse(json));
      this.saved.set(id, json);
    });
  }

  /** Run fn after the previous write to the same document; retry once on 'unavailable'. */
  enqueue(id, fn) {
    const prev = this.queues.get(id) || Promise.resolve();
    this.busy++;
    this.updateState();
    const run = async () => {
      try {
        try { await fn(); } catch (e) {
          if (!e || e.code !== 'unavailable') throw e;
          await new Promise((r) => this.setTimeout(r, this.retryDelay));
          await fn();
        }
        this.failed.delete(id);
      } catch (e) {
        this.failed.add(id);
        this.lastError = new StoreError('db', e instanceof TypeError ? 'This combo has a name the storage cannot use.' : dbMessage(e && e.code));
      }
    };
    const p = prev.then(run).finally(() => {
      this.busy--;
      if (this.queues.get(id) === p) this.queues.delete(id);
      this.updateState();
    });
    this.queues.set(id, p);
    return p;
  }

  /** Save everything waiting right now (used on Retry and when the page closes). */
  flush() {
    const ids = new Set([...this.timers.keys(), ...this.failed]);
    ids.forEach((id) => this.cancelTimer(id));
    return Promise.all(Array.from(ids).map((id) => (this.combos.has(id) ? this.saveNow(id)
      : this.enqueue(id, async () => { await this.docRef(id).delete(); this.saved.delete(id); }))));
  }

  retry() { return this.flush(); }
  async refreshCombos() { return this.doc(); }   // live through onSnapshot already
  /** The picture itself becomes the reference (data URL), stored in the combo document. */
  async saveImage(path, blob) {
    const type = /^image\/(jpeg|png|webp)$/.test(blob.type) ? blob.type : 'image/jpeg';
    const ref = 'data:' + type + ';base64,' + await blobBase64(blob);
    if (ref.length > this.imageLimits.maxChars) throw new StoreError('other', 'That picture is too big to keep here.');
    return ref;
  }
  imageUrl(path) { return Promise.resolve(isDataPath(path) || isInlineDataUrl(path) ? path : null); }
  async imageBytes(path) {
    if (isInlineDataUrl(path)) return dataUrlBytes(path);
    if (!isDataPath(path)) throw new StoreError('other', 'This picture cannot be loaded here.');
    const res = await this.fetch(path);
    if (!res.ok) throw new StoreError('other', 'Could not load a picture.');
    return new Uint8Array(await res.arrayBuffer());
  }
}
