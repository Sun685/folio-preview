// The only part that talks to Google: a folder of the app's own in her Drive, and files in it.
//
// The scope is drive.file, so this can see and touch only what Folio itself put there: nothing else in her Drive is
// reachable from here, by accident or otherwise. Nothing passes through any server of ours - the browser speaks to
// Google directly, and the books stay in her account.

const API = 'https://www.googleapis.com/drive/v3';
const UPLOAD = 'https://www.googleapis.com/upload/drive/v3';
const FOLDER = 'application/vnd.google-apps.folder';

/** Where to send requests: Google, unless a test has pointed it somewhere else (see the tests beside the app). */
export function bases() {
  const custom = globalThis.__folioDrive;
  return custom && custom.api ? { api: custom.api, upload: custom.upload || custom.api } : { api: API, upload: UPLOAD };
}

export class DriveError extends Error {
  constructor(message, { status = 0, body = '' } = {}) {
    super(message);
    this.name = 'DriveError';
    this.status = status;
    this.body = body;
  }
}

async function call(token, url, options = {}) {
  let res;
  try {
    res = await fetch(url, {
      ...options,
      headers: { Authorization: 'Bearer ' + token, ...(options.headers || {}) },
    });
  } catch (err) {
    throw new DriveError('Google could not be reached. Check the connection.', { status: 0 });
  }
  if (!res.ok) {
    let body = '';
    try {
      body = await res.text();
    } catch {}
    if (res.status === 401) throw new DriveError('Google needs you to sign in again.', { status: 401, body });
    if (res.status === 403 && /quota|storageQuota/i.test(body))
      throw new DriveError('There is no room left in your Google Drive.', { status: 403, body });
    throw new DriveError(`Google said no (${res.status}).`, { status: res.status, body });
  }
  return res;
}

const q = (s) => encodeURIComponent(s).replace(/%20/g, '+');

/** The folder Folio keeps its files in, made the first time it is needed. */
export async function folder(token, cache = {}) {
  if (cache.id) return cache.id;
  const { api } = bases();
  const res = await call(
    token,
    `${api}/files?q=${q(`name = 'Folio' and mimeType = '${FOLDER}' and trashed = false and 'root' in parents`)}&fields=files(id,name)&spaces=drive`,
  );
  const found = await res.json();
  if (found.files && found.files.length) return (cache.id = found.files[0].id);
  const made = await call(token, `${api}/files?fields=id`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json; charset=UTF-8' },
    body: JSON.stringify({ name: 'Folio', mimeType: FOLDER, parents: ['root'] }),
  });
  const { id } = await made.json();
  cache.id = id;
  return id;
}

/** Everything in that folder: [{ id, name, size, modifiedTime }]. */
export async function list(token, folderId) {
  const { api } = bases();
  const out = [];
  let pageToken = '';
  for (let n = 0; n < 20; n++) {
    const url =
      `${api}/files?q=${q(`'${folderId}' in parents and trashed = false`)}` +
      `&fields=nextPageToken,files(id,name,size,modifiedTime,mimeType)&pageSize=1000&spaces=drive` +
      (pageToken ? `&pageToken=${q(pageToken)}` : '');
    const res = await call(token, url);
    const page = await res.json();
    for (const f of page.files || []) out.push(f);
    if (!page.nextPageToken) break;
    pageToken = page.nextPageToken;
  }
  return out;
}

async function multipart(token, meta, blob, { id } = {}) {
  const { upload } = bases();
  const boundary = 'folio-' + Math.random().toString(36).slice(2) + Date.now().toString(36);
  const body = new Blob([
    `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(meta)}\r\n`,
    `--${boundary}\r\nContent-Type: ${blob.type || 'application/octet-stream'}\r\n\r\n`,
    blob,
    `\r\n--${boundary}--`,
  ]);
  const url = id
    ? `${upload}/files/${encodeURIComponent(id)}?uploadType=multipart&fields=id,name,size`
    : `${upload}/files?uploadType=multipart&fields=id,name,size`;
  const res = await call(token, url, {
    method: id ? 'PATCH' : 'POST',
    headers: { 'Content-Type': `multipart/related; boundary=${boundary}` },
    body,
  });
  return res.json();
}

async function resumable(token, meta, blob, { id } = {}) {
  const { upload } = bases();
  const url = id
    ? `${upload}/files/${encodeURIComponent(id)}?uploadType=resumable&fields=id,name,size`
    : `${upload}/files?uploadType=resumable&fields=id,name,size`;
  const start = await call(token, url, {
    method: id ? 'PATCH' : 'POST',
    headers: {
      'Content-Type': 'application/json; charset=UTF-8',
      'X-Upload-Content-Type': blob.type || 'application/octet-stream',
      'X-Upload-Content-Length': String(blob.size),
    },
    body: JSON.stringify(meta),
  });
  const session = start.headers.get('Location') || start.headers.get('location');
  if (!session) throw new DriveError('Google did not open an upload for that file.');
  const put = await fetch(session, {
    method: 'PUT',
    headers: { 'Content-Type': blob.type || 'application/octet-stream' },
    body: blob,
  });
  if (!put.ok) throw new DriveError(`The upload stopped (${put.status}).`, { status: put.status });
  return put.json();
}

/**
 * One file into the folder, or over the one already there. Small files go in one piece; a book, which can be tens
 * of megabytes, goes up as a resumable upload so a dropped connection does not start it again.
 */
export async function put(token, { name, parentId, blob, mime, id, appData = false }) {
  const meta = { name, ...(id ? {} : { parents: [parentId] }), ...(mime ? { mimeType: mime } : {}) };
  const typed = blob.type ? blob : new Blob([blob], { type: mime || 'application/octet-stream' });
  return blob.size > 4 * 1024 * 1024 ? resumable(token, meta, typed, { id }) : multipart(token, meta, typed, { id });
}

export async function get(token, fileId) {
  const { api } = bases();
  const res = await call(token, `${api}/files/${encodeURIComponent(fileId)}?alt=media`);
  return res.blob();
}

export async function remove(token, fileId) {
  const { api } = bases();
  await call(token, `${api}/files/${encodeURIComponent(fileId)}`, { method: 'DELETE' });
}

/** The app's folder as it stands: by name, for finding what is already there. */
export async function folderIndex(token, cache = {}) {
  const id = await folder(token, cache);
  const files = await list(token, id);
  return { id, byName: new Map(files.map((f) => [f.name, f])), files };
}
