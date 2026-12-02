#!/usr/bin/env node
// Applies the daily Claude intake (Himanshu's feed: meetings, dashboard work, Telegram, Chief of Staff) to the team
// board. New tasks land in TLS Tasks at the bottom of their column, assigned to the team member the intake names
// (hemang, mack, himanshu, shruti or bilal; Himanshu when it names nobody).
//
//   SUPABASE_URL=... SUPABASE_SERVICE_KEY=... MAIL_KEY=... node scripts/ingest.mjs tasks.sealed.json
//
// The intake is sealed by scripts/make_snapshot.mjs (RSA-OAEP-256 + AES-256-GCM) with scripts/seal_key.pub.pem and
// opened here with MAIL_KEY. A task is added only when none of its ids is already on the board (an item's key or
// source ids, deleted items included, so a task someone deleted never comes back) and no item in the space has the
// same normalized title. Open feed items with a due date get their priority from it (due within 7 days: Highest,
// within 21: High, later: Medium); items the team created or imported keep the priority people gave them. A given
// intake is applied once: board_meta.refresh.sealed_at records the last one (FORCE=1 applies it again).
// Node standard library only.
import { constants, createDecipheriv, createPrivateKey, privateDecrypt } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { rankSpread } from './rank.mjs';

const SPACE = 'TT';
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

const headers = { apikey: KEY, 'Content-Type': 'application/json', 'x-tl-source': 'feed' };
if (KEY.split('.').length === 3) headers.Authorization = `Bearer ${KEY}`;
const api = async (method, path, body, prefer) => {
  const res = await fetch(`${BASE}/rest/v1/${path}`, { method, headers: { ...headers, ...(prefer ? { Prefer: prefer } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  if (!res.ok) fail(`Supabase ${method} ${path.split('?')[0]} failed (HTTP ${res.status}): ${text.slice(0, 300)}`);
  return text ? JSON.parse(text) : null;
};
const all = async (path) => {
  const rows = [];
  for (let off = 0; ; off += 1000) {
    const page = await api('GET', `${path}&limit=1000&offset=${off}`);
    rows.push(...page);
    if (page.length < 1000) return rows;
  }
};

const prev = (await api('GET', 'board_meta?key=eq.refresh&select=value'))[0]?.value || {};
if (process.env.FORCE !== '1' && sealedAt && prev.sealed_at === sealedAt) {
  console.log(`Intake sealed ${sealedAt} was already applied; nothing to do.`);
  process.exit(0);
}

const statuses = await api('GET', `statuses?select=id,name,category,position&space_id=eq.${SPACE}&order=position`);
const types = await api('GET', `work_types?select=id,name,level&space_id=eq.${SPACE}`);
if (!statuses.length || !types.length) fail(`Space ${SPACE} has no statuses or work types yet. Run the Jira import first.`);
const byName = (n) => statuses.find((s) => s.name.toLowerCase() === n)?.id;
const firstOf = (cat) => statuses.find((s) => s.category === cat)?.id;
const STATUS = { todo: byName('to do') || firstOf('todo'), doing: byName('in progress') || firstOf('doing'), blocked: byName('hold/impediment') || firstOf('doing'), done: byName('done') || firstOf('done') };
const taskType = (types.find((t) => t.name.toLowerCase() === 'task') || types.find((t) => t.level === 0) || types[0]).id;
const team = new Map((await api('GET', 'people?select=id,name_key&name_key=in.(hemang,mack,himanshu,shruti,bilal)')).map((p) => [p.name_key, p.id]));
const assigneeOf = (t) => team.get(String(t.assignee || '').toLowerCase()) || team.get('himanshu') || null;

const items = await all('items?select=id,space_id,key,title,source,source_ids,status_id,priority,due_date,rank,deleted_at&order=id');
const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
const known = new Set();
const titles = new Set();
for (const r of items) {
  known.add(r.key);
  (r.source_ids || []).forEach((x) => known.add(x));
  if (r.space_id === SPACE) titles.add(norm(r.title));
}

const fresh = [];
for (const t of intake) {
  const ids = [...new Set([t.id, ...(t.ids || [])].filter(Boolean).map(String))];
  if (!ids.length || ids.some((x) => known.has(x)) || titles.has(norm(t.title)) || t.status === 'deleted') continue;
  ids.forEach((x) => known.add(x));
  titles.add(norm(t.title));
  fresh.push({ t, ids });
}
const lastRank = items.filter((r) => r.space_id === SPACE).map((r) => r.rank).sort().at(-1) || '';
const ranks = rankSpread(fresh.length, lastRank);
const adds = fresh.map(({ t, ids }, n) => ({
  space_id: SPACE,
  type_id: taskType,
  title: String(t.title).slice(0, 1000),
  description: t.notes ? String(t.notes).slice(0, 100000) : null,
  status_id: STATUS[t.status] || STATUS.todo,
  priority: [1, 2, 3].includes(Number(t.priority)) ? Number(t.priority) : 3,
  assignee_id: assigneeOf(t),
  due_date: t.due || null,
  rank: ranks[n],
  fields: Object.fromEntries([['Source', t.source], ['From', t.from_label], ['Link', t.from_url]].filter(([, v]) => v)),
  source: 'feed',
  source_ids: ids,
}));
if (adds.length) await api('POST', 'items', adds, 'return=minimal');

const istToday = new Date(Date.now() + 5.5 * 3600e3).toISOString().slice(0, 10);
const days = (d) => Math.round((Date.parse(d) - Date.parse(istToday)) / 86400e3);
const openIds = new Set(statuses.filter((s) => s.category !== 'done').map((s) => s.id));
let reprioritized = 0;
for (const r of items) {
  if (r.source !== 'feed' || r.deleted_at || !r.due_date || !openIds.has(r.status_id)) continue;
  const n = days(r.due_date);
  if (n < -30) continue;
  const p = n <= 7 ? 1 : n <= 21 ? 2 : 3;
  if (p !== r.priority) {
    await api('PATCH', `items?id=eq.${r.id}`, { priority: p }, 'return=minimal');
    reprioritized++;
  }
}

await api('POST', 'board_meta?on_conflict=key', [{ key: 'refresh', value: { sealed_at: sealedAt, last_refreshed: meta.last_refreshed || null, applied_at: new Date().toISOString(), added: adds.length, reprioritized } }], 'resolution=merge-duplicates,return=minimal');
console.log(`Intake ${sealedAt}: ${intake.length} received, ${adds.length} added to ${SPACE}, ${reprioritized} priorities changed.`);
