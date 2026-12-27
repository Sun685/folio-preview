// Between your devices: what changed, and which version of it to keep. The rules only, and nothing of the browser,
// so they can be tried on their own (see the tests beside the app). sync.js does the reading and the writing.
//
// A record is { t, d, v } - when it last changed, the device that changed it, and what it is - or { t, d, del: 1 }
// when it is gone. Ink is not one record a page but a set of strokes: a page drawn on the phone and on the laptop
// ends up with both, because a stroke is added and never rewritten. Erasing a stroke leaves a mark of its own
// (its key, and when) so the other device does not bring it back.

export const BOOK = 'b';
export const PAGE = 'k';
export const NOTE = 'n';
export const WORD = 'w';
export const VOICE = 'v';

const DAY = 86400000;
const ERASED_KEPT = 120 * DAY; // an erasure is remembered this long; a copy older than that is not coming back
const ERASED_MOST = 4000;

/** The same value written the same way on both devices, whatever order its fields were put in. */
export function canonical(value) {
  if (value === undefined) return 'u';
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  return '{' + Object.keys(value).sort().map((k) => JSON.stringify(k) + ':' + canonical(value[k])).join(',') + '}';
}

/** A short fingerprint of a value: the same content gives the same string on both devices. */
export function hash(value) {
  const s = canonical(value);
  let a = 0x811c9dc5;
  let b = 0x01000193;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    a = Math.imul(a ^ c, 16777619) >>> 0;
    b = Math.imul(b ^ c, 2654435761) >>> 0;
  }
  return a.toString(36) + '.' + b.toString(36);
}

/** One stroke's key: what it is made of, and nothing else. The same stroke is the same key on both devices. */
export const strokeKey = (stroke) => hash(stroke);

/** The later of two records; the device's name settles a tie so both devices settle on the same one. */
export function newer(a, b) {
  if (!a) return b;
  if (!b) return a;
  if (a.t !== b.t) return a.t > b.t ? a : b;
  return String(a.d || '') >= String(b.d || '') ? a : b;
}

export function pruneErased(erased = {}, now = 0) {
  const kept = Object.entries(erased).filter(([, ts]) => !now || now - ts < ERASED_KEPT);
  kept.sort((x, y) => y[1] - x[1]);
  return Object.fromEntries(kept.slice(0, ERASED_MOST));
}

function erasedUnion(a = {}, b = {}, now = 0) {
  const out = { ...a };
  for (const [k, ts] of Object.entries(b)) if (!(k in out) || ts > out[k]) out[k] = ts;
  return pruneErased(out, now);
}

/** One page's ink from two copies: every stroke either of them has, save those erased on either side. */
export function mergePage(a, b, now = 0) {
  const A = a || { strokes: [], erased: {} };
  const B = b || { strokes: [], erased: {} };
  const erased = erasedUnion(A.erased, B.erased, now);
  const byKey = new Map();
  for (const s of [...(A.strokes || []), ...(B.strokes || [])]) {
    const k = strokeKey(s);
    if (erased[k] || byKey.has(k)) continue;
    byKey.set(k, s);
  }
  // in an order both devices agree on, so the merged page hashes the same on each and stops moving between them
  const strokes = [...byKey.entries()].sort((x, y) => (x[0] < y[0] ? -1 : x[0] > y[0] ? 1 : 0)).map(([, s]) => s);
  return { strokes, erased };
}

/** The keys of a page's strokes, for telling what was erased since the last sync. */
export function strokeKeys(strokes = []) {
  const out = {};
  for (const s of strokes) out[strokeKey(s)] = 1;
  return out;
}

/** A note that lost a contest keeps its words under a name of its own: nothing she wrote is thrown away. */
export function copyId(id, now) {
  return `${String(id).replace(/-c\d+[a-z0-9]*$/, '')}-c${Number(now).toString(36)}`;
}

/**
 * What each record should be, given what is here, what the other devices say, and what we last agreed on.
 *
 * local, remotes: { key: { t, d, v } | { t, d, del: 1 } }   (remotes already holds the newest of each key)
 * last: { key: { t, h } }, h being the fingerprint we last synced ('del' for one agreed gone)
 *
 * → records: the state this device publishes (everything it knows, tombstones included)
 *   apply:   what to write here (rec null: delete), conflicts: notes copied aside rather than lost
 */
export function mergeAll({ local = {}, remotes = {}, last = {}, device, now }) {
  const keys = new Set([...Object.keys(local), ...Object.keys(remotes), ...Object.keys(last)]);
  const records = {};
  const apply = [];
  const conflicts = [];
  const keep = (key, rec) => {
    records[key] = rec;
  };

  for (const key of keys) {
    const kind = key[0];
    const L = local[key];
    const R = remotes[key];
    const L0 = last[key];

    // nothing here and nothing there: it never existed, or everyone is done with it
    if (!L && !R) {
      if (L0 && !L0.del) apply.push({ key, kind, rec: null, forget: true });
      continue;
    }

    // only here: ours to publish
    if (L && !R) {
      keep(key, L);
      continue;
    }

    // only there: it comes here
    if (!L && R) {
      if (R.del) apply.push({ key, kind, rec: null, tomb: R });
      else apply.push({ key, kind, rec: R });
      keep(key, R);
      continue;
    }

    // ---- both sides have it
    if (kind === PAGE) {
      const Lv = L.del ? { strokes: [], erased: L.v && L.v.erased } : L.v;
      const Rv = R.del ? { strokes: [], erased: R.v && R.v.erased } : R.v;
      const merged = mergePage(Lv, Rv, now);
      const had = hash(Lv);
      const has = hash(merged);
      const t = Math.max(L.t || 0, R.t || 0) + (had === has ? 0 : 1);
      if (merged.strokes.length) {
        const rec = { t, d: device, v: merged };
        if (had !== has) apply.push({ key, kind, rec });
        keep(key, rec);
      } else {
        // every stroke of the page is gone: the page is a tombstone that carries what was erased
        const rec = { t: had === has && L.del ? L.t : t, d: device, del: 1, v: { strokes: [], erased: merged.erased } };
        if (!L.del) apply.push({ key, kind, rec: null, tomb: rec });
        keep(key, rec);
      }
      continue;
    }

    if (L.del && R.del) {
      keep(key, newer(L, R));
      continue;
    }

    // gone here, still there: it comes back only if it was changed after the deletion
    if (L.del) {
      if (R.t > L.t) {
        apply.push({ key, kind, rec: R });
        keep(key, R);
      } else keep(key, L);
      continue;
    }

    // gone there, still here: the same the other way round
    if (R.del) {
      if (L.t > R.t) keep(key, L);
      else {
        apply.push({ key, kind, rec: null, tomb: R });
        keep(key, R);
      }
      continue;
    }

    // ---- both alive
    const hl = hash(L.v);
    const hr = hash(R.v);
    if (hl === hr) {
      keep(key, newer(L, R));
      continue;
    }

    if (kind === NOTE) {
      // both written since the last sync, and not the same words: only then is there a real contest
      const mineChanged = !!L0 && L0.h !== hl;
      const theirsChanged = !!L0 && L0.h !== hr;
      const [win, lose] = L.t >= R.t ? [L, R] : [R, L];
      if (mineChanged && theirsChanged) {
        // written on both devices while apart: both are kept, the later one as the note itself
        const copy = { ...lose.v, id: copyId(lose.v.id, now), changedAt: now, copiedFrom: lose.v.id };
        conflicts.push({ key: `${NOTE}:${copy.id}`, kind, rec: { t: now, d: device, v: copy } });
        if (win === R) apply.push({ key, kind, rec: R });
        keep(key, win);
        continue;
      }
      if (win === R) apply.push({ key, kind, rec: R });
      keep(key, win);
      continue;
    }

    const win = newer(L, R);
    if (win === R) apply.push({ key, kind, rec: R });
    keep(key, win);
  }

  return { records, apply, conflicts };
}

/** What a device's state file holds: everything it knows, and the files it has put in Drive. */
export function makeState({ device, name, now, records, blobs }) {
  return { v: 1, device, name: name || '', at: now, rec: records || {}, blobs: blobs || {} };
}

/** One sentence for the settings panel: what a sync did. */
export function describe({ got = 0, sent = 0, books = 0, conflicts = 0 } = {}) {
  const parts = [];
  if (got) parts.push(`${got} change${got === 1 ? '' : 's'} from your other device`);
  if (sent) parts.push(`${sent} sent`);
  if (books) parts.push(`${books} book${books === 1 ? '' : 's'}`);
  if (conflicts) parts.push(`${conflicts} note${conflicts === 1 ? '' : 's'} kept twice`);
  return parts.length ? parts.join(', ') : 'Nothing to do';
}
