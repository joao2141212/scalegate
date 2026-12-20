#!/usr/bin/env node
// scalegate [root] [--files a,b] [--live "<read-only sql command>"] [--json]. Exit code 1 when a blocker is found.
import fs from 'node:fs';
import path from 'node:path';
import { listFiles, staticScale, liveScale, render, isProduction, toBaseline, applyBaseline } from '../src/scalegate.js';

const args = process.argv.slice(2);
if (args.includes('--help') || args.includes('-h')) {
  console.log('usage: scalegate [root] [--files a,b] [--all] [--users 10000] [--baseline file] [--write-baseline file] [--live "<cmd args>"] [--json]');
  process.exit(0);
}
const value = (flag) => { const i = args.indexOf(flag); return i >= 0 ? args[i + 1] : undefined; };
const root = path.resolve(args.find((a, i) => !a.startsWith('--') && !['--files', '--live', '--users', '--baseline', '--write-baseline'].includes(args[i - 1])) ?? '.');
if (!fs.existsSync(root)) { console.error(`path not found: ${root}`); process.exit(2); }

const all = listFiles(root);
const includeAll = args.includes('--all');
const sql = all.filter(f => f.endsWith('.sql') && (includeAll || isProduction(path.relative(root, f)))).map(f => fs.readFileSync(f, 'utf8'));
const files = value('--files') ? value('--files').split(',').map(f => path.resolve(root, f)) : all;
// Files named with --files are always scanned.
let code = staticScale({ files, sqlForIndexes: sql, root, includeAll: includeAll || Boolean(value('--files')), users: Number(value('--users') ?? 10_000) });
if (value('--write-baseline')) {
  fs.writeFileSync(value('--write-baseline'), JSON.stringify(toBaseline(code), null, 2) + '\n');
  console.log(`baseline written with ${code.summary.blockers} blockers and ${code.summary.warnings} warnings`);
  process.exit(0);
}
if (value('--baseline')) code = applyBaseline(code, JSON.parse(fs.readFileSync(value('--baseline'), 'utf8')));
const live = value('--live') ? liveScale({ sqlCmd: value('--live').split(' ') }) : null;

if (args.includes('--json')) console.log(JSON.stringify({ static: code, live }, null, 2));
else {
  console.log(render(code, 'scalegate (code and SQL)'));
  if (live) console.log('\n' + render(live, 'scalegate (live database)'));
}
process.exitCode = code.summary.blockers || live?.summary.blockers ? 1 : 0;
