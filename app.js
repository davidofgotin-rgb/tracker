// Offline layer for the tracker page.
// Every change is written to the phone first (IndexedDB) and put in a queue. When there is internet the queue goes to
// the sync script, which merges it into the private Google Sheet and answers with the current data.
(() => {
'use strict';
const COLS = ['habits', 'days', 'tasks', 'goals', 'entries'];
const clone = x => x === undefined ? undefined : JSON.parse(JSON.stringify(x));
const plain = x => x && typeof x == 'object' && !Array.isArray(x);
const BAD = /^(__proto__|constructor|prototype)$/;
// objects merge, everything else (lists included) replaces the field
const merge = (a, b) => { for (const k of Object.keys(b)) { if (BAD.test(k)) continue; if (plain(b[k])) a[k] = merge(plain(a[k]) ? a[k] : {}, b[k]); else a[k] = clone(b[k]); } return a; };
const fail = (code, message) => Object.assign(new Error(message || code), { code });

// ---- storage on the phone
const STORES = ['docs', 'queue', 'kv', 'photos'];
let conn = null;
const openDb = () => conn ||= new Promise((ok, no) => {
  const r = indexedDB.open('life-tracker', 2);
  r.onupgradeneeded = () => { for (const n of STORES) if (!r.result.objectStoreNames.contains(n)) r.result.createObjectStore(n); };
  r.onsuccess = () => { r.result.onclose = r.result.onversionchange = () => { try { r.result.close(); } catch {} conn = null; }; ok(r.result); };
  r.onerror = () => { conn = null; no(r.error); };
});
// iOS can drop the database connection while the app sleeps, so one retry on a fresh connection
async function tx(mode, fn, again) {
  try {
    const d = await openDb();
    return await new Promise((ok, no) => {
      const t = d.transaction(STORES, mode); let out;
      t.oncomplete = () => ok(typeof out == 'function' ? out() : out);
      t.onerror = t.onabort = () => no(t.error || new Error('storage'));
      out = fn(n => t.objectStore(n));
    });
  } catch (e) { conn = null; if (again || e?.name == 'QuotaExceededError') throw e; return tx(mode, fn, 1); }
}

// ---- state
const docs = new Map(); let queue = [], kv = {}, seq = 0, listeners = [], watchers = [];
let lock = Promise.resolve();
const turn = fn => { const p = lock.then(fn); lock = p.catch(() => {}); return p; };
const colOf = p => p.slice(0, p.indexOf('/'));
const snapDoc = p => ({ id: p.slice(p.indexOf('/') + 1), exists: docs.has(p), data: () => clone(docs.get(p)), metadata: { fromCache: false, hasPendingWrites: queue.some(o => o.p == p) } });
const emit = cols => { for (const l of listeners) if (cols.has(l.c)) { const d = [...docs.keys()].filter(p => colOf(p) == l.c).sort().map(snapDoc); try { l.f({ docs: d, size: d.length, empty: !d.length, metadata: { fromCache: false, hasPendingWrites: false } }); } catch (e) { reportError(e); } } };
const applyOp = (m, o) => {
  if (o.t == 'delete') m.delete(o.p);
  else if (o.t == 'set') m.set(o.p, clone(o.d));
  else if (o.t == 'new') m.set(o.p, merge(clone(m.get(o.p)) || {}, o.d));
  else if (m.has(o.p)) m.set(o.p, merge(clone(m.get(o.p)), o.d));
};

const loaded = (async () => {
  await tx('readonly', s => {
    s('docs').openCursor().onsuccess = e => { const c = e.target.result; if (c) { docs.set(c.key, c.value); c.continue(); } };
    s('queue').openCursor().onsuccess = e => { const c = e.target.result; if (c) { queue.push(c.value); c.continue(); } };
    s('kv').openCursor().onsuccess = e => { const c = e.target.result; if (c) { kv[c.key] = c.value; c.continue(); } };
  });
  queue.sort((a, b) => a.n - b.n); seq = queue.length ? queue.at(-1).n : 0;
  try { navigator.storage?.persist?.(); } catch {}
})();

const write = (p, t, d) => turn(async () => {
  await loaded;
  if (t == 'update' && !docs.has(p)) throw fail('invalid_argument', 'missing document');
  if (t == 'set' && !docs.has(p)) t = 'new';
  if (t == 'delete' && !docs.has(p)) return;
  const o = { n: ++seq, p, t, d: clone(d) }, one = new Map(docs.has(p) ? [[p, docs.get(p)]] : []);
  applyOp(one, o);
  try { await tx('readwrite', s => { if (one.has(p)) s('docs').put(one.get(p), p); else s('docs').delete(p); s('queue').put(o, o.n); }); }
  catch (e) { throw fail(e?.name == 'QuotaExceededError' ? 'quota_exceeded' : 'unavailable', String(e?.message || e)); }
  if (one.has(p)) docs.set(p, one.get(p)); else docs.delete(p);
  queue.push(o); emit(new Set([colOf(p)])); status(); soon(1200);
});

const db = {
  doc: p => ({ id: p.split('/').pop(), path: p,
    get: async () => { await loaded; await lock; return snapDoc(p); },
    set: d => write(p, 'set', d), update: d => write(p, 'update', d), delete: () => write(p, 'delete') }),
  collection: c => ({ path: c, doc: id => db.doc(c + '/' + id),
    onSnapshot(f) { const l = { c, f }; ready.then(() => { listeners.push(l); emitOne(l); }); return () => { listeners = listeners.filter(x => x != l); }; } })
};
const emitOne = l => { const all = listeners; listeners = [l]; try { emit(new Set([l.c])); } finally { listeners = all; } };

// ---- calendar and budget, kept from the last sync
const tell = (w, first) => {
  const got = kv.live?.[w.k];
  if (got) w.f({ type: 'data', result: { payload: got.v, cache: { storedAt: got.at } } });
  else if (!first) w.f({ type: 'error', error: { code: 'unavailable' } });
};
const mcp = { watchTool(server, tool, args, f) {
  const w = tool == 'list_events' ? { k: 'cal', f } : { k: 'r:' + args.range, f, range: args.range };
  watchers.push(w); ready.then(() => { tell(w, true); if (!kv.live?.[w.k]) soon(50); });
  return () => { watchers = watchers.filter(x => x != w); };
} };

// ---- photos: kept on the phone, and copied to a private sheet of their own once the script can store them
const keepKv = o => { Object.assign(kv, o); return tx('readwrite', s => { for (const k in o) s('kv').put(o[k], k); }); };
const local = id => tx('readonly', s => { const q = s('photos').get(id); return () => q.result || null; });
const asking = new Map();
const photos = {
  state: () => ({ on: !!kv.phOn, waiting: (kv.phq || []).length }),
  put: d => turn(async () => {
    await loaded; if (!/^data:image\/jpeg;base64,[A-Za-z0-9+/=]+$/.test(d)) throw fail('invalid_argument');
    const t = new Date(), p = n => String(n).padStart(2, '0'), id = `p${t.getFullYear()}${p(t.getMonth() + 1)}${p(t.getDate())}${Math.random().toString(36).slice(2, 10).padEnd(8, '0')}`, phq = [...(kv.phq || []), id];
    await tx('readwrite', s => { s('photos').put(d, id); s('kv').put(phq, 'phq'); }); kv.phq = phq; soon(1500); return id;
  }),
  get: async id => {
    await loaded; const d = await local(id); if (d || !kv.phOn || !kv.conf) return d;
    if (!asking.has(id)) asking.set(id, ask(kv.conf, { ph: { t: 'get', id } }).then(async r => { if (!r.d) return null; await tx('readwrite', s => { s('photos').put(r.d, id); }); return r.d; }).finally(() => asking.delete(id)));
    return asking.get(id);
  },
  // a removed photo is really deleted a day later, so Undo always works
  drop: id => turn(async () => { await loaded; await keepKv({ pht: { ...(kv.pht || {}), [id]: Date.now() } }); }),
  keep: id => turn(async () => { await loaded; const t = { ...(kv.pht || {}) }; delete t[id]; await keepKv({ pht: t }); })
};
let phBusy = false;
async function photoSync() {
  if (phBusy || !kv.conf) return; phBusy = true;
  try {
    for (const [id, at] of Object.entries(kv.pht || {})) if (Date.now() - at > 864e5) {
      const up = !(kv.phq || []).includes(id); if (up) { if (!kv.phOn) continue; if ((await ask(kv.conf, { ph: { t: 'del', id } })).del !== id) continue; }
      await turn(async () => { if (!kv.pht?.[id]) return; const pht = { ...kv.pht }, phq = (kv.phq || []).filter(x => x != id); delete pht[id]; await tx('readwrite', s => { s('photos').delete(id); s('kv').put(pht, 'pht'); s('kv').put(phq, 'phq'); }); Object.assign(kv, { pht, phq }); });
    }
    if (kv.phOn) for (const id of [...(kv.phq || [])]) {
      if (kv.pht?.[id]) continue;
      const d = await local(id); if (d && (await ask(kv.conf, { ph: { t: 'put', id, d } })).put !== id) break;
      await turn(() => keepKv({ phq: (kv.phq || []).filter(x => x != id) }));
    }
  } catch {} finally { phBusy = false; }
}
window.claude = { photos, setupCode: () => kv.conf ? kv.conf.url + '#' + kv.conf.key : '', use: async n => { if (n == 'db') { await ready; return db; } return n == 'mcp' ? mcp : null; } };

// ---- sync
let timer, busy = false, more = false, lastErr = '', fresh = 0, tries = 0;
const soon = ms => { clearTimeout(timer); timer = setTimeout(sync, ms); };
const isLink = u => /^https:\/\/script\.google\.com\/macros\/s\/[\w-]{20,}\/exec$/.test(u);
const parseCode = s => { const m = String(s).trim().replace(/\s+/g, '').match(/^(https:\/\/script\.google\.com\/macros\/s\/[\w-]{20,}\/exec)#([\w-]{20,})$/); return m ? { url: m[1], key: m[2] } : null; };
async function ask(conf, body) {
  const c = new AbortController(), t = setTimeout(() => c.abort(), 45000);
  try {
    const r = await fetch(conf.url, { method: 'POST', body: JSON.stringify({ ...body, k: conf.key }), headers: { 'Content-Type': 'text/plain;charset=utf-8' }, redirect: 'follow', credentials: 'omit', signal: c.signal });
    const x = await r.text(); let j; try { j = JSON.parse(x); } catch { throw fail('answer'); }
    if (!j.ok) throw fail(j.e || 'answer'); return j;
  } finally { clearTimeout(t); }
}
async function sync(conf0) {
  await loaded; clearTimeout(timer);
  const conf = conf0?.url ? conf0 : kv.conf; if (!conf) return;
  if (busy) { more = true; return; }
  busy = true; more = false; status();
  try {
    await lock;
    const sent = queue.slice(0, 200), stale = Date.now() - fresh > 3e5;
    const body = { ops: sent.map(({ p, t, d }) => ({ p, t, d })), h: conf0 ? '' : kv.hash || '' };
    if (stale || conf0 || sent.some(o => o.d?.kind == 'event') || watchers.some(x => !kv.live?.[x.k])) {
      const at = n => { const d = new Date(); d.setHours(0, 0, 0, 0); d.setDate(d.getDate() + n); return d.toISOString(); };
      body.cal = { from: at(-70), to: at(150) };
      body.ranges = [...new Set(watchers.filter(x => x.range).map(x => x.range))];
    }
    const r = await ask(conf, body);
    await turn(async () => {
      // changes to a row the script cannot read wait here until the row is fixed
      const kept = new Set((r.keep || []).map(i => sent[i])), left = queue.filter((o, i) => i >= sent.length || kept.has(o)), changed = new Set(), live = { ...kv.live }; let next = null;
      if (r.docs) {
        if (!r.docs.length && docs.size > 5) throw fail('empty');
        next = new Map(r.docs.filter(([p, d]) => COLS.includes(colOf(p)) && plain(d)));
        // a row the script could not read keeps the copy on the phone instead of vanishing
        for (const p of r.bad || []) if (docs.has(p)) next.set(p, docs.get(p));
        for (const o of left) applyOp(next, o);
      }
      const now = Date.now(), up = [];
      if (r.cal) { live.cal = { v: { events: r.cal }, at: now }; up.push('cal'); }
      for (const k of Object.keys(r.ranges || {})) { live['r:' + k] = { v: { values: r.ranges[k] }, at: now }; up.push('r:' + k); }
      const put = [], del = [];
      if (next) {
        for (const [p, d] of next) if (JSON.stringify(docs.get(p)) !== JSON.stringify(d)) { put.push([p, d]); changed.add(colOf(p)); }
        for (const p of docs.keys()) if (!next.has(p)) { del.push(p); changed.add(colOf(p)); }
      }
      const kvNew = { live, synced: now, phOn: !!r.ph, hash: r.h, bad: r.bad || [], ...(conf0 ? { conf: conf0 } : {}) };
      await tx('readwrite', s => {
        for (const [p, d] of put) s('docs').put(d, p); for (const p of del) s('docs').delete(p);
        for (const o of sent) if (!kept.has(o)) s('queue').delete(o.n); for (const k in kvNew) s('kv').put(kvNew[k], k);
      });
      for (const [p, d] of put) docs.set(p, d); for (const p of del) docs.delete(p);
      queue = left; if (left.length > kept.size) more = true; Object.assign(kv, kvNew); if (body.cal) fresh = now;
      if (changed.size) emit(changed);
      for (const x of watchers) if (up.includes(x.k)) tell(x);
    });
    lastErr = ''; tries = 0; photoSync(); for (const x of watchers) if (!kv.live?.[x.k]) tell(x);
  } catch (e) {
    if (conf0) throw e;
    lastErr = e?.code || (navigator.onLine === false ? 'offline' : 'net'); tries++;
    for (const x of watchers) if (!kv.live?.[x.k]) tell(x);
  } finally {
    busy = false; status();
    if (more && !lastErr) soon(300); else if (!document.hidden) soon(lastErr ? Math.min(3e5, 5000 * 2 ** Math.min(tries, 6)) : 6e4);
  }
}

// ---- first start: connect once with the setup code
let open; const ready = new Promise(r => open = r);
const el = (t, a = {}, ...c) => { const e = document.createElement(t); for (const k in a) k == 'on' ? e.addEventListener(a.on[0], a.on[1]) : e.setAttribute(k, a[k]); e.append(...c); return e; };
const WHY = { key: 'That code was not accepted. Copy it again from the Setup tab.', net: 'No answer. Check your internet and try again.', offline: 'You are offline. This first step needs internet.', empty: 'The sheet has no data in it yet.', answer: 'Google did not give the right answer. Check that the script is deployed with access set to Anyone.', busy: 'The sheet is busy. Try again in a minute.', setup: 'The sheet is not set up yet. Run setup in the script first.' };
function connect(again) {
  const inp = el('textarea', { id: 'ol-code', rows: '3', autocomplete: 'off', autocapitalize: 'off', spellcheck: 'false', 'aria-label': 'Setup code', placeholder: 'Paste your setup code' });
  const msg = el('p', { role: 'status', class: 'mut' }), btn = el('button', { class: 'btn', type: 'submit' }, 'Connect');
  const f = el('form', { id: 'ol-form', novalidate: '' }, el('img', { src: 'vinyl-192.png', alt: '', width: '96', height: '96' }), el('h1', {}, again ? 'Connect again' : 'Your tracker'),
    el('p', { class: 'mut' }, 'Paste the setup code from the Setup tab of your sheet. You only do this once.'), inp, btn, msg);
  if (again) f.append(el('button', { type: 'button', class: 'lnk', on: ['click', () => box.remove()] }, 'Cancel'));
  const box = el('div', { id: 'ol-setup' }, f);
  f.addEventListener('submit', async e => {
    e.preventDefault(); e.stopPropagation(); const conf = parseCode(inp.value);
    if (!conf) { msg.textContent = 'That does not look like the setup code. It starts with https://script.google.com and has a # in it.'; return; }
    btn.disabled = true; msg.textContent = 'Getting your data. This can take half a minute.';
    try { while (busy) await new Promise(r => setTimeout(r, 200)); await sync(conf); if (!docs.size) throw fail('empty'); if (!again) try { localStorage.setItem('ico', 'vinyl'); } catch {} box.remove(); start(); }
    catch (x) { msg.textContent = WHY[x?.code] || (navigator.onLine === false ? WHY.offline : WHY.net); btn.disabled = false; }
  });
  document.body.append(box);
}
let started = false;
function start() {
  if (started) { status(); return; } started = true;
  try { localStorage.setItem('sheet', '1'); if (localStorage.getItem('cal') == '0') localStorage.removeItem('cal'); } catch {}
  open(); status(); soon(1500); // after the opening, so it stays smooth
}

// ---- one quiet line at the bottom that says where the data is
function status() {
  const b = document.getElementById('ol'); if (!b || !kv.conf) return; b.hidden = false;
  const n = queue.length, t = kv.synced ? new Date(kv.synced) : null, off = navigator.onLine === false || lastErr == 'offline' || lastErr == 'net';
  const hm = t && (t.toDateString() == new Date().toDateString() ? '' : t.toLocaleDateString('en-GB', { day: 'numeric', month: 'short' }) + ', ') + t.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
  const wait = n ? `${n} ${n == 1 ? 'change' : 'changes'} saved on your phone` : '';
  document.getElementById('ol-t').textContent = busy ? 'Syncing' : lastErr == 'key' || lastErr == 'setup' ? 'Sync needs a new setup code' : off ? (wait ? `Offline. ${wait}` : 'Offline. Everything still works') : lastErr ? (wait || 'Everything is saved on your phone') + '. Sync will try again' : wait ? wait + ', syncing soon' : kv.bad?.length ? `Synced ${hm}. ${kv.bad.length} ${kv.bad.length == 1 ? 'row' : 'rows'} in the sheet need fixing` : `Synced ${hm}`;
  const k = document.getElementById('ol-b'); k.textContent = lastErr == 'key' || lastErr == 'setup' ? 'Fix' : 'Sync now'; k.hidden = busy;
}

// ---- updates: a new version installs quietly and starts when nothing is being typed
let newer = false, shownAt = Date.now();
const idle = () => !document.querySelector('dialog[open],#ol-setup') && !/^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement?.tagName || '') && ![...document.querySelectorAll('.draft input,.draft textarea')].some(i => i.value && i.type != 'range' && i.defaultValue != i.value);
const swap = async () => { if (!newer || !idle() || !(document.hidden || Date.now() - shownAt < 4000)) return; await lock; if (!busy) location.reload(); };
if ('serviceWorker' in navigator && location.protocol == 'https:' || location.hostname == 'localhost') {
  const had = !!navigator.serviceWorker.controller;
  navigator.serviceWorker.register('sw.js', { updateViaCache: 'none' }).catch(() => {});
  navigator.serviceWorker.addEventListener('controllerchange', () => { if (had) { newer = true; swap(); } });
}
addEventListener('online', () => { lastErr = ''; tries = 0; soon(300); status(); }); addEventListener('offline', () => { lastErr = 'offline'; status(); });
document.addEventListener('visibilitychange', () => {
  if (document.hidden) { if (queue.length) sync(); swap(); return; }
  shownAt = Date.now(); tries = 0; soon(200); swap(); navigator.serviceWorker?.getRegistration?.().then(r => r?.update()).catch(() => {});
});

document.addEventListener('DOMContentLoaded', async () => {
  document.getElementById('ol-b')?.addEventListener('click', () => { if (/^(key|setup)$/.test(lastErr)) connect(true); else { fresh = 0; lastErr = ''; tries = 0; sync(); } });
  try { await loaded; } catch { document.body.append(el('div', { id: 'ol-setup' }, el('p', {}, 'This phone did not let the tracker save data. Close the app, open it again, and turn off Private Browsing if it is on.'))); return; }
  kv.conf ? start() : connect();
});
})();
