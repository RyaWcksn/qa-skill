---
name: qa-db-verify
description: Verify QA results in a PostgreSQL database, read-only. Asserts that rows exist with the right values, retries for async processing, and takes before and after snapshots to catch unexpected side effects. Use when the user asks to verify, check or confirm data in the DB after an API call or UI action, or for the DB steps of a QA run.
argument-hint: "<what should be true in the DB> [env: staging]"
allowed-tools: Bash(~/.claude/skills/qa-db-verify/scripts/db.ts:*), Bash(~/.claude/skills/postgres-query/scripts/pg-read.ts:*), Bash(~/.claude/skills/qa-run/scripts/qa-init.ts:*)
---

# QA: DB verification (read-only)

User request: $ARGUMENTS

All SQL goes through the `postgres-query` helper. Only reads are possible: SELECT/WITH, a READ ONLY transaction, always rolled back. **Never write to the DB.** Create test data through the API (`qa-api`) or the UI (`qa-ui`). If a check needs data that can't be created that way, ask the user.

Needs a run: reuse `RUN_DIR`, or start one with `~/.claude/skills/qa-run/scripts/qa-init.ts --env <name>`. The connection comes from the env file (`DATABASE_URL`, `PGSERVICE` or `PG*`).

## 1. Learn the schema first

Before writing assertions, look at the real tables and columns, using the run's connection:

```
~/.claude/skills/qa-db-verify/scripts/db.ts schema --run $RUN_DIR                 # tables
~/.claude/skills/qa-db-verify/scripts/db.ts schema --run $RUN_DIR --table orders  # columns
~/.claude/skills/qa-db-verify/scripts/db.ts query  --run $RUN_DIR --sql "SELECT conname, pg_get_constraintdef(oid) FROM pg_constraint WHERE conrelid='orders'::regclass"
```

Also check foreign keys and triggers on the table, because they show which side effects to verify (audit logs, counters, outbox or event tables).

## 2. Assert

```
DB=~/.claude/skills/qa-db-verify/scripts/db.ts

# exact rows, in order (use ORDER BY)
$DB check --run $RUN_DIR --name order-row \
  --sql "SELECT status, qty FROM orders WHERE id = {{order_id}}" \
  --expect-rows '[{"status":"pending","qty":2}]'

# any order / partial match
$DB check --run $RUN_DIR --sql "SELECT event FROM audit_log WHERE entity_id = {{order_id}}" \
  --expect-contains '[{"event":"order.created"}]'

# counts, absence, jq on the row array
$DB check --run $RUN_DIR --sql "SELECT 1 FROM orders WHERE note = '{{RUN_TAG}}'" --expect-count 1
$DB check --run $RUN_DIR --sql "SELECT 1 FROM orders WHERE id = {{order_id}}" --expect-empty      # after delete
$DB check --run $RUN_DIR --sql "SELECT total FROM orders WHERE id = {{order_id}}" --expect-jq '.[0].total | tonumber == 50000'

# async (queue workers, webhooks): retry up to 5 times, 3s apart
$DB check --run $RUN_DIR --sql "SELECT status FROM payments WHERE order_id = {{order_id}}" \
  --expect-rows '[{"status":"settled"}]' --retry 5 --interval 3

# save a value for later steps
$DB check --run $RUN_DIR --sql "SELECT id FROM invoices WHERE order_id = {{order_id}}" --save invoice_id='.[0].id'
```

Comparison is loose: `"2"` equals `2`, and booleans match `t`/`f`. jsonb columns match as a subset. `"<not null>"` and `"<any>"` are wildcards. For timestamps use jq, for example `--expect-jq '.[0].updated_at > .[0].created_at'`.

## 3. Catch side effects with snapshot and diff

```
$DB snapshot --run $RUN_DIR --label before --sql "SELECT id, stock, updated_at FROM products WHERE id IN (5,6)"
# ... run the action through qa-api or qa-ui ...
$DB snapshot --run $RUN_DIR --label after  --sql "SELECT id, stock, updated_at FROM products WHERE id IN (5,6)"
$DB diff --run $RUN_DIR --a before --b after --key id --expect-added 0 --expect-removed 0 --expect-changed 1
```

Keep snapshot queries narrow, scoped by id or `RUN_TAG`. On a shared staging DB, other people's activity will otherwise show up as noise. Snapshots are capped at 2000 rows.

## Rules

- Every write in a test (API or UI) gets at least one DB check: the right row, the right values, and no extra rows.
- Check related tables too: audit or history rows, totals and counters, soft-delete flags, outbox or event rows.
- Write expected values from the requirement or ticket. Never copy them from whatever the DB currently returns.
- If the helper prints `REJECTED:`, rewrite the query as a plain read. Never work around the check.
- Evidence goes to `$RUN_DIR/db/`. In findings, report the SQL, the expected value and the actual value.
