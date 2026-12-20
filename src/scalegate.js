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
        const col = body.match(/^\s*"?([a-z_]\w*)"?\s+gi[ns]t?_trgm_ops/i);
        if (col) trgm.add(`${table}.${col[1].toLowerCase()}`); else expr.push({ table, body: body.toLowerCase() });
      } else {
        for (const c of body.split(',')) { const cm = c.trim().match(/^"?([a-z_]\w*)"?/i); if (cm) btree.add(`${table}.${cm[1].toLowerCase()}`); }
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

const summarize = (findings, extra) => {
  const blockers = findings.filter(x => x.level === 'BLOCKER').length;
  const reviewed = findings.filter(x => x.level === 'REVIEWED').length;
  const warnings = findings.length - blockers - reviewed;
  return { verdict: blockers ? 'FAIL' : warnings ? 'WARN' : 'PASS', summary: { blockers, warnings, reviewed, ...extra }, findings };
};

/** `sqlForIndexes` must hold every migration of the project so existing indexes are known. */
export function staticScale({ files, sqlForIndexes = [], root = '' }) {
  const idx = indexCatalog(sqlForIndexes);
  const out = [];
  for (const file of files) {
    let src; try { src = fs.readFileSync(file, 'utf8'); } catch { continue; }
    const name = root ? path.relative(root, file) : file;
    if (file.endsWith('.sql')) scanSql(out, name, src, idx);
    else scanCode(out, name, src, idx);
  }
  return summarize(out, { files: files.length });
}

export function scanCode(out, file, raw, idx) {
  // Line comments are masked with same-length filler so offsets hold and a ';' inside a comment cannot cut a match window.
  const src = raw.replace(/(^|[^:'"`])\/\/[^\n]*/g, (m, p) => p + '#'.repeat(m.length - p.length));
  const hit = (at, rule, level, detail) => add(out, file, raw, at, rule, level, detail);
  const tableAt = (pos) => [...src.slice(0, pos).matchAll(/\.from\(\s*['"`]([a-z_]\w*)['"`]\s*\)/g)].pop()?.[1];

  for (const m of src.matchAll(/\.ilike\(\s*['"`]([a-z_]\w*)['"`]\s*,\s*[`'"]%/g)) {
    const table = tableAt(m.index);
    if (!table || !idx.trgm.has(`${table}.${m[1]}`))
      hit(m.index, 'contains-without-trigram', 'BLOCKER', `ILIKE '%...%' on ${table ?? '?'}.${m[1]} without a trigram index scans the whole table. Fix: create index on ${table ?? '<table>'} using gin (${m[1]} gin_trgm_ops).`);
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
  for (const m of src.matchAll(/setInterval\s*\([\s\S]{0,400}?(fetch\(|\.from\(|\.rpc\(|reload|refresh)/g))
    hit(m.index, 'polling', 'BLOCKER', 'data read inside setInterval: users x tabs / interval requests even when nothing changed. Fix: realtime, broadcast or event invalidation.');
  for (const m of src.matchAll(/\.select\(\s*['"`][^'"`]*\b([a-z_]+_(?:items|lines))\(\*?[^)]*\)[^'"`]*['"`]\s*\)([\s\S]{0,300}?)(?=\n\s*\n|;|\bconst\b|\breturn\b)/g))
    if (!new RegExp(`referencedTable:\\s*['"\`][^'"\`]*${m[1]}`).test(m[2]))
      hit(m.index, 'unordered-children', 'BLOCKER', `${m[1]} embedded without ORDER BY: row order may change after an UPDATE. Fix: .order(<column>, { referencedTable: '${m[1]}' }).`);
  for (const m of src.matchAll(/for\s*(?:await\s*)?\([^)]*\)\s*\{([\s\S]{0,500}?)\}/g))
    if (/await[\s\S]{0,80}?(\.from\(|fetch\(|\.rpc\()/.test(m[1]))
      hit(m.index, 'n-plus-one', 'WARNING', 'awaited I/O inside a loop: N round trips where one batched query would do.');
  for (const m of src.matchAll(/count:\s*['"`]exact['"`]/g))
    hit(m.index, 'exact-count', 'WARNING', "count:'exact' recounts the whole filtered set on every request. Use 'planned' or 'estimated' unless the total is shown.");
}

export function scanSql(out, file, src, idx) {
  for (const fn of src.matchAll(/create\s+(?:or\s+replace\s+)?function\s+(?:public\.)?"?([a-z_]\w*)"?([\s\S]*?)\$(\w*)\$([\s\S]*?)\$\3\$/gi)) {
    const name = fn[1]; const body = fn[4]; const at = fn.index;
    const perRow = body.match(/(?:where|lateral)[\s\S]{0,400}?\b(\w*(?:norm|lower|unaccent|translate)\w*)\s*\(\s*(?:concat_ws|coalesce|[a-z]\.)/i);
    if (perRow) {
      const indexed = idx.expr.some(e => e.body.includes(perRow[1].toLowerCase()));
      const prefiltered = /=\s*any\s*\(|candidates/i.test(body);
      if (!indexed || !prefiltered)
        add(out, file, src, at, 'function-per-row', 'BLOCKER', `${name}: ${perRow[1]}() runs on every row of the filter. Fix: expression index on the same expression and a candidate set taken from the index first.`);
    }
    for (const m of body.matchAll(/([a-z_]+)\.([a-z_]\w*)\s+i?like\s+'%'\s*\|\|/gi)) {
      const col = m[2].toLowerCase();
      if (![...idx.trgm].some(k => k.endsWith(`.${col}`)) && !idx.expr.some(e => e.body.includes(col)))
        add(out, file, src, at, 'contains-without-trigram', 'BLOCKER', `${name}: LIKE '%...%' on ${col} without a trigram index.`);
    }
    if (/language\s+sql/i.test(fn[0]) && /like\s+'%'\s*\|\|\s*[a-z_]+\.[a-z_]+/i.test(body))
      add(out, file, src, at, 'search-term-from-join', 'BLOCKER', `${name}: the LIKE term comes from a CTE or join column, so the planner may skip the trigram index. Fix: plpgsql with a variable.`);
  }
  for (const t of src.matchAll(/create\s+table\s+(?:if\s+not\s+exists\s+)?(?:public\.)?"?([a-z_]\w*)"?\s*\(([\s\S]*?)\);/gi))
    for (const c of t[2].matchAll(/^\s*"?([a-z_]\w*)"?\s+\w+[^,\n]*?references\s/gim)) {
      const key = `${t[1].toLowerCase()}.${c[1].toLowerCase()}`;
      if (!idx.btree.has(key)) add(out, file, src, t.index, 'foreign-key-without-index', 'WARNING', `${key} has no index: joins and cascading deletes scan the table.`);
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
  const lines = [`${title}: ${report.verdict} (blockers ${s.blockers}, warnings ${s.warnings}, reviewed ${s.reviewed})`];
  for (const x of report.findings) lines.push(`  [${x.level}][${x.rule}] ${x.where}${x.excerpt ? ` | ${x.excerpt}` : ''}\n      ${x.detail}`);
  lines.push('Reviewed exception: add `scale-ok: <reason>` on the line or the line above.');
  return lines.join('\n');
}
