#!/usr/bin/env bun
/**
 * Start a QA run: load an environment file, create the evidence folder.
 *
 *   qa-init.ts --env staging [--env-file PATH] [--label TEXT] [--runs-dir DIR] [--allow-prod]
 *
 * Env file default: ./.qa/env.<name>. Run folder: ./qa-runs/<RUN_ID>/ (or --runs-dir / $QA_RUNS_DIR).
 * Prints RUN_DIR, RUN_ID and RUN_TAG. Pass RUN_DIR as --run to every other qa script.
 */
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { homedir } from "node:os";
import { die, parseArgs, parseEnvFile } from "./lib.ts";

const a = parseArgs(Bun.argv.slice(2), [], ["allow-prod"]);
const TEMPLATE = join(homedir(), ".claude/skills/qa-run/templates/env.example");
if (a.help || !a.env) die(`usage: qa-init.ts --env NAME [--env-file PATH] [--label TEXT] [--runs-dir DIR] [--allow-prod]`, a.help ? 0 : 2);

const envFile = resolve(a["env-file"] ?? join(".qa", `env.${a.env}`));
if (!existsSync(envFile))
  die(`env file not found: ${envFile}\nCreate it from the template:\n  mkdir -p .qa && cp ${TEMPLATE} .qa/env.${a.env}\nand add '.qa/env.*' to .gitignore.`);

const env = parseEnvFile(envFile);
const kind = (env.QA_ENV_KIND ?? "").toLowerCase();
const looksProd = /prod/i.test(a.env) || kind === "production" || kind === "prod";
if (looksProd && !a["allow-prod"]) die(`REFUSED: '${a.env}' looks like production. QA runs create and change data. Re-run with --allow-prod only if the user explicitly asked for it.`);
if (!env.BASE_URL && !env.APP_URL) console.error("warning: neither BASE_URL nor APP_URL set in env file");

const now = new Date();
const p = (n: number) => String(n).padStart(2, "0");
const runId = `${now.getFullYear()}${p(now.getMonth() + 1)}${p(now.getDate())}-${p(now.getHours())}${p(now.getMinutes())}${p(now.getSeconds())}-${crypto.randomUUID().slice(0, 4)}`;
const runTag = `qa-${runId}`;
const runsDir = resolve(a["runs-dir"] ?? process.env.QA_RUNS_DIR ?? "qa-runs");
const dir = join(runsDir, runId);
for (const sub of ["api", "db", "ui"]) mkdirSync(join(dir, sub), { recursive: true });

writeFileSync(
  join(dir, "run.json"),
  JSON.stringify({ runId, runTag, env: a.env, envFile, label: a.label ?? null, startedAt: now.toISOString(), allowProd: !!a["allow-prod"] }, null, 2),
);
writeFileSync(join(dir, "vars.json"), "{}");

const secretNames = Object.keys(env).filter((k) => /TOKEN|SECRET|PASS|COOKIE|KEY|AUTH|DATABASE_URL/i.test(k));
console.log(`RUN_DIR=${dir}`);
console.log(`RUN_ID=${runId}`);
console.log(`RUN_TAG=${runTag}`);
console.log(`ENV=${a.env}${kind ? ` (${kind})` : ""}`);
for (const k of ["BASE_URL", "APP_URL"]) if (env[k]) console.log(`${k}=${env[k]}`);
console.log(`secrets set (values hidden): ${secretNames.join(", ") || "none"}`);
