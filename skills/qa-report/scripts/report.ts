#!/usr/bin/env bun
/**
 * Build report.md for a QA run from results.jsonl and the evidence files.
 *
 *   report.ts --run DIR [--out FILE] [--json]
 *
 * --json prints a machine-readable summary instead of the path.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { die, parseArgs, readResults, type ResultRecord } from "../../qa-run/scripts/lib.ts";

const a = parseArgs(Bun.argv.slice(2), [], ["json"]);
if (a.help || !a.run) die("usage: report.ts --run DIR [--out FILE] [--json]", a.help ? 0 : 2);
const dir: string = a.run;
if (!existsSync(join(dir, "run.json"))) die(`not a run dir: ${dir}`);
const meta = JSON.parse(readFileSync(join(dir, "run.json"), "utf8"));
const results = readResults(dir);
const out: string = a.out ?? join(dir, "report.md");

type CaseInfo = { id: string; title: string; steps: ResultRecord[] };
const cases = new Map<string, CaseInfo>();
for (const r of results) {
  const id = r.case ?? "ad-hoc";
  if (!cases.has(id)) cases.set(id, { id, title: id === "ad-hoc" ? "Ad-hoc checks" : id, steps: [] });
  const c = cases.get(id)!;
  if (r.kind === "case") { c.title = r.title ?? c.title; c.steps = []; continue; } // a re-run restarts the case
  c.steps.push(r);
}

const verdict = (c: CaseInfo) =>
  c.steps.some((s) => s.status === "fail" || s.status === "error") ? "FAIL"
  : c.steps.some((s) => s.status === "pass") ? "PASS" : c.steps.length ? "INFO" : "NOT RUN";
const icon: Record<string, string> = { PASS: "✅", FAIL: "❌", INFO: "ℹ️", "NOT RUN": "⏸️", pass: "✅", fail: "❌", error: "⚠️", skip: "⏭️", info: "ℹ️" };
const link = (p?: string) => (p ? `[${p.split("/").pop()}](${relative(dir, p).startsWith("..") ? p : relative(dir, p)})` : "");
const cell = (s?: string) => (s ?? "").replace(/\|/g, "\\|").replace(/\n/g, " ");

const all = [...cases.values()];
const counts = { PASS: 0, FAIL: 0, INFO: 0, "NOT RUN": 0 } as Record<string, number>;
for (const c of all) counts[verdict(c)]++;

const L: string[] = [];
L.push(`# QA report: ${meta.label ?? meta.runId}`, "");
L.push(`- **Run:** \`${meta.runId}\` (tag \`${meta.runTag}\`)`);
L.push(`- **Environment:** ${meta.env}`);
L.push(`- **Started:** ${meta.startedAt}`);
L.push(`- **Result:** ${counts.FAIL ? "❌ FAIL" : "✅ PASS"} | ${counts.PASS} passed, ${counts.FAIL} failed${counts.INFO ? `, ${counts.INFO} info only` : ""}`, "");

L.push("## Summary", "", "| Case | Title | Result | Steps |", "|---|---|---|---|");
for (const c of all) L.push(`| ${c.id} | ${cell(c.title)} | ${icon[verdict(c)]} ${verdict(c)} | ${c.steps.length} |`);
L.push("");

const failedSteps: { c: CaseInfo; s: ResultRecord }[] = [];
for (const c of all) {
  L.push(`## ${icon[verdict(c)]} ${c.id}: ${c.title}`, "", "| # | Kind | Step | Result | Detail | Evidence |", "|---|---|---|---|---|---|");
  for (const s of c.steps) {
    L.push(`| ${s.step ?? ""} | ${s.kind} | ${cell(s.name)} | ${icon[s.status] ?? ""} ${s.status} | ${cell(s.summary)} | ${link(s.evidence)} |`);
    if (s.status === "fail" || s.status === "error") failedSteps.push({ c, s });
  }
  L.push("");
}

if (failedSteps.length) {
  L.push("## Failures", "");
  for (const { c, s } of failedSteps) {
    L.push(`### ${c.id} step ${s.step ?? "?"}: ${s.kind} ${s.name ?? ""}`, "");
    for (const f of s.failures ?? []) L.push(`- ${f}`);
    if (s.evidence && s.kind === "api" && existsSync(s.evidence)) {
      try {
        const ev = JSON.parse(readFileSync(s.evidence, "utf8"));
        if (ev.repro) L.push("", "Reproduce:", "", "```sh", ev.repro, "```");
      } catch {}
    }
    if (s.evidence && /\.(png|jpe?g)$/i.test(s.evidence)) L.push("", `![screenshot](${relative(dir, s.evidence)})`);
    L.push("");
  }
}

writeFileSync(out, L.join("\n"));
if (a.json) {
  console.log(JSON.stringify({ report: out, runId: meta.runId, env: meta.env, counts, cases: all.map((c) => ({ id: c.id, title: c.title, result: verdict(c) })) }, null, 2));
} else {
  console.log(`report: ${out}`);
  console.log(`${counts.FAIL ? "FAIL" : "PASS"}: ${counts.PASS} passed, ${counts.FAIL} failed, ${counts.INFO} info, ${counts["NOT RUN"]} not run`);
}
