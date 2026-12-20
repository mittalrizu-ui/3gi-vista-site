// 3Gi Vista API on the VPS – runs the same handler that used to run as a Netlify function.
import http from 'node:http';
globalThis.Netlify = { env: { get: (k) => process.env[k] } };
const { default: handler } = await import('./vista.bundle.mjs');
const PORT = Number(process.env.PORT || 8091);
http.createServer(async (req, res) => {
  try {
    let body;
    if (req.method !== 'GET' && req.method !== 'HEAD') { const ch = []; let n = 0; for await (const c of req) { n += c.length; if (n > 12_000_000) { res.writeHead(413); return res.end('{"error":"Too large"}'); } ch.push(c); } body = Buffer.concat(ch); }
    const url = 'https://' + (req.headers['x-forwarded-host'] || req.headers.host || 'localhost') + req.url;
    const headers = new Headers(); for (const [k, v] of Object.entries(req.headers)) if (v != null) headers.set(k, Array.isArray(v) ? v.join(', ') : v);
    const r = await handler(new Request(url, { method: req.method, headers, body }), { ip: req.headers['x-real-ip'] || req.socket.remoteAddress });
    const out = {}; r.headers.forEach((v, k) => { out[k] = v; });
    res.writeHead(r.status, out); res.end(Buffer.from(await r.arrayBuffer()));
  } catch (e) { console.error(e); res.writeHead(500, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: String(e?.message || e).slice(0, 200) })); }
}).listen(PORT, () => console.log('vista api on', PORT));
