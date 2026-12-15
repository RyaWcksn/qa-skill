#!/usr/bin/env bun
/**
 * Execute a YAML test case step by step.
 *
 *   run-case.ts --run DIR --case FILE.yaml [--from N] [--keep-going] [--cleanup-only]
 *
 * Step kinds: api, db, snapshot, diff, sleep, ui.
 * api/db/snapshot/diff/sleep run here. A `ui` step PAUSES the runner (exit 3) and prints the
 * rendered step: do it with playwright-cli, log it with qa-log.ts, then resume with --from N+1.
 * `cleanup:` steps run when the case finishes or fails (not on a UI pause); --cleanup-only runs just them.
 * Exit: 0 pass, 1 fail, 3 paused for UI.
 */
import { readFileSync } from "node:fs";
import { basename } from "node:path";
import { die, loadRun, logResult, parseArgs, printResult, render, saveVars, type Run, type StepResult } from "./lib.ts";
import { apiStep } from "../../qa-api/scripts/api.ts";
import { dbCheck, dbDiff, dbSnapshot } from "../../qa-db-verify/scripts/db.ts";

const KINDS = ["api", "db", "snapshot", "diff", "sleep", "ui"] as const;

const a = parseArgs(Bun.argv.slice(2), [], ["keep-going", "cleanup-only"]);
if (a.help || !a.case) die("usage: run-case.ts --run DIR --case FILE.yaml [--from N] [--keep-going] [--cleanup-only]", a.help ? 0 : 2);
const run = loadRun(a.run);
const tc: any = Bun.YAML.parse(readFileSync(a.case, "utf8"));
const caseId: string = String(tc.id ?? basename(a.case).replace(/\.ya?ml$/, ""));
const steps: any[] = tc.steps ?? [];
const from = Number(a.from ?? 0);

function kindOf(step: any): string {
  const k = KINDS.find((k) => step && k in step);
  if (!k) die(`step has no known kind (${KINDS.join("/")}): ${JSON.stringify(step)}`);
  return k;
}

function exec(run: Run, step: any, idx: number | string): StepResult | "paused" {
  const kind = kindOf(step);
  const ctx = { caseId, step: idx };
  const body = step[kind];
  let r: StepResult;
  switch (kind) {
    case "api":
      r = apiStep(run, { name: body.name ?? step.name ?? `step${idx}`, ...body }, ctx);
      break;
    case "db":
      r = dbCheck(run, { name: body.name ?? step.name ?? `step${idx}`, ...body }, ctx);
      break;
    case "snapshot":
      r = dbSnapshot(run, body, ctx);
      break;
    case "diff":
      r = dbDiff(run, body, ctx);
      break;
    case "sleep":
      Bun.sleepSync(Number(body) * 1000);
      r = { ok: true, status: "info", failures: [], summary: `slept ${body}s` };
      break;
    case "ui":
      return "paused";
    default:
      die(`unknown kind ${kind}`);
  }
  printResult(kind, `[${idx}] ${body?.name ?? step.name ?? body?.label ?? ""}`.trim(), r);
  return r;
}

function cleanup() {
  const list: any[] = tc.cleanup ?? [];
  list.forEach((step, j) => {
    const r = exec(run, step, `cleanup${j}`);
    if (r === "paused") console.log(`NOTE cleanup${j} is a ui step; do it manually with playwright-cli.`);
  });
}

if (a["cleanup-only"]) {
  cleanup();
  process.exit(0);
}

if (from === 0) {
  logResult(run, { case: caseId, kind: "case", status: "info", title: tc.title ?? caseId, summary: tc.ticket ? `ticket ${tc.ticket}` : undefined });
  console.log(`CASE ${caseId}: ${tc.title ?? ""}`);
  if (tc.vars) {
    try { saveVars(run, render(tc.vars, run)); } catch (e: any) { die(`vars: ${e.message}`, 1); }
  }
}

let failed = false;
for (let i = from; i < steps.length; i++) {
  const r = exec(run, steps[i], i);
  if (r === "paused") {
    let ui: unknown;
    try { ui = render(steps[i].ui, run); } catch (e: any) { ui = { error: e.message, raw: steps[i].ui }; }
    console.log(`PAUSED at step ${i} (ui) in case ${caseId}. Do this with playwright-cli:`);
    console.log(JSON.stringify(ui, null, 2));
    console.log(`Then: qa-log.ts --run ${run.dir} --case ${caseId} --step ${i} --kind ui --status pass|fail --summary "..."`);
    console.log(`Then resume: run-case.ts --run ${run.dir} --case ${a.case} --from ${i + 1}`);
    console.log(`(If the UI step fails, run cleanup with --cleanup-only.)`);
    process.exit(3);
  }
  if (!r.ok) {
    failed = true;
    if (!steps[i].continue_on_fail && !a["keep-going"]) {
      console.log(`stopping case ${caseId} at step ${i}`);
      break;
    }
  }
}
cleanup();
console.log(`CASE ${caseId}: ${failed ? "FAIL" : "PASS (for the steps run here; see report for UI steps)"}`);
process.exit(failed ? 1 : 0);
