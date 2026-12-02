#!/usr/bin/env node
// Locks the published task board behind the team passcode (GitHub Actions secret DASH_PASSCODE).
//
//   DASH_PASSCODE=... MAIL_KEY=... node scripts/lock_site.mjs site
//
// Opens site/tasks.sealed.json (written by scripts/make_snapshot.mjs, sealed with scripts/seal_key.pub.pem; opened
// with the MAIL_KEY secret, the matching RSA private key), re-encrypts its datasets with AES-256-GCM under a key
// derived from the passcode (PBKDF2-SHA256), writes site/data.lock.json and deletes the sealed file. The page
// decrypts in the browser after the passcode is entered. Fails, and nothing is published, when either secret is
// missing or the passcode is shorter than 16 characters. Node standard library only.
import { constants, createCipheriv, createDecipheriv, createPrivateKey, pbkdf2Sync, privateDecrypt, randomBytes } from 'node:crypto';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const KDF = { name: 'PBKDF2-SHA256', iterations: 600000, salt: 'himanshu-task-board|Himanshu-1-1/TaskList|v1' };
const MIN_LENGTH = 16;
const REQUIRED = ['tasks', 'board_meta'];

const fail = (msg) => {
  console.error('::error::' + msg);
  process.exit(1);
};

const dir = process.argv[2];
if (!dir) fail('usage: node scripts/lock_site.mjs <site dir>');
const passcode = process.env.DASH_PASSCODE || '';
if (!passcode) fail('DASH_PASSCODE is not set. Add it as a GitHub Actions secret; the site is not published without it.');
if ([...passcode].length < MIN_LENGTH) fail(`DASH_PASSCODE must be at least ${MIN_LENGTH} characters.`);
const pem = process.env.MAIL_KEY || '';
if (!pem) fail('MAIL_KEY is not set. Add the TaskList private key (matching scripts/seal_key.pub.pem) as a GitHub Actions secret.');

const sealedPath = join(dir, 'tasks.sealed.json');
if (!existsSync(sealedPath)) fail('site/tasks.sealed.json is missing; nothing to publish.');

/* Pasting a PEM key into a secret often loses characters (dashes eaten by a terminal copy, Windows line
   endings, a literal \n). Rebuild it from the base64 body between the BEGIN and END markers, then try PKCS#8
   and PKCS#1. The diagnostic names only the key's type and size, never its contents. */
const loadPrivateKey = (text) => {
  const clean = String(text).replace(/\\n/g, '\n').replace(/\r/g, '');
  const kind = (clean.match(/BEGIN\s+([A-Z ]*?KEY)/) || [])[1] || 'no BEGIN line';
  if (/PUBLIC/.test(kind)) fail('MAIL_KEY holds a PUBLIC key. Paste the private key (the tasklist_private.pem file) instead.');
  if (/ENCRYPTED/.test(kind)) fail('MAIL_KEY holds a password-protected key. Export it without a password and paste that instead.');
  if (/OPENSSH/.test(kind)) fail('MAIL_KEY holds an SSH key, not the TaskList RSA private key.');
  const body = clean.split('\n').filter((l) => !/BEGIN|END/.test(l)).join('').replace(/[^A-Za-z0-9+/=]/g, '');
  if (body.length < 1000) fail(`MAIL_KEY does not look like an RSA private key (found "${kind}", ${body.length} base64 characters; a 4096-bit key has about 3,000).`);
  const der = Buffer.from(body, 'base64');
  for (const type of ['pkcs8', 'pkcs1']) {
    try {
      return createPrivateKey({ key: der, format: 'der', type });
    } catch (err) { /* try the next encoding */ }
  }
  fail(`MAIL_KEY could not be read as an RSA private key (found "${kind}", ${body.length} base64 characters). Paste the whole tasklist_private.pem file again.`);
};

let opened;
try {
  const privateKey = loadPrivateKey(pem);
  const box = JSON.parse(readFileSync(sealedPath, 'utf8'));
  if (box.v !== 1 || box.alg !== 'RSA-OAEP-256+A256GCM') throw new Error('unknown sealed format');
  const dataKey = privateDecrypt({ key: privateKey, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' }, Buffer.from(box.key, 'base64'));
  const raw = Buffer.from(box.data, 'base64');
  const decipher = createDecipheriv('aes-256-gcm', dataKey, Buffer.from(box.iv, 'base64'));
  decipher.setAuthTag(raw.subarray(raw.length - 16));
  opened = JSON.parse(Buffer.concat([decipher.update(raw.subarray(0, raw.length - 16)), decipher.final()]).toString('utf8'));
} catch (err) {
  fail(`tasks.sealed.json could not be opened: ${err.message}`);
}
const datasets = opened.datasets || {};
for (const name of REQUIRED) if (!Array.isArray(datasets[name])) fail(`tasks.sealed.json has no ${name} dataset`);
console.log(`Opened tasks.sealed.json: ${datasets.tasks.length} tasks (sealed ${opened.sealed_at || 'at an unknown time'}).`);

const key = pbkdf2Sync(Buffer.from(passcode, 'utf8'), Buffer.from(KDF.salt, 'utf8'), KDF.iterations, 32, 'sha256');
const iv = randomBytes(12);
const cipher = createCipheriv('aes-256-gcm', key, iv);
const bundle = { __BOARD__: { sealed_at: opened.sealed_at || null, datasets } };
const body = Buffer.concat([cipher.update(JSON.stringify(bundle), 'utf8'), cipher.final(), cipher.getAuthTag()]);
writeFileSync(join(dir, 'data.lock.json'), JSON.stringify({
  v: 1, kdf: KDF.name, iterations: KDF.iterations, salt: Buffer.from(KDF.salt, 'utf8').toString('base64'),
  iv: iv.toString('base64'), data: body.toString('base64'),
}));
rmSync(sealedPath, { force: true });
if (existsSync(sealedPath)) fail('tasks.sealed.json is still present');
console.log(`Locked ${datasets.tasks.length} tasks into data.lock.json (${body.length} bytes).`);
