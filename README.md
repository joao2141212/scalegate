# scalegate

Catches database code that works with 100 rows and falls over with 100,000.

No dependencies. Node 20 or newer. Aimed at Postgres and `supabase-js` projects.

```
node bin/scalegate.js path/to/project
node bin/scalegate.js path/to/project --live "./run-readonly-sql.sh"
```

Exit code is 1 when a blocker is found, so it can gate a CI job or an editor hook.

## What it finds

| Rule | Level |
|---|---|
| `ILIKE '%x%'` without a trigram index | blocker |
| function applied to every row inside a SQL filter | blocker |
| `LIKE` term coming from a join inside a SQL function | blocker |
| data polling with `setInterval` | blocker |
| page size or limit of 500 rows or more | blocker |
| embedded child rows without `ORDER BY` | blocker |
| awaited I/O inside a loop | warning |
| `count: 'exact'` | warning |
| foreign key without an index | warning |

`--live` runs your command with one SQL string as the last argument and expects JSON rows.
It reads table scan statistics, foreign keys, function bodies and `pg_stat_statements`.
Use a read-only role.

## Reviewed exceptions

```ts
// scale-ok: admin screen, table is capped at 20 rows
const PAGE_SIZE = 1000;
```

The finding stays listed with its reason and stops blocking.

## Limits

The static scan uses text patterns, not a parser. Expect some false positives and misses.
It only reads the `public` schema.

## Tests

```
npm test
```
