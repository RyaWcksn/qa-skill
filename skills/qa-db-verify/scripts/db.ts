#!/usr/bin/env bun
/**
 * Read-only DB verification for QA runs. All SQL goes through postgres-query's pg-read.ts
 * (SELECT/WITH only, READ ONLY transaction, always rolled back).
 *
 *   db.ts check    --run DIR --sql SQL [--name N] [--case ID]
 *                  [--expect-rows JSON] [--expect-contains JSON] [--expect-count N] [--expect-empty]
 *                  [--expect-jq EXPR]... [--save var=JQ]... [--retry N] [--interval SEC]
 *   db.ts snapshot --run DIR --label L --sql SQL [--limit N]
 *   db.ts query    --run DIR --sql SQL [--limit N]          (ad-hoc read, not recorded)
 *   db.ts schema   --run DIR [--table T]                    (list tables / columns)
 *   db.ts diff     --run DIR --a L1 --b L2 [--key id[,col2]] [--expect-added N] [--expect-removed N] [--expect-changed N]
 *
 * Connection comes from the run's env file (DATABASE_URL or PG* vars).
 * Expected values compare loosely ("2" == 2). "<not null>" and "<any>" are wildcards.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import {
  asList, die, evidenceName, jqTrue, jqValue, loadRun, logResult, parseArgs, printResult, redact, render, renderStr, saveVars,
  type Ctx, type Run, type StepResult,
} from "../../qa-run/scripts/lib.ts";

// QA_PG_READ overrides the helper path (used for testing only).
const PG_READ = process.env.QA_PG_READ ?? join(homedir(), ".claude/skills/postgres-query/scripts/pg-read.ts");

type Row = Record<string, unknown>;

export function query(run: Run, sql: string, limit?: number): { rows?: Row[]; error?: string } {
  if (!existsSync(PG_READ)) return { error: `postgres-query helper not found at ${PG_READ}` };
  const env: Record<string, string | undefined> = { ...process.env };
  for (const [k, v] of Object.entries(run.env)) if (k === "DATABASE_URL" || k.startsWith("PG")) env[k] = v;
  const args = [process.execPath, PG_READ, "--json"];
  if (limit !== undefined) args.push("--limit", String(limit));
  args.push(sql);
  const p = Bun.spawnSync(args, { env, stdout: "pipe", stderr: "pipe" });
  if (p.exitCode !== 0) return { error: redact((p.stderr.toString() + p.stdout.toString()).trim(), run) };
  const out = p.stdout.toString().trim();
  try {
    return { rows: JSON.parse(out || "[]") };
  } catch {
    return { error: `unexpected output: ${out.slice(0, 200)}` };
  }
}

function looseEq(a: unknown, e: unknown): boolean {
  if (e === "<any>") return true;
  if (e === "<not null>") return a !== null && a !== undefined;
  if (e === null) return a === null || a === undefined;
  if (a === null || a === undefined) return false;
  if (Array.isArray(e)) {
    let arr = a;
    if (typeof a === "string") try { arr = JSON.parse(a); } catch {}
    return Array.isArray(arr) && arr.length === e.length && e.every((x, i) => looseEq(arr[i], x));
  }
  if (typeof e === "object") {
    let obj = a;
    if (typeof a === "string") try { obj = JSON.parse(a); } catch {}
    return typeof obj === "object" && obj !== null && Object.entries(e).every(([k, v]) => looseEq((obj as Row)[k], v));
  }
  if (typeof e === "number") return !isNaN(Number(a)) && Number(a) === e;
  if (typeof e === "boolean") return String(a) === String(e) || (e ? a === "t" : a === "f");
  return String(a) === String(e);
}

const rowMatches = (a: Row, e: Row) => Object.entries(e).every(([k, v]) => looseEq(a[k], v));
const showRow = (r: Row) => JSON.stringify(r);

export type DbCheck = {
  name?: string;
  sql: string;
  expect?: { rows?: Row[]; contains?: Row[]; count?: number; empty?: boolean; jq?: string | string[] };
  save?: Record<string, string>;
  retry?: number;
  interval?: number;
};

function evaluate(rows: Row[], ex: DbCheck["expect"] = {}): string[] {
  const f: string[] = [];
  const any = ex.rows || ex.contains || ex.count !== undefined || ex.empty || ex.jq;
  if (!any && rows.length === 0) f.push("expected at least one row, got 0");
  if (ex.empty && rows.length) f.push(`expected no rows, got ${rows.length}`);
  if (ex.count !== undefined && rows.length !== Number(ex.count)) f.push(`expected ${ex.count} rows, got ${rows.length}`);
  if (ex.rows) {
    if (rows.length !== ex.rows.length) f.push(`expected ${ex.rows.length} rows, got ${rows.length}`);
    ex.rows.forEach((e, i) => {
      if (i < rows.length && !rowMatches(rows[i], e)) f.push(`row ${i}: expected ${showRow(e)}, got ${showRow(rows[i])}`);
    });
  }
  for (const e of ex.contains ?? []) if (!rows.some((r) => rowMatches(r, e))) f.push(`no row matches ${showRow(e)}`);
  const json = JSON.stringify(rows);
  for (const expr of asList(ex.jq)) {
    const r = jqTrue(expr, json);
    if (!r.ok) f.push(`jq assertion failed: ${expr}${r.err ? ` (${r.err})` : ""}`);
  }
  return f;
}

export function dbCheck(run: Run, raw: DbCheck, ctx: Ctx = {}): StepResult {
  const name = raw.name ?? "check";
  let s: DbCheck;
  try {
    s = render(raw, run);
  } catch (e: any) {
    logResult(run, { case: ctx.caseId, step: ctx.step, kind: "db", name, status: "error", failures: [e.message] });
    return { ok: false, status: "fail", failures: [e.message], summary: "template error" };
  }
  const attempts = 1 + Number(s.retry ?? 0);
  let rows: Row[] = [];
  let failures: string[] = [];
  let tries = 0;
  for (; tries < attempts; tries++) {
    if (tries) Bun.sleepSync(Number(s.interval ?? 2) * 1000);
    const q = query(run, s.sql);
    if (q.error) { failures = [`query error: ${q.error}`]; if (q.error.includes("REJECTED")) break; continue; }
    rows = q.rows!;
    failures = evaluate(rows, s.expect);
    if (!failures.length) break;
  }
  const saved: Record<string, unknown> = {};
  if (!failures.length)
    for (const [v, expr] of Object.entries(s.save ?? {})) {
      const r = jqValue(expr, JSON.stringify(rows));
      if (r.value === undefined) failures.push(`could not save ${v}: ${r.err}`);
      else saved[v] = r.value;
    }
  if (Object.keys(saved).length) saveVars(run, saved);

  const evidence = join(run.dir, "db", `${evidenceName(ctx, name)}.json`);
  writeFileSync(evidence, redact(JSON.stringify({ name, sql: s.sql, expect: s.expect ?? null, attempts: Math.min(tries + 1, attempts), rows, failures, saved }, null, 2), run));
  const ok = failures.length === 0;
  const summary = `${rows.length} row(s)${attempts > 1 ? `, attempt ${Math.min(tries + 1, attempts)}/${attempts}` : ""}${Object.keys(saved).length ? ` saved ${Object.keys(saved).join(",")}` : ""}`;
  const r: StepResult = { ok, status: ok ? "pass" : "fail", failures, summary, evidence };
  logResult(run, { case: ctx.caseId, step: ctx.step, kind: "db", name, status: r.status, summary, failures, evidence });
  return r;
}

export function dbSnapshot(run: Run, raw: { label: string; sql: string; limit?: number }, ctx: Ctx = {}): StepResult {
  const sql = renderStr(raw.sql, run);
  const limit = raw.limit ?? 2000;
  const q = query(run, sql, limit);
  if (q.error) {
    logResult(run, { case: ctx.caseId, step: ctx.step, kind: "snapshot", name: raw.label, status: "error", failures: [q.error] });
    return { ok: false, status: "fail", failures: [q.error], summary: "snapshot failed" };
  }
  const evidence = join(run.dir, "db", `snap-${raw.label}.json`);
  writeFileSync(evidence, redact(JSON.stringify({ label: raw.label, sql, rows: q.rows }, null, 2), run));
  const capped = q.rows!.length === limit ? ` (capped at ${limit}; narrow the WHERE clause)` : "";
  const summary = `${q.rows!.length} row(s)${capped}`;
  logResult(run, { case: ctx.caseId, step: ctx.step, kind: "snapshot", name: raw.label, status: "info", summary, evidence });
  return { ok: true, status: "info", failures: capped ? [`snapshot capped at ${limit} rows; diff may be wrong`] : [], summary, evidence };
}

export type DbDiff = { a: string; b: string; key?: string | string[]; expect?: { added?: number; removed?: number; changed?: number } };

export function dbDiff(run: Run, d: DbDiff, ctx: Ctx = {}): StepResult {
  const load = (l: string) => {
    const p = join(run.dir, "db", `snap-${l}.json`);
    if (!existsSync(p)) die(`snapshot '${l}' not found (${p})`);
    return JSON.parse(readFileSync(p, "utf8")).rows as Row[];
  };
  const keys = asList(d.key ?? "id").flatMap((k) => k.split(","));
  const keyOf = (r: Row) => keys.map((k) => String(r[k])).join("|");
  const A = new Map(load(d.a).map((r) => [keyOf(r), r]));
  const B = new Map(load(d.b).map((r) => [keyOf(r), r]));
  const added = [...B.entries()].filter(([k]) => !A.has(k)).map(([, r]) => r);
  const removed = [...A.entries()].filter(([k]) => !B.has(k)).map(([, r]) => r);
  const changed: { key: string; fields: Record<string, { before: unknown; after: unknown }> }[] = [];
  for (const [k, b] of B) {
    const a = A.get(k);
    if (!a) continue;
    const fields: Record<string, { before: unknown; after: unknown }> = {};
    for (const c of new Set([...Object.keys(a), ...Object.keys(b)]))
      if (JSON.stringify(a[c]) !== JSON.stringify(b[c])) fields[c] = { before: a[c], after: b[c] };
    if (Object.keys(fields).length) changed.push({ key: k, fields });
  }
  const failures: string[] = [];
  const counts = { added: added.length, removed: removed.length, changed: changed.length };
  for (const k of ["added", "removed", "changed"] as const) {
    const want = d.expect?.[k];
    if (want !== undefined && counts[k] !== Number(want)) failures.push(`expected ${want} ${k}, got ${counts[k]}`);
  }
  const name = `${d.a}..${d.b}`;
  const evidence = join(run.dir, "db", `diff-${d.a}-${d.b}.json`);
  writeFileSync(evidence, redact(JSON.stringify({ key: keys, counts, added, removed, changed }, null, 2), run));
  const status = failures.length ? "fail" : d.expect ? "pass" : "info";
  const summary = `+${counts.added} added, -${counts.removed} removed, ~${counts.changed} changed` +
    (changed.length ? ` [${changed.slice(0, 5).map((c) => `${c.key}: ${Object.keys(c.fields).join(",")}`).join("; ")}]` : "");
  logResult(run, { case: ctx.caseId, step: ctx.step, kind: "diff", name, status, summary, failures, evidence });
  return { ok: !failures.length, status, failures, summary, evidence };
}

if (import.meta.main) {
  const [cmd, ...rest] = Bun.argv.slice(2);
  const a = parseArgs(rest, ["expect-jq", "save"], ["expect-empty"]);
  const usage = "usage: db.ts check|snapshot|diff|query|schema --run DIR ... (see header of this file)";
  if (!cmd || a.help) die(usage, a.help ? 0 : 2);
  const run = loadRun(a.run);
  const ctx: Ctx = { caseId: a.case, step: a.step };
  const json = (s?: string) => { if (s === undefined) return undefined; try { return JSON.parse(s); } catch { die(`invalid JSON: ${s}`); } };
  let r: StepResult;
  if (cmd === "query" || cmd === "schema") {
    // Ad-hoc read using the run's connection (not recorded in results).
    const sql = cmd === "schema"
      ? a.table
        ? `SELECT column_name, data_type, is_nullable, column_default FROM information_schema.columns WHERE table_name = '${String(a.table).replace(/'/g, "''")}' ORDER BY ordinal_position`
        : "SELECT table_schema, table_name FROM information_schema.tables WHERE table_schema NOT IN ('pg_catalog','information_schema') ORDER BY 1,2"
      : a.sql ? renderStr(a.sql, run) : die(usage);
    const q = query(run, sql, a.limit !== undefined ? Number(a.limit) : undefined);
    if (q.error) die(q.error, 1);
    console.log(JSON.stringify(q.rows, null, 2));
    process.exit(0);
  }
  if (cmd === "check") {
    if (!a.sql) die(usage);
    const split = (x: string) => { const i = x.indexOf("="); return [x.slice(0, i), x.slice(i + 1)]; };
    r = dbCheck(run, {
      name: a.name, sql: a.sql, retry: a.retry ? Number(a.retry) : undefined, interval: a.interval ? Number(a.interval) : undefined,
      expect: { rows: json(a["expect-rows"]), contains: json(a["expect-contains"]), count: a["expect-count"] !== undefined ? Number(a["expect-count"]) : undefined, empty: a["expect-empty"], jq: a["expect-jq"] },
      save: Object.fromEntries(a.save.map(split)),
    }, ctx);
    printResult("db", a.name ?? "check", r);
  } else if (cmd === "snapshot") {
    if (!a.label || !a.sql) die(usage);
    r = dbSnapshot(run, { label: a.label, sql: a.sql, limit: a.limit ? Number(a.limit) : undefined }, ctx);
    printResult("snapshot", a.label, r);
  } else if (cmd === "diff") {
    if (!a.a || !a.b) die(usage);
    const ex: DbDiff["expect"] = {};
    for (const k of ["added", "removed", "changed"] as const) if (a[`expect-${k}`] !== undefined) ex[k] = Number(a[`expect-${k}`]);
    r = dbDiff(run, { a: a.a, b: a.b, key: a.key, expect: Object.keys(ex).length ? ex : undefined }, ctx);
    printResult("diff", `${a.a}..${a.b}`, r);
  } else die(usage);
  process.exit(r.ok ? 0 : 1);
}
