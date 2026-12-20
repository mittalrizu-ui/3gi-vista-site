// Minimal file-based stand-in for @netlify/blobs (only used when no Google Sheet is configured).
import fs from 'node:fs'; import path from 'node:path';
const ROOT = process.env.DATA_DIR ? path.join(process.env.DATA_DIR, 'blobs') : '/data/blobs';
export function getStore({ name }) {
  const dir = path.join(ROOT, name.replace(/[^a-z0-9_-]/gi, '_')); fs.mkdirSync(dir, { recursive: true });
  const f = (k) => path.join(dir, encodeURIComponent(k) + '.json');
  return {
    async list() { return { blobs: fs.readdirSync(dir).filter((n) => n.endsWith('.json')).map((n) => ({ key: decodeURIComponent(n.slice(0, -5)) })) }; },
    async get(k) { try { return JSON.parse(fs.readFileSync(f(k), 'utf8')); } catch { return null; } },
    async setJSON(k, v) { fs.writeFileSync(f(k), JSON.stringify(v)); },
    async delete(k) { try { fs.unlinkSync(f(k)); } catch {} },
  };
}
