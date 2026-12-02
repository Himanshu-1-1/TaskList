#!/usr/bin/env node
// Builds the sealed task snapshot from the claude.ai board's database export.
//
//   node scripts/make_snapshot.mjs <docs.json> <out.sealed.json> "<last refreshed text>"
//
// <docs.json> is a JSON array of candidate tasks, each either a task object or {id, data}. `assignee` is a team first
// name (hemang, mack, himanshu, shruti, bilal; anything else becomes himanshu). Only the
// fields the page shows are kept (WHITELIST), every value is type-checked, links must be https, and the result is
// sealed with scripts/seal_key.pub.pem through scripts/seal.mjs, so nothing readable ever reaches a branch.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const fail = (msg) => {
  console.error('::error::' + msg);
  process.exit(1);
};
const [inPath, outPath, refreshed] = process.argv.slice(2);
if (!inPath || !outPath) fail('usage: node scripts/make_snapshot.mjs <docs.json> <out.sealed.json> "<last refreshed text>"');

const STATUS = new Set(['todo', 'doing', 'blocked', 'done']);
const SOURCES = new Set(['Meeting', 'Dashboard', 'Jira', 'Telegram', 'Chief of Staff', 'Manual']);
const TEAM = new Set(['hemang', 'mack', 'himanshu', 'shruti', 'bilal']);
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const str = (v, max) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : null);
const date = (v) => (typeof v === 'string' && DATE.test(v) ? v : null);
const stamp = (v) => (typeof v === 'string' && !Number.isNaN(Date.parse(v)) ? new Date(v).toISOString() : null);
const https = (v) => (typeof v === 'string' && /^https:\/\/[^\s"'<>]+$/.test(v) ? v : null);

let docs;
try {
  docs = JSON.parse(readFileSync(inPath, 'utf8'));
} catch (err) {
  fail(`${inPath}: ${err.message}`);
}
if (!Array.isArray(docs) || !docs.length) fail(`${inPath} must hold a non-empty JSON array`);

const seen = new Set();
const tasks = [];
for (const doc of docs) {
  const t = doc && typeof doc.data === 'object' && doc.data ? { ...doc.data, id: doc.id } : doc;
  const id = str(t && t.id, 120);
  const title = str(t && t.title, 600);
  if (!id || !title) fail(`a task is missing its id or title: ${JSON.stringify(doc).slice(0, 200)}`);
  if (seen.has(id)) fail(`task id ${id} appears twice`);
  seen.add(id);
  const priority = [1, 2, 3].includes(Number(t.priority)) ? Number(t.priority) : 3;
  tasks.push({
    id,
    title,
    assignee: TEAM.has(String(t.assignee || '').toLowerCase()) ? String(t.assignee).toLowerCase() : 'himanshu',
    source: SOURCES.has(t.source) ? t.source : 'Manual',
    status: STATUS.has(t.status) ? t.status : 'todo',
    priority,
    rank: Number.isFinite(Number(t.rank)) ? Number(t.rank) : 1e9,
    due: date(t.due),
    raised: date(t.raised),
    from_label: str(t.from_label, 160),
    from_url: https(t.from_url),
    notes: str(t.notes, 2000),
    ids: Array.isArray(t.ids) ? t.ids.map((x) => str(x, 80)).filter(Boolean).slice(0, 12) : [],
    done_at: stamp(t.done_at),
    updated_at: stamp(t.updated_at),
  });
}

const tmp = mkdtempSync(join(tmpdir(), 'tasks-'));
try {
  writeFileSync(join(tmp, 'tasks.json'), JSON.stringify(tasks));
  writeFileSync(join(tmp, 'meta.json'), JSON.stringify([{ last_refreshed: str(refreshed, 80), synced_at: new Date().toISOString(), open: tasks.filter((t) => t.status !== 'done').length }]));
  execFileSync(process.execPath, [join(here, 'seal.mjs'), join(here, 'seal_key.pub.pem'), outPath, `tasks=${join(tmp, 'tasks.json')}`, `board_meta=${join(tmp, 'meta.json')}`], { stdio: 'inherit' });
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
console.log(`Snapshot: ${tasks.length} tasks, ${tasks.filter((t) => t.status !== 'done').length} open.`);
