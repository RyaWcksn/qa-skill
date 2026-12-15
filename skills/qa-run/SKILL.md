---
name: qa-run
description: Run QA test cases end to end (API with curl, read-only DB verification, UI with playwright-cli), triage the failures and produce an evidence-backed report. Use when the user asks to run QA, run or execute test cases, or test or QA a ticket, feature or environment end to end.
argument-hint: "<case files or folder | ticket to QA> [env: staging]"
allowed-tools: Bash(~/.claude/skills/qa-run/scripts/qa-init.ts:*), Bash(~/.claude/skills/qa-run/scripts/run-case.ts:*), Bash(~/.claude/skills/qa-run/scripts/qa-log.ts:*), Bash(~/.claude/skills/qa-api/scripts/api.ts:*), Bash(~/.claude/skills/qa-db-verify/scripts/db.ts:*), Bash(~/.claude/skills/qa-report/scripts/report.ts:*), Bash(playwright-cli:*)
---

# QA: run test cases

User request: $ARGUMENTS

Scripts (Bun):
- `~/.claude/skills/qa-run/scripts/qa-init.ts`: starts a run (env file, evidence folder, `RUN_TAG`)
- `~/.claude/skills/qa-run/scripts/run-case.ts`: runs one YAML case
- `~/.claude/skills/qa-run/scripts/qa-log.ts`: records a UI or manual step
- the step skills: `qa-api` (api.ts), `qa-db-verify` (db.ts), `qa-ui` (playwright-cli), `qa-report` (report.ts)

## 1. Prepare

1. **Find the cases.** Use the files or folder the user gave, or `qa/cases/<ticket>/`. If no cases exist for a ticket yet, use the `qa-plan` skill first and get the user's OK on the plan.
2. **Pick the environment.** Use the one the user named. Otherwise list `.qa/env.*` and ask. Never pick production on your own. `qa-init.ts` refuses it unless you pass `--allow-prod`, and you pass that only when the user explicitly asked to run against production.
3. **Start the run:** `qa-init.ts --env <name> --label "<ticket or feature>"`. Note `RUN_DIR`.
4. **Smoke check** before running cases: one `api.ts` call to a health or cheap GET endpoint, and `db.ts query --run $RUN_DIR --sql "SELECT 1"`. If either fails, stop and report an environment problem rather than failing every case.

## 2. Execute each case

```
~/.claude/skills/qa-run/scripts/run-case.ts --run $RUN_DIR --case qa/cases/142/TC-001-create-order.yaml
```

- Exit **0**: pass. Exit **1**: failed (the runner stops the case at the first failed step unless `continue_on_fail`, and runs `cleanup:`).
- Exit **3**: paused at a `ui` step. Follow the `qa-ui` skill to carry out the printed step with playwright-cli, log it with `qa-log.ts`, then resume with the printed `--from N` command. If the UI step failed, log it as a failure and run `--cleanup-only` instead of resuming.
- Cases are independent. Run them one after another (they share the run's `vars.json`, so don't run them in parallel). One failing case doesn't stop the others.

## 3. Triage every failure

Look at the evidence (`$RUN_DIR/api|db|ui/...`) and sort each failure into one group:
- **Product bug**: the system breaks the requirement. Record expected vs actual, with evidence.
- **Test bug**: the case was wrong (wrong field name, outdated expectation). Fix the YAML, say what you changed and why, and re-run that case. Never change an expectation just to make a test pass unless the requirement supports the new value.
- **Environment issue**: timeouts, 5xx from unrelated services, auth expired, missing seed data. Re-run once. If it fails again, report it as blocked.
- **Flaky**: passes on re-run without changes. Still report it.

## 4. Report

Run the `qa-report` skill (`report.ts --run $RUN_DIR`). Then give the user a short summary: pass/fail counts, each product bug in one line with its evidence path, blocked items, and the report path. Ask before posting anything to GitLab.

## Rules

- DB access is read-only. Data is created and cleaned up only through the API or UI, and only data tagged with this run's `RUN_TAG` or ids it saved.
- Never print secrets (env file values, tokens, passwords). The scripts redact their output. Don't `cat` the env file.
- Run every case the user asked for, or say clearly which ones were skipped and why.
