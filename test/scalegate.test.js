import test from 'node:test';
import assert from 'node:assert/strict';
import { scanCode, scanSql, indexCatalog, liveScale } from '../src/scalegate.js';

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
