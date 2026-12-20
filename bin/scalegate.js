#!/usr/bin/env node
// scalegate [root] [--files a,b] [--live "<read-only sql command>"] [--json]. Exit code 1 when a blocker is found.
import fs from 'node:fs';
import path from 'node:path';
import { walkFiles, staticScale, liveScale, render } from '../src/scalegate.js';

const args = process.argv.slice(2);
if (args.includes('--help') || args.includes('-h')) {
  console.log('usage: scalegate [root] [--files a,b] [--live "<cmd args>"] [--json]');
  process.exit(0);
}
const value = (flag) => { const i = args.indexOf(flag); return i >= 0 ? args[i + 1] : undefined; };
const root = path.resolve(args.find((a, i) => !a.startsWith('--') && !['--files', '--live'].includes(args[i - 1])) ?? '.');
if (!fs.existsSync(root)) { console.error(`path not found: ${root}`); process.exit(2); }

const all = walkFiles(root);
const sql = all.filter(f => f.endsWith('.sql')).map(f => fs.readFileSync(f, 'utf8'));
const files = value('--files') ? value('--files').split(',').map(f => path.resolve(root, f)) : all;
const code = staticScale({ files, sqlForIndexes: sql, root });
const live = value('--live') ? liveScale({ sqlCmd: value('--live').split(' ') }) : null;

if (args.includes('--json')) console.log(JSON.stringify({ static: code, live }, null, 2));
else {
  console.log(render(code, 'scalegate (code and SQL)'));
  if (live) console.log('\n' + render(live, 'scalegate (live database)'));
}
process.exitCode = code.summary.blockers || live?.summary.blockers ? 1 : 0;
