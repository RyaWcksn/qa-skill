---
name: qa-plan
description: Turn a ticket, GitLab issue, PR or feature description into executable QA test cases (YAML) covering API calls, DB checks and UI checks. Use when the user asks to plan QA, write test cases or scenarios, or prepare testing for a ticket or feature, before running them with qa-run.
argument-hint: "<GitLab issue URL | feature description> [out: qa/cases/<name>]"
allowed-tools: Bash(~/.claude/skills/gitlab-issues/scripts/gl-issue.sh:*), Bash(glab api:*), Bash(~/.claude/skills/qa-db-verify/scripts/db.ts:*), Bash(~/.claude/skills/qa-run/scripts/qa-init.ts:*)
---

# QA: plan test cases

User request: $ARGUMENTS

Output: one YAML file per case in `qa/cases/<ticket-or-feature>/TC-NNN-<slug>.yaml` inside the current project (or the folder the user names), following `~/.claude/skills/qa-run/templates/testcase.example.yaml`. Read that template first. It documents every step kind.

## 1. Understand what should happen

- GitLab issue URL: fetch it with the `gitlab-issues` skill's helper, including comments and linked MRs. Pull out the acceptance criteria. If there aren't any, write them down as your own assumptions.
- Look at the code if it's available: route or controller definitions, the OpenAPI or Swagger spec, request validation (DTOs, schemas), and the models or migrations for the tables involved. This tells you exact paths, field names, status codes and side effects.
- Look at the real schema read-only (start a run with `qa-init.ts --env <name>` if needed, then use `db.ts schema --run $RUN_DIR --table <t>`), so DB checks use real column names.

## 2. Design the cases

For each acceptance criterion, write at least:
1. **Happy path** end to end: API (or UI) action → DB check → UI shows it, if there's a UI.
2. **Negative cases**: validation errors, missing auth (401), wrong user (403 or 404), not found, invalid state transitions, duplicates.
3. **Boundaries**: min and max lengths and amounts, zero, empty lists, unicode, time zones and dates if relevant.
4. **Side effects**: snapshot and diff of related tables (stock, balances, counters, audit logs, outbox or events), so nothing extra changes.
5. **Async behaviour**: use `retry`/`interval` on DB checks that wait on workers or webhooks.

Keep each case independent. It creates its own data (tagged with `{{RUN_TAG}}`), saves the ids it needs, and removes that data in `cleanup:`. Expected values come from the requirement, never from what the system currently does.

Prefer API steps for setup and checks, because they are fast and stable. Use `ui` steps only for what the user actually sees or does in the browser. Keep `do:` instructions concrete ("click the 'Cancel order' button, confirm the dialog").

## 3. Review before running

Show the user a compact table: case id, title, type (happy, negative, edge), and steps (API, DB, UI). List any assumptions or open questions about unclear requirements. Write the files, then suggest running them with `qa-run`. Don't run them in the same turn unless the user asked for it.
