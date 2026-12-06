/* Combo Studio: pure functions (no DOM, no network). Unit-tested in tests/logic.test.mjs. */

export const SLOT_ORDER = ['Hat', 'Hair', 'Head', 'Face', 'Neck', 'Shoulder', 'Front', 'Back', 'Waist'];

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

export function isHatSet(combo) { return !!combo && combo.type === 'hats'; }

export function mixText(combo) {
  if (isHatSet(combo)) {
    const n = (combo.pieces || []).filter((p) => p.kind === 'new').length;
    const theme = cleanTheme(combo.theme);
    return plural(n, 'hat', 'hats') + (theme ? ' · ' + theme : '');
  }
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

/* ---- hat concepts: a combo with type "hats", every piece a new Hat ---- */

export const MAX_HATS = 6;

/** Theme as typed, made safe for the message: trimmed, one space, no double quotes, 80 characters at most. */
export function cleanTheme(theme) {
  return typeof theme === 'string' ? theme.replace(/["\u201c\u201d]/g, '').replace(/\s+/g, ' ').trim().slice(0, 80).trim() : '';
}

/** Add `n` hat ideas to a set: ideas no other combo or hat uses first (random among those), never repeating one in the set while others remain. */
export function addHatIdeas(set, { ideas, combos, n, rng = Math.random, makeId }) {
  const pool = ideas.filter((i) => i.slot === 'Hat');
  const added = [];
  for (let k = 0; k < n && pool.length; k++) {
    const inSet = new Set(set.pieces.concat(added).map((p) => p.ideaId).filter(Boolean));
    const used = usedIdeaIds(combos.filter((c) => c.id !== set.id), null, null, null);
    let from = pool.filter((i) => !inSet.has(i.id) && !used.has(i.id));
    if (!from.length) from = pool.filter((i) => !inSet.has(i.id));
    if (!from.length) from = pool;
    const idea = from[Math.min(from.length - 1, Math.floor(rng() * from.length))];
    added.push(ideaPiece(idea, makeId));
  }
  set.pieces = set.pieces.concat(added);
  return set;
}

export function createHatSet({ ideas, combos, count, theme, withFace, styleItemId, name, rng = Math.random,
  now = () => new Date().toISOString(), makeId = () => randomId('', rng) }) {
  const n = Math.max(1, Math.min(MAX_HATS, Math.round(Number(count)) || 3));
  const stamp = now();
  const clean = typeof name === 'string' ? name.trim().slice(0, 120) : '';
  const sets = combos.filter(isHatSet).length;
  const style = Number(styleItemId);
  const set = { id: 'c' + makeId(), type: 'hats', name: clean || 'Hat concepts ' + (sets + 1), status: 'queued',
    theme: cleanTheme(theme), withFace: !!withFace, styleItemId: style > 0 ? style : null,
    createdAt: stamp, updatedAt: stamp, queuedAt: stamp, images: [], pieces: [] };
  return addHatIdeas(set, { ideas, combos, n, rng, makeId });
}

/** Change how many hats a set has: removes from the end, or adds fresh ideas. Returns the same (changed) set. */
export function setHatCount(set, count, { ideas, combos, rng, makeId }) {
  const n = Math.max(1, Math.min(MAX_HATS, Math.round(Number(count)) || 1));
  const hats = set.pieces.filter((p) => p.kind === 'new');
  if (hats.length > n) {
    const drop = new Set(hats.slice(n).map((p) => p.id));
    set.pieces = set.pieces.filter((p) => !drop.has(p.id));
  } else if (hats.length < n) addHatIdeas(set, { ideas, combos, n: n - hats.length, rng, makeId });
  return set;
}

/** A hat set is ready once every hat has a picture, and waiting for pictures otherwise. */
export function syncHatStatus(set, itemsById) {
  if (isHatSet(set)) set.status = picturesMissing(set, itemsById).length ? 'queued' : 'ready';
  return set;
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
  const lines = [(isHatSet(combo) ? 'Hat concepts: ' : 'Combo: ') + combo.name, 'Status: ' + combo.status];
  if (isHatSet(combo)) {
    if (cleanTheme(combo.theme)) lines.push('Theme: ' + cleanTheme(combo.theme));
    lines.push('Face on each hat: ' + (combo.withFace ? 'yes' : 'no'));
    if (combo.styleItemId) {
      const st = byId.get(combo.styleItemId);
      lines.push('Style from: ' + (st ? st.name : 'item ' + combo.styleItemId));
    }
  }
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
    const inline = /^data:image\/(\w+)/.exec(String(p));
    const base = inline ? 'picture.' + (inline[1] === 'jpeg' ? 'jpg' : inline[1])
      : (String(p).split('?')[0].split('/').pop() || 'image').replace(/[^\w.\-]+/g, '_');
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

/* ---- ChatGPT hand-off: the message the user pastes into ChatGPT (no AI involved) ---- */

export const SLOT_WORD = { Hat: 'HEAD', Hair: 'HEAD', Face: 'HEAD', Head: 'FACE', Neck: 'NECK', Shoulder: 'SHOULDER', Front: 'CHEST', Back: 'BACK', Waist: 'WAIST' };
export const SLOT_PLACEMENT = {
  Hat: 'It sits on the head only, above the neck.',
  Hair: 'It sits on the head only, above the neck.',
  Face: 'It sits on the head only, above the neck.',
  Head: 'This piece is the face itself: a thin face plate that follows the front of the mannequin\'s head, with drawn eyes and a mouth in a simple flat style, plus the small details listed. Keep it light: three small details at most, and leave most of the face clear. It covers only the front of the head: nothing behind the ears, nothing below the chin.',
  Neck: 'It sits around the neck and on the top of the chest. Layer it so it fills that space.',
  Shoulder: 'Use BOTH shoulders, with a different thing on each one (for example a padded, tied or mounted part on one shoulder, and wrapped bandages, straps or a cuff on the other), each side built from two or three parts, joined by a thin strap across the collar so it is one piece. It sits on the shoulder tops and the very top of the arms, no lower.',
  Front: 'It sits on the chest only: nothing on the arms, nothing below the waist. Use the whole chest.',
  Back: 'It sits on the back of the torso. Use the whole back; it may rise a little behind the head and hang to the waist.',
  Waist: 'It sits around the waist and hips and does not go below mid-thigh. Wrap it all the way round, with something at the front, on both hips and at the back.',
};

/** "Bead strands" -> "bead strands", but "UV visor" stays as it is. */
const lowerFirst = (s) => (s && !/^.[A-Z]/.test(s) ? s.charAt(0).toLowerCase() + s.slice(1) : s);
const trimEnd = (s) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim().replace(/[\s.,;:]+$/, '');

/** What a new piece is, in one sentence: its own `prompt` if Claude wrote one, else title + assets. */
export function pieceDescription(piece) {
  if (piece && typeof piece.prompt === 'string' && piece.prompt.trim()) return piece.prompt.trim();
  let title = trimEnd(piece && piece.title);
  // Lower-case the first letter only for sentence-case titles; Title Case names stay as written.
  if (!/\s[A-Z]/.test(title)) title = lowerFirst(title);
  const assets = ((piece && piece.assets) || []).map(trimEnd).filter(Boolean).map(lowerFirst);
  const what = title || ('a ' + String((piece && piece.slot) || 'accessory').toLowerCase() + ' accessory');
  return (assets.length ? what + ', made of: ' + assets.join('; ') : what) + '.';
}

function lookupItem(itemsById, id) {
  if (!itemsById) return null;
  if (typeof itemsById.get === 'function') return itemsById.get(id) || null;
  return itemsById[id] || null;
}

/**
 * The ChatGPT message for a combo, plus the pictures to attach and the pictures it will make.
 * Order: every owned piece (slot order, one each even when an item repeats), every new piece
 * (slot order), then the full set. Skipped pieces are left out. An item used twice is attached once.
 */
const MANNEQUIN = 'THE MANNEQUIN (identical in every picture): a plain light-grey blocky toy-style game avatar mannequin with classic block proportions: ' +
  'a short cylindrical head with rounded edges and no face, a rectangular box torso, straight rectangular box arms with no hands, ' +
  'straight rectangular box legs with no feet. Never a human body. It wears nothing except the accessory named for that picture: no clothes, no shorts, no shoes.';
const EVERY_PICTURE = 'EVERY PICTURE: wide landscape image, plain light-grey studio background, soft even lighting, clean 3D game-asset render. ' +
  'Show the same mannequin standing straight, full body, in separate views side by side. No text, no letters, no labels, no logos, no arrows, no watermarks anywhere.';
const DETAIL = 'DETAIL: make every new piece rich but not cluttered. Each one combines three to five parts layered together, with stitching, wear, ' +
  'fastenings and small themed details, and leaves some plain surface so it reads clearly at small size. Do not overload any piece. ' +
  'You may combine or swap parts for whatever looks best together, as long as each piece stays inside the area given for it and stays one connected object.';
const STARTING_POINT = 'keep the main part, but replace any small part, charm or trinket that does not fit the theme with one that does. Nothing random and no filler: ';
const REASON = 'every detail needs a reason to be where it is (a pin holds fabric together, a chain hangs from a ring, a buckle closes a strap).';
const NO_OWNED_COLOURS = 'STYLE (all pieces): worn, faded, distressed grunge streetwear. Colours: matte black, faded charcoal grey, dull steel. ' +
  'Use only those for every piece, so the whole set looks like it was made together.';
const styleFrom = (myPics) => 'STYLE (all pieces): worn, faded, distressed grunge streetwear. Take the colours, materials and level of wear from ' + myPics +
  ' and use only those for every new piece, so the whole set looks like it was made together.';
const themeFrom = (myPics) => 'THEME: before drawing anything, study ' + myPics + ' and decide what the theme is: what it is, its mood, and what kind of character would wear it. ' +
  'Every new piece must clearly belong to that theme. The parts listed for each new piece are a starting point: ' + STARTING_POINT +
  'no keys, pins, badges or charms unless they belong to the theme, and ' + REASON;
const THEME_PICK = 'THEME: pick one clear theme for the whole set and make every piece belong to it. The parts listed for each piece are a starting point: ' +
  STARTING_POINT + REASON;
const openingFor = (N) => (N === 1
  ? 'Make 1 picture in this reply. Do not ask me anything. Keep every rule below.'
  : 'Make ' + N + ' separate pictures in this one reply, one after another, in order. Do not stop between them, do not ask me anything, ' +
    'do not wait for me to say continue. Make each picture as its own image, never combined into one sheet. Keep every rule below for all ' + N + '.');
const closingFor = (N) => (N === 1 ? 'Begin now.' : 'Begin now and keep going until all ' + N + ' pictures are done.');
export const HAT_FACE = 'Include a face as part of the same piece: a thin face plate on the front of the head with drawn eyes and a mouth in a simple flat style, ' +
  'and at most two small details that fit the theme.';

/**
 * The ChatGPT message for a hat-concept set: one picture per hat, no full-set picture.
 * The style item (if any) is attached for its look only; the theme (if any) leads.
 */
export function chatgptHatsMessage(set, itemsById) {
  const hats = (set.pieces || []).filter((p) => p && p.kind === 'new');
  const N = hats.length;
  const attach = [];
  if (set.styleItemId) {
    const it = lookupItem(itemsById, set.styleItemId);
    attach.push({ pieceId: null, itemId: set.styleItemId, name: (it && it.name) || 'Item ' + set.styleItemId, thumb: (it && it.thumb) || null });
  }
  const theme = cleanTheme(set.theme);
  const pictures = hats.map((p, i) => ({ n: i + 1, pieceId: p.id, label: (i + 1) + '. ' + (trimEnd(p.title) || 'Hat') }));
  const blocks = hats.map((p, i) => 'PICTURE ' + (i + 1) + ': HAT CONCEPT ' + (i + 1) + '. Three views: front, side, back. Mannequin wears only this: ' +
    pieceDescription(p) + ' ' + SLOT_PLACEMENT.Hat + (set.withFace ? ' ' + HAT_FACE : ''));
  const style = attach.length
    ? styleFrom('my attached picture') + ' Do not copy the attached item: make new hats that would sit beside it in the same shop.'
    : NO_OWNED_COLOURS;
  const themeText = theme
    ? 'THEME: "' + theme + '". Every hat must clearly belong to this theme. The parts listed for each hat are a starting point: ' + STARTING_POINT + REASON
    : (attach.length ? themeFrom('my attached picture') : THEME_PICK);
  const text = [openingFor(N), MANNEQUIN, EVERY_PICTURE, style, themeText, DETAIL]
    .concat(N > 1 ? ['Each hat must be clearly different from the others: different base shape and different main idea.'] : [])
    .concat(blocks, [closingFor(N)]).join('\n\n');
  return { text, attach, pictures };
}

export function chatgptMessage(combo, itemsById) {
  if (isHatSet(combo)) return chatgptHatsMessage(combo, itemsById);
  const pieces = sortPieces(((combo && combo.pieces) || []).filter((p) => p && (p.kind === 'owned' || p.kind === 'new')));
  const owned = pieces.filter((p) => p.kind === 'owned');
  const fresh = pieces.filter((p) => p.kind === 'new');
  const attach = [];
  const attachNo = new Map();   // itemId -> 1-based number among the attached pictures
  owned.forEach((p) => {
    if (attachNo.has(p.itemId)) return;
    const it = lookupItem(itemsById, p.itemId);
    attach.push({ pieceId: p.id, itemId: p.itemId, name: (it && it.name) || 'Item ' + p.itemId, thumb: (it && it.thumb) || null });
    attachNo.set(p.itemId, attach.length);
  });
  const N = owned.length + fresh.length + 1;
  const many = attach.length !== 1;
  const myPics = 'my attached picture' + (many ? 's' : '');
  const pictures = [];
  const blocks = [];

  owned.forEach((p) => {
    const n = pictures.length + 1;
    const a = attach[attachNo.get(p.itemId) - 1];
    pictures.push({ n, pieceId: p.id, label: n + '. ' + a.name });
    const which = 'FROM MY ATTACHED PICTURE' + (many ? ' ' + attachNo.get(p.itemId) : '');
    blocks.push('PICTURE ' + n + ': ' + (SLOT_WORD[p.slot] || String(p.slot).toUpperCase()) + ' PIECE, ' + which +
      ' ("' + a.name + '"). Three views: front, side, back. The mannequin wears only this piece. ' +
      'Copy it exactly from the attached picture: same shapes, same colours, same details. Add nothing. ' +
      'For the views the picture does not show, continue it around in the same style.');
  });
  fresh.forEach((p) => {
    const n = pictures.length + 1;
    pictures.push({ n, pieceId: p.id, label: n + '. ' + p.slot + ': ' + (trimEnd(p.title) || 'New piece') });
    blocks.push('PICTURE ' + n + ': ' + (SLOT_WORD[p.slot] || String(p.slot).toUpperCase()) + ' PIECE. Three views: front, side, back. ' +
      'Mannequin wears only this: ' + pieceDescription(p) + (SLOT_PLACEMENT[p.slot] ? ' ' + SLOT_PLACEMENT[p.slot] : ''));
  });
  pictures.push({ n: N, pieceId: null, label: N + '. Full set' });
  const before = N - 1;
  const sources = [];
  if (before === 1) sources.push('picture 1 that you just made');
  else if (before === 2) sources.push('pictures 1 and 2 that you just made');
  else if (before > 2) sources.push('pictures 1 to ' + before + ' that you just made');
  if (attach.length) sources.push(myPics);
  blocks.push('PICTURE ' + N + ': THE FULL SET. Four views: front, left side, right side, back. The mannequin wears all pieces together. ' +
    (sources.length ? 'Use ' + sources.join(', plus ') + ', as the exact source for every piece: same shapes, same colours, same details, same position on the body. ' : '') +
    'Do not redesign, add, remove or restyle anything, and add no clothes.');

  const opening = openingFor(N);
  const style = attach.length ? styleFrom(myPics) : NO_OWNED_COLOURS;
  const theme = attach.length ? themeFrom(myPics) : THEME_PICK;
  const text = [opening, MANNEQUIN, EVERY_PICTURE, style, theme, DETAIL, ...blocks, closingFor(N)].join('\n\n');
  return { text, attach, pictures };
}

/** Sort file names the way people expect (2 before 10). */
export function naturalSort(names) {
  return names.slice().sort((a, b) => String(a).localeCompare(String(b), undefined, { numeric: true, sensitivity: 'base' }));
}

/**
 * Put saved pictures into a copy of the combo. `saved` = [{pieceId|null, ref}].
 * Sets combo.status to "ready" once every picture of the message has one; always bumps updatedAt.
 */
export function applyPictures(combo, saved, itemsById, nowIso) {
  const c = JSON.parse(JSON.stringify(combo));
  saved.forEach((s) => {
    if (s.pieceId == null) { c.images = [s.ref]; return; }
    const p = (c.pieces || []).find((q) => q.id === s.pieceId);
    if (!p) return;
    p.images = [s.ref];
    if (p.kind === 'new' && (!p.status || p.status === 'idea')) p.status = 'ready';   // has a picture: ready to model
  });
  const missing = picturesMissing(c, itemsById);
  if (!missing.length) c.status = 'ready';
  c.updatedAt = nowIso || new Date().toISOString();
  return c;
}

/** Numbers of the pictures (from chatgptMessage) that the combo has no picture for yet. */
export function picturesMissing(combo, itemsById, hasPic) {
  const ok = hasPic || ((src) => typeof src === 'string' && src.length > 0);
  const pieces = new Map(((combo && combo.pieces) || []).map((p) => [p.id, p]));
  return chatgptMessage(combo, itemsById).pictures.filter((pic) => {
    const list = pic.pieceId == null ? (combo.images || []) : ((pieces.get(pic.pieceId) || {}).images || []);
    return !list.some(ok);
  }).map((pic) => pic.n);
}

/** File name for a saved picture. A fresh suffix each time so a replaced picture never shows an old cached copy. */
export function picturePath(comboId, pieceId, stamp) {
  const safe = (s) => String(s).replace(/[^\w\-]+/g, '_').slice(0, 80) || 'x';
  return 'images/' + safe(comboId) + '/' + (pieceId == null ? 'combo' : safe(pieceId)) + '-' + stamp + '.jpg';
}
