// Her books, notes and ink, on whichever device she picks up: each device writes down what it knows into her own
// Google Drive, and reads what the other one wrote. Drive is the road only - the files live in her account, in a
// folder Folio makes, and nothing passes through anyone else's server.
//
// What is sent: the books themselves (the PDFs she added), their covers, what she wrote on them, the pages she
// marked, the notes she typed or wrote, the words she kept, and her voice notes. Settings stay per device: the lamp
// and the paper are how a device looks, not part of the library.
//
// The rules of a merge are in sync-core.js; the Drive calls in sync-drive.js; the panel in sync-ui.js. This is the
// part that reads the library, decides, and writes it back.

import * as store from './store.js';
import * as drive from './sync-drive.js';
import { BOOK, NOTE, PAGE, VOICE, WORD, hash, makeState, mergeAll, strokeKeys } from './sync-core.js';

/** The OAuth client of Folio's own Google account. Filled in when the account exists; an empty one asks her for it. */
export const CLIENT_ID = '';

export const SCOPE = 'https://www.googleapis.com/auth/drive.file';
const DB = 'folio-sync';
const STORE = 'kv';

// ------------------------------------------------------------------ what we remember between syncs

let dbp = null;
function kv() {
  if (!dbp)
    dbp = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE, { keyPath: 'k' });
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  return dbp;
}

async function kvGet(k) {
  try {
    const db = await kv();
    return await new Promise((resolve, reject) => {
      const t = db.transaction(STORE, 'readonly');
      const r = t.objectStore(STORE).get(k);
      r.onsuccess = () => resolve(r.result ? r.result.v : undefined);
      r.onerror = () => reject(r.error);
    });
  } catch {
    return undefined;
  }
}

async function kvSet(k, v) {
  const db = await kv();
  return new Promise((resolve, reject) => {
    const t = db.transaction(STORE, 'readwrite');
    t.objectStore(STORE).put({ k, v });
    t.oncomplete = () => resolve();
    t.onerror = () => reject(t.error);
  });
}

const pref = (k, d = '') => {
  try {
    return localStorage.getItem('folio.sync.' + k) ?? d;
  } catch {
    return d;
  }
};
const setPref = (k, v) => {
  try {
    if (v === null) localStorage.removeItem('folio.sync.' + k);
    else localStorage.setItem('folio.sync.' + k, v);
  } catch {}
};

export const clientId = () => pref('client') || CLIENT_ID;
export const setClientId = (id) => setPref('client', (id || '').trim());

/** This device's name in Drive, and the name it shows her: two files in the folder, told apart at a glance. */
export function deviceName() {
  const ua = navigator.userAgent;
  if (/iPhone/i.test(ua)) return 'iPhone';
  if (/iPad/i.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1)) return 'iPad';
  if (/Android/i.test(ua)) return 'Android';
  if (/Macintosh/i.test(ua)) return 'Mac';
  if (/Windows/i.test(ua)) return 'Windows PC';
  if (/Linux/i.test(ua)) return 'Linux';
  return 'this device';
}

async function deviceId() {
  let id = pref('dev');
  if (!id) {
    id = 'd' + Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4);
    setPref('dev', id);
  }
  return id;
}

// ------------------------------------------------------------------ signing in to Google

let gis = null;
function loadGIS() {
  if (gis) return gis;
  gis = new Promise((resolve, reject) => {
    if (globalThis.google && google.accounts && google.accounts.oauth2) return resolve(google.accounts.oauth2);
    const s = document.createElement('script');
    s.src = 'https://accounts.google.com/gsi/client';
    s.async = true;
    s.defer = true;
    s.onload = () => (google && google.accounts ? resolve(google.accounts.oauth2) : reject(new Error('no-oauth')));
    s.onerror = () => reject(new Error('no-oauth'));
    document.head.appendChild(s);
  });
  return gis;
}

let held = null; // { token, until }
const listeners = new Set();
export function onChange(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}
const tell = (what) => {
  for (const fn of listeners) {
    try {
      fn(what);
    } catch {}
  }
};

/** A token, asking Google for one only when the last has run out. `loud` when she is there to see the window. */
export async function token({ loud = false } = {}) {
  if (globalThis.__folioToken) {
    // the tests stand in for Google: the same bookkeeping as a real token, without the window
    held = { token: globalThis.__folioToken, until: Date.now() + 3600 * 1000 };
    setPref('signed', '1');
    return held.token;
  }
  const id = clientId();
  if (!id) throw Object.assign(new Error('no-client'), { code: 'no-client' });
  if (held && held.until > Date.now() + 60000) return held.token;
  const oauth = await loadGIS();
  const got = await new Promise((resolve, reject) => {
    const client = oauth.initTokenClient({
      client_id: id,
      scope: SCOPE,
      callback: (res) => {
        if (res && res.error) reject(Object.assign(new Error(res.error), { code: 'refused' }));
        else resolve(res);
      },
      error_callback: (err) => reject(Object.assign(new Error((err && err.type) || 'popup'), { code: 'popup' })),
    });
    try {
      // (prompt '' asks Google only the first time: after that a token comes back without a screen)
      client.requestAccessToken({ prompt: '' });
    } catch (err) {
      reject(Object.assign(new Error('popup'), { code: 'popup' }));
    }
  });
  held = { token: got.access_token, until: Date.now() + (got.expires_in || 3600) * 1000 };
  setPref('signed', '1');
  tell({ kind: 'signed-in' });
  return held.token;
}

export const signedIn = () => pref('signed') === '1';

export async function signOut() {
  const t = held && held.token;
  held = null;
  setPref('signed', null);
  try {
    if (t) {
      const oauth = await loadGIS();
      oauth.revoke(t, () => {});
    }
  } catch {}
  tell({ kind: 'signed-out' });
}

// ------------------------------------------------------------------ reading the library as records

const clean = (m) => {
  const { ...rest } = m;
  return rest;
};

/** Every book there is, the ones in the bin too: a book taken away here has to be taken away there. */
async function allBooks() {
  const [live, gone] = await Promise.all([store.listBooks(), store.goneBooks()]);
  return [...live, ...gone];
}

const voiceExt = (v) =>
  /mp4|m4a|aac/.test(v.mime || '') ? 'm4a' : /wav/.test(v.mime || '') ? 'wav' : /ogg/.test(v.mime || '') ? 'ogg' : 'webm';

/**
 * What this device has, as records, with a time on everything that changed since the last sync and a tombstone on
 * everything that went. Also the files it can offer Drive.
 */
async function snapshot(now, device) {
  const last = (await kvGet('last')) || {};
  const local = {};
  const blobs = {};
  const books = await allBooks();

  const stamp = (key, v) => {
    const h = hash(v);
    const was = last[key];
    local[key] = was && was.h === h ? { t: was.t, d: was.d || device, v } : { t: now, d: device, v };
    return local[key];
  };

  for (const m of books) {
    stamp(BOOK + ':' + m.id, clean(m));
    const kept = await store.getMade(m.id);
    if (kept && kept.blob) blobs[`book-${m.id}.pdf`] = kept.blob.size;
    if (kept && kept.src) blobs[`made-${m.id}.src`] = kept.src.size;
    if (kept && kept.map) blobs[`made-${m.id}.json`] = 1;
    const cover = await store.getCover(m.id);
    if (cover) blobs[`cover-${m.id}.jpg`] = cover.size;
    const own = await store.getOwnCover(m.id);
    if (own) blobs[`cover-${m.id}-own.jpg`] = own.size;
  }

  for (const m of books) {
    const pages = await store.getMarks(m.id).catch(() => new Map());
    for (const [page, strokes] of pages) {
      const key = `${PAGE}:${m.id}|${page}`;
      const was = last[key] || {};
      const nowKeys = strokeKeys(strokes);
      const erased = { ...(was.erased || {}) };
      for (const h of Object.keys(was.strokes || {})) if (!nowKeys[h] && !(h in erased)) erased[h] = now;
      stamp(key, { strokes, erased });
    }
  }

  for (const n of await store.allNotes()) stamp(NOTE + ':' + n.id, clean(n));
  for (const w of await store.allWords()) stamp(WORD + ':' + w.id, clean(w));
  for (const v of await store.allVoices()) {
    const { blob, ...rest } = v;
    stamp(VOICE + ':' + v.id, rest);
    if (blob) blobs[`voice-${v.id}.${voiceExt(v)}`] = blob.size;
  }

  // what was here last time and is not now: it was deleted, and the other device has to hear of it
  for (const key of Object.keys(last)) {
    if (local[key]) continue;
    if (key[0] === PAGE) {
      const was = last[key] || {};
      const erased = { ...(was.erased || {}) };
      for (const h of Object.keys(was.strokes || {})) if (!(h in erased)) erased[h] = now;
      local[key] = { t: now, d: device, del: 1, v: { strokes: [], erased } };
    } else local[key] = { t: now, d: device, del: 1 };
  }

  return { local, blobs, last };
}

// ------------------------------------------------------------------ writing what came from the other device

const idOf = (key) => key.slice(2);

async function gzip(text) {
  if (!('CompressionStream' in window)) return null;
  try {
    const stream = new Blob([text]).stream().pipeThrough(new CompressionStream('gzip'));
    return await new Response(stream).blob();
  } catch {
    return null;
  }
}

async function ungzip(blob) {
  if (!('DecompressionStream' in window)) return null;
  try {
    const stream = blob.stream().pipeThrough(new DecompressionStream('gzip'));
    return await new Response(stream).text();
  } catch {
    return null;
  }
}

async function readState(token, file) {
  const blob = await drive.get(token, file.id);
  const text = /\.gz$/.test(file.name) ? await ungzip(blob) : await blob.text();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

// ------------------------------------------------------------------ the sync itself

let running = null;
let lastAt = 0;
export const status = { at: 0, busy: false, text: '', error: '' };

/**
 * One sync: what the other device wrote comes here, what changed here goes there. Safe to call often; only one runs
 * at a time. `report(step, done, total)` is for the panel; `app` is refreshed at the end if it changed.
 */
export async function sync({ app = null, report = null } = {}) {
  if (running) return running;
  running = run({ app, report }).finally(() => {
    running = null;
    status.busy = false;
  });
  status.busy = true;
  return running;
}

async function run({ app, report }) {
  const say = (text, done = 0, total = 0) => {
    status.text = text;
    status.error = '';
    tell({ kind: 'progress', text, done, total });
    if (report) report(text, done, total);
  };
  try {
    say('Talking to Google…');
    const token0 = await token();
    const device = await deviceId();
    const name = deviceName();
    const cache = {};
    const idx = await drive.folderIndex(token0, cache);
    const myName = `state.${device}.json`;

    // ---- what the other devices say
    say('Reading your other device…');
    const remotes = {};
    const theirBlobs = {};
    for (const f of idx.files) {
      if (!/^state\..+\.json(\.gz)?$/.test(f.name) || f.name === myName || f.name === myName + '.gz') continue;
      let state = null;
      try {
        state = await readState(token0, f);
      } catch {
        continue;
      }
      if (!state || !state.rec) continue;
      for (const [key, rec] of Object.entries(state.rec)) {
        if (!remotes[key] || (rec.t || 0) > (remotes[key].t || 0)) remotes[key] = rec;
      }
      for (const [n, size] of Object.entries(state.blobs || {})) theirBlobs[n] = size;
    }

    // ---- what this device has
    const now = Date.now();
    const { local, blobs, last } = await snapshot(now, device);
    const { records, apply, conflicts } = mergeAll({ local, remotes, last, device, now });

    // ---- write here what came from there
    let got = 0;
    const touched = new Set();
    const skipped = new Set(); // records we could not write here yet: not ours to publish, or they would look deleted
    const have = new Set(Object.keys(local).filter((k) => !local[k].del));
    const hasBook = new Set(
      Object.keys(local)
        .filter((k) => k[0] === BOOK && !local[k].del)
        .map((k) => k.slice(2)),
    );
    const fileAt = (n) => idx.byName.get(n);
    const fetchBlob = async (n) => {
      const f = fileAt(n);
      if (!f) return null;
      return drive.get(token0, f.id).catch(() => null);
    };

    for (const d of apply.sort((x, y) => (x.kind === BOOK ? 0 : 1) - (y.kind === BOOK ? 0 : 1))) {
      const id = idOf(d.key);
      try {
        if (d.kind === BOOK) {
          if (!d.rec) {
            await store.deleteBook(id);
            hasBook.delete(id);
            touched.add(id);
          } else {
            const v = d.rec.v;
            if (have.has(d.key)) {
              await store.putBook(v);
            } else {
              const pdf = await fetchBlob(`book-${id}.pdf`);
              if (!pdf) {
                // the other device has not sent the book itself yet: next sync, not now
                skipped.add(d.key);
                continue;
              }
              const cover = await fetchBlob(`cover-${id}.jpg`);
              const src = await fetchBlob(`made-${id}.src`);
              const map = await fetchBlob(`made-${id}.json`);
              let made = null;
              if (src) {
                let parsed = null;
                if (map) {
                  try {
                    parsed = JSON.parse(await map.text());
                  } catch {}
                }
                made = { src, srcName: v.fileName || 'text', map: parsed };
              }
              await store.addBook(v, pdf, cover, made);
              hasBook.add(id);
              const own = await fetchBlob(`cover-${id}-own.jpg`);
              if (own) await store.putOwnCover(id, own);
            }
            touched.add(id);
          }
          got++;
        } else if (d.kind === PAGE) {
          const [bookId, page] = id.split('|');
          if (!hasBook.has(bookId)) {
            skipped.add(d.key); // the book itself has not arrived: its ink waits with it
            continue;
          }
          await store.putMarks(bookId, Number(page), d.rec ? d.rec.v.strokes : []);
          touched.add(bookId);
          got++;
        } else if (d.kind === NOTE) {
          if (d.rec) await store.putNote(d.rec.v);
          else await store.deleteNote(id);
          got++;
        } else if (d.kind === WORD) {
          if (d.rec) await store.putWord(d.rec.v);
          else await store.deleteWord(id);
          got++;
        } else if (d.kind === VOICE) {
          if (d.rec) {
            const v = d.rec.v;
            const blob = await fetchBlob(`voice-${id}.${voiceExt(v)}`);
            if (!blob) {
              skipped.add(d.key);
              continue;
            }
            await store.putVoice({ ...v, blob });
          } else await store.deleteVoice(id);
          got++;
        }
      } catch (err) {
        console.warn('sync: could not apply', d.key, err);
      }
    }

    // anything we could not write here is not published as ours either, or the other device would think it deleted
    for (const key of skipped) delete records[key];

    // a note that lost a contest is kept beside the winner, under a name of its own
    for (const c of conflicts) {
      await store.putNote(c.rec.v).catch(() => {});
      records[c.key] = c.rec;
      got++;
    }

    // ---- send what is here and not there
    let sent = 0;
    const pending = Object.entries(blobs).filter(([n]) => !idx.byName.has(n));
    const total = pending.length;
    let i = 0;
    for (const [n, size] of pending) {
      i++;
      say(`Sending ${n.replace(/^[a-z]+-/, '').replace(/\.[a-z0-9]+$/, '')}`, i, total);
      try {
        const blob = await blobFor(n);
        if (!blob) continue;
        await drive.put(token0, { name: n, parentId: idx.id, blob, mime: mimeOf(n) });
        sent++;
      } catch (err) {
        if (err && err.status === 403) throw err;
        console.warn('sync: could not send', n, err);
      }
      await new Promise((r) => setTimeout(r, 0)); // the reader is not kept waiting behind this
    }

    // ---- the record of what this device knows
    const state = makeState({ device, name, now, records, blobs: { ...theirBlobs, ...blobs } });
    const text = JSON.stringify(state);
    const sameAs = await kvGet('published');
    const h = hash(records);
    if (h !== sameAs) {
      say('Writing what changed…');
      const gz = await gzip(text);
      const fileName = gz ? `state.${device}.json.gz` : `state.${device}.json`;
      const old = idx.byName.get(`state.${device}.json.gz`) || idx.byName.get(`state.${device}.json`);
      // the other name is left behind so a reader never sees two states for one device
      const other = fileName.endsWith('.gz') ? idx.byName.get(`state.${device}.json`) : idx.byName.get(`state.${device}.json.gz`);
      if (other) await drive.remove(token0, other.id).catch(() => {});
      await drive.put(token0, {
        name: fileName,
        parentId: idx.id,
        blob: gz || new Blob([text], { type: 'application/json' }),
        mime: gz ? 'application/gzip' : 'application/json',
        id: old && old.name === fileName ? old.id : undefined,
      });
      await kvSet('published', h);
    }

    // ---- the files of books gone from every device take room in her Drive for nothing
    const live = new Set(
      Object.entries(records)
        .filter(([, r]) => !r.del)
        .map(([k]) => k.slice(2)),
    );
    for (const f of idx.files) {
      const m = f.name.match(/^(book|cover|made)-(.+?)(-own)?\.[a-z0-9]+$/i);
      const v = f.name.match(/^voice-(.+)\.[a-z0-9]+$/i);
      const owner = m ? m[2] : v ? v[1] : null;
      if (owner && !live.has(owner)) await drive.remove(token0, f.id).catch(() => {});
    }

    // ---- what we agreed on, for the next time
    const nextLast = {};
    for (const [key, rec] of Object.entries(records)) {
      nextLast[key] = {
        t: rec.t,
        d: rec.d,
        h: rec.del ? 'del' : hash(rec.v),
        ...(key[0] === PAGE && rec.v ? { strokes: strokeKeys(rec.v.strokes || []), erased: rec.v.erased || {} } : {}),
      };
    }
    await kvSet('last', nextLast);
    await kvSet('at', now);
    lastAt = now;
    status.at = now;
    setPref('last', String(now));

    if (app && touched.size) await refresh(app, touched);
    say(`Synced · ${sent} sent, ${got} here`);
    tell({ kind: 'done', sent, got });
    return { sent, got, books: touched.size, conflicts: conflicts.length, at: now };
  } catch (err) {
    status.error = err && err.code === 'popup' ? 'popup' : err && err.message ? err.message : 'failed';
    tell({ kind: 'error', error: status.error });
    throw err;
  }
}

const MIME = {
  pdf: 'application/pdf',
  jpg: 'image/jpeg',
  png: 'image/png',
  src: 'text/plain',
  json: 'application/json',
  m4a: 'audio/mp4',
  wav: 'audio/wav',
  ogg: 'audio/ogg',
  webm: 'audio/webm',
};
const mimeOf = (n) => MIME[n.split('.').pop().toLowerCase()] || 'application/octet-stream';

/** The bytes behind a file name in the folder's naming, read from this device. */
async function blobFor(n) {
  const m = n.match(/^(book|cover|made|voice)-(.+?)(-own)?\.([a-z0-9]+)$/i);
  if (!m) return null;
  const [, what, id, own, ext] = m;
  if (what === 'book') return store.getFile(id);
  if (what === 'cover') return own ? store.getOwnCover(id) : store.getCover(id);
  if (what === 'made') {
    const kept = await store.getMade(id);
    if (!kept) return null;
    if (ext === 'src') return kept.src || null;
    return kept.map ? new Blob([JSON.stringify(kept.map)], { type: 'application/json' }) : null;
  }
  if (what === 'voice') {
    const v = await store.getVoice(id);
    return v && v.blob ? v.blob : null;
  }
  return null;
}

/** After a sync that brought books or marks: the shelf shows them, an open book shows its new ink. */
async function refresh(app, touched) {
  try {
    if (app.reader && app.reader.isOpen) {
      const all = await store.listBooks();
      app.metas = all.map((m) => app.metas.find((x) => x.id === m.id) || m);
      app.libraryDirty = true;
      if (touched.has(app.reader.meta.id)) await app.reader.reloadMarks();
      app.reader.syncFlags && app.reader.syncFlags();
      app.invalidate && app.invalidate();
    } else if (app.loadLibrary) {
      await app.loadLibrary(null);
    }
  } catch (err) {
    console.warn('sync: could not refresh the shelf', err);
  }
}

// ------------------------------------------------------------------ when it happens by itself

let timer = null;

/** Sync now and then while the app is open, and whenever it comes back to the front. Quiet when it is not set up. */
export function auto(app) {
  if (!clientId() || !signedIn()) return;
  const once = () => {
    if (status.busy || document.hidden) return;
    sync({ app }).catch(() => {});
  };
  setTimeout(once, 4000);
  timer = setInterval(once, 5 * 60 * 1000);
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) return;
    if (Date.now() - lastAt < 60 * 1000) return;
    once();
  });
  window.addEventListener('online', once);
  return () => clearInterval(timer);
}

export const lastSyncAt = async () => (await kvGet('at')) || 0;

/** Forget what we agreed on (a fresh start after signing in to a different account). Her books are untouched. */
export async function forget() {
  await kvSet('last', {});
  await kvSet('published', '');
  await kvSet('at', 0);
  status.at = 0;
}
