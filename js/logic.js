/* Combo Studio: pure functions (no DOM, no network). Unit-tested in tests/logic.test.mjs. */

export const SLOT_ORDER = ['Hat', 'Hair', 'Face', 'Neck', 'Shoulder', 'Front', 'Back', 'Waist'];

export function esc(value) {
  return String(value == null ? '' : value)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

export function plural(n, one, many) { return n + ' ' + (n === 1 ? one : many); }

export function randomId(prefix, rng = Math.random) {
  let s = '';
  for (let i = 0; i < 10; i++) s += '0123456789abcdefghijklmnopqrstuvwxyz'[Math.floor(rng() * 36)];
  return (prefix || '') + s;
}

/** A data-branch path we are willing to read: relative, no "..", no backslashes. */
export function isDataPath(p) {
  return typeof p === 'string' && p.length > 0 && p.length < 300 && !p.startsWith('/') &&
    !/[\\\0?#:]/.test(p) && p.split('/').every((s) => s && s !== '.' && s !== '..');
}

export function isHttpsUrl(u) {
  return typeof u === 'string' && /^https:\/\/[^\s"'<>\\]+$/.test(u);
}

export function counts(combo) {
  const pieces = combo.pieces || [];
  return {
    owned: pieces.filter((p) => p.kind === 'owned').length,
    fresh: pieces.filter((p) => p.kind === 'new').length,
  };
}

export function credits(creditsPerImage, combo) {
  // One picture per new piece, plus the whole-combo picture, which is built from every piece's own
  // picture as a reference and costs roughly 270 credits per piece shown.
  const c = counts(combo);
  return (Number(creditsPerImage) || 0) * c.fresh + 270 * (c.owned + c.fresh);
}

export function mixText(combo) {
  const c = counts(combo);
  return plural(c.owned, 'item you own', 'items you own') + ' · ' + plural(c.fresh, 'new piece', 'new pieces');
}

export function ideaPiece(idea, makeId) {
  return { id: makeId(), slot: idea.slot, kind: 'new', ideaId: idea.id, title: idea.title,
    assets: (idea.assets || []).slice(), status: 'idea' };
}

/** Idea ids used by every combo, leaving out one piece (the one being swapped). */
export function usedIdeaIds(combos, comboId, exceptPieceId, extraPieces) {
  const used = new Set();
  const add = (cid, p) => { if (p.ideaId && !(cid === comboId && p.id === exceptPieceId)) used.add(p.ideaId); };
  combos.forEach((c) => (c.id === comboId && extraPieces ? [] : c.pieces || []).forEach((p) => add(c.id, p)));
  (extraPieces || []).forEach((p) => add(comboId, p));
  return used;
}

/** Next unused idea for a slot after currentId, wrapping round; any next one if all are used. */
export function nextIdea(ideas, combos, combo, slot, currentId, exceptPieceId) {
  const pool = ideas.filter((i) => i.slot === slot);
  if (!pool.length) return null;
  const used = usedIdeaIds(combos, combo.id, exceptPieceId, combo.pieces);
  const start = pool.findIndex((i) => i.id === currentId);
  for (let step = 1; step <= pool.length; step++) {
    const idea = pool[(start + step + pool.length) % pool.length];
    if (!used.has(idea.id) && idea.id !== currentId) return idea;
  }
  return pool[(start + 1 + pool.length) % pool.length];
}

/**
 * New combo: one owned piece per chosen item in slot order; every slot without one gets a
 * new piece from the idea library, preferring ideas no other combo uses, random among those.
 */
export function createCombo({ items, combos, ideas, itemIds, name, rng = Math.random,
  now = () => new Date().toISOString(), makeId = () => randomId('', rng) }) {
  const byId = new Map(items.map((it) => [it.id, it]));
  const chosen = (itemIds || []).map((raw) => {
    const it = byId.get(Number(raw));
    if (!it || !SLOT_ORDER.includes(it.slot)) throw new Error('Unknown item: ' + raw);
    return it;
  });
  const used = usedIdeaIds(combos, null, null, null);
  const pieces = [];
  SLOT_ORDER.forEach((slot) => {
    const owned = chosen.filter((it) => it.slot === slot);
    owned.forEach((it) => pieces.push({ id: makeId(), slot, kind: 'owned', itemId: it.id, status: 'uploaded' }));
    if (owned.length) return;
    const pool = ideas.filter((i) => i.slot === slot);
    const fresh = pool.filter((i) => !used.has(i.id));
    const from = fresh.length ? fresh : pool;
    if (!from.length) { pieces.push({ id: makeId(), slot, kind: 'skipped', status: 'idea' }); return; }
    const idea = from[Math.min(from.length - 1, Math.floor(rng() * from.length))];
    used.add(idea.id);
    pieces.push(ideaPiece(idea, makeId));
  });
  const stamp = now();
  const clean = typeof name === 'string' ? name.trim().slice(0, 120) : '';
  return { id: 'c' + makeId(), name: clean || 'Combo ' + (combos.length + 1), status: 'draft',
    createdAt: stamp, updatedAt: stamp, images: [], pieces };
}

/** Sort pieces into slot order (stable). */
export function sortPieces(pieces) {
  return pieces.map((p, i) => [p, i])
    .sort((a, b) => (SLOT_ORDER.indexOf(a[0].slot) - SLOT_ORDER.indexOf(b[0].slot)) || (a[1] - b[1]))
    .map((x) => x[0]);
}

/**
 * Merge two combos.json documents ({combos, deleted}). Per combo id the newer updatedAt wins
 * (ties go to `local`); an id in either deleted list stays deleted.
 */
export function mergeCombos(local, remote) {
  const l = normalizeDoc(local), r = normalizeDoc(remote);
  const deleted = Array.from(new Set(r.deleted.concat(l.deleted)));
  const gone = new Set(deleted);
  const out = new Map();
  r.combos.forEach((c) => out.set(c.id, c));
  l.combos.forEach((c) => {
    const other = out.get(c.id);
    if (!other || String(c.updatedAt || '') >= String(other.updatedAt || '')) out.set(c.id, c);
  });
  return { combos: Array.from(out.values()).filter((c) => !gone.has(c.id)), deleted };
}

export function normalizeDoc(doc) {
  const d = doc && typeof doc === 'object' ? doc : {};
  return {
    combos: Array.isArray(d.combos) ? d.combos.filter((c) => c && typeof c.id === 'string') : [],
    deleted: Array.isArray(d.deleted) ? d.deleted.filter((x) => typeof x === 'string') : [],
  };
}

export function slotFacts(slotsDoc, slot) {
  return ((slotsDoc && slotsDoc.slots) || []).find((s) => s.slot === slot) || null;
}

/** Plain-text spec for modelers (combo.txt in the pack). */
export function buildPackText(combo, items, slotsDoc) {
  const kinds = { owned: 'Owned (already in the store)', new: 'New piece', skipped: 'Skipped' };
  const byId = new Map((items || []).map((it) => [it.id, it]));
  const lines = ['Combo: ' + combo.name, 'Status: ' + combo.status];
  if (combo.changeRequest) lines.push('Change request: ' + combo.changeRequest);
  lines.push('Pictures: ' + ((combo.images || []).join(', ') || 'none yet'), '');
  (combo.pieces || []).forEach((p) => {
    lines.push('== ' + p.slot + ': ' + (kinds[p.kind] || p.kind) + ' ==');
    if (p.kind === 'owned') {
      const it = byId.get(p.itemId);
      lines.push('Title: ' + (it ? it.name : 'item ' + p.itemId), 'Catalog id: ' + p.itemId);
    } else if (p.title) lines.push('Title: ' + p.title);
    if (p.assets && p.assets.length) lines.push('Assets:', ...p.assets.map((a) => '  - ' + a));
    if (p.keepInMind && p.keepInMind.length) lines.push('Keep in mind:', ...p.keepInMind.map((a) => '  - ' + a));
    if (p.details) lines.push('Notes:', ...String(p.details).split(/\r?\n/).map((s) => '  ' + s));
    if (p.images && p.images.length) lines.push('Pictures: ' + p.images.join(', '));
    const f = slotFacts(slotsDoc, p.slot);
    if (f) {
      const sizes = f.sizes || {};
      lines.push('Slot facts: attachment ' + f.attachment + ', moves with ' + f.movesWith,
        '  Size box: ' + Object.keys(sizes).map((k) => k + ' ' + sizes[k]).join(', '),
        '  Combines well: ' + (f.combinesWell || ''),
        '  Keep out: ' + (f.keepOut || ''));
    }
    lines.push('');
  });
  return lines.join('\n');
}

/* ---- store-only ZIP writer ---- */

let CRC_TABLE = null;
export function crc32(bytes) {
  if (!CRC_TABLE) {
    CRC_TABLE = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1;
      CRC_TABLE[n] = c >>> 0;
    }
  }
  let crc = 0xFFFFFFFF;
  for (let i = 0; i < bytes.length; i++) crc = CRC_TABLE[(crc ^ bytes[i]) & 0xFF] ^ (crc >>> 8);
  return (crc ^ 0xFFFFFFFF) >>> 0;
}

/** files: [{name, data: Uint8Array|string}] -> Uint8Array of a valid (uncompressed) .zip */
export function makeZip(files, date = new Date()) {
  const enc = new TextEncoder();
  const dosTime = (date.getHours() << 11) | (date.getMinutes() << 5) | Math.floor(date.getSeconds() / 2);
  const dosDate = ((Math.max(1980, date.getFullYear()) - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate();
  const locals = [], centrals = [];
  let offset = 0;
  files.forEach((f) => {
    const name = enc.encode(f.name);
    const data = typeof f.data === 'string' ? enc.encode(f.data) : f.data;
    const crc = crc32(data);
    const lh = new DataView(new ArrayBuffer(30));
    lh.setUint32(0, 0x04034b50, true); lh.setUint16(4, 20, true); lh.setUint16(6, 0x0800, true);
    lh.setUint16(8, 0, true); lh.setUint16(10, dosTime, true); lh.setUint16(12, dosDate, true);
    lh.setUint32(14, crc, true); lh.setUint32(18, data.length, true); lh.setUint32(22, data.length, true);
    lh.setUint16(26, name.length, true); lh.setUint16(28, 0, true);
    const ch = new DataView(new ArrayBuffer(46));
    ch.setUint32(0, 0x02014b50, true); ch.setUint16(4, 20, true); ch.setUint16(6, 20, true);
    ch.setUint16(8, 0x0800, true); ch.setUint16(10, 0, true); ch.setUint16(12, dosTime, true);
    ch.setUint16(14, dosDate, true); ch.setUint32(16, crc, true); ch.setUint32(20, data.length, true);
    ch.setUint32(24, data.length, true); ch.setUint16(28, name.length, true);
    ch.setUint32(42, offset, true);
    locals.push(new Uint8Array(lh.buffer), name, data);
    centrals.push(new Uint8Array(ch.buffer), name);
    offset += 30 + name.length + data.length;
  });
  const cdSize = centrals.reduce((n, a) => n + a.length, 0);
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true); end.setUint16(8, files.length, true); end.setUint16(10, files.length, true);
  end.setUint32(12, cdSize, true); end.setUint32(16, offset, true);
  const parts = locals.concat(centrals, [new Uint8Array(end.buffer)]);
  const out = new Uint8Array(parts.reduce((n, a) => n + a.length, 0));
  let pos = 0;
  parts.forEach((a) => { out.set(a, pos); pos += a.length; });
  return out;
}

/** Unique "images/<name>" entries for the pack. */
export function packNames(paths) {
  const seen = new Set();
  return paths.map((p) => {
    const base = (String(p).split('?')[0].split('/').pop() || 'image').replace(/[^\w.\-]+/g, '_');
    const dot = base.lastIndexOf('.');
    const stem = dot > 0 ? base.slice(0, dot) : base, ext = dot > 0 ? base.slice(dot) : '';
    let name = 'images/' + base;
    for (let n = 2; seen.has(name) && n < 1000; n++) name = 'images/' + stem + '-' + n + ext;
    seen.add(name);
    return name;
  });
}

export function timeAgo(iso, nowMs = Date.now()) {
  if (!iso) return '';
  const then = new Date(iso);
  const mins = Math.round((nowMs - then.getTime()) / 60000);
  if (!isFinite(mins)) return '';
  if (mins < 1) return 'just now';
  if (mins < 60) return mins + ' min ago';
  if (mins < 60 * 24) return Math.round(mins / 60) + ' h ago';
  return 'on ' + then.toLocaleDateString();
}
