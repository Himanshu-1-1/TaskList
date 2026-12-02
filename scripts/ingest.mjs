#!/usr/bin/env node
// Applies the daily Claude intake to the Supabase task board, then re-ranks the open tasks.
//
//   SUPABASE_URL=... SUPABASE_SERVICE_KEY=... MAIL_KEY=... node scripts/ingest.mjs tasks.sealed.json
//
// The intake is sealed by scripts/make_snapshot.mjs (RSA-OAEP-256 + AES-256-GCM) with scripts/seal_key.pub.pem and
// opened here with MAIL_KEY. Each intake task is added only when none of its ids is already on the board (deleted
// rows included, so a task someone deleted never comes back) and no existing row has the same normalized title.
// A Jira row whose intake copy is done is closed; a Jira due date is kept in step. Then every open task is
// re-ranked by rule (Hemang's choice: re-rank all open tasks each refresh). A given intake is applied once:
// board_meta.refresh.sealed_at records the last one. Node standard library only.
import { constants, createDecipheriv, createPrivateKey, privateDecrypt } from 'node:crypto';
import { readFileSync } from 'node:fs';

const fail = (msg) => {
  console.error('::error::' + msg);
  process.exit(1);
};
const [sealedPath] = process.argv.slice(2);
if (!sealedPath) fail('usage: node scripts/ingest.mjs <tasks.sealed.json>');
const BASE = (process.env.SUPABASE_URL || '').replace(/\/+$/, '');
const KEY = process.env.SUPABASE_SERVICE_KEY || '';
if (!/^https:\/\/[a-z0-9]+\.supabase\.co$/.test(BASE)) fail('SUPABASE_URL is missing or not a supabase.co project URL.');
if (!KEY) fail('SUPABASE_SERVICE_KEY is not set. Add the project secret key as a GitHub Actions secret.');
if (!process.env.MAIL_KEY) fail('MAIL_KEY is not set.');

const loadPrivateKey = (text) => {
  const clean = String(text).replace(/\\n/g, '\n').replace(/\r/g, '');
  const kind = (clean.match(/BEGIN\s+([A-Z ]*?KEY)/) || [])[1] || 'no BEGIN line';
  if (/PUBLIC/.test(kind)) fail('MAIL_KEY holds a PUBLIC key. Paste the private key instead.');
  const body = clean.split('\n').filter((l) => !/BEGIN|END/.test(l)).join('').replace(/[^A-Za-z0-9+/=]/g, '');
  const der = Buffer.from(body, 'base64');
  for (const type of ['pkcs8', 'pkcs1']) {
    try { return createPrivateKey({ key: der, format: 'der', type }); } catch (err) { /* next */ }
  }
  fail(`MAIL_KEY could not be read as an RSA private key (found "${kind}").`);
};

let opened;
try {
  const box = JSON.parse(readFileSync(sealedPath, 'utf8'));
  if (box.v !== 1 || box.alg !== 'RSA-OAEP-256+A256GCM') throw new Error('unknown sealed format');
  const dataKey = privateDecrypt({ key: loadPrivateKey(process.env.MAIL_KEY), padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' }, Buffer.from(box.key, 'base64'));
  const raw = Buffer.from(box.data, 'base64');
  const d = createDecipheriv('aes-256-gcm', dataKey, Buffer.from(box.iv, 'base64'));
  d.setAuthTag(raw.subarray(raw.length - 16));
  opened = JSON.parse(Buffer.concat([d.update(raw.subarray(0, raw.length - 16)), d.final()]).toString('utf8'));
} catch (err) {
  fail(`${sealedPath} could not be opened: ${err.message}`);
}
const intake = Array.isArray(opened.datasets?.tasks) ? opened.datasets.tasks : [];
const meta = (opened.datasets?.board_meta || [])[0] || {};
const sealedAt = String(opened.sealed_at || '');

const headers = { apikey: KEY, 'Content-Type': 'application/json' };
if (KEY.split('.').length === 3) headers.Authorization = `Bearer ${KEY}`;
const api = async (method, path, body, prefer) => {
  const res = await fetch(`${BASE}/rest/v1/${path}`, { method, headers: { ...headers, ...(prefer ? { Prefer: prefer } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  if (!res.ok) fail(`Supabase ${method} ${path.split('?')[0]} failed (HTTP ${res.status}): ${text.slice(0, 300)}`);
  return text ? JSON.parse(text) : null;
};

const prevMeta = await api('GET', 'board_meta?key=eq.refresh&select=value');
const prev = prevMeta[0]?.value || {};
const force = process.env.FORCE === '1';
if (!force && sealedAt && prev.sealed_at === sealedAt) {
  console.log(`Intake sealed ${sealedAt} was already applied; nothing to do.`);
  process.exit(0);
}

const COLS = ['id', 'title', 'source', 'status', 'priority', 'rank', 'due', 'raised', 'from_label', 'from_url', 'notes', 'ids', 'done_at', 'updated_by'];
const pick = (t) => Object.fromEntries(COLS.map((k) => [k, t[k] ?? null]));
const board = await api('GET', `tasks?select=${COLS.join(',')}&limit=5000`);
const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
const knownIds = new Set();
const byId = new Map();
const titles = new Set();
for (const t of board) {
  byId.set(t.id, t);
  knownIds.add(t.id);
  (t.ids || []).forEach((x) => knownIds.add(x));
  titles.add(norm(t.title));
}

const adds = [];
const changes = new Map();
let closed = 0;
let dueMoved = 0;
for (const t of intake) {
  const ids = [t.id, ...(t.ids || [])];
  const hit = ids.find((x) => knownIds.has(x));
  if (hit) {
    const row = byId.get(hit) || board.find((r) => (r.ids || []).includes(hit));
    if (row && t.source === 'Jira' && row.status !== 'deleted') {
      const next = changes.get(row.id) || { ...row };
      if (t.status === 'done' && row.status !== 'done') { next.status = 'done'; next.done_at = new Date().toISOString(); next.notes = [row.notes, `Closed in Jira ${new Date().toISOString().slice(0, 10)}.`].filter(Boolean).join(' '); closed++; }
      if (t.due && t.due !== row.due) { next.due = t.due; dueMoved++; }
      if (next.status !== row.status || next.due !== row.due) changes.set(row.id, next);
    }
    continue;
  }
  if (titles.has(norm(t.title))) continue;
  const row = pick({ ...t, updated_by: 'claude' });
  if (row.status === 'deleted') continue;
  adds.push(row);
  ids.forEach((x) => knownIds.add(x));
  titles.add(norm(t.title));
}

// Rule-based re-rank of every open task.
const istToday = new Date(Date.now() + 5.5 * 3600e3).toISOString().slice(0, 10);
const days = (d) => Math.round((Date.parse(d) - Date.parse(istToday)) / 86400e3);
const all = [...board.map((r) => changes.get(r.id) || r), ...adds];
const OPEN = ['todo', 'doing', 'blocked'];
let reprioritized = 0;
for (const r of all) {
  if (!OPEN.includes(r.status) || !r.due) continue;
  const n = days(r.due);
  let p = r.priority;
  if (n < -30) p = r.priority; else if (n <= 7) p = 1; else if (n <= 21) p = 2; else p = 3;
  if (p !== r.priority) { r.priority = p; reprioritized++; if (!adds.includes(r)) changes.set(r.id, r); }
}
let reranked = 0;
for (const lane of OPEN) {
  const list = all.filter((r) => r.status === lane).sort((a, b) =>
    (a.priority - b.priority) || ((a.due || '9999') < (b.due || '9999') ? -1 : (a.due || '9999') > (b.due || '9999') ? 1 : 0) ||
    ((a.raised || '9999') < (b.raised || '9999') ? -1 : (a.raised || '9999') > (b.raised || '9999') ? 1 : 0) || a.id.localeCompare(b.id));
  list.forEach((r, i) => {
    const rank = (i + 1) * 10;
    if (r.rank !== rank) { r.rank = rank; if (!adds.includes(r)) { changes.set(r.id, r); reranked++; } }
  });
}

if (adds.length) await api('POST', 'tasks', adds, 'return=minimal');
const updates = [...changes.values()].map(pick);
for (let i = 0; i < updates.length; i += 200) await api('POST', 'tasks?on_conflict=id', updates.slice(i, i + 200), 'resolution=merge-duplicates,return=minimal');
await api('POST', 'board_meta?on_conflict=key', [{ key: 'refresh', value: { sealed_at: sealedAt, last_refreshed: meta.last_refreshed || null, applied_at: new Date().toISOString(), added: adds.length, closed, reprioritized } }], 'resolution=merge-duplicates,return=minimal');
console.log(`Intake ${sealedAt}: ${intake.length} received, ${adds.length} added, ${closed} closed from Jira, ${dueMoved} due dates moved, ${reprioritized} priorities changed, ${reranked} ranks changed.`);
