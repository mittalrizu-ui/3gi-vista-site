// 3Gi Vista – data service on the VPS: BOQ, measurement book, RA bills and site photos
// Runs next to nginx on the VPS. Logins stay with the main API: every request's
// bearer token is checked against ME_URL (/api/me) and cached for a few minutes.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { Readable } from 'node:stream';

const PORT = Number(process.env.PORT || 8090);
const DIR = process.env.DATA_DIR || '/data';
const ME_URL = process.env.ME_URL || 'https://3gi-vista-cstari.netlify.app/api/me';
const FILE = path.join(DIR, 'billing.json');
const LOG = path.join(DIR, 'history.jsonl');
fs.mkdirSync(DIR, { recursive: true });
fs.mkdirSync(path.join(DIR, 'backup'), { recursive: true });
const PH = path.join(DIR, 'photos');
const CR = path.join(DIR, 'corr');
fs.mkdirSync(CR, { recursive: true });
fs.mkdirSync(PH, { recursive: true });

const EMPTY = () => ({ boq: { items: [], settings: {}, updatedAt: null, by: '' }, mb: {}, bills: {}, photos: {}, corr: {}, visits: {} });
let DB = EMPTY();
try { DB = { ...EMPTY(), ...JSON.parse(fs.readFileSync(FILE, 'utf8')) }; } catch { /* first run */ }

function save(who, what) {
  const tmp = FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(DB));
  fs.renameSync(tmp, FILE);
  const day = new Date().toISOString().slice(0, 10);
  const bk = path.join(DIR, 'backup', `billing-${day}.json`);
  if (!fs.existsSync(bk)) fs.copyFileSync(FILE, bk);
  fs.appendFileSync(LOG, JSON.stringify({ at: new Date().toISOString(), who, what }) + '\n');
}

// ---------- auth
const cache = new Map();
async function who(req) {
  const h = req.headers['authorization'] || '';
  if (!/^Bearer\s+\S{10,}/.test(h)) return null;
  const c = cache.get(h);
  if (c && c.exp > Date.now()) return c.user;
  try {
    const r = await fetch(ME_URL, { headers: { authorization: h } });
    if (!r.ok) { cache.delete(h); return null; }
    const o = await r.json();
    const user = o && o.user;
    if (!user || !user.role) return null;
    cache.set(h, { user, exp: Date.now() + 5 * 60e3 });
    if (cache.size > 500) cache.delete(cache.keys().next().value);
    return user;
  } catch { return null; }
}

// ---------- validation helpers
const str = (v, n = 200) => String(v ?? '').replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, n);
const num = (v, lo = -1e12, hi = 1e12) => { const n = Number(v); return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : 0; };
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const ID = /^[A-Za-z0-9._-]{1,40}$/;
const dt = (v) => (DATE.test(String(v || '')) ? String(v) : '');

function cleanBoq(b) {
  const items = (Array.isArray(b?.items) ? b.items : []).slice(0, 2000).map((it, i) => ({
    no: str(it.no, 20) || String(i + 1),
    desc: str(it.desc, 1200),
    unit: str(it.unit, 20),
    qty: num(it.qty, 0),
    rate: num(it.rate, 0),
    extra: !!it.extra,
    acts: (Array.isArray(it.acts) ? it.acts : []).slice(0, 20).map((a) => str(a, 12)).filter(Boolean),
    note: str(it.note, 300),
  })).filter((it) => it.no);
  const seen = new Set();
  for (const it of items) { if (seen.has(it.no)) throw new Error('Duplicate BOQ item number ' + it.no); seen.add(it.no); }
  const s = b?.settings || {};
  const deds = (Array.isArray(s.deds) ? s.deds : []).slice(0, 12).map((d) => ({ name: str(d.name, 60), pct: num(d.pct, 0, 100), base: ['gross', 'withgst'].includes(d.base) ? d.base : 'gross' })).filter((d) => d.name);
  const settings = {
    work: str(s.work, 300), agreement: str(s.agreement, 120), contractor: str(s.contractor, 160), division: str(s.division, 160),
    client: str(s.client, 160), loa: dt(s.loa), tender: num(s.tender, 0), gst: num(s.gst, 0, 40), devLimit: num(s.devLimit, 0, 200),
    advance: num(s.advance, 0), advRec: num(s.advRec, 0, 100), deds,
    signs: (Array.isArray(s.signs) ? s.signs : []).slice(0, 6).map((x) => str(x, 60)).filter(Boolean),
  };
  return { items, settings };
}

function cleanMb(m) {
  const rows = (Array.isArray(m?.rows) ? m.rows : []).slice(0, 60).map((r) => ({
    loc: str(r.loc, 160), nos: num(r.nos, -1e6, 1e6), l: num(r.l, -1e6, 1e6), b: num(r.b, -1e6, 1e6), d: num(r.d, -1e6, 1e6), qty: num(r.qty, -1e9, 1e9),
  }));
  return { date: dt(m?.date), item: str(m?.item, 20), rows, qty: Math.round(rows.reduce((a, r) => a + r.qty, 0) * 1000) / 1000, mbref: str(m?.mbref, 40), note: str(m?.note, 400) };
}

function cleanBill(b) {
  const lines = (Array.isArray(b?.lines) ? b.lines : []).slice(0, 2000).map((l) => ({ no: str(l.no, 20), qty: num(l.qty), rate: num(l.rate, 0) }));
  return {
    no: Math.max(1, Math.floor(num(b?.no, 1, 999))), date: dt(b?.date), upto: dt(b?.upto), final: !!b?.final,
    mbIds: (Array.isArray(b?.mbIds) ? b.mbIds : []).slice(0, 5000).map((x) => str(x, 40)).filter((x) => ID.test(x)),
    lines, advRec: num(b?.advRec, 0), otherDed: num(b?.otherDed, 0), otherDedNote: str(b?.otherDedNote, 160), note: str(b?.note, 600),
    status: ['draft', 'submitted', 'certified'].includes(b?.status) ? b.status : 'draft',
  };
}

const CAN = { photo: ['admin', 'planner', 'site'], boq: ['admin', 'planner'], mbAdd: ['admin', 'planner', 'site'], mbCheck: ['admin', 'planner'], bill: ['admin', 'planner'] };
const send = (res, code, o) => { res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' }); res.end(JSON.stringify(o)); };

// ---------- site photos (attached to a daily-report date)
const PID = /^P[0-9a-z]{6,20}$/;
// Google Drive is the store of record for photos (through the Apps Script bridge); the VPS keeps a cache for fast viewing.
const SHEET_URL = process.env.SHEET_URL || '', PHOTO_SECRET = process.env.PHOTO_SECRET || '';
const driveOn = () => !!(SHEET_URL && PHOTO_SECRET);
async function gas(op, o) {
  const r = await fetch(SHEET_URL, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ...o, op, secret: PHOTO_SECRET }), redirect: 'follow' });
  const t = await r.text(); let j; try { j = JSON.parse(t); } catch { throw new Error('Drive bridge: unexpected reply ' + t.slice(0, 120)); }
  if (j.error) throw new Error('Drive bridge: ' + j.error);
  return j;
}
let syncing = false;
async function driveSync() {
  if (!driveOn() || syncing) return; syncing = true;
  try {
    for (const [id, v] of Object.entries(DB.photos || {})) {
      try {
        if (v.kind === 'video' && !v.driveId) { await vidToDrive(id, v); continue; }
        if (!v.driveId) {
          const f = path.join(PH, id + '.jpg'); if (!fs.existsSync(f)) continue;
          const o = await gas('photo_put', { id, date: v.date, b64: fs.readFileSync(f).toString('base64'), meta: { cap: v.cap, act: v.act, by: v.by, at: v.at, taken: v.taken } });
          v.driveId = o.fileId; v.driveUrl = o.url; v.metaDirty = false; save('drive', `Photo ${id} saved to Google Drive`);
        } else if (v.metaDirty) {
          await gas('photo_meta', { id, fileId: v.driveId, date: v.date, meta: { cap: v.cap, act: v.act, by: v.by } });
          v.metaDirty = false; save('drive', `Photo ${id} caption sent to Drive`);
        }
      } catch (e) { v.driveErr = String(e.message || e).slice(0, 200); console.error('drive', id, v.driveErr); }
    }
    for (const [id, v] of Object.entries(DB.corr || {})) {
      try {
        for (const f of v.files || []) {
          if (f.driveId) continue;
          const fp = path.join(CR, id, f.fid); if (!fs.existsSync(fp)) continue;
          const o = await gas('corr_put', { id, fid: f.fid, folder: corrFolder(v), name: f.name, mime: f.mime, b64: fs.readFileSync(fp).toString('base64'), meta: corrMeta(id, v) });
          f.driveId = o.fileId; f.driveUrl = o.url; v.rowDirty = true; save('drive', `Letter ${id} file ${f.name} saved to Google Drive`);
        }
        if (v.rowDirty) { await gas('corr_row', { id, meta: corrMeta(id, v) }); v.rowDirty = false; save('drive', `Letter ${id} listed in the sheet`); }
      } catch (e) { v.driveErr = String(e.message || e).slice(0, 200); console.error('drive corr', id, v.driveErr); }
    }
    for (const [id, v] of Object.entries(DB.visits || {})) {
      try {
        for (const f of v.files || []) {
          if (f.driveId) continue;
          const fp = path.join(VS, id, f.fid); if (!fs.existsSync(fp)) continue;
          const o = await gas('visit_put', { id, folder: [(v.date || '').slice(0, 7)], name: f.name, mime: f.mime, b64: fs.readFileSync(fp).toString('base64'), meta: visitMeta(id, v) });
          f.driveId = o.fileId; f.driveUrl = o.url; v.rowDirty = true; save('drive', `Visit ${id} bill ${f.name} saved to Google Drive`);
        }
        if (v.rowDirty) { await gas('visit_row', { id, meta: visitMeta(id, v) }); v.rowDirty = false; save('drive', `Visit ${id} listed in the sheet`); }
      } catch (e) { v.driveErr = String(e.message || e).slice(0, 200); console.error('drive visit', id, v.driveErr); }
    }
    DB.visitTrash = DB.visitTrash || [];
    for (const t of DB.visitTrash.slice()) {
      try { await gas('visit_del', t); DB.visitTrash = DB.visitTrash.filter((x) => x !== t); save('drive', `Visit ${t.id} removed in Drive`); } catch (e) { console.error('drive visit del', t.id, e.message); }
    }
    DB.corrTrash = DB.corrTrash || [];
    for (const t of DB.corrTrash.slice()) {
      try { await gas('corr_del', t); DB.corrTrash = DB.corrTrash.filter((x) => x !== t); save('drive', `Letter ${t.id} removed in Drive`); } catch (e) { console.error('drive corr del', t.id, e.message); }
    }
    DB.photoTrash = DB.photoTrash || [];
    for (const t of DB.photoTrash.slice()) {
      try { await gas('photo_del', t); DB.photoTrash = DB.photoTrash.filter((x) => x !== t); save('drive', `Photo ${t.id} moved to Drive trash`); } catch (e) { console.error('drive del', t.id, e.message); }
    }
  } finally { syncing = false; }
}
setInterval(driveSync, 5 * 60e3).unref?.();
// ---------- site videos: stored on the VPS, then sent to Google Drive with a resumable upload opened by the Apps Script bridge
const VMAX = 300 * 1024 * 1024, VDAY = 15;
const VEXT = { 'video/mp4': 'mp4', 'video/quicktime': 'mov', 'video/webm': 'webm', 'video/3gpp': '3gp', 'video/x-matroska': 'mkv', 'video/x-msvideo': 'avi' };
const vidFile = (id, v) => path.join(PH, id + '.' + (v.ext || 'mp4'));
async function vidToDrive(id, v) {
  const f = vidFile(id, v); if (!fs.existsSync(f)) return;
  const size = fs.statSync(f).size;
  const o = await gas('vid_start', { id, date: v.date, mime: v.mime, size, ext: v.ext, meta: { cap: v.cap, act: v.act, by: v.by, at: v.at, taken: v.taken } });
  if (!o.uploadUrl) throw new Error('Drive did not open an upload');
  const r = await fetch(o.uploadUrl, { method: 'PUT', headers: { 'content-type': v.mime, 'content-length': String(size) }, body: Readable.toWeb(fs.createReadStream(f)), duplex: 'half' });
  const t = await r.text(); let j = {}; try { j = JSON.parse(t); } catch {}
  if (!r.ok || !j.id) throw new Error('Drive upload failed ' + r.status + ' ' + t.slice(0, 120));
  const d = await gas('vid_done', { id, fileId: j.id, date: v.date, meta: { cap: v.cap, act: v.act, by: v.by, at: v.at, taken: v.taken } });
  v.driveId = j.id; v.driveUrl = d.url || ('https://drive.google.com/file/d/' + j.id + '/view'); v.metaDirty = false; v.driveErr = undefined;
  save('drive', `Video ${id} saved to Google Drive`);
}
// signed, short-lived links so the browser's <video> can stream (it cannot send the bearer token)
const VSIG = crypto.randomBytes(24);
const vsign = (id, exp) => crypto.createHmac('sha256', VSIG).update(id + '.' + exp).digest('base64url').slice(0, 32);
function streamFile(req, res, f, mime) {
  const size = fs.statSync(f).size, rg = /bytes=(\d*)-(\d*)/.exec(req.headers.range || '');
  if (rg) {
    let a = rg[1] === '' ? size - Number(rg[2]) : Number(rg[1]), b = rg[1] !== '' && rg[2] !== '' ? Number(rg[2]) : size - 1;
    if (!(a >= 0 && a < size)) { res.writeHead(416, { 'content-range': `bytes */${size}` }); return res.end(); }
    b = Math.min(b, size - 1);
    res.writeHead(206, { 'content-type': mime, 'content-range': `bytes ${a}-${b}/${size}`, 'accept-ranges': 'bytes', 'content-length': b - a + 1, 'cache-control': 'private, max-age=3600' });
    return fs.createReadStream(f, { start: a, end: b }).pipe(res);
  }
  res.writeHead(200, { 'content-type': mime, 'content-length': size, 'accept-ranges': 'bytes', 'cache-control': 'private, max-age=3600' });
  return fs.createReadStream(f).pipe(res);
}
setTimeout(driveSync, 5000);
function jpeg(b64, max) {
  const b = Buffer.from(String(b64 || ''), 'base64');
  if (b.length < 200 || b.length > max || b[0] !== 0xff || b[1] !== 0xd8) return null;
  return b;
}
async function photos(req, res, p, u, body, me) {
  const role = me.role, name = me.name || me.id;
  DB.photos = DB.photos || {};
  // list: GET /api/photos?from=YYYY-MM-DD&to=YYYY-MM-DD
  if (!p.length && req.method === 'GET') {
    const from = dt(u.searchParams.get('from')) || '0000-00-00', to = dt(u.searchParams.get('to')) || '9999-99-99';
    const list = Object.entries(DB.photos).filter(([, v]) => v.date >= from && v.date <= to).map(([id, v]) => ({ id, kind: v.kind || 'photo', dur: v.dur, size: v.size, local: v.kind === 'video' ? fs.existsSync(vidFile(id, v)) : undefined, date: v.date, cap: v.cap, act: v.act, by: v.by, user: v.user, at: v.at, taken: v.taken, w: v.w, h: v.h, drive: v.driveId ? 'saved' : driveOn() ? 'pending' : 'off', driveUrl: v.driveUrl || '' }))
      .sort((a, b) => (a.date === b.date ? (a.at < b.at ? -1 : 1) : a.date < b.date ? -1 : 1));
    return send(res, 200, { photos: list, drive: driveOn() });
  }
  // image: GET /api/photos/file/<id>[?t=1]
  if (p[0] === 'file' && req.method === 'GET') {
    const id = p[1];
    if (!PID.test(id || '') || !DB.photos[id]) return send(res, 404, { error: 'Not found' });
    const f = path.join(PH, id + (u.searchParams.get('t') ? '.t.jpg' : '.jpg'));
    if (!fs.existsSync(f) && DB.photos[id].driveId && DB.photos[id].kind !== 'video' && driveOn()) {
      try { const o = await gas('photo_get', { fileId: DB.photos[id].driveId }); fs.writeFileSync(path.join(PH, id + '.jpg'), Buffer.from(o.b64, 'base64')); } catch (e) { console.error('drive get', id, e.message); }
    }
    const g = fs.existsSync(f) ? f : path.join(PH, id + '.jpg');
    if (!fs.existsSync(g)) return send(res, 404, { error: 'Not found' });
    res.writeHead(200, { 'content-type': 'image/jpeg', 'cache-control': 'private, max-age=86400' });
    return fs.createReadStream(g).pipe(res);
  }
  // video link: GET /api/photos/vlink/<id> -> short-lived URL for <video src>
  if (p[0] === 'vlink' && req.method === 'GET') {
    const id = p[1], v = DB.photos[id];
    if (!PID.test(id || '') || !v || v.kind !== 'video') return send(res, 404, { error: 'Not found' });
    if (!fs.existsSync(vidFile(id, v))) return send(res, 200, { url: '', drive: v.driveUrl || '' });
    const exp = Date.now() + 6 * 3600e3;
    return send(res, 200, { url: `/api/photos/vs/${id}?e=${exp}&s=${vsign(id, exp)}`, drive: v.driveUrl || '' });
  }
  // poster frame for a video: POST /api/photos/<id>/poster {thumb, img}
  if (req.method === 'POST' && p[1] === 'poster' && PID.test(p[0] || '') && DB.photos[p[0]]) {
    const v = DB.photos[p[0]]; if (v.user !== me.id && !['admin', 'planner'].includes(role)) return send(res, 403, { error: 'Not yours' });
    const th = jpeg(body.thumb, 400_000), im = jpeg(body.img, 2_000_000);
    if (th) fs.writeFileSync(path.join(PH, p[0] + '.t.jpg'), th);
    if (im) fs.writeFileSync(path.join(PH, p[0] + '.jpg'), im);
    return send(res, 200, { ok: true });
  }
  // upload: POST /api/photos/<date>  {img, thumb, cap, act, taken}
  if (req.method === 'POST' && DATE.test(p[0] || '')) {
    if (!CAN.photo.includes(role)) return send(res, 403, { error: 'Your role cannot add site photos' });
    const date = p[0];
    if (Object.values(DB.photos).filter((v) => v.date === date).length >= 60) return send(res, 400, { error: 'Limit reached: 60 photos per day' });
    const img = jpeg(body.img, 4_000_000), th = jpeg(body.thumb, 400_000);
    if (!img || !th) return send(res, 400, { error: 'The photo could not be read – please try another image' });
    const id = 'P' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
    fs.writeFileSync(path.join(PH, id + '.jpg'), img);
    fs.writeFileSync(path.join(PH, id + '.t.jpg'), th);
    DB.photos[id] = { date, cap: str(body.cap, 300), act: str(body.act, 12), by: name, user: me.id, at: new Date().toISOString(), taken: str(body.taken, 30), w: num(body.w, 0, 10000), h: num(body.h, 0, 10000), size: img.length };
    save(me.id, `Photo ${id} added for ${date}`);
    if (driveOn()) driveSync();
    const v = DB.photos[id];
    return send(res, 200, { ok: true, photo: { id, date: v.date, cap: v.cap, act: v.act, by: v.by, user: v.user, at: v.at, taken: v.taken, drive: v.driveId ? 'saved' : driveOn() ? 'pending' : 'off', driveUrl: v.driveUrl || '' } });
  }
  const id = p[0], old = PID.test(id || '') ? DB.photos[id] : null;
  if (!old) return send(res, 404, { error: 'Not found' });
  const mine = old.user === me.id, boss = role === 'admin' || role === 'planner';
  if (req.method === 'PUT') {
    if (!(mine || boss) || !CAN.photo.includes(role)) return send(res, 403, { error: 'You can only edit your own photos' });
    if ('cap' in body) old.cap = str(body.cap, 300);
    if ('act' in body) old.act = str(body.act, 12);
    if (boss && DATE.test(body.date || '')) old.date = body.date;
    old.metaDirty = true;
    save(me.id, `Photo ${id} caption`);
    if (driveOn()) setTimeout(driveSync, 3000);
    return send(res, 200, { ok: true });
  }
  if (req.method === 'DELETE') {
    if (!(mine || boss) || !CAN.photo.includes(role)) return send(res, 403, { error: 'You can only delete your own photos' });
    for (const s of ['.jpg', '.t.jpg']) { try { fs.renameSync(path.join(PH, id + s), path.join(PH, 'deleted-' + id + s)); } catch {} }
    if (old.kind === 'video') { try { fs.unlinkSync(vidFile(id, old)); } catch {} }
    DB.photoTrash = DB.photoTrash || [];
    if (old.driveId) DB.photoTrash.push({ id, fileId: old.driveId, by: name });
    delete DB.photos[id];
    save(me.id, `Photo ${id} deleted`);
    if (driveOn()) driveSync();
    return send(res, 200, { ok: true });
  }
  return send(res, 405, { error: 'Method not allowed' });
}

// ---------- correspondence register (letters to / from client and vendors), files kept in Google Drive
const LID = /^L\d{4,6}$/;
const CATS = ['Hindrance / delay', 'Extension of time', 'Claim', 'Drawing / approval', 'Instruction / site order', 'Payment / bill', 'Material / submittal', 'Safety / quality', 'General'];
const PARTY = { client: 'Client (CPWD)', vendor: 'Vendor / subcontractor', other: 'Other' };
const corrFolder = (v) => [v.party === 'client' ? 'Client (CPWD)' : v.party === 'vendor' ? 'Vendors & subcontractors' : 'Others', v.dir === 'in' ? 'Received' : 'Sent', String(v.date || '').slice(0, 7)];
const corrMeta = (id, v) => ({ id, dir: v.dir === 'in' ? 'Received' : 'Sent', party: PARTY[v.party] || v.party, name: v.name, ref: v.ref, date: v.date, subject: v.subject, cat: v.cat, acts: (v.acts || []).join(', '), replyNeeded: !!v.replyNeeded, replyBy: v.replyBy || '', replyTo: v.replyTo || '', closed: !!v.closed, days: v.days || 0, amount: v.amount || 0, by: v.by, at: v.at, files: (v.files || []).map((f) => f.driveUrl || '').filter(Boolean) });
// ---------- admin travel / site-visit register (admin only)
const VS = path.join(DIR, 'visits'); fs.mkdirSync(VS, { recursive: true });
const VID = /^V\d{4,6}$/;
const VPUR = ['Site inspection', 'Client meeting (CPWD)', 'Progress review', 'Billing / measurement', 'Vendor meeting', 'Handing over / testing', 'Other'];
const VMODE = ['Flight', 'Train', 'Bus', 'Own car', 'Taxi / cab', 'Other'];
const VHEAD = ['travel', 'stay', 'food', 'local', 'other'];
function cleanVisit(b) {
  const c = {}; VHEAD.forEach((k) => { c[k] = num(b?.cost?.[k], 0, 1e8); });
  const date = dt(b?.date); let end = dt(b?.end); if (!end || end < date) end = date;
  return { date, end, who: str(b?.who, 80), from: str(b?.from, 80), to: str(b?.to, 80), purpose: VPUR.includes(b?.purpose) ? b.purpose : 'Site inspection', mode: VMODE.includes(b?.mode) ? b.mode : 'Flight', cost: c, met: str(b?.met, 200), notes: str(b?.notes, 1500), billable: !!b?.billable };
}
const vTotal = (v) => VHEAD.reduce((a, k) => a + (+(v.cost || {})[k] || 0), 0);
const vDays = (v) => Math.round((Date.parse(v.end || v.date) - Date.parse(v.date)) / 864e5) + 1;
function visitMeta(id, v) { return { date: v.date, end: v.end, days: vDays(v), who: v.who, from: v.from, to: v.to, purpose: v.purpose, mode: v.mode, ...v.cost, total: vTotal(v), met: v.met, notes: v.notes, billable: v.billable, by: v.by, files: (v.files || []).filter((f) => f.driveUrl).map((f) => f.driveUrl).join('\n') }; }
async function visits(req, res, p, u, body, me) {
  if (me.role !== 'admin') return send(res, 403, { error: 'Visit details are for the admin only' });
  DB.visits = DB.visits || {};
  const name = me.name || me.id;
  const pub = (id, v) => ({ id, ...v, days: vDays(v), total: vTotal(v), files: (v.files || []).map((f) => ({ fid: f.fid, name: f.name, mime: f.mime, size: f.size, drive: f.driveId ? 'saved' : driveOn() ? 'pending' : 'off', driveUrl: f.driveUrl || '' })), driveErr: undefined, rowDirty: undefined });
  if (!p.length && req.method === 'GET') return send(res, 200, { visits: Object.entries(DB.visits).map(([id, v]) => pub(id, v)), purposes: VPUR, modes: VMODE, drive: driveOn() });
  if (p[0] === 'file' && req.method === 'GET') {
    const v = DB.visits[p[1]], f = v && (v.files || []).find((x) => x.fid === p[2]);
    if (!f) return send(res, 404, { error: 'Not found' });
    const fp = path.join(VS, p[1], f.fid);
    if (!fs.existsSync(fp)) return send(res, 404, { error: 'File not available here – open it from Google Drive' });
    res.writeHead(200, { 'content-type': f.mime || 'application/octet-stream', 'content-disposition': `inline; filename="${encodeURIComponent(f.name)}"`, 'cache-control': 'private, max-age=3600' });
    return fs.createReadStream(fp).pipe(res);
  }
  const id = p[0];
  if (!VID.test(id || '')) return send(res, 400, { error: 'Bad visit id' });
  const old = DB.visits[id];
  if (p[1] === 'file' && req.method === 'POST') {
    if (!old) return send(res, 404, { error: 'Save the visit first' });
    if ((old.files || []).length >= 15) return send(res, 400, { error: 'Up to 15 bills per visit' });
    const buf = Buffer.from(String(body.b64 || ''), 'base64');
    if (buf.length < 10 || buf.length > 11_000_000) return send(res, 400, { error: 'Each file must be under 10 MB' });
    const ext = (String(body.name || '').match(/\.([a-z0-9]{1,5})$/i) || [, 'pdf'])[1].toLowerCase();
    if (!['pdf', 'jpg', 'jpeg', 'png', 'heic', 'webp', 'doc', 'docx', 'xls', 'xlsx'].includes(ext)) return send(res, 400, { error: 'Allowed: PDF, photos, Word or Excel' });
    const fid = 'F' + Date.now().toString(36) + Math.random().toString(36).slice(2, 5) + '.' + ext;
    fs.mkdirSync(path.join(VS, id), { recursive: true }); fs.writeFileSync(path.join(VS, id, fid), buf);
    old.files = old.files || []; old.files.push({ fid, name: str(body.name, 140) || fid, mime: str(body.mime, 80) || 'application/octet-stream', size: buf.length, at: new Date().toISOString() });
    save(me.id, `Visit ${id} bill added`); if (driveOn()) driveSync();
    return send(res, 200, { ok: true, visit: pub(id, old) });
  }
  if (p[1] === 'file' && req.method === 'DELETE') {
    if (!old) return send(res, 200, { ok: true });
    const f = (old.files || []).find((x) => x.fid === p[2]); if (!f) return send(res, 200, { ok: true });
    old.files = old.files.filter((x) => x !== f); try { fs.renameSync(path.join(VS, id, f.fid), path.join(VS, id, 'deleted-' + f.fid)); } catch {}
    if (f.driveId) { DB.visitTrash = DB.visitTrash || []; DB.visitTrash.push({ id, fileId: f.driveId, by: name }); }
    old.rowDirty = true; save(me.id, `Visit ${id} bill removed`); if (driveOn()) driveSync();
    return send(res, 200, { ok: true });
  }
  if (req.method === 'PUT') {
    const c = cleanVisit(body);
    if (!c.date) return send(res, 400, { error: 'Enter the visit date' });
    DB.visits[id] = { ...(old || {}), ...c, files: old?.files || [], by: old?.by || name, at: old?.at || new Date().toISOString(), editedAt: old ? new Date().toISOString() : undefined, rowDirty: true };
    save(me.id, `Visit ${id} ${old ? 'updated' : 'recorded'} · ${c.date} ${c.purpose}`);
    if (driveOn()) setTimeout(driveSync, 1500);
    return send(res, 200, { ok: true, visit: pub(id, DB.visits[id]) });
  }
  if (req.method === 'DELETE') {
    if (!old) return send(res, 200, { ok: true });
    DB.visitTrash = DB.visitTrash || [];
    for (const f of old.files || []) if (f.driveId) DB.visitTrash.push({ id, fileId: f.driveId, by: name });
    DB.visitTrash.push({ id, row: true, by: name });
    delete DB.visits[id]; save(me.id, `Visit ${id} deleted`); if (driveOn()) driveSync();
    return send(res, 200, { ok: true });
  }
  return send(res, 405, { error: 'Method not allowed' });
}
function cleanCorr(b) {
  return {
    dir: b?.dir === 'out' ? 'out' : 'in', party: ['client', 'vendor', 'other'].includes(b?.party) ? b.party : 'client', name: str(b?.name, 160), ref: str(b?.ref, 80),
    date: dt(b?.date), subject: str(b?.subject, 300), summary: str(b?.summary, 2000), cat: CATS.includes(b?.cat) ? b.cat : 'General',
    acts: (Array.isArray(b?.acts) ? b.acts : []).slice(0, 30).map((a) => str(a, 12)).filter(Boolean), replyNeeded: !!b?.replyNeeded, replyBy: dt(b?.replyBy),
    replyTo: LID.test(b?.replyTo || '') ? b.replyTo : '', closed: !!b?.closed, days: num(b?.days, 0, 2000), amount: num(b?.amount, 0, 1e11),
  };
}
async function corr(req, res, p, u, body, me) {
  const role = me.role, name = me.name || me.id, boss = role === 'admin' || role === 'planner';
  if (!['admin', 'planner', 'site'].includes(role)) return send(res, 403, { error: 'Correspondence is not available for your login' });
  DB.corr = DB.corr || {};
  const pub = (id, v) => ({ id, ...v, files: (v.files || []).map((f) => ({ fid: f.fid, name: f.name, mime: f.mime, size: f.size, drive: f.driveId ? 'saved' : driveOn() ? 'pending' : 'off', driveUrl: boss ? f.driveUrl || '' : '' })), driveErr: undefined, rowDirty: undefined });
  if (!p.length && req.method === 'GET') return send(res, 200, { letters: Object.entries(DB.corr).map(([id, v]) => pub(id, v)), cats: CATS, drive: driveOn() });
  if (p[0] === 'file' && req.method === 'GET') {
    const v = DB.corr[p[1]], f = v && (v.files || []).find((x) => x.fid === p[2]);
    if (!f) return send(res, 404, { error: 'Not found' });
    const fp = path.join(CR, p[1], f.fid);
    if (!fs.existsSync(fp) && f.driveId && driveOn()) { try { const o = await gas('photo_get', { fileId: f.driveId }); fs.mkdirSync(path.dirname(fp), { recursive: true }); fs.writeFileSync(fp, Buffer.from(o.b64, 'base64')); } catch (e) { console.error('drive get corr', e.message); } }
    if (!fs.existsSync(fp)) return send(res, 404, { error: 'File not available' });
    res.writeHead(200, { 'content-type': f.mime || 'application/octet-stream', 'content-disposition': `inline; filename="${encodeURIComponent(f.name)}"`, 'cache-control': 'private, max-age=3600' });
    return fs.createReadStream(fp).pipe(res);
  }
  const id = p[0];
  if (!LID.test(id || '')) return send(res, 400, { error: 'Bad letter id' });
  const old = DB.corr[id];
  const mayEdit = boss || !old || old.user === me.id;
  if (p[1] === 'file' && req.method === 'POST') {
    if (!old) return send(res, 404, { error: 'Save the letter first' });
    if (!mayEdit) return send(res, 403, { error: 'You can only add files to letters you recorded' });
    if ((old.files || []).length >= 10) return send(res, 400, { error: 'Up to 10 files per letter' });
    const buf = Buffer.from(String(body.b64 || ''), 'base64');
    if (buf.length < 10 || buf.length > 11_000_000) return send(res, 400, { error: 'Each file must be under 10 MB' });
    const ext = (String(body.name || '').match(/\.([a-z0-9]{1,5})$/i) || [, 'pdf'])[1].toLowerCase();
    if (!['pdf', 'jpg', 'jpeg', 'png', 'doc', 'docx', 'xls', 'xlsx', 'msg', 'eml', 'tif', 'tiff', 'heic', 'webp'].includes(ext)) return send(res, 400, { error: 'Allowed: PDF, images, Word, Excel or email files' });
    const fid = 'F' + Date.now().toString(36) + Math.random().toString(36).slice(2, 5) + '.' + ext;
    fs.mkdirSync(path.join(CR, id), { recursive: true }); fs.writeFileSync(path.join(CR, id, fid), buf);
    old.files = old.files || []; old.files.push({ fid, name: str(body.name, 140) || fid, mime: str(body.mime, 80) || 'application/octet-stream', size: buf.length, by: name, at: new Date().toISOString() });
    save(me.id, `Letter ${id} file added`); if (driveOn()) driveSync();
    return send(res, 200, { ok: true, letter: pub(id, old) });
  }
  if (p[1] === 'file' && req.method === 'DELETE') {
    if (!old || !mayEdit) return send(res, 403, { error: 'Not allowed' });
    const f = (old.files || []).find((x) => x.fid === p[2]); if (!f) return send(res, 200, { ok: true });
    old.files = old.files.filter((x) => x !== f); try { fs.renameSync(path.join(CR, id, f.fid), path.join(CR, id, 'deleted-' + f.fid)); } catch {}
    if (f.driveId) { DB.corrTrash = DB.corrTrash || []; DB.corrTrash.push({ id, fileId: f.driveId, by: name }); }
    old.rowDirty = true; save(me.id, `Letter ${id} file removed`); if (driveOn()) driveSync();
    return send(res, 200, { ok: true });
  }
  if (req.method === 'PUT') {
    if (!mayEdit) return send(res, 403, { error: 'You can only edit letters you recorded' });
    const c = cleanCorr(body);
    if (!c.date || !c.subject) return send(res, 400, { error: 'Letter date and subject are required' });
    if (c.replyTo === id) c.replyTo = '';
    DB.corr[id] = { ...(old || {}), ...c, files: old?.files || [], by: old?.by || name, user: old?.user || me.id, at: old?.at || new Date().toISOString(), editedAt: old ? new Date().toISOString() : undefined, editedBy: old ? name : undefined, rowDirty: true };
    save(me.id, `Letter ${id} ${old ? 'updated' : 'recorded'} · ${c.ref || ''} ${c.subject.slice(0, 60)}`);
    if (driveOn()) setTimeout(driveSync, 1500);
    return send(res, 200, { ok: true, letter: pub(id, DB.corr[id]) });
  }
  if (req.method === 'DELETE') {
    if (!boss) return send(res, 403, { error: 'Only the planner or admin can delete letters' });
    if (!old) return send(res, 200, { ok: true });
    DB.corrTrash = DB.corrTrash || [];
    for (const f of old.files || []) if (f.driveId) DB.corrTrash.push({ id, fileId: f.driveId, by: name });
    DB.corrTrash.push({ id, row: true, by: name });
    delete DB.corr[id]; save(me.id, `Letter ${id} deleted`); if (driveOn()) driveSync();
    return send(res, 200, { ok: true });
  }
  return send(res, 405, { error: 'Method not allowed' });
}

http.createServer(async (req, res) => {
  try {
    const u = new URL(req.url, 'http://x');
    const isPhoto = u.pathname.startsWith('/api/photos'), isCorr = u.pathname.startsWith('/api/corr'), isVisit = u.pathname.startsWith('/api/visits');
    const p = u.pathname.replace(/^\/api\/(bill|photos|corr|visits)\/?/, '').split('/').filter(Boolean);
    if (p[0] === 'health') return send(res, 200, { ok: true });
    if (isPhoto && p[0] === 'vs' && req.method === 'GET') {
      const id = p[1], v = DB.photos[id], e = Number(u.searchParams.get('e') || 0), sg = u.searchParams.get('s') || '';
      if (!v || v.kind !== 'video' || e < Date.now() || sg.length !== 32 || !crypto.timingSafeEqual(Buffer.from(sg), Buffer.from(vsign(id, e)))) return send(res, 403, { error: 'Link expired – reopen the video' });
      const f = vidFile(id, v); if (!fs.existsSync(f)) return send(res, 404, { error: 'Video is in Google Drive' });
      return streamFile(req, res, f, v.mime || 'video/mp4');
    }
    const me = await who(req);
    if (!me) return send(res, 401, { error: 'Please sign in' });
    // raw video upload: POST /api/photos/<date>/video?cap=&dur=&w=&h=&taken=  (body = the video file)
    if (isPhoto && req.method === 'POST' && DATE.test(p[0] || '') && p[1] === 'video') {
      if (!CAN.photo.includes(me.role)) return send(res, 403, { error: 'Your role cannot add site videos' });
      const date = p[0], mime = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase(), ext = VEXT[mime];
      if (!ext) return send(res, 400, { error: 'Use an MP4, MOV, WebM or 3GP video' });
      const len = Number(req.headers['content-length'] || 0);
      if (len > VMAX) return send(res, 413, { error: 'Video is larger than 300 MB – trim it or record at a lower quality' });
      if (Object.values(DB.photos).filter((v) => v.date === date && v.kind === 'video').length >= VDAY) return send(res, 400, { error: `Limit reached: ${VDAY} videos per day` });
      const id = 'P' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6), tmp = path.join(PH, id + '.part');
      let n = 0, over = false;
      await new Promise((ok, no) => { const w = fs.createWriteStream(tmp); req.on('data', (c) => { n += c.length; if (n > VMAX && !over) { over = true; req.unpipe(w); w.destroy(); req.resume(); } }); req.pipe(w); w.on('finish', ok); w.on('close', ok); w.on('error', no); req.on('error', no); });
      if (over || n < 1000) { try { fs.unlinkSync(tmp); } catch {} return send(res, over ? 413 : 400, { error: over ? 'Video is larger than 300 MB' : 'The video could not be read' }); }
      const q = (k, m) => String(u.searchParams.get(k) || '').slice(0, m);
      DB.photos[id] = { kind: 'video', mime, ext, date, cap: q('cap', 300), act: q('act', 12), by: me.name || me.id, user: me.id, at: new Date().toISOString(), taken: q('taken', 30), dur: Math.max(0, Math.min(36000, Number(q('dur', 8)) || 0)), w: Number(q('w', 6)) || 0, h: Number(q('h', 6)) || 0, size: n };
      fs.renameSync(tmp, vidFile(id, DB.photos[id]));
      save(me.id, `Video ${id} added for ${date} (${Math.round(n / 1e5) / 10} MB)`);
      if (driveOn()) setTimeout(driveSync, 4000);
      const v = DB.photos[id];
      return send(res, 200, { ok: true, photo: { id, kind: 'video', local: true, dur: v.dur, size: n, date, cap: v.cap, act: v.act, by: v.by, user: v.user, at: v.at, taken: v.taken, drive: driveOn() ? 'pending' : 'off', driveUrl: '' } });
    }
    let body = {};
    if (req.method === 'PUT' || req.method === 'POST') {
      const LIM = isCorr || isVisit ? 16_000_000 : isPhoto ? 6_000_000 : 1_500_000;
      let raw = ''; for await (const c of req) { raw += c; if (raw.length > LIM) return send(res, 413, { error: 'Too large' }); }
      try { body = raw ? JSON.parse(raw) : {}; } catch { return send(res, 400, { error: 'Invalid JSON' }); }
    }
    const role = me.role, name = me.name || me.id;
    const deny = (k) => !CAN[k].includes(role);
    if (isPhoto) return photos(req, res, p, u, body, me);
    if (isCorr) return corr(req, res, p, u, body, me);
    if (isVisit) return visits(req, res, p, u, body, me);

    if (p[0] === 'all' && req.method === 'GET') {
      const out = { boq: DB.boq, mb: Object.entries(DB.mb).map(([id, v]) => ({ id, ...v })), bills: Object.entries(DB.bills).map(([id, v]) => ({ id, ...v })) };
      if (role === 'client') out.bills = out.bills.filter((b) => b.status !== 'draft');
      return send(res, 200, out);
    }

    if (p[0] === 'boq' && req.method === 'PUT') {
      if (deny('boq')) return send(res, 403, { error: 'Only admin or planner can change the BOQ' });
      const c = cleanBoq(body);
      const billed = new Set(Object.values(DB.mb).filter((m) => m.bill).map((m) => m.item));
      const keep = new Set(c.items.map((i) => i.no));
      const lost = [...billed].filter((n) => !keep.has(n));
      if (lost.length) return send(res, 400, { error: 'These BOQ items are already billed and cannot be removed: ' + lost.join(', ') });
      DB.boq = { ...c, updatedAt: new Date().toISOString(), by: name };
      save(me.id, `BOQ saved · ${c.items.length} items`);
      return send(res, 200, { ok: true, boq: DB.boq });
    }

    if (p[0] === 'mb') {
      const id = p[1];
      if (!id || !ID.test(id)) return send(res, 400, { error: 'Bad id' });
      const old = DB.mb[id];
      if (p[2] === 'check' && req.method === 'POST') {
        if (deny('mbCheck')) return send(res, 403, { error: 'Only admin or planner can check measurements' });
        if (!old) return send(res, 404, { error: 'Not found' });
        if (old.bill) return send(res, 400, { error: 'Already billed in ' + old.bill });
        DB.mb[id] = { ...old, checked: body.ok ? { by: name, at: new Date().toISOString() } : null };
        save(me.id, `MB ${id} ${body.ok ? 'checked' : 'unchecked'}`);
        return send(res, 200, { ok: true });
      }
      if (req.method === 'PUT') {
        if (deny('mbAdd')) return send(res, 403, { error: 'Your role cannot record measurements' });
        if (old?.bill) return send(res, 400, { error: 'Billed in ' + old.bill + ' – it cannot be changed' });
        if (old?.checked && role === 'site') return send(res, 400, { error: 'Already checked by the engineer – ask them to uncheck it first' });
        const c = cleanMb(body);
        if (!c.date || !c.item) return send(res, 400, { error: 'Date and BOQ item are required' });
        if (!DB.boq.items.some((i) => i.no === c.item)) return send(res, 400, { error: 'Unknown BOQ item ' + c.item });
        DB.mb[id] = { ...c, by: old?.by || name, user: old?.user || me.id, at: old?.at || new Date().toISOString(), edited: old ? new Date().toISOString() : undefined, checked: null, bill: null };
        save(me.id, `MB ${id} · item ${c.item} · ${c.qty}`);
        return send(res, 200, { ok: true });
      }
      if (req.method === 'DELETE') {
        if (!old) return send(res, 200, { ok: true });
        if (old.bill) return send(res, 400, { error: 'Billed in ' + old.bill + ' – it cannot be deleted' });
        if (role === 'site' && (old.user !== me.id || old.checked)) return send(res, 403, { error: 'You can delete only your own unchecked entries' });
        if (deny('mbAdd')) return send(res, 403, { error: 'Your role cannot delete measurements' });
        delete DB.mb[id];
        save(me.id, `MB ${id} deleted`);
        return send(res, 200, { ok: true });
      }
    }

    if (p[0] === 'bills') {
      const id = p[1];
      if (!id || !ID.test(id)) return send(res, 400, { error: 'Bad id' });
      if (deny('bill')) return send(res, 403, { error: 'Only admin or planner can prepare bills' });
      const old = DB.bills[id];
      if (req.method === 'PUT') {
        const c = cleanBill(body);
        if (old && old.status === 'certified' && role !== 'admin') return send(res, 400, { error: 'Certified bills can only be changed by an admin' });
        for (const m of c.mbIds) {
          const e = DB.mb[m];
          if (!e) return send(res, 400, { error: 'Measurement ' + m + ' not found' });
          if (!e.checked) return send(res, 400, { error: 'Measurement ' + m + ' is not checked yet' });
          if (e.bill && e.bill !== id) return send(res, 400, { error: 'Measurement ' + m + ' is already in ' + e.bill });
        }
        const clash = Object.entries(DB.bills).find(([k, v]) => k !== id && v.no === c.no);
        if (clash) return send(res, 400, { error: 'RA bill no. ' + c.no + ' already exists' });
        for (const [k, e] of Object.entries(DB.mb)) if (e.bill === id && !c.mbIds.includes(k)) e.bill = null;
        for (const m of c.mbIds) DB.mb[m].bill = id;
        DB.bills[id] = { ...c, by: old?.by || name, at: old?.at || new Date().toISOString(), updatedAt: new Date().toISOString(), updatedBy: name };
        save(me.id, `Bill ${id} saved · ${c.status} · ${c.mbIds.length} MB entries`);
        return send(res, 200, { ok: true });
      }
      if (req.method === 'DELETE') {
        if (!old) return send(res, 200, { ok: true });
        if (old.status !== 'draft' && role !== 'admin') return send(res, 400, { error: 'Only draft bills can be deleted' });
        for (const e of Object.values(DB.mb)) if (e.bill === id) e.bill = null;
        delete DB.bills[id];
        save(me.id, `Bill ${id} deleted`);
        return send(res, 200, { ok: true });
      }
    }
    return send(res, 404, { error: 'Not found' });
  } catch (e) {
    return send(res, 500, { error: String(e?.message || e).slice(0, 300) });
  }
}).listen(PORT, () => console.log('billing on', PORT));
