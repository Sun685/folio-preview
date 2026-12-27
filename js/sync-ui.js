// The part of Settings that sets sync up and says how it is going. Small on purpose: once it is on she should never
// have to come back here.

import * as sync from './sync.js';

const ICON = {
  cloud:
    '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M7 18h10a4 4 0 0 0 .6-8 6 6 0 0 0-11.4 1.6A3.6 3.6 0 0 0 7 18z"/></svg>',
};

const when = (ts) => {
  if (!ts) return 'never';
  const s = Math.round((Date.now() - ts) / 1000);
  if (s < 45) return 'just now';
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  const d = new Date(ts);
  return `${d.getDate()}/${d.getMonth() + 1}`;
};

/**
 * Put the sync section into the settings panel. `host` is an empty element in the panel; everything else is made here,
 * so a sync that is not set up shows one line and one button.
 */
export function mountSync(app, host) {
  if (!host) return;
  let last = 0;
  let error = '';
  let busy = false;
  let progress = '';

  const signedIn = () => sync.signedIn();
  const configured = () => !!sync.clientId();

  const draw = () => {
    if (!configured()) {
      host.innerHTML = `
        <p class="quiet">Your books, notes and ink follow you between your phone and your laptop, through your own Google Drive. Drive is the road only: the files stay in your account, and nothing goes anywhere else.</p>
        <div class="card"><input type="text" id="sy-client" placeholder="Google client ID" aria-label="Google client ID" autocomplete="off" spellcheck="false" autocapitalize="off"></div>
        <div class="line" style="margin-top:6px"><span class="quiet">Paste the client ID of Folio's Google account.</span>
          <button type="button" class="btn" id="sy-save">Save</button></div>`;
      host.querySelector('#sy-save').addEventListener('click', () => {
        const v = host.querySelector('#sy-client').value.trim();
        if (!/\.apps\.googleusercontent\.com$/.test(v)) return app.ui.toast('That does not look like a client ID', 3600);
        sync.setClientId(v);
        draw();
      });
      return;
    }

    if (!signedIn()) {
      host.innerHTML = `
        <p class="quiet">Your books, notes and ink follow you between your phone and your laptop, through your own Google Drive. Drive is the road only: the files stay in your account, and nothing goes anywhere else.</p>
        <div class="line"><span>Sign in once on this device to start.</span>
          <button type="button" class="btn" id="sy-in">Sign in with Google</button></div>
        <p class="quiet" id="sy-say">${error ? say(error, 'in') : 'Google will ask which account, then ask you to allow Folio to see the files it makes. It cannot see anything else in your Drive.'}</p>`;
      host.querySelector('#sy-in').addEventListener('click', async () => {
        error = '';
        const btn = host.querySelector('#sy-in');
        btn.disabled = true;
        btn.textContent = 'Waiting for Google…';
        try {
          await sync.token({ loud: true });
          last = await sync.lastSyncAt();
          draw();
          run(true);
        } catch (err) {
          error = err && err.code === 'popup' ? 'popup' : err && err.code === 'no-client' ? 'no-client' : 'refused';
          draw();
        }
      });
      return;
    }

    host.innerHTML = `
      <p class="quiet">${busy ? progress || 'Syncing…' : `Last synced ${when(last)}.`}</p>
      <div class="line"><span>${busy ? 'Working…' : error ? say(error) : 'Everything is in step.'}</span>
        <span style="display:flex;gap:6px"><button type="button" class="btn" id="sy-now"${busy ? ' disabled' : ''}>Sync now</button>
        <button type="button" class="btn ghost" id="sy-out">Sign out</button></span></div>
      <p class="quiet">Syncing happens by itself while Folio is open and there is a connection. The books themselves go through Drive once each; after that only what changed.</p>`;
    host.querySelector('#sy-now').addEventListener('click', () => run(true));
    host.querySelector('#sy-out').addEventListener('click', async () => {
      await sync.signOut();
      draw();
      app.ui.toast('Signed out of Google on this device', 3000);
    });
  };

  const say = (code, where = 'now') => {
    // Safari opens the first window of a session only on the second tap, so the way out is the same button again
    if (code === 'popup') return where === 'in' ? 'Google’s window did not open. Tap Sign in with Google again.' : 'Google’s window did not open. Tap Sync now again.';
    if (code === 'refused') return 'Google did not allow it. Try signing in again.';
    if (code === 'no-client') return 'Sync is not set up yet.';
    return code || '';
  };

  const run = async (loud) => {
    busy = true;
    error = '';
    draw();
    try {
      const res = await sync.sync({
        app,
        report: (text) => {
          progress = text;
          const p = host.querySelector('.quiet');
          if (p && busy) p.textContent = text;
        },
      });
      last = res.at;
      if (loud) app.ui.toast(`${res.got || res.sent ? 'Synced' : 'Already up to date'}${res.got ? `, ${res.got} here` : ''}${res.sent ? `, ${res.sent} sent` : ''}`, 3000);
    } catch (err) {
      error = err && err.code === 'popup' ? 'popup' : err && err.message ? err.message : 'failed';
      if (loud) app.ui.toast(say(error), 5200);
    } finally {
      busy = false;
      progress = '';
      draw();
    }
  };

  sync.lastSyncAt().then((ts) => {
    last = ts;
    draw();
  });
  draw();

  return () => {};
}
