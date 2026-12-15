#!/usr/bin/env bun
/**
 * Record a manually executed step (usually UI via playwright-cli) in the run's results.
 *
 *   qa-log.ts --run DIR --kind ui --status pass|fail|skip|info --summary TEXT
 *             [--case ID] [--step N] [--name NAME] [--failure TEXT]... [--evidence PATH]
 */
import { die, loadRun, logResult, parseArgs } from "./lib.ts";

const a = parseArgs(Bun.argv.slice(2), ["failure"]);
const statuses = ["pass", "fail", "error", "skip", "info"];
if (a.help || !a.kind || !statuses.includes(a.status)) die(`usage: qa-log.ts --run DIR --kind ui --status ${statuses.join("|")} --summary TEXT [--case ID] [--step N] [--name N] [--failure TEXT]... [--evidence PATH]`, a.help ? 0 : 2);
const run = loadRun(a.run);
logResult(run, {
  case: a.case, step: a.step !== undefined && /^\d+$/.test(a.step) ? Number(a.step) : a.step,
  kind: a.kind, name: a.name, status: a.status, summary: a.summary, failures: a.failure, evidence: a.evidence,
});
console.log(`logged ${a.status.toUpperCase()} ${a.kind}${a.case ? ` ${a.case}` : ""}${a.step !== undefined ? ` step ${a.step}` : ""}`);
