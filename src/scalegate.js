// Finds database access patterns that work with 100 rows and break with 100,000.
// Two layers: staticScale() reads code and SQL files; liveScale() reads the Postgres catalog and statistics
// through a read-only SQL runner supplied by the caller.
// Cost model: a sequential scan or a per-row function is O(N) per request; an index lookup is O(log N + k).
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const IGNORE_DIRS = new Set(['node_modules', 'dist', 'build', '.git', 'coverage', '.next', 'out']);
const CODE_EXT = /\.(tsx|jsx|ts|js|mjs)$/;
const ALLOW = /scale-ok:\s*\S/;
// Code that never serves production traffic. Skipped by default, counted in the summary, scanned with includeAll.
const NON_PRODUCTION = /(^|\/)(docs?|tests?|__tests__|__mocks__|e2e|scripts|examples?|fixtures|bench|benchmarks|vendor|tmp)\/|\.(test|spec|stories)\.[a-z]+$/i;
export const isProduction = (relativePath) => !NON_PRODUCTION.test(relativePath.split(path.sep).join('/'));

/** Replaces comments with same-length filler, so offsets and line numbers hold. String contents are kept. */
export function maskComments(src, lang = 'js') {
  const out = src.split('');
  const line = lang === 'sql' ? '--' : '//';
  let quote = null;
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (quote) {
      if (c === '\\' && lang === 'js') i++;
      else if (c === quote || (c === '\n' && quote !== '`' && lang === 'js')) quote = null;
      continue;
    }
    if (c === "'" || c === '"' || (c === '`' && lang === 'js')) { quote = c; continue; }
    let end = -1;
    if (src.startsWith(line, i)) { end = src.indexOf('\n', i); if (end < 0) end = src.length; }
    else if (src.startsWith('/*', i)) { end = src.indexOf('*/', i + 2); end = end < 0 ? src.length : end + 2; }
    if (end < 0) continue;
    for (let k = i; k < end; k++) if (out[k] !== '\n') out[k] = '#';
    i = end - 1;
  }
  return out.join('');
}

/** Text inside the parentheses opening at `open`, split on top-level commas. */
function callArgs(src, open) {
  const args = []; let depth = 0; let last = open + 1; let quote = null;
  for (let i = open; i < src.length; i++) {
    const c = src[i];
    if (quote) { if (c === '\\') i++; else if (c === quote) quote = null; continue; }
    if (c === "'" || c === '"' || c === '`') quote = c;
    else if ('([{'.includes(c)) depth++;
    else if (')]}'.includes(c)) { if (--depth === 0) { args.push(src.slice(last, i)); return args.map(a => a.trim()).filter(Boolean); } }
    else if (c === ',' && depth === 1) { args.push(src.slice(last, i)); last = i + 1; }
  }
  return [];
}

/** Milliseconds for a literal, a product of literals, or a constant declared in the same file. */
function milliseconds(expr, src, depth = 0) {
  if (!expr || depth > 3) return null;
  let product = 1;
  for (const part of expr.split('*').map(x => x.trim())) {
    if (/^\d[\d_]*$/.test(part)) product *= Number(part.replaceAll('_', ''));
    else if (/^[A-Za-z_]\w*$/.test(part)) {
      const value = milliseconds(src.match(new RegExp(`const\\s+${part}\\s*=\\s*([\\w\\s*]+?)\\s*(?:;|\\n)`))?.[1], src, depth + 1);
      if (value === null) return null;
      product *= value;
    } else return null;
  }
  return product;
}

/** Source files under `dir`. Inside a git repository, .gitignore is respected. */
export function listFiles(dir) {
  let listed;
  try {
    listed = execFileSync('git', ['-C', dir, 'ls-files', '-z', '--cached', '--others', '--exclude-standard'], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] });
  } catch { return walkFiles(dir); }
  return listed.split('\0').filter(f => CODE_EXT.test(f) || f.endsWith('.sql'))
    .filter(f => !f.split('/').some(part => IGNORE_DIRS.has(part)))
    .map(f => path.join(dir, f)).filter(f => fs.existsSync(f));
}

export function walkFiles(dir, out = []) {
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) { if (!IGNORE_DIRS.has(e.name)) walkFiles(p, out); }
    else if (CODE_EXT.test(e.name) || e.name.endsWith('.sql')) out.push(p);
  }
  return out;
}

/** Indexes declared in SQL sources: trigram "table.column", expression bodies and btree "table.column". */
export function indexCatalog(sqlSources) {
  const trgm = new Set(); const expr = []; const btree = new Set();
  for (const src of sqlSources) {
    for (const m of src.matchAll(/create\s+(?:unique\s+)?index\s+(?:concurrently\s+)?(?:if\s+not\s+exists\s+)?\S+\s+on\s+(?:public\.)?"?([a-z_]\w*)"?\s*(?:using\s+(\w+)\s*)?\(([\s\S]*?)\)\s*(?:where[^;]*)?;/gi)) {
      const table = m[1].toLowerCase(); const body = m[3];
      if (/gin_trgm_ops|gist_trgm_ops/i.test(body)) {
        const cols = [...body.matchAll(/(?:^|,)\s*"?([a-z_]\w*)"?\s+gi[ns]t?_trgm_ops/gi)];
        if (cols.length) for (const c of cols) trgm.add(`${table}.${c[1].toLowerCase()}`); else expr.push({ table, body: body.toLowerCase() });
      } else {
        // Only the leading column serves a lookup on that column alone.
        const first = body.trim().match(/^"?([a-z_]\w*)"?/i);
        if (first) btree.add(`${table}.${first[1].toLowerCase()}`);
      }
    }
  }
  return { trgm, expr, btree };
}

// A `scale-ok: <reason>` comment on the same line or the line above marks a reviewed exception: listed, never blocking.
function add(out, file, src, at, rule, level, detail) {
  const lines = src.split('\n');
  const n = src.slice(0, at).split('\n').length;
  const mark = [lines[n - 1], lines[n - 2]].find(l => ALLOW.test(l ?? ''));
  out.push({
    rule, level: mark ? 'REVIEWED' : level, where: `${file}:${n}`, excerpt: (lines[n - 1] ?? '').trim().slice(0, 160), detail,
    ...(mark ? { reason: mark.match(/scale-ok:\s*(.*)/)[1].trim() } : {}),
  });
}

const ORDER = { BLOCKER: 0, WARNING: 1, KNOWN: 2, REVIEWED: 3 };
function summarize(findings, extra) {
  findings.sort((a, b) => ORDER[a.level] - ORDER[b.level]);
  const count = (level) => findings.filter(x => x.level === level).length;
  const blockers = count('BLOCKER'); const warnings = count('WARNING');
  return { verdict: blockers ? 'FAIL' : warnings ? 'WARN' : 'PASS', summary: { blockers, warnings, reviewed: count('REVIEWED'), known: count('KNOWN'), ...extra }, findings };
}

const fingerprint = (x) => `${x.rule}|${x.where.replace(/:\d+$/, '')}|${x.excerpt ?? ''}`;

/** Counted fingerprints of the current findings; line numbers are left out so edits above do not reopen them. */
export function toBaseline(report) {
  const base = {};
  for (const x of report.findings) if (x.level !== 'REVIEWED') base[fingerprint(x)] = (base[fingerprint(x)] ?? 0) + 1;
  return base;
}

/** Marks findings already in the baseline as KNOWN, so only new ones block. */
export function applyBaseline(report, baseline) {
  const left = { ...baseline };
  const findings = report.findings.map((x) => {
    const key = fingerprint(x);
    if (x.level === 'REVIEWED' || !(left[key] > 0)) return x;
    left[key]--;
    return { ...x, level: 'KNOWN' };
  });
  const { blockers, warnings, reviewed, known, ...extra } = report.summary;
  return summarize(findings, extra);
}

/** Signature of every SQL function that is still live: the last definition wins and a later DROP removes it. */
function liveDefinitions(sources) {
  const live = new Map();
  for (const { name: file, src } of sources) {
    const clean = maskComments(src, 'sql');
    const events = [];
    for (const m of clean.matchAll(/create\s+(?:or\s+replace\s+)?function\s+(?:public\.)?"?([a-z_]\w*)"?\s*(?=\()/gi)) {
      const signature = callArgs(clean, m.index + m[0].length).map(a => a.replace(/\s+(default\s|=)[\s\S]*$/i, '').replace(/\s+/g, ' ').toLowerCase()).join(',');
      events.push({ at: m.index, name: m[1].toLowerCase(), signature });
    }
    for (const m of clean.matchAll(/drop\s+function\s+(?:if\s+exists\s+)?(?:public\.)?"?([a-z_]\w*)"?/gi)) events.push({ at: m.index, name: m[1].toLowerCase(), drop: true });
    for (const e of events.sort((a, b) => a.at - b.at)) {
      if (e.drop) { for (const key of live.keys()) if (key.startsWith(`${e.name}(`)) live.delete(key); }
      else live.set(`${e.name}(${e.signature})`, `${file}@${e.at}`);
    }
  }
  return new Set(live.values());
}

/** "child>parent" pairs from foreign keys, used to tell a to-one embed (no row order to care about) from a child list. */
export function foreignKeys(sqlSources) {
  const pairs = new Set();
  for (const src of sqlSources) {
    for (const t of src.matchAll(/(?:create\s+table\s+(?:if\s+not\s+exists\s+)?|alter\s+table\s+(?:if\s+exists\s+)?(?:only\s+)?)(?:public\.)?"?([a-z_]\w*)"?([^;]*);/gi))
      for (const r of t[2].matchAll(/references\s+(?:public\.)?"?([a-z_]\w*)"?/gi)) pairs.add(`${t[1].toLowerCase()}>${r[1].toLowerCase()}`);
  }
  return pairs;
}

/** `sqlForIndexes` must hold every migration of the project so existing indexes are known. */
export function staticScale({ files, sqlForIndexes = [], root = '', includeAll = false, users = 10_000 }) {
  const masked = sqlForIndexes.map(s => maskComments(s, 'sql'));
  const idx = indexCatalog(masked);
  const refs = foreignKeys(masked);
  const out = [];
  const nameOf = (file) => (root ? path.relative(root, file) : file);
  const scanned = includeAll ? files : files.filter(f => isProduction(nameOf(f)));
  const sources = [];
  for (const file of [...scanned].sort()) {
    try { sources.push({ name: nameOf(file), src: fs.readFileSync(file, 'utf8') }); } catch { /* unreadable file */ }
  }
  const live = liveDefinitions(sources.filter(s => s.name.endsWith('.sql')));
  for (const { name, src } of sources) {
    if (name.endsWith('.sql')) scanSql(out, name, src, idx, live);
    else scanCode(out, name, src, idx, { users, refs });
  }
  return summarize(out, { files: sources.length, skipped: files.length - scanned.length });
}

export function scanCode(out, file, raw, idx, { users = 10_000, refs = new Set() } = {}) {
  const src = maskComments(raw);
  const hit = (at, rule, level, detail) => add(out, file, raw, at, rule, level, detail);
  const tableAt = (pos) => [...src.slice(0, pos).matchAll(/\.from\(\s*['"`]([a-z_]\w*)['"`]\s*\)/g)].pop()?.[1];

  for (const m of src.matchAll(/\.ilike\(\s*['"`]([a-z_]\w*)['"`]\s*,\s*[`'"]%/g)) {
    const table = tableAt(m.index);
    // With the table unresolved, an index on a column of the same name lowers this to a warning.
    const elsewhere = !table && [...idx.trgm].some(k => k.endsWith(`.${m[1]}`));
    if (!table || !idx.trgm.has(`${table}.${m[1]}`))
      hit(m.index, 'contains-without-trigram', elsewhere ? 'WARNING' : 'BLOCKER', `ILIKE '%...%' on ${table ?? '?'}.${m[1]} without a trigram index scans the whole table. Fix: create index on ${table ?? '<table>'} using gin (${m[1]} gin_trgm_ops).`);
  }
  for (const m of src.matchAll(/\.or\(\s*`([^`]*ilike\.%[^`]*)`/g)) {
    const table = tableAt(m.index);
    for (const c of m[1].matchAll(/([a-z_]\w*)\.ilike\.%/g))
      if (!table || !idx.trgm.has(`${table}.${c[1]}`))
        hit(m.index, 'contains-without-trigram', 'BLOCKER', `.or(... ${c[1]}.ilike.%...%) on ${table ?? '?'} has no trigram index on ${c[1]}.`);
  }
  for (const m of src.matchAll(/(?:PAGE_SIZE\s*=\s*|\.limit\(\s*)(\d{3,})/g))
    if (Number(m[1]) >= 500)
      hit(m.index, 'whole-list-on-client', 'BLOCKER', `page or limit of ${m[1]} rows. Fix: keyset pagination on the server and list virtualization.`);
  const hasPush = /\.channel\(|\.subscribe\(|new\s+(?:EventSource|WebSocket)\b/.test(src);
  for (const m of src.matchAll(/setInterval\s*(?=\()/g)) {
    const args = callArgs(src, m.index + m[0].length);
    const [callback, delay] = [args[0] ?? '', args[1]];
    if (!/fetch\w*\(|\.from\(|\.rpc\(|reload|refresh/i.test(callback)) continue;
    const ms = milliseconds(delay, src);
    const load = ms ? `${users} open clients every ${ms / 1000}s = ${Math.round(users / (ms / 1000))} requests/s` : 'interval not resolved in this file';
    // A slow timer next to a push channel is a safety net, not the delivery path.
    if (hasPush && (ms >= 30_000 || (!ms && /fallback/i.test(`${delay} ${src.slice(Math.max(0, m.index - 80), m.index)}`))))
      hit(m.index, 'polling-fallback', 'WARNING', `timer kept as a safety net beside a push channel: ${load}. Run it only while the channel is down.`);
    else hit(m.index, 'polling', 'BLOCKER', `data read inside setInterval: ${load}, even when nothing changed. Fix: realtime, broadcast or event invalidation.`);
  }
  for (const m of src.matchAll(/\.select\(\s*['"`][^'"`]*\b([a-z_]+_(?:items|lines))\(\*?[^)]*\)[^'"`]*['"`]\s*\)([\s\S]{0,300}?)(?=\n\s*\n|;|\bconst\b|\breturn\b)/g))
    // The queried table holds the foreign key: the embed returns one row, not a list.
    if (refs.has(`${tableAt(m.index + 1) ?? tableAt(m.index)}>${m[1]}`)) continue;
    else if (!new RegExp(`referencedTable:\\s*['"\`][^'"\`]*${m[1]}`).test(m[2]))
      hit(m.index, 'unordered-children', 'BLOCKER', `${m[1]} embedded without ORDER BY: row order may change after an UPDATE. Fix: .order(<column>, { referencedTable: '${m[1]}' }).`);
  for (const m of src.matchAll(/for\s*(?:await\s*)?\([^)]*\)\s*\{([\s\S]{0,500}?)\}/g))
    if (/await[\s\S]{0,80}?(\.from\(|fetch\(|\.rpc\()/.test(m[1]))
      hit(m.index, 'n-plus-one', 'WARNING', 'awaited I/O inside a loop: N round trips where one batched query would do.');
  for (const m of src.matchAll(/count:\s*['"`]exact['"`]/g))
    hit(m.index, 'exact-count', 'WARNING', "count:'exact' recounts the whole filtered set on every request. Use 'planned' or 'estimated' unless the total is shown.");
}

export function scanSql(out, file, raw, idx, live = null) {
  const src = maskComments(raw, 'sql');
  const hit = (at, rule, level, detail) => add(out, file, raw, at, rule, level, detail);
  for (const fn of src.matchAll(/create\s+(?:or\s+replace\s+)?function\s+(?:public\.)?"?([a-z_]\w*)"?([\s\S]*?)\$(\w*)\$([\s\S]*?)\$\3\$/gi)) {
    const name = fn[1]; const body = fn[4]; const at = fn.index;
    if (live && !live.has(`${file}@${at}`)) continue; // superseded or dropped by a later statement
    const perRow = body.match(/(?:where|lateral)[\s\S]{0,400}?\b(\w*(?:norm|lower|unaccent|translate)\w*)\s*\(\s*(?:concat_ws|coalesce|[a-z]\.)/i);
    if (perRow) {
      const indexed = idx.expr.some(e => e.body.includes(perRow[1].toLowerCase()));
      const byIds = /\.id\s*=\s*any\s*\(/i.test(body);
      if (byIds && !indexed)
        hit(at, 'function-per-row-on-candidates', 'WARNING', `${name}: ${perRow[1]}() runs per row, but only on the ids passed in. Keep that candidate set bounded.`);
      else if (!indexed || !/=\s*any\s*\(|candidates/i.test(body))
        hit(at, 'function-per-row', 'BLOCKER', `${name}: ${perRow[1]}() runs on every row of the filter. Fix: expression index on the same expression and a candidate set taken from the index first.`);
    }
    for (const m of body.matchAll(/([a-z_]+)\.([a-z_]\w*)\s+i?like\s+'%'\s*\|\|/gi)) {
      const col = m[2].toLowerCase();
      if (![...idx.trgm].some(k => k.endsWith(`.${col}`)) && !idx.expr.some(e => e.body.includes(col)))
        hit(at, 'contains-without-trigram', 'BLOCKER', `${name}: LIKE '%...%' on ${col} without a trigram index.`);
    }
    if (/language\s+sql/i.test(fn[0]) && /like\s+'%'\s*\|\|\s*[a-z_]+\.[a-z_]+/i.test(body))
      hit(at, 'search-term-from-join', 'BLOCKER', `${name}: the LIKE term comes from a CTE or join column, so the planner may skip the trigram index. Fix: plpgsql with a variable.`);
  }
  for (const t of src.matchAll(/create\s+table\s+(?:if\s+not\s+exists\s+)?(?:public\.)?"?([a-z_]\w*)"?\s*\(([\s\S]*?)\);/gi))
    for (const c of t[2].matchAll(/^\s*"?([a-z_]\w*)"?\s+\w+[^,\n]*?references\s/gim)) {
      const key = `${t[1].toLowerCase()}.${c[1].toLowerCase()}`;
      const col = c[1].toLowerCase();
      const covered = /\b(primary\s+key|unique)\b/i.test(t[2].slice(c.index).split(/,|\n/).find(x => x.trim()) ?? '')
        || new RegExp(`(primary\\s+key|unique)\\s*\\(\\s*"?${col}\\b`, 'i').test(t[2]);
      if (!covered && !idx.btree.has(key)) hit(t.index, 'foreign-key-without-index', 'WARNING', `${key} has no index: joins and cascading deletes scan the table.`);
    }
}

/** `sqlCmd` = [executable, ...args]. The SQL is appended as the last argument and the command must print JSON rows. */
export function liveScale({ sqlCmd, minRows = 1000 }) {
  const run = (sql) => {
    const raw = execFileSync(sqlCmd[0], [...sqlCmd.slice(1), sql], { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });
    const start = raw.indexOf('[');
    if (start < 0) throw new Error(`SQL runner returned no JSON: ${raw.slice(0, 300)}`);
    return JSON.parse(raw.slice(start));
  };
  const findings = [];
  const tables = run(`select relname, n_live_tup::bigint as rows, seq_scan, seq_tup_read, coalesce(idx_scan,0) as idx_scan
    from pg_stat_user_tables where schemaname = 'public' order by seq_tup_read desc limit 40`);
  for (const t of tables) {
    const share = Number(t.seq_scan) / Math.max(1, Number(t.seq_scan) + Number(t.idx_scan));
    const perScan = Number(t.seq_tup_read) / Math.max(1, Number(t.seq_scan));
    if (Number(t.seq_scan) > 100 && share > 0.5 && perScan > 50)
      findings.push({ rule: 'table-read-by-scan', level: Number(t.rows) >= minRows ? 'BLOCKER' : 'WARNING', where: `public.${t.relname}`, detail: `${t.seq_scan} sequential scans (${Math.round(share * 100)}% of reads), ${Math.round(perScan)} rows per scan, ${t.rows} rows today.` });
  }
  const fks = run(`select c.conrelid::regclass::text as tbl, a.attname as col from pg_constraint c
    join pg_attribute a on a.attrelid = c.conrelid and a.attnum = c.conkey[1]
    where c.contype = 'f' and c.connamespace = 'public'::regnamespace
      and not exists (select 1 from pg_index i where i.indrelid = c.conrelid and i.indkey[0] = c.conkey[1])`);
  for (const k of fks) findings.push({ rule: 'foreign-key-without-index', level: 'WARNING', where: `${k.tbl}.${k.col}`, detail: 'no index starts with this column.' });
  const fns = run(`select p.proname, pg_get_functiondef(p.oid) as def from pg_proc p where p.pronamespace = 'public'::regnamespace and p.prokind = 'f'
    and pg_get_functiondef(p.oid) ~* '(where|lateral)[\\s\\S]{0,255}(norm|lower|unaccent|translate)\\w*\\s*\\('`);
  const idx = indexCatalog(run(`select indexdef from pg_indexes where schemaname = 'public'`).map(r => r.indexdef + ';'));
  for (const fn of fns) scanSql(findings, `function ${fn.proname}`, fn.def, idx);
  try {
    const stats = run(`select calls, round(mean_exec_time::numeric,1) as mean_ms, left(query,140) as q from pg_stat_statements order by mean_exec_time * calls desc limit 10`);
    for (const s of stats)
      if (Number(s.mean_ms) > 100) findings.push({ rule: 'slow-query', level: 'WARNING', where: 'pg_stat_statements', detail: `${s.mean_ms} ms mean over ${s.calls} calls: ${s.q}` });
  } catch {
    findings.push({ rule: 'no-pg_stat_statements', level: 'WARNING', where: 'extension', detail: 'enable pg_stat_statements to get per-query timing.' });
  }
  return summarize(findings, { tables: tables.length });
}

export function render(report, title = 'scalegate') {
  const s = report.summary;
  const lines = [`${title}: ${report.verdict} (blockers ${s.blockers}, warnings ${s.warnings}, reviewed ${s.reviewed}, known ${s.known}${s.skipped ? `, skipped ${s.skipped} non-production files` : ''})`];
  for (const x of report.findings.filter(f => f.level !== 'KNOWN')) lines.push(`  [${x.level}][${x.rule}] ${x.where}${x.excerpt ? ` | ${x.excerpt}` : ''}\n      ${x.detail}`);
  lines.push('Reviewed exception: add `scale-ok: <reason>` on the line or the line above.');
  return lines.join('\n');
}
