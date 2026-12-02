#!/usr/bin/env node
// Imports Jira Cloud spaces into the TaskList v2 tables (supabase/schema_v2.sql), then moves the daily-feed tasks
// from the old public.tasks table into TLS Tasks. Safe to re-run: every row has an id derived from its Jira id, an
// item already in the board is rewritten only when Jira changed it since the last run, its board rank and any
// deletion made on the board are kept, and attachments already copied are skipped.
//
//   JIRA_BASE=https://akhanitexas.atlassian.net JIRA_EMAIL=... JIRA_API_TOKEN=... JIRA_SPACES=TT,QT,CAN \
//   SUPABASE_URL=https://<ref>.supabase.co SUPABASE_SERVICE_KEY=... node scripts/jira_import.mjs
//
// Reads Jira only through its public REST API v3 with the importing person's own token. Node 22 standard library.
import { createHash } from 'node:crypto';
import { rankSpread } from './rank.mjs';

const fail = (msg) => {
  console.error('::error::' + msg);
  process.exit(1);
};
const JIRA = (process.env.JIRA_BASE || '').replace(/\/+$/, '');
const EMAIL = process.env.JIRA_EMAIL || '';
const TOKEN = process.env.JIRA_API_TOKEN || '';
const SPACE_KEYS = (process.env.JIRA_SPACES || 'TT,QT,CAN').split(',').map((s) => s.trim().toUpperCase()).filter(Boolean);
const BASE = (process.env.SUPABASE_URL || '').replace(/\/+$/, '');
const KEY = process.env.SUPABASE_SERVICE_KEY || '';
const FEED_SPACE = 'TT';
if (!/^https:\/\/[a-z0-9-]+\.atlassian\.net$/.test(JIRA)) fail('JIRA_BASE must be your https://<site>.atlassian.net address.');
if (!EMAIL || !TOKEN) fail('JIRA_EMAIL and JIRA_API_TOKEN must be set. Add the token as the JIRA_API_TOKEN Actions secret.');
if (!/^https:\/\/[a-z0-9]+\.supabase\.co$/.test(BASE)) fail('SUPABASE_URL is missing or not a supabase.co project URL.');
if (!KEY) fail('SUPABASE_SERVICE_KEY is not set.');
if (!SPACE_KEYS.every((k) => /^[A-Z][A-Z0-9]{1,9}$/.test(k))) fail('JIRA_SPACES must be comma-separated space keys like TT,QT,CAN.');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const uid = (...parts) => {
  const h = createHash('sha1').update('tasklist:' + parts.join(':')).digest();
  h[6] = (h[6] & 0x0f) | 0x50;
  h[8] = (h[8] & 0x3f) | 0x80;
  const x = h.subarray(0, 16).toString('hex');
  return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20)}`;
};
const clip = (s, n) => (s == null ? null : String(s).slice(0, n));
const day = (v) => (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}/.test(v) ? v.slice(0, 10) : null);
const stamp = (v) => (v && !Number.isNaN(Date.parse(v)) ? new Date(v).toISOString() : null);

// Jira --------------------------------------------------------------------------------------------------------------
const jiraHeaders = { Authorization: 'Basic ' + Buffer.from(`${EMAIL}:${TOKEN}`).toString('base64'), Accept: 'application/json' };
async function jiraFetch(path, init = {}, raw = false) {
  for (let attempt = 0; attempt < 7; attempt++) {
    let res;
    try {
      res = await fetch(JIRA + path, { ...init, headers: { ...jiraHeaders, ...(init.body ? { 'Content-Type': 'application/json' } : {}), ...(init.headers || {}) } });
    } catch (err) {
      await sleep(1000 * 2 ** attempt);
      continue;
    }
    if (res.status === 429 || res.status >= 500) {
      const wait = Number(res.headers.get('retry-after')) || 2 ** attempt;
      await sleep(Math.min(wait, 60) * 1000);
      continue;
    }
    if (res.status === 401 || res.status === 403) fail(`Jira refused the token (HTTP ${res.status}). Check JIRA_EMAIL and the JIRA_API_TOKEN secret.`);
    if (!res.ok) fail(`Jira ${init.method || 'GET'} ${path.split('?')[0]} failed (HTTP ${res.status}): ${(await res.text()).slice(0, 300)}`);
    return raw ? res : res.json();
  }
  fail(`Jira ${path.split('?')[0]} kept failing after retries.`);
}
async function pool(items, size, fn) {
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(size, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      await fn(items[i], i);
    }
  }));
}

// Supabase ----------------------------------------------------------------------------------------------------------
const sbHeaders = { apikey: KEY, 'Content-Type': 'application/json', 'x-tl-source': 'jira' };
if (KEY.split('.').length === 3) sbHeaders.Authorization = `Bearer ${KEY}`;
async function sb(method, path, body, prefer) {
  for (let attempt = 0; attempt < 5; attempt++) {
    const res = await fetch(`${BASE}/rest/v1/${path}`, { method, headers: { ...sbHeaders, ...(prefer ? { Prefer: prefer } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await res.text();
    if (res.status >= 500 || res.status === 429) { await sleep(1000 * 2 ** attempt); continue; }
    if (res.status === 404 && /relation .* does not exist|Could not find the table/i.test(text)) return null;
    if (!res.ok) fail(`Supabase ${method} ${path.split('?')[0]} failed (HTTP ${res.status}): ${text.slice(0, 400)}`);
    return text ? JSON.parse(text) : null;
  }
  fail(`Supabase ${path.split('?')[0]} kept failing after retries.`);
}
async function sbAll(path) {
  const rows = [];
  for (let off = 0; ; off += 1000) {
    const page = await sb('GET', `${path}${path.includes('?') ? '&' : '?'}limit=1000&offset=${off}`);
    if (!page) return null;
    rows.push(...page);
    if (page.length < 1000) return rows;
  }
}
async function upsert(table, rows, conflict = 'id', ignore = false) {
  for (let i = 0; i < rows.length; i += 400) {
    await sb('POST', `${table}?on_conflict=${conflict}`, rows.slice(i, i + 400), `resolution=${ignore ? 'ignore' : 'merge'}-duplicates,return=minimal`);
  }
}
async function upload(path, bytes, mime) {
  const headers = { apikey: KEY, 'Content-Type': mime || 'application/octet-stream', 'x-upsert': 'true' };
  if (KEY.split('.').length === 3) headers.Authorization = `Bearer ${KEY}`;
  const url = `${BASE}/storage/v1/object/attachments/${path.split('/').map(encodeURIComponent).join('/')}`;
  for (let attempt = 0; attempt < 5; attempt++) {
    const res = await fetch(url, { method: 'POST', headers, body: bytes });
    if (res.ok) return;
    const text = await res.text();
    if (res.status >= 500 || res.status === 429) { await sleep(1000 * 2 ** attempt); continue; }
    fail(`Storage upload of ${path} failed (HTTP ${res.status}): ${text.slice(0, 300)}`);
  }
  fail(`Storage upload of ${path} kept failing.`);
}

// Atlassian Document Format to plain text ---------------------------------------------------------------------------
function adf(node) {
  if (node == null) return '';
  if (typeof node === 'string') return node;
  const kids = (n) => (n.content || []).map(adf).join('');
  switch (node.type) {
    case 'doc': return (node.content || []).map(adf).join('').replace(/\n{3,}/g, '\n\n').trim();
    case 'paragraph': return kids(node) + '\n\n';
    case 'heading': return '#'.repeat(node.attrs?.level || 1) + ' ' + kids(node) + '\n\n';
    case 'text': {
      const link = (node.marks || []).find((m) => m.type === 'link')?.attrs?.href;
      return link && link !== node.text ? `${node.text} (${link})` : node.text || '';
    }
    case 'hardBreak': return '\n';
    case 'bulletList': return (node.content || []).map((li) => '- ' + adf(li).trim().replace(/\n/g, '\n  ')).join('\n') + '\n\n';
    case 'orderedList': return (node.content || []).map((li, i) => `${i + 1}. ` + adf(li).trim().replace(/\n/g, '\n   ')).join('\n') + '\n\n';
    case 'taskList': return (node.content || []).map((t) => `[${t.attrs?.state === 'DONE' ? 'x' : ' '}] ` + adf(t).trim()).join('\n') + '\n\n';
    case 'listItem': case 'taskItem': return kids(node);
    case 'codeBlock': return '```\n' + kids(node) + '\n```\n\n';
    case 'blockquote': return kids(node).trim().split('\n').map((l) => '> ' + l).join('\n') + '\n\n';
    case 'rule': return '---\n\n';
    case 'mention': return node.attrs?.text ? (node.attrs.text.startsWith('@') ? node.attrs.text : '@' + node.attrs.text) : '@someone';
    case 'emoji': return node.attrs?.text || node.attrs?.shortName || '';
    case 'inlineCard': case 'blockCard': case 'embedCard': return (node.attrs?.url || '') + (node.type === 'inlineCard' ? '' : '\n\n');
    case 'date': return node.attrs?.timestamp ? new Date(Number(node.attrs.timestamp)).toISOString().slice(0, 10) : '';
    case 'status': return `[${node.attrs?.text || ''}]`;
    case 'mediaSingle': case 'mediaGroup': return '[attachment]\n\n';
    case 'media': return '';
    case 'table': return (node.content || []).map((row) => (row.content || []).map((c) => adf(c).trim().replace(/\n+/g, ' ')).join(' | ')).join('\n') + '\n\n';
    case 'panel': case 'expand': case 'nestedExpand': return (node.attrs?.title ? node.attrs.title + '\n' : '') + kids(node);
    default: return kids(node);
  }
}
const textOf = (v) => (v && typeof v === 'object' && v.type === 'doc' ? adf(v) : typeof v === 'string' ? v.trim() : '');

// Custom field values ------------------------------------------------------------------------------------------------
const SKIP_FIELD = /^(rank|development|start date|team|sprint|flagged|issue color|epic (color|status|name|link)|parent link|parent|vulnerability|request participants|approvals|satisfaction.*|time to .*|\[chart\].*|story point.*|target (start|end)|category|design|atlassian project.*|goals|locked forms|open forms|submitted forms|total forms|restrict to|sentiment|organizations|request language|request type|customer request type|change .*|work category|project overview.*|focus areas|due date|status category changed|last viewed|work type|team name|compass)$/i;
function fieldValue(v) {
  if (v == null) return null;
  if (typeof v === 'string') return v.trim() ? v.trim().slice(0, 5000) : null;
  if (typeof v === 'number' || typeof v === 'boolean') return v;
  if (Array.isArray(v)) {
    const parts = v.map(fieldValue).filter((x) => x != null && x !== '');
    return parts.length ? parts.join(', ').slice(0, 5000) : null;
  }
  if (typeof v === 'object') {
    if (v.type === 'doc') return textOf(v) || null;
    if (v.displayName) return String(v.displayName);
    if (v.value != null) return String(v.value) + (v.child?.value ? ` / ${v.child.value}` : '');
    if (v.name) return String(v.name);
  }
  return null;
}

// Run ---------------------------------------------------------------------------------------------------------------
const started = Date.now();
const log = (m) => console.log(`[${Math.round((Date.now() - started) / 1000)}s] ${m}`);

const fieldList = await jiraFetch('/rest/api/3/field');
const fieldName = new Map(fieldList.map((f) => [f.id, f.name]));
const rankField = fieldList.find((f) => f.name === 'Rank' && f.custom)?.id || null;
const startField = fieldList.find((f) => /^start date$/i.test(f.name))?.id || null;

// People: every Jira account is merged by the first word of its name, so duplicate accounts become one person.
const accounts = new Map();
for (let start = 0; ; start += 100) {
  const page = await jiraFetch(`/rest/api/3/users/search?startAt=${start}&maxResults=100`);
  for (const u of page) accounts.set(u.accountId, { id: u.accountId, name: u.displayName || 'Unknown', type: u.accountType });
  if (page.length < 100) break;
}
const seeAccount = (u) => {
  if (u?.accountId && !accounts.has(u.accountId)) accounts.set(u.accountId, { id: u.accountId, name: u.displayName || 'Unknown', type: u.accountType });
  return u?.accountId || null;
};
const nameKey = (name) => (String(name).toLowerCase().match(/[a-z]+/) || [''])[0];

const spaces = [];
const statusRows = [];
const typeRows = [];
const statusId = new Map();
const typeId = new Map();
const typeLevel = new Map();
const ORDER = ['to do', 'new/draft', 'in progress', 'ongoing', 'blocked', 'hold/impediment', 'done', 'onboarded', 'not doing', 'not needed', 'trf to mgmt', 'rejected', 'withdrawn', 'closed lost'];
const CAT = { new: 'todo', indeterminate: 'doing', done: 'done', undefined: 'todo' };
for (const [pos, key] of SPACE_KEYS.entries()) {
  const p = await jiraFetch(`/rest/api/3/project/${key}?expand=issueTypes`);
  spaces.push({ id: key, name: clip(p.name, 80) || key, position: pos });
  for (const t of p.issueTypes || []) {
    const id = uid('type', key, t.name.toLowerCase());
    const level = Math.max(-1, Math.min(3, Number(t.hierarchyLevel ?? (t.subtask ? -1 : 0))));
    if (!typeId.has(`${key}|${t.name.toLowerCase()}`)) {
      typeId.set(`${key}|${t.name.toLowerCase()}`, id);
      typeLevel.set(id, level);
      typeRows.push({ id, space_id: key, name: clip(t.name, 60), level });
    }
  }
  const byType = await jiraFetch(`/rest/api/3/project/${key}/statuses`);
  const seen = new Map();
  for (const t of byType) for (const s of t.statuses) if (!seen.has(s.name.toLowerCase())) seen.set(s.name.toLowerCase(), { name: s.name, cat: CAT[s.statusCategory?.key] || 'todo' });
  const catRank = { todo: 0, doing: 1, done: 2 };
  const list = [...seen.values()].sort((a, b) => catRank[a.cat] - catRank[b.cat] ||
    ((ORDER.indexOf(a.name.toLowerCase()) + 1 || 99) - (ORDER.indexOf(b.name.toLowerCase()) + 1 || 99)));
  list.forEach((s, i) => {
    const id = uid('status', key, s.name.toLowerCase());
    statusId.set(`${key}|${s.name.toLowerCase()}`, id);
    statusRows.push({ id, space_id: key, name: clip(s.name, 60), category: s.cat, position: i });
  });
}
log(`Spaces ${SPACE_KEYS.join(', ')}: ${statusRows.length} statuses, ${typeRows.length} work types.`);

// Issues
const issues = [];
for (const key of SPACE_KEYS) {
  let token;
  do {
    const page = await jiraFetch('/rest/api/3/search/jql', { method: 'POST', body: JSON.stringify({ jql: `project = "${key}" ORDER BY key ASC`, maxResults: 100, nextPageToken: token, fields: ['*all'] }) });
    for (const i of page.issues || []) issues.push({ ...i, space: key });
    token = page.nextPageToken;
  } while (token);
}
log(`Read ${issues.length} work items from Jira.`);
const inSet = new Map(issues.map((i) => [i.id, i]));
for (const i of issues) [i.fields.assignee, i.fields.reporter, i.fields.creator].forEach(seeAccount);

// Comments that did not come inline
await pool(issues, 4, async (i) => {
  const c = i.fields.comment || { comments: [], total: 0 };
  if ((c.comments || []).length >= (c.total || 0)) { i.allComments = c.comments || []; return; }
  const all = [];
  for (let start = 0; ; start += 100) {
    const page = await jiraFetch(`/rest/api/3/issue/${i.id}/comment?startAt=${start}&maxResults=100`);
    all.push(...(page.comments || []));
    if (start + 100 >= page.total) break;
  }
  i.allComments = all;
});
// Change history
await pool(issues, 4, async (i) => {
  const all = [];
  for (let start = 0; ; start += 100) {
    const page = await jiraFetch(`/rest/api/3/issue/${i.id}/changelog?startAt=${start}&maxResults=100`);
    all.push(...(page.values || []));
    if (page.isLast !== false || !(page.values || []).length) break;
  }
  i.history = all;
});
for (const i of issues) {
  i.allComments.forEach((c) => seeAccount(c.author));
  i.history.forEach((h) => seeAccount(h.author));
  (i.fields.attachment || []).forEach((a) => seeAccount(a.author));
}
log(`Read comments and change history.`);

// Build people, reusing anyone already on the board (linked logins keep their row).
const existingPeople = (await sbAll('people?select=id,name_key,jira_ids')) || fail('The people table is missing. Run supabase/schema_v2.sql first.');
const groups = new Map();
for (const a of accounts.values()) {
  const k = nameKey(a.name);
  const gk = k.length >= 3 ? k : `acct:${a.id}`;
  if (!groups.has(gk)) groups.set(gk, []);
  groups.get(gk).push(a);
}
const personOf = new Map();
const peopleRows = [];
const titleCase = (s) => (s === s.toLowerCase() ? s.replace(/\b[a-z]/g, (c) => c.toUpperCase()) : s);
for (const [gk, list] of groups) {
  const ids = list.map((a) => a.id).sort();
  const display = titleCase(list.map((a) => a.name.replace(/[._]+/g, ' ').replace(/\d+$/, '').trim()).sort((x, y) => (y.includes(' ') - x.includes(' ')) || y.length - x.length)[0] || 'Unknown').slice(0, 120);
  const found = existingPeople.find((p) => p.jira_ids?.some((j) => ids.includes(j))) || (!gk.startsWith('acct:') && existingPeople.find((p) => p.name_key === gk));
  const id = found?.id || uid('person', gk);
  const jiraIds = [...new Set([...(found?.jira_ids || []), ...ids])];
  peopleRows.push({ id, display_name: display, name_key: gk.startsWith('acct:') ? null : gk, jira_ids: jiraIds });
  ids.forEach((a) => personOf.set(a, id));
}
const merged = [...groups.values()].filter((l) => l.length > 1).map((l) => l.map((a) => a.name).join(' = '));
if (merged.length) log(`Merged duplicate Jira accounts: ${merged.join('; ')}`);
const person = (u) => (u?.accountId ? personOf.get(u.accountId) || null : null);

await upsert('spaces', spaces.map((s) => ({ ...s })));
await upsert('statuses', statusRows);
await upsert('work_types', typeRows);
await upsert('people', peopleRows);
log(`Saved ${spaces.length} spaces and ${peopleRows.length} people.`);

// Items
const existingItems = new Map(((await sbAll('items?select=id,jira_id,jira_updated,rank&jira_id=not.is.null')) || []).map((r) => [r.jira_id, r]));
const PRIORITY = { highest: 1, high: 2, medium: 3, low: 4, lowest: 5 };
const rows = [];
let parentDropped = 0;
for (const key of SPACE_KEYS) {
  const list = issues.filter((i) => i.space === key).sort((a, b) => {
    const ra = (rankField && a.fields[rankField]) || '', rb = (rankField && b.fields[rankField]) || '';
    return ra < rb ? -1 : ra > rb ? 1 : Number(a.key.split('-')[1]) - Number(b.key.split('-')[1]);
  });
  const ranks = rankSpread(list.length);
  list.forEach((i, idx) => {
    const f = i.fields;
    const tId = typeId.get(`${key}|${(f.issuetype?.name || '').toLowerCase()}`);
    const sId = statusId.get(`${key}|${(f.status?.name || '').toLowerCase()}`);
    if (!tId || !sId) fail(`${i.key} uses a work type or status the space does not list (${f.issuetype?.name} / ${f.status?.name}).`);
    let parent = f.parent?.id && inSet.has(f.parent.id) ? uid('item', f.parent.id) : null;
    if (parent) {
      const p = inSet.get(f.parent.id);
      const pType = typeId.get(`${p.space}|${(p.fields.issuetype?.name || '').toLowerCase()}`);
      if (p.space !== key || !(typeLevel.get(pType) > typeLevel.get(tId))) { parent = null; parentDropped++; }
    }
    const custom = {};
    for (const [fid, v] of Object.entries(f)) {
      if (!fid.startsWith('customfield_') || fid === rankField || fid === startField) continue;
      const name = fieldName.get(fid);
      if (!name || SKIP_FIELD.test(name.trim())) continue;
      const val = fieldValue(v);
      if (val != null && val !== '') custom[name.trim().slice(0, 80)] = val;
    }
    const done = (f.status?.statusCategory?.key || '') === 'done';
    const prev = existingItems.get(i.id);
    rows.push({
      id: uid('item', i.id),
      space_id: key,
      number: Number(i.key.split('-')[1]),
      type_id: tId,
      parent_id: parent,
      title: clip((f.summary || '').trim() || `(untitled ${i.key})`, 1000),
      description: clip(textOf(f.description), 100000) || null,
      status_id: sId,
      priority: PRIORITY[(f.priority?.name || '').toLowerCase()] || 3,
      assignee_id: person(f.assignee),
      reporter_id: person(f.reporter) || person(f.creator),
      departments: [...new Set((f.labels || []).map((l) => l.trim().toUpperCase()).filter(Boolean))].slice(0, 12),
      due_date: day(f.duedate),
      start_date: startField ? day(f[startField]) : null,
      rank: prev?.rank || ranks[idx],
      fields: custom,
      resolution: done ? clip(f.resolution?.name || f.status?.name, 60) : null,
      resolved_at: done ? stamp(f.resolutiondate) || stamp(f.statuscategorychangedate) || stamp(f.updated) : null,
      source: 'jira',
      source_ids: [i.key],
      jira_id: i.id,
      jira_updated: stamp(f.updated),
      created_at: stamp(f.created) || new Date().toISOString(),
      level: typeLevel.get(tId),
      _changed: !prev || !prev.jira_updated || Date.parse(f.updated) > Date.parse(prev.jira_updated),
    });
  });
}
const toWrite = rows.filter((r) => r._changed).sort((a, b) => b.level - a.level).map(({ level, _changed, ...r }) => r);
await upsert('items', toWrite);
log(`Saved ${toWrite.length} items (${rows.length - toWrite.length} unchanged since the last import)${parentDropped ? `; ${parentDropped} parent links skipped as invalid` : ''}.`);

// Comments
const commentRows = [];
for (const i of issues) for (const c of i.allComments) {
  commentRows.push({ id: uid('comment', c.id), item_id: uid('item', i.id), author_id: person(c.author), body: clip(textOf(c.body), 50000) || '(empty comment)', jira_id: String(c.id), created_at: stamp(c.created), edited_at: c.updated && c.updated !== c.created ? stamp(c.updated) : null });
}
await upsert('comments', commentRows);
log(`Saved ${commentRows.length} comments.`);

// History
const FIELD = { summary: 'title', status: 'status', priority: 'priority', assignee: 'assignee', labels: 'departments', duedate: 'due date', description: 'description', resolution: 'resolution', issuetype: 'type', 'issue type': 'type', parent: 'parent', 'start date': 'start date', attachment: 'attachment', link: 'link' };
const eventRows = [];
for (const i of issues) {
  eventRows.push({ item_id: uid('item', i.id), actor_id: person(i.fields.reporter) || person(i.fields.creator), at: stamp(i.fields.created), field: 'created', old_value: null, new_value: clip(i.fields.summary, 2000), source: 'jira', jira_id: `created:${i.id}` });
  for (const h of i.history) (h.items || []).forEach((it, n) => {
    const raw = String(it.field || '').toLowerCase();
    if (raw === 'rank' || raw === 'workflow') return;
    eventRows.push({ item_id: uid('item', i.id), actor_id: person(h.author), at: stamp(h.created), field: clip(FIELD[raw] || it.field || 'change', 80), old_value: clip(it.fromString, 2000), new_value: clip(it.toString, 2000), source: 'jira', jira_id: `${h.id}:${n}` });
  });
}
await upsert('events', eventRows, 'jira_id', true);
log(`Saved ${eventRows.length} history entries.`);

// Links
const linkRows = new Map();
for (const i of issues) for (const l of i.fields.issuelinks || []) {
  const other = l.outwardIssue || l.inwardIssue;
  if (!other || !inSet.has(other.id)) continue;
  const [from, to] = l.outwardIssue ? [i.id, other.id] : [other.id, i.id];
  linkRows.set(l.id, { id: uid('link', l.id), outward: clip(l.type?.outward || 'relates to', 60), inward: clip(l.type?.inward || 'relates to', 60), from_id: uid('item', from), to_id: uid('item', to), jira_id: String(l.id) });
}
await upsert('links', [...linkRows.values()]);
log(`Saved ${linkRows.size} links.`);

// Attachments
const haveAtt = new Set(((await sbAll('attachments?select=jira_id&jira_id=not.is.null')) || []).map((r) => r.jira_id));
const attJobs = [];
for (const i of issues) for (const a of i.fields.attachment || []) if (!haveAtt.has(String(a.id))) attJobs.push({ i, a });
let attBytes = 0;
const attRows = [];
await pool(attJobs, 3, async ({ i, a }) => {
  const res = await jiraFetch(`/rest/api/3/attachment/content/${a.id}?redirect=true`, {}, true);
  const bytes = Buffer.from(await res.arrayBuffer());
  const safe = String(a.filename || 'file').normalize('NFKD').replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^[-.]+|-+$/g, '').slice(0, 120) || 'file';
  const path = `${i.space}/${i.key}/${a.id}-${safe}`;
  await upload(path, bytes, a.mimeType);
  attBytes += bytes.length;
  attRows.push({ id: uid('attachment', a.id), item_id: uid('item', i.id), author_id: person(a.author), filename: clip(a.filename || safe, 255), mime: clip(a.mimeType, 200), size: bytes.length, path, jira_id: String(a.id), created_at: stamp(a.created) });
  if (attRows.length % 50 === 0) log(`Copied ${attRows.length}/${attJobs.length} attachments.`);
});
await upsert('attachments', attRows);
log(`Copied ${attRows.length} attachments (${Math.round(attBytes / 1048576)} MB).`);

// Daily-feed tasks from the old board -> TLS Tasks, assigned to Himanshu.
let feedMoved = 0;
const oldTasks = await sbAll('tasks?select=*');
if (oldTasks && oldTasks.length && SPACE_KEYS.includes(FEED_SPACE)) {
  const himanshu = peopleRows.find((p) => p.name_key === 'himanshu')?.id || null;
  const st = (n) => statusId.get(`${FEED_SPACE}|${n}`);
  const firstOf = (cat) => statusRows.find((s) => s.space_id === FEED_SPACE && s.category === cat)?.id;
  const STATUS = { todo: st('to do') || firstOf('todo'), doing: st('in progress') || firstOf('doing'), blocked: st('hold/impediment') || firstOf('doing'), done: st('done') || firstOf('done') };
  const taskType = typeId.get(`${FEED_SPACE}|task`) || typeRows.find((t) => t.space_id === FEED_SPACE && t.level === 0)?.id;
  const jiraKey = /^(?:[A-Z][A-Z0-9]{1,9})-\d+$/;
  const imported = new Set(issues.map((i) => i.key));
  const lastRank = (await sb('GET', `items?select=rank&space_id=eq.${FEED_SPACE}&order=rank.desc&limit=1`))[0]?.rank || '';
  const keep = oldTasks.filter((t) => !(t.source === 'Jira' || [t.id, ...(t.ids || [])].some((x) => jiraKey.test(x) && imported.has(x))));
  const ranks = rankSpread(keep.length, lastRank);
  const feedRows = keep.map((t, n) => ({
    id: uid('feed', t.id),
    space_id: FEED_SPACE,
    type_id: taskType,
    title: clip(t.title, 1000),
    description: clip(t.notes, 100000),
    status_id: STATUS[t.status] || STATUS.todo,
    priority: [1, 2, 3].includes(t.priority) ? t.priority : 3,
    assignee_id: himanshu,
    reporter_id: null,
    departments: [],
    due_date: t.due || null,
    rank: ranks[n],
    fields: Object.fromEntries([['Source', t.source], ['From', t.from_label], ['Link', t.from_url]].filter(([, v]) => v)),
    source: 'feed',
    source_ids: [...new Set([t.id, ...(t.ids || [])])],
    created_at: t.raised ? `${t.raised}T00:00:00Z` : new Date().toISOString(),
    deleted_at: t.status === 'deleted' ? new Date().toISOString() : null,
  }));
  await upsert('items', feedRows, 'id', true);
  feedMoved = feedRows.length;
  log(`Moved ${feedMoved} daily-feed tasks into ${FEED_SPACE} (assigned to ${himanshu ? 'Himanshu' : 'nobody: no Himanshu found'}).`);
}

await sb('POST', 'board_meta?on_conflict=key', [{ key: 'jira_import', value: { at: new Date().toISOString(), spaces: SPACE_KEYS, items: rows.length, written: toWrite.length, comments: commentRows.length, events: eventRows.length, attachments: attRows.length, feed_moved: feedMoved } }], 'resolution=merge-duplicates,return=minimal');
log('Import finished.');
