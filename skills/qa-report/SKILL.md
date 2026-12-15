---
name: qa-report
description: Build a QA report (Markdown, with pass/fail per case, failure details, curl repro commands, DB results and screenshots) from a QA run folder, and optionally post it to a GitLab issue or draft bug issues. Use when the user asks for a QA report or test summary, or to share or post QA results.
argument-hint: "[run dir] [post to <GitLab issue URL>]"
allowed-tools: Bash(~/.claude/skills/qa-report/scripts/report.ts:*), Bash(glab issue view:*), Bash(glab auth status:*)
---

# QA: report

User request: $ARGUMENTS

## 1. Build it

```
~/.claude/skills/qa-report/scripts/report.ts --run $RUN_DIR          # writes $RUN_DIR/report.md
~/.claude/skills/qa-report/scripts/report.ts --run $RUN_DIR --json   # machine-readable summary
```

With no run dir given, use the `RUN_DIR` from this conversation, or the newest folder in `./qa-runs/`.

Read the generated `report.md` and add a short **Findings** section at the top yourself: each product bug in one or two lines (what, expected, actual, case), then blocked or flaky items, then the assumptions made while testing. Keep the generated tables as they are.

## 2. Tell the user

Give a summary: overall result, counts, product bugs, blocked items and the path to `report.md`. Don't paste the whole report.

## 3. Share (only when asked, and confirm first)

- **Comment on a GitLab issue:** show the user the exact comment text first (findings plus summary table, not every step), and post only after they say yes: `glab issue note <id> -R <group/project> -m "<text>"`. Screenshots stay local unless the user asks to upload them.
- **Bug issues:** for each product bug the user picks, draft a title, steps to reproduce (include the redacted `repro` curl command from the API evidence), expected vs actual, and the environment and run id. Create it only after the user confirms each draft.
- Before sharing, check the text for secrets: tokens, passwords, cookies and DB URLs must already show as `<NAME>` or `***`. If anything looks unredacted, remove it.
