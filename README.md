# claude-qa-skills

[Claude Code](https://claude.com/claude-code) skills for QA work. They turn a ticket into test cases, run them against a real environment (API with curl, a **read-only** Postgres check, UI with playwright-cli), and produce a report backed by evidence.

```
/qa-plan <GitLab issue URL | feature description>   → qa/cases/<ticket>/TC-*.yaml
/qa-run  qa/cases/<ticket> env: staging              → qa-runs/<RUN_ID>/ (evidence)
/qa-report                                           → qa-runs/<RUN_ID>/report.md
```

| Skill | What it does |
|---|---|
| `qa-plan` | Reads the issue, the code and the DB schema, then writes YAML cases: happy path, negative, boundaries, side effects, async |
| `qa-run` | Starts a run, runs a smoke check, runs each case, and sorts every failure as a product bug, test bug, environment issue or flaky result |
| `qa-api` | One HTTP step: checks status, jq conditions and response time, saves values for later steps, keeps a redacted curl command to reproduce it |
| `qa-db-verify` | Read-only checks on rows, counts and jq conditions, with retry for async work, plus before/after snapshot and diff |
| `qa-ui` | Browser steps with playwright-cli: acts on snapshot refs, checks visible text, saves screenshots, logs console and network errors |
| `qa-report` | Builds a Markdown report, and can post it to a GitLab issue or draft bug issues if you confirm first |
| `postgres-query` | Read-only SQL runner that `qa-db-verify` depends on (also works as a skill by itself) |
| `gitlab-issues` | Fetches and explains GitLab issues with `glab`. `qa-plan` uses it |

## Install

Requirements: [Bun](https://bun.sh) 1.2.21 or newer, `curl`, `jq`. Optional: [`playwright-cli`](https://www.npmjs.com/package/@playwright/cli) for UI steps, and [`glab`](https://gitlab.com/gitlab-org/cli) for GitLab issues.

```sh
git clone https://github.com/RyaWcksn/claude-qa-skills.git
cd claude-qa-skills
./install.sh
```

This symlinks each folder in `skills/` into `~/.claude/skills/`, so `git pull` updates them. Restart Claude Code afterwards.

| Option | Effect |
|---|---|
| `--copy` | Copy the skills instead of symlinking them |
| `--force` | If a skill with the same name already exists, rename it to `<name>.bak-<time>` and install this one |
| `--uninstall` | Remove the symlinks this repo created |
| `CLAUDE_SKILLS_DIR=...` | Install somewhere other than `~/.claude/skills` |

The scripts use paths under `~/.claude/skills/<skill>/`, so install the skills there (the default) or symlink them there.

## Set up a project

In the project you want to test:

```sh
mkdir -p .qa && cp ~/.claude/skills/qa-run/templates/env.example .qa/env.staging
echo '.qa/env.*' >> .gitignore
echo 'qa-runs/' >> .gitignore
```

Fill in `BASE_URL`, `APP_URL`, the auth settings, `QA_USER`/`QA_PASSWORD` and `DATABASE_URL`. Using a read-only database role is recommended. For the test case format, see [`skills/qa-run/templates/testcase.example.yaml`](skills/qa-run/templates/testcase.example.yaml).

## Safety

- A run refuses any environment that looks like production unless you explicitly ask for it.
- The database is only read: queries are allow-listed and run in a READ ONLY transaction that is always rolled back.
- Everything a run creates is tagged with `RUN_TAG`. Cleanup only touches that data, and only through the API or UI.
- Tokens, passwords, cookies and DB URLs are redacted in all evidence and output.

## License

MIT
