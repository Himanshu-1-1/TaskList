// Fractional rank keys for board ordering. Keys use the digits 0-9A-Za-z, compare in byte order (Postgres
// COLLATE "C", JavaScript < on strings) and never end in "0", so a key can always be found between any two.
// site/index.html carries the same two functions; scripts/test_rank.mjs checks they agree.
export const DIGITS = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';

// A key strictly between a and b. a = '' means "before everything"; b = null means "after everything".
export function rankBetween(a, b) {
  a = a || '';
  if (b != null && !(a < b)) throw new Error(`rankBetween needs a < b (got "${a}", "${b}")`);
  let out = '';
  for (let i = 0; ; i++) {
    const da = i < a.length ? DIGITS.indexOf(a[i]) : 0;
    const db = b != null && i < b.length ? DIGITS.indexOf(b[i]) : 62;
    if (da === db) { out += DIGITS[da]; continue; }
    const mid = Math.floor((da + db) / 2);
    if (mid > da) return out + DIGITS[mid];
    out += DIGITS[da];
    for (let j = i + 1; ; j++) {
      const d = j < a.length ? DIGITS.indexOf(a[j]) : 0;
      if (d < 61) return out + DIGITS[Math.ceil((d + 62) / 2)];
      out += DIGITS[61];
    }
  }
}

// n evenly spaced keys, all greater than `after` ('' for none) and sharing its prefix.
export function rankSpread(n, after = '') {
  if (n <= 0) return [];
  let width = 1;
  while (62 ** width < (n + 1) * 8) width++;
  const step = Math.floor(62 ** width / (n + 1));
  const keys = [];
  for (let i = 1; i <= n; i++) {
    let v = i * step;
    let s = '';
    for (let w = 0; w < width; w++) { s = DIGITS[v % 62] + s; v = Math.floor(v / 62); }
    keys.push(after + s.replace(/0+$/, ''));
  }
  return keys;
}
