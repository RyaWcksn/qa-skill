---
name: qa-api
description: Test HTTP API endpoints with curl during QA. Sends a request, asserts status, body (jq) and response time, saves values like ids or tokens for later steps, and keeps redacted evidence. Use when the user asks to test, hit, call, check or verify an API endpoint, or for the API steps of a QA run.
argument-hint: "<endpoint or behaviour to test> [env: staging]"
allowed-tools: Bash(~/.claude/skills/qa-api/scripts/api.ts:*), Bash(~/.claude/skills/qa-run/scripts/qa-init.ts:*), Bash(~/.claude/skills/qa-report/scripts/report.ts:*)
---

# QA: API testing with curl

User request: $ARGUMENTS

## 1. Get a run

Every call needs a run folder (evidence, saved vars, results). If no `RUN_DIR` exists in this conversation yet, start one:

```
~/.claude/skills/qa-run/scripts/qa-init.ts --env staging [--label "short text"]
```

It reads `./.qa/env.<name>` (template: `~/.claude/skills/qa-run/templates/env.example`) and prints `RUN_DIR`, `RUN_ID` and `RUN_TAG`. It refuses production unless the user explicitly asked for it. If the env file is missing, tell the user how to create it. Don't create it with their secrets yourself.

## 2. Send and assert

```
~/.claude/skills/qa-api/scripts/api.ts --run $RUN_DIR --name create-order \
  --method POST --url /orders \
  --data '{"product_id":5,"qty":2,"note":"{{RUN_TAG}}"}' \
  --expect-status 201 \
  --expect-jq '.data.id != null' --expect-jq '.data.status == "pending"' \
  --max-ms 2000 \
  --save order_id=.data.id
```

- `/path` URLs get `BASE_URL` in front. `{{var}}` uses saved vars, env values, `RUN_ID` and `RUN_TAG`.
- With no `--expect-status`, any 2xx passes. `--expect-status 200,204` accepts either code.
- `--save var=JQ` stores a value in the run's `vars.json` for later steps (API, DB or UI).
- Auth comes from the env file: `QA_AUTH_HEADER`, then `QA_TOKEN` (Bearer), plus `QA_COOKIE`. To log in through the API instead: call the login endpoint with `--no-auth --save auth_token=.token`, then send `-H 'Authorization: Bearer {{auth_token}}' --no-auth`.
- `--form k=v` sends multipart form fields, `--data @file.json` sends a body from a file, and `--case ID` groups the step under a test case in the report.
- Exit 0 means pass, 1 means fail. Evidence goes to `$RUN_DIR/api/<name>.json` with the request, response, checks and a redacted `repro` curl command.

## 3. What to cover for each endpoint

Test the happy path, then the cases that usually find bugs:
- Validation: missing or empty required fields, wrong types, values past the limits → expect 400 or 422 with a useful error body.
- Auth: no token → 401. A different user's resource → 403 or 404, never 200.
- Not found: an unknown id → 404.
- Duplicates and idempotency: send the same create twice and check that the second one returns a conflict or the same id.
- State rules: actions that aren't allowed in the current state (for example, cancelling an order that already shipped).
- Pair every write with a DB check (skill `qa-db-verify`). A 201 response doesn't prove the data was stored correctly.

## Rules

- Never run against production unless the user explicitly says so, even if an env file exists for it.
- Put `{{RUN_TAG}}` in a free-text field (note, name, description) of everything you create, so DB checks and cleanup can find this run's data.
- Only DELETE or modify records this run created (saved ids, or rows carrying `RUN_TAG`).
- Never print tokens, passwords or cookies. The script redacts them. Don't `cat` the env file.
- Report failures with the expected value, the actual value and the evidence path. Don't retry until it passes. Keep a flaky result as a finding.
- Finish by running `~/.claude/skills/qa-report/scripts/report.ts --run $RUN_DIR` when it was a standalone API check session.
