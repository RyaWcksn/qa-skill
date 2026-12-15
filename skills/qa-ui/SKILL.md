---
name: qa-ui
description: Test web UI flows with playwright-cli for QA. Opens pages, logs in, clicks and fills by accessibility snapshot refs, checks visible text, captures screenshots and console errors as evidence, and records pass or fail in the QA run. Use when the user asks to test, check or verify something in the web app UI, or for the UI steps of a QA run (including runner pauses at a `ui` step).
argument-hint: "<flow or page to test> [env: staging]"
allowed-tools: Bash(playwright-cli:*), Bash(~/.claude/skills/qa-run/scripts/qa-log.ts:*), Bash(~/.claude/skills/qa-run/scripts/qa-init.ts:*), Bash(~/.claude/skills/qa-db-verify/scripts/db.ts:*)
---

# QA: UI testing with playwright-cli

User request: $ARGUMENTS

## Setup

1. Check the tool: `playwright-cli --version`. If it's missing, ask the user to install it (`npm install -g @playwright/cli@latest`) and stop. Don't install global packages yourself.
2. Run `playwright-cli --help` once per session, and `playwright-cli --help <command>` before any command you haven't used yet. Flags change between versions, so trust the help output over this file.
3. You need a run. Reuse `RUN_DIR`, or start one with `~/.claude/skills/qa-run/scripts/qa-init.ts --env <name>`. `APP_URL`, `QA_USER` and `QA_PASSWORD` come from the run's env file and saved values from `$RUN_DIR/vars.json`. Read those two files with grep for the keys you need, and **never print `QA_PASSWORD`**. Type it straight into the field.
4. Use one named browser session per run, so the login is reused across steps: `-s=qa-<RUN_ID>` (check `--help` for the session flag).

## Working loop for each UI step

1. **Navigate**: `playwright-cli open <url>` the first time, then `goto <url>`.
2. **Snapshot**: `playwright-cli snapshot` returns the accessibility tree with element refs (e.g. `e21`).
3. **Act by ref**: `click <ref>`, `fill <ref> "<text>"`, `select`, `check`, `press Enter`, and so on. Take a new snapshot after every navigation or big DOM change. Refs from an old snapshot are stale.
4. **Assert**: confirm each expected text or state appears in a fresh snapshot (labels, values, button enabled or disabled, error messages). Wait or retry the snapshot a few times for async content before you call it a failure.
5. **Evidence**: take a screenshot after the final state and on any failure, and save it to `$RUN_DIR/ui/<case>-s<step>-<name>.png` (use the screenshot command's filename option, or move the file it reports). Check `playwright-cli console` for errors and `network` for failed requests (4xx or 5xx), and record them as findings even when the visible check passes.
6. **Log the result**:
   ```
   ~/.claude/skills/qa-run/scripts/qa-log.ts --run $RUN_DIR --case TC-001 --step 6 --kind ui \
     --name order-visible-in-app --status pass --summary "order page shows Pending, Qty: 2" \
     --evidence $RUN_DIR/ui/TC-001-s6-order-visible-in-app.png
   ```
   On failure, use `--status fail` and add one `--failure "expected 'Pending', page shows 'Draft'"` for each problem.
7. **Cross-check the DB**: when the UI action writes data, verify it with `qa-db-verify` (`db.ts check`). A success toast doesn't prove the data was saved.

## When resuming a `qa-run` pause

The runner prints the rendered `ui` step: `goto`, `login`, `do` (natural-language actions), `expect_text` and `screenshot`. Carry it out exactly as written. If `login: true` and the page shows a login form, log in as `QA_USER` first. Then log the result and resume the runner with the command it printed.

## What to look for beyond the happy path

- Form validation: empty or invalid inputs show clear messages, and the submit button stays disabled while required fields are empty.
- Double submit: clicking twice quickly must not create duplicates. Check the count with a DB query.
- Navigation: refreshing the page keeps the state, and the back button doesn't resubmit.
- Permissions: a lower-privilege user can't see or use restricted actions (needs a second user in the env file).
- Data shown matches the DB: formatting of money, dates and status labels.

## Rules

- Only test environments the run allows. Never use the user's own browser profile or real accounts.
- Put `RUN_TAG` in free-text inputs (names, notes) for any data you create, so it can be traced and cleaned up.
- Don't use raw CSS or XPath selectors when a snapshot ref exists. If a needed element has no accessible name, report that as an accessibility finding.
- Close the session when finished: `playwright-cli close` (with the session flag).
