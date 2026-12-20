import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { scanCode, scanSql, indexCatalog, liveScale, staticScale, maskComments, listFiles, toBaseline, applyBaseline } from '../src/scalegate.js';

const none = indexCatalog([]);
const code = (src, idx = none) => { const out = []; scanCode(out, 'a.ts', src, idx); return out; };
const sql = (src) => { const out = []; scanSql(out, 'a.sql', src, indexCatalog([src])); return out; };
const rules = (out) => out.map(x => x.rule);

test('contains filter without a trigram index blocks, with the index passes', () => {
  const src = "db.from('users').select('id').ilike('name', `%${q}%`);";
  assert.deepEqual(rules(code(src)), ['contains-without-trigram']);
  const idx = indexCatalog(['create index i on public.users using gin (name gin_trgm_ops);']);
  assert.deepEqual(code(src, idx), []);
});

test('polling, huge page, loop I/O, exact count and unordered children', () => {
  assert.deepEqual(rules(code('setInterval(() => { fetch("/x") }, 1000);')), ['polling']);
  assert.deepEqual(rules(code('const PAGE_SIZE = 1000;')), ['whole-list-on-client']);
  assert.deepEqual(rules(code("for (const id of ids) { await db.from('t').select(); }")), ['n-plus-one']);
  assert.deepEqual(rules(code("db.from('t').select('*', { count: 'exact' });")), ['exact-count']);
  assert.deepEqual(rules(code("db.from('orders').select('*, order_items(*)');\n")), ['unordered-children']);
});

test('scale-ok keeps the finding as reviewed with its reason', () => {
  const [f] = code('// scale-ok: admin only, 20 rows\nconst PAGE_SIZE = 1000;');
  assert.equal(f.level, 'REVIEWED');
  assert.equal(f.reason, 'admin only, 20 rows');
});

test('foreign key without index warns, with index passes', () => {
  const table = 'create table b (\n  a_id uuid references a(id)\n);';
  assert.deepEqual(rules(sql(table)), ['foreign-key-without-index']);
  assert.deepEqual(sql(`${table}\ncreate index i on b (a_id);`), []);
});

test('live mode reads rows from the SQL runner', () => {
  const script = `const q = process.argv.at(-1);
    console.log(JSON.stringify(q.includes('pg_stat_user_tables') ? [{ relname: 't', rows: 5000, seq_scan: 500, seq_tup_read: 2500000, idx_scan: 0 }] : []));`;
  const report = liveScale({ sqlCmd: [process.execPath, '-e', script] });
  assert.equal(report.verdict, 'FAIL');
  assert.equal(report.findings[0].rule, 'table-read-by-scan');
});

const project = (files) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'scalegate-'));
  const list = Object.entries(files).map(([name, content]) => {
    const file = path.join(root, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
    return file;
  });
  return { root, files: list };
};

test('comments are masked, strings are kept', () => {
  assert.equal(maskComments('a("//x"); /* b */'), 'a("//x"); #######');
  assert.deepEqual(code('/* const PAGE_SIZE = 1000; */'), []);
});

test('only the last SQL definition counts, and non-production files are skipped', () => {
  const bad = "create or replace function f(p text) returns int language sql as $$ select 1 from t where lower(t.a) = p $$;";
  const good = 'create or replace function f(p text) returns int language sql as $$ select 1 $$;';
  const report = staticScale(project({ 'migrations/1.sql': bad, 'migrations/2.sql': good, 'docs/old.sql': bad, 'a.test.ts': 'const PAGE_SIZE = 1000;' }));
  assert.equal(report.verdict, 'PASS');
  assert.equal(report.summary.skipped, 2);
});

test('slow timer beside a push channel warns, fast timer blocks with its load', () => {
  const slow = "const MS = 60 * 1000; db.channel('x').subscribe(); setInterval(() => refresh(), MS);";
  assert.deepEqual(rules(code(slow)), ['polling-fallback']);
  const [fast] = code('setInterval(() => refresh(), 5000);');
  assert.equal(fast.level, 'BLOCKER');
  assert.match(fast.detail, /2000 requests\/s/);
});

test('primary key covers a foreign key column', () => {
  assert.deepEqual(sql('create table b (\n  a_id uuid primary key references a(id)\n);'), []);
});

test('baseline lets only new findings block', () => {
  const one = staticScale(project({ 'a.ts': 'const PAGE_SIZE = 1000;' }));
  assert.equal(applyBaseline(one, toBaseline(one)).verdict, 'PASS');
  const two = staticScale(project({ 'a.ts': 'const PAGE_SIZE = 1000;\nsetInterval(() => refresh(), 1000);' }));
  assert.equal(applyBaseline(two, toBaseline(one)).summary.blockers, 1);
});

test('an embed through the queried table foreign key is to-one', () => {
  const report = staticScale({ ...project({ 'a.ts': "db.from('checks').select('id, order_items(sku)');\n" }), sqlForIndexes: ['create table checks (\n  item_id uuid references order_items(id)\n);'] });
  assert.ok(!rules(report.findings).includes('unordered-children'));
});

test('per-row function over passed ids is only a warning', () => {
  const fn = 'create function f(p uuid[]) returns int language sql as $$ select 1 from t where t.id = any(p) and lower(t.name) = $1 $$;';
  assert.deepEqual(rules(sql(fn)), ['function-per-row-on-candidates']);
});

test('gitignored files are not listed', () => {
  const { root } = project({ '.gitignore': 'out-local/\n', 'out-local/a.ts': '1', 'src/b.ts': '1' });
  execFileSync('git', ['-C', root, 'init', '-q']);
  assert.deepEqual(listFiles(root).map(f => path.relative(root, f)), ['src/b.ts']);
});
