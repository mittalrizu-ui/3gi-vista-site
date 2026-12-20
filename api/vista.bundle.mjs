// blobs-shim.mjs
import fs from "node:fs";
import path from "node:path";
var ROOT = process.env.DATA_DIR ? path.join(process.env.DATA_DIR, "blobs") : "/data/blobs";
function getStore({ name }) {
  const dir = path.join(ROOT, name.replace(/[^a-z0-9_-]/gi, "_"));
  fs.mkdirSync(dir, { recursive: true });
  const f = (k) => path.join(dir, encodeURIComponent(k) + ".json");
  return {
    async list() {
      return { blobs: fs.readdirSync(dir).filter((n) => n.endsWith(".json")).map((n) => ({ key: decodeURIComponent(n.slice(0, -5)) })) };
    },
    async get(k) {
      try {
        return JSON.parse(fs.readFileSync(f(k), "utf8"));
      } catch {
        return null;
      }
    },
    async setJSON(k, v) {
      fs.writeFileSync(f(k), JSON.stringify(v));
    },
    async delete(k) {
      try {
        fs.unlinkSync(f(k));
      } catch {
      }
    }
  };
}

// ../../netlify-site/netlify/functions/vista.mts
import { createHmac, pbkdf2Sync, randomBytes, timingSafeEqual } from "node:crypto";
var DATE = /^\d{4}-\d{2}-\d{2}$/;
var COLLS = ["progress", "updates", "schedule", "piles"];
var SCHED_ID = /^(current|rev-\d{1,4})$/;
var CAP_ID = /^C\d{1,3}a?$/;
var USER_ID = /^[a-z0-9._-]{3,40}$/;
var ROLES = ["admin", "planner", "site", "client"];
var WRITE = {
  admin: ["progress", "updates", "schedule", "piles"],
  planner: ["progress", "updates", "schedule", "piles"],
  site: ["progress", "piles"],
  client: []
};
var idOk = (c, id) => c === "schedule" ? SCHED_ID.test(id) : c === "piles" ? CAP_ID.test(id) : c === "users" ? USER_ID.test(id) : DATE.test(id);
var HZ = ["Client (CPWD)", "Contractor", "Weather / force majeure", "Third party / statutory"];
var json = (body, status = 200) => Response.json(body, { status, headers: { "cache-control": "no-store" } });
var env = (k) => Netlify.env.get(k) ?? "";
async function sheet(op, extra = {}) {
  const r = await fetch(env("VISTA_SHEET_URL"), {
    method: "POST",
    redirect: "follow",
    headers: { "content-type": "text/plain;charset=utf-8" },
    body: JSON.stringify({ secret: env("VISTA_SHEET_SECRET"), op, ...extra })
  });
  const t = await r.text();
  let o;
  try {
    o = JSON.parse(t);
  } catch {
    throw new Error("Sheet bridge did not return JSON (check the Apps Script deployment)");
  }
  if (o.error) throw new Error("Sheet: " + o.error);
  return o;
}
var useSheet = () => !!env("VISTA_SHEET_URL");
var MON = { Jan: "01", Feb: "02", Mar: "03", Apr: "04", May: "05", Jun: "06", Jul: "07", Aug: "08", Sep: "09", Oct: "10", Nov: "11", Dec: "12" };
function normId(id) {
  const s = String(id ?? "").trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  let m = s.match(/^[A-Z][a-z]{2} ([A-Z][a-z]{2}) (\d{2}) (\d{4}) /);
  if (m && MON[m[1]]) return `${m[3]}-${MON[m[1]]}-${m[2]}`;
  m = s.match(/^(\d{4}-\d{2}-\d{2})T/);
  if (m) {
    const d = new Date(new Date(s).getTime() + 330 * 6e4);
    return d.toISOString().slice(0, 10);
  }
  return s;
}
var stamp = (d) => String(d && d.savedAt || "");
function fixRows(rows) {
  const by = /* @__PURE__ */ new Map();
  for (const r of rows || []) {
    const id = normId(r.id);
    (by.get(id) || by.set(id, []).get(id)).push({ id, data: r.data });
  }
  const out = [];
  for (const [id, rs] of by) {
    if (rs.length === 1) {
      out.push(rs[0]);
      continue;
    }
    rs.sort((a, b) => stamp(a.data) < stamp(b.data) ? -1 : 1);
    const m = {};
    for (const r of rs) {
      const acts = { ...m.acts || {}, ...r.data && r.data.acts || {} };
      Object.assign(m, r.data);
      if (r.data && r.data.acts) m.acts = acts;
    }
    out.push({ id, data: m });
  }
  return out;
}
async function dropVariants(c, id, by) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(id)) return;
  const rows = (await sheet("list", { coll: c })).rows || [];
  const raw = [...new Set(rows.map((r) => String(r.id)).filter((r) => r !== id && normId(r) === id))];
  for (const r of raw) {
    const n = rows.filter((x) => String(x.id) === r).length;
    for (let i = 0; i < n; i++) await sheet("del", { coll: c, id: r, by });
  }
}
var blob = (c) => getStore({ name: "vista-" + c, consistency: "strong" });
var db = {
  async list(c) {
    if (useSheet()) return fixRows((await sheet("list", { coll: c })).rows || []);
    const s = blob(c);
    const { blobs } = await s.list();
    return (await Promise.all(blobs.map(async (b) => ({ id: b.key, data: await s.get(b.key, { type: "json" }) })))).filter((r) => r.data);
  },
  async all() {
    if (useSheet()) {
      const d = (await sheet("all", { colls: [...COLLS] })).data || {};
      for (const k in d) d[k] = fixRows(d[k]);
      return d;
    }
    const o = {};
    for (const c of COLLS) o[c] = await db.list(c);
    return o;
  },
  async get(c, id) {
    if (useSheet()) {
      if (/^\d{4}-\d{2}-\d{2}$/.test(id)) {
        const r2 = fixRows((await sheet("list", { coll: c })).rows || []).find((x) => x.id === id);
        return r2 ? r2.data : null;
      }
      const r = (await sheet("get", { coll: c, id })).row;
      return r ? r.data : null;
    }
    return await blob(c).get(id, { type: "json" });
  },
  async put(c, id, data, by, summary2) {
    if (useSheet()) {
      await dropVariants(c, id, by);
      await sheet("put", { coll: c, id, data, by, summary: summary2 });
    } else await blob(c).setJSON(id, data);
  },
  async del(c, id, by) {
    if (useSheet()) {
      await dropVariants(c, id, by);
      await sheet("del", { coll: c, id, by });
    } else await blob(c).delete(id);
  }
};
var b64u = (b) => Buffer.from(b).toString("base64url");
function secret() {
  const s = env("VISTA_SESSION_SECRET");
  if (s.length < 16) throw new Error("VISTA_SESSION_SECRET is not set (needs 16+ characters)");
  return s;
}
function sign(s) {
  const p = b64u(JSON.stringify(s));
  return p + "." + b64u(createHmac("sha256", secret()).update(p).digest());
}
function verify(tok) {
  const [p, sig] = String(tok || "").split(".");
  if (!p || !sig) return null;
  const want = createHmac("sha256", secret()).update(p).digest();
  const got = Buffer.from(sig, "base64url");
  if (got.length !== want.length || !timingSafeEqual(got, want)) return null;
  try {
    const s = JSON.parse(Buffer.from(p, "base64url").toString());
    return s.exp > Date.now() && ROLES.includes(s.r) ? s : null;
  } catch {
    return null;
  }
}
var hashPw = (pw, salt = randomBytes(16).toString("hex")) => ({ salt, hash: pbkdf2Sync(pw, salt, 12e4, 32, "sha256").toString("hex") });
function pwOk(pw, u) {
  if (!u?.salt || !u?.hash) return false;
  const h = Buffer.from(hashPw(pw, u.salt).hash, "hex"), w = Buffer.from(u.hash, "hex");
  return h.length === w.length && timingSafeEqual(h, w);
}
function eqStr(a, b) {
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}
var bootUser = () => (env("VISTA_ADMIN_USER") || "admin").toLowerCase();
function session(req) {
  const h = req.headers.get("authorization") || "";
  return h.startsWith("Bearer ") ? verify(h.slice(7)) : null;
}
var pwRule = (p) => p.length >= 8 && /[A-Za-z]/.test(p) && /\d/.test(p);
var publicUser = (id, u) => ({ id, name: u.name || id, role: u.role, active: u.active !== false, email: u.email || "", updatedAt: u.updatedAt || "" });
var pct = (v) => {
  const n = Number(v);
  return Number.isFinite(n) ? Math.max(0, Math.min(100, Math.round(n))) : 0;
};
var str = (v, max) => String(v ?? "").slice(0, max);
function clean(raw) {
  const acts = {};
  if (raw && typeof raw.acts === "object" && raw.acts) {
    for (const [k, v] of Object.entries(raw.acts)) {
      const id = Number(k);
      if (Number.isInteger(id) && id >= 1 && id <= 200) acts[String(id)] = pct(v);
    }
  }
  const menN = Number(raw?.men);
  return {
    acts,
    by: str(raw?.by, 60),
    weather: str(raw?.weather, 40),
    men: raw?.men === "" || raw?.men == null || !Number.isFinite(menN) ? "" : Math.max(0, Math.min(5e3, Math.round(menN))),
    remarks: str(raw?.remarks, 2e3),
    issues: str(raw?.issues, 2e3),
    hz: (() => {
      const h = String(raw?.hz) === "Client (CSTARI)" ? "Client (CPWD)" : String(raw?.hz);
      return HZ.includes(h) ? h : "";
    })(),
    hzh: (() => {
      const h = Number(raw?.hzh);
      return Number.isFinite(h) && h > 0 ? Math.min(24, Math.round(h * 2) / 2) : 0;
    })(),
    savedAt: (/* @__PURE__ */ new Date()).toISOString()
  };
}
var num = (v, lo, hi, dp = 3) => {
  const n = Number(v);
  return v === null || v === "" || !Number.isFinite(n) ? null : Number(Math.max(lo, Math.min(hi, n)).toFixed(dp));
};
function cleanSchedule(raw, id) {
  const s = (v, n) => String(v ?? "").slice(0, n);
  const head = {
    rev: Math.max(0, Math.min(9999, Math.round(Number(raw?.rev)) || 0)),
    note: s(raw?.note, 200),
    by: s(raw?.by, 80),
    savedAt: (/* @__PURE__ */ new Date()).toISOString(),
    finish: DATE.test(String(raw?.finish)) ? String(raw.finish) : "",
    total: Math.max(0, Math.min(1e11, Number(raw?.total) || 0))
  };
  if (id !== "current") return head;
  const wbs = {};
  if (raw?.wbs && typeof raw.wbs === "object") for (const [k, v] of Object.entries(raw.wbs).slice(0, 60)) wbs[s(k, 8)] = s(v, 80);
  const nodes = (Array.isArray(raw?.nodes) ? raw.nodes : []).slice(0, 600).map((x) => ({
    id: Math.round(Number(x?.id)) || 0,
    wbs: s(x?.wbs ?? "1", 8),
    parent: x?.parent == null ? null : Math.round(Number(x.parent)) || null,
    name: s(x?.name, 160),
    dur: Math.max(0, Math.min(2e3, Math.round(Number(x?.dur)) || 0)),
    preds: (Array.isArray(x?.preds) ? x.preds : []).slice(0, 40).filter((p) => Array.isArray(p) && ["FS", "SS", "FF"].includes(p[1])).map((p) => [Math.round(Number(p[0])) || 0, p[1], Math.max(-999, Math.min(999, Math.round(Number(p[2])) || 0))]),
    qty: s(x?.qty, 120),
    cost: Math.max(0, Math.min(1e10, Number(x?.cost) || 0)),
    disc: x?.disc === "E" ? "E" : "C"
  })).filter((n) => n.id > 0);
  return { ...head, nextId: Math.max(0, Math.round(Number(raw?.nextId)) || 0), wbs, nodes };
}
function cleanUpdate(raw, date) {
  const d = (v) => DATE.test(String(v)) ? String(v) : "";
  return {
    dataDate: date,
    mode: raw?.mode === "spi" ? "spi" : "plan",
    finish: d(raw?.finish),
    esFinish: d(raw?.esFinish),
    delay: num(raw?.delay, -1e3, 1e3, 0) ?? 0,
    pct: num(raw?.pct, 0, 100, 2) ?? 0,
    plan: num(raw?.plan, 0, 100, 2) ?? 0,
    spi: num(raw?.spi, 0, 10),
    spit: num(raw?.spit, 0, 10),
    evr: num(raw?.evr, 0, 1e10, 0),
    pvr: num(raw?.pvr, 0, 1e10, 0),
    note: str(raw?.note, 200),
    by: str(raw?.by, 80),
    savedAt: (/* @__PURE__ */ new Date()).toISOString()
  };
}
function cleanPile(raw) {
  const d = (v) => DATE.test(String(v)) ? String(v) : "";
  return {
    p: Array.isArray(raw?.p) ? raw.p.slice(0, 8).map(d) : [],
    cap: d(raw?.cap),
    by: str(raw?.by, 60),
    savedAt: (/* @__PURE__ */ new Date()).toISOString()
  };
}
function summary(c, id, b) {
  if (c === "progress") return [b.by && "by " + b.by, b.weather, b.men !== "" && b.men != null ? b.men + " men" : "", Object.entries(b.acts || {}).map(([k, v]) => k + ":" + v + "%").join(", "), b.issues && "Issues: " + b.issues].filter(Boolean).join(" \xB7 ").slice(0, 900);
  if (c === "piles") {
    const n = (b.p || []).length, d = (b.p || []).filter(Boolean).length;
    return `${id}: ${d}/${n} piles cast${b.cap ? " \xB7 cap cast " + b.cap : ""}${b.by ? " \xB7 " + b.by : ""}`;
  }
  if (c === "schedule") return `Rev ${b.rev} \u2013 ${b.note || ""}${b.finish ? " \xB7 completion " + b.finish : ""}`;
  if (c === "updates") return `Data date ${id} \xB7 delay ${b.delay} d \xB7 ${b.pct}% complete${b.note ? " \xB7 " + b.note : ""}`;
  return "";
}
var vista_default = async (req, context) => {
  const url = new URL(req.url);
  const parts = url.pathname.replace(/^\/api\/?/, "").split("/").filter(Boolean);
  try {
    if (parts[0] === "login" && req.method === "POST") {
      const body = await req.json().catch(() => ({}));
      const u = String(body.username || "").trim().toLowerCase(), pw = String(body.password || "");
      let user = null;
      if (u === bootUser() && env("VISTA_ADMIN_PASSWORD") && eqStr(pw, env("VISTA_ADMIN_PASSWORD"))) user = { name: "Administrator", role: "admin", active: true };
      else if (USER_ID.test(u)) {
        const rec = await db.get("users", u);
        if (rec && rec.active !== false && pwOk(pw, rec)) user = rec;
      }
      if (!user) {
        await new Promise((r) => setTimeout(r, 600));
        return json({ error: "Wrong login ID or password" }, 401);
      }
      const s2 = { u, r: user.role, n: user.name || u, exp: Date.now() + 12 * 36e5 };
      return json({ token: sign(s2), user: { id: u, name: s2.n, role: s2.r, mustChange: !!user.mustChange, builtin: u === bootUser() }, store: useSheet() ? "sheet" : "blobs" });
    }
    const s = session(req);
    if (!s) return json({ error: "Please sign in" }, 401);
    if (parts[0] === "me") return json({ user: { id: s.u, name: s.n, role: s.r, builtin: s.u === bootUser() }, store: useSheet() ? "sheet" : "blobs" });
    if (parts[0] === "password" && req.method === "POST") {
      if (s.u === bootUser()) return json({ error: "The built-in admin password is set in Netlify (VISTA_ADMIN_PASSWORD)." }, 400);
      const body = await req.json().catch(() => ({}));
      const rec = await db.get("users", s.u);
      if (!rec || !pwOk(String(body.old || ""), rec)) return json({ error: "Current password is wrong" }, 400);
      if (!pwRule(String(body.new || ""))) return json({ error: "New password needs 8+ characters with letters and numbers" }, 400);
      const h = hashPw(String(body.new));
      await db.put("users", s.u, { ...rec, ...h, mustChange: false, updatedAt: (/* @__PURE__ */ new Date()).toISOString() }, s.u, "");
      return json({ ok: true });
    }
    if (parts[0] === "users") {
      if (s.r !== "admin") return json({ error: "Only an admin can manage users" }, 403);
      if (req.method === "GET") return json({ users: (await db.list("users")).map((r) => publicUser(r.id, r.data)), builtIn: bootUser() });
      const id2 = String(parts[1] || "").toLowerCase();
      if (!USER_ID.test(id2)) return json({ error: "Login ID: 3\u201340 characters, lowercase letters, numbers, dot, dash or underscore" }, 400);
      if (id2 === bootUser()) return json({ error: "That login ID is reserved for the built-in admin" }, 400);
      if (req.method === "DELETE") {
        if (id2 === s.u) return json({ error: "You cannot delete yourself" }, 400);
        await db.del("users", id2, s.u);
        return json({ ok: true });
      }
      if (req.method === "PUT") {
        const b = await req.json().catch(() => ({}));
        const old = await db.get("users", id2);
        const role = ROLES.includes(b.role) ? b.role : old?.role;
        if (!role) return json({ error: "Choose a role" }, 400);
        const rec = { ...old || {}, name: String(b.name ?? old?.name ?? id2).slice(0, 80), email: String(b.email ?? old?.email ?? "").slice(0, 120), role, active: b.active === void 0 ? old?.active !== false : !!b.active, updatedAt: (/* @__PURE__ */ new Date()).toISOString() };
        if (b.password) {
          if (!pwRule(String(b.password))) return json({ error: "Password needs 8+ characters with letters and numbers" }, 400);
          Object.assign(rec, hashPw(String(b.password)), { mustChange: true });
        }
        if (!rec.hash) return json({ error: "Set a password for a new user" }, 400);
        await db.put("users", id2, rec, s.u, `${rec.name} \xB7 ${rec.role} \xB7 ${rec.active ? "active" : "disabled"}`);
        return json({ ok: true, user: publicUser(id2, rec) });
      }
      return json({ error: "Method not allowed" }, 405);
    }
    if (parts[0] === "snapshot" && req.method === "POST") {
      if (s.r === "client") return json({ error: "Your role cannot sync the sheet" }, 403);
      if (!useSheet()) return json({ ok: true, skipped: "no sheet connected" });
      const text = await req.text();
      if (text.length > 9e5) return json({ error: "Body too large" }, 413);
      let b;
      try {
        b = JSON.parse(text);
      } catch {
        return json({ error: "Invalid JSON" }, 400);
      }
      const cell = (v) => typeof v === "number" && Number.isFinite(v) ? v : typeof v === "boolean" ? v ? "Yes" : "" : String(v ?? "").slice(0, 400);
      const tab = (t) => ({ header: (Array.isArray(t?.header) ? t.header : []).slice(0, 30).map(cell), rows: (Array.isArray(t?.rows) ? t.rows : []).slice(0, 1500).map((r) => (Array.isArray(r) ? r : []).slice(0, 30).map(cell)) });
      const note = String(b?.note || "").slice(0, 120);
      for (const name of ["Activities", "Milestones"]) {
        const t = tab(b?.[name === "Activities" ? "activities" : "milestones"]);
        if (t.header.length) await sheet("table", { name, header: t.header, rows: t.rows, by: s.n, note });
      }
      return json({ ok: true });
    }
    if (parts[0] === "all" && req.method === "GET") return json({ data: await db.all(), user: { id: s.u, name: s.n, role: s.r } });
    const coll = parts[0], id = parts[1];
    if (!COLLS.includes(coll)) return json({ error: "Not found" }, 404);
    if (req.method === "GET") {
      if (id) {
        if (!idOk(coll, id)) return json({ error: "Bad id" }, 400);
        const v = await db.get(coll, id);
        return v ? json({ ...v, date: id }) : json({ error: "Not found" }, 404);
      }
      return json({ entries: (await db.list(coll)).filter((r) => idOk(coll, r.id)).map((r) => ({ ...r.data, date: r.id })) });
    }
    if (!id || !idOk(coll, id)) return json({ error: "Valid id required" }, 400);
    if (!WRITE[s.r].includes(coll)) return json({ error: "Your role (" + s.r + ") cannot change " + coll }, 403);
    if (req.method === "PUT") {
      const text = await req.text();
      if (text.length > (coll === "schedule" ? 45e3 : 4e4)) return json({ error: "Body too large" }, 413);
      let raw;
      try {
        raw = JSON.parse(text);
      } catch {
        return json({ error: "Invalid JSON" }, 400);
      }
      const body = coll === "updates" ? cleanUpdate(raw, id) : coll === "schedule" ? cleanSchedule(raw, id) : coll === "piles" ? cleanPile(raw) : clean(raw);
      if ("by" in body && !body.by) body.by = s.n;
      body.user = s.u;
      await db.put(coll, id, body, s.u, summary(coll, id, body));
      return json({ ok: true, date: id });
    }
    if (req.method === "DELETE") {
      if (s.r === "site") return json({ error: "Site engineers cannot delete entries \u2013 ask the planner or admin" }, 403);
      await db.del(coll, id, s.u);
      return json({ ok: true, date: id });
    }
    return json({ error: "Method not allowed" }, 405);
  } catch (e) {
    return json({ error: String(e?.message || e).slice(0, 300) }, 500);
  }
};
var config = { path: ["/api/*"], method: ["GET", "PUT", "DELETE", "POST"] };
export {
  config,
  vista_default as default
};
