---
name: postgres-query
description: Query a PostgreSQL database in strict read-only mode (SELECT, WITH, SHOW, EXPLAIN only; never INSERT/UPDATE/DELETE/DROP/ALTER/CREATE/TRUNCATE etc.). Use when the user asks to look at, inspect, explore, count, or fetch data from a Postgres database, or to describe its tables and schema.
argument-hint: "<question about the data> [db: <postgres url or service name>]"
allowed-tools: Bash(~/.claude/skills/postgres-query/scripts/pg-read.ts:*)
---

# PostgreSQL read-only query

User request: $ARGUMENTS

## Hard rule

This skill is **read-only**. Never modify data or schema, and never run `psql` or any other database client directly.
Every query goes through the helper:

```
~/.claude/skills/postgres-query/scripts/pg-read.ts [--db CONN] [--limit N] [--csv|--json] [--timeout SEC] "SQL"
```

The helper is a Bun/TypeScript script using Bun's built-in Postgres client (no `psql` needed). It enforces this on its own:
- Only one statement, starting with `SELECT`, `WITH`, `TABLE`, `VALUES`, `SHOW` or `EXPLAIN` (no `EXPLAIN ANALYZE`).
- Rejects write/DDL/transaction/`SET` keywords, `SELECT ... INTO`, `FOR UPDATE/SHARE`, dollar quoting, psql `\` meta-commands, and side-effecting functions (`nextval`, `pg_terminate_backend`, `dblink`, `lo_*`, `pg_read_file`, `pg_sleep`, ...).
- Runs inside `BEGIN READ ONLY ... ROLLBACK` on a session set to read-only, a 30s statement timeout and a 5s lock timeout.
- Wraps row-returning queries in `LIMIT 200` by default (`--limit 0` turns it off; only use that when the user needs every row).

If the user asks for a write (insert, update, delete, drop, alter, migration, ...), refuse and tell them this skill is read-only. You may show the SQL for them to run themselves, but do not run it.
If the helper prints `REJECTED:`, do not try to get around the check; rewrite the query as a plain read, or explain why it can't be done read-only.

## Connection

Pick the connection in this order:
1. `--db` given by the user: a URL like `postgresql://user@host:5432/dbname` or a service name from `~/.pg_service.conf`.
2. `$DATABASE_URL`.
3. `PGSERVICE`, or the libpq env vars (`PGHOST`, `PGPORT`, `PGUSER`, `PGDATABASE`, `PGSSLMODE`).

A missing password is looked up in `~/.pgpass`. TLS is used when `sslmode` is `require`, `verify-ca` or `verify-full`.

Prefer service names or `~/.pgpass` so passwords don't end up in the conversation. Don't echo passwords back to the user.
If nothing connects, tell the user how to set one of these up, and suggest a read-only database role for extra safety.

## Workflow

1. **Learn the schema first** if you don't know it:
   - Tables: `SELECT table_schema, table_name FROM information_schema.tables WHERE table_schema NOT IN ('pg_catalog','information_schema') ORDER BY 1,2`
   - Columns: `SELECT column_name, data_type, is_nullable, column_default FROM information_schema.columns WHERE table_schema='public' AND table_name='<t>' ORDER BY ordinal_position`
   - Foreign keys: `SELECT conname, conrelid::regclass, confrelid::regclass, pg_get_constraintdef(oid) FROM pg_constraint WHERE contype='f' AND (conrelid='<t>'::regclass OR confrelid='<t>'::regclass)`
   - Indexes: `SELECT indexname, indexdef FROM pg_indexes WHERE tablename='<t>'`
   - Row estimate: `SELECT reltuples::bigint FROM pg_class WHERE oid='<t>'::regclass`
2. **Write the query**. Select only the columns you need, and filter early. For large tables, check the row estimate first and prefer aggregates over raw rows.
3. **Run it** with the helper. Use `--csv` or `--json` when the output will be processed further.
4. **Answer** the user's question in plain words, then show the relevant rows (a short table) and the SQL you ran. Say so if the result was cut off by the row limit.
