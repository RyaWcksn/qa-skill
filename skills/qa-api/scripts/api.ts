#!/usr/bin/env bun
/**
 * One API test step with curl: send, assert, save values, keep redacted evidence.
 *
 *   api.ts --run DIR [--name NAME] [--case ID] [--method M] --url URL|/path
 *          [-H 'K: V']... [--data JSON|@file] [--form k=v]...
 *          [--expect-status 201[,200]]... [--expect-jq EXPR]... [--max-ms N]
 *          [--save var=JQ]... [--no-auth] [--timeout SEC]
 *
 * URL starting with "/" is prefixed with BASE_URL. Values may use {{var}} templates
 * (run vars, env, RUN_ID, RUN_TAG). Auth from env: QA_AUTH_HEADER | QA_TOKEN (Bearer) | QA_COOKIE.
 * Exit 0 = pass, 1 = fail, 2 = usage error.
 */
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  asList, die, evidenceName, jqTrue, jqValue, loadRun, logResult, parseArgs, printResult, redact, render, saveVars, shellQuote,
  type Ctx, type Run, type StepResult,
} from "../../qa-run/scripts/lib.ts";

export type ApiStep = {
  name?: string;
  method?: string;
  url: string;
  headers?: Record<string, string>;
  body?: unknown;
  form?: Record<string, string>;
  expect?: { status?: number | number[]; jq?: string | string[]; max_ms?: number };
  save?: Record<string, string>;
  auth?: boolean;
  timeout?: number;
};

export function apiStep(run: Run, raw: ApiStep, ctx: Ctx = {}): StepResult {
  const name = raw.name ?? "request";
  let s: ApiStep;
  try {
    s = render(raw, run);
  } catch (e: any) {
    const r: StepResult = { ok: false, status: "fail", failures: [e.message], summary: "template error" };
    logResult(run, { case: ctx.caseId, step: ctx.step, kind: "api", name, status: "error", summary: r.summary, failures: r.failures });
    return r;
  }

  const method = (s.method ?? (s.body !== undefined || s.form ? "POST" : "GET")).toUpperCase();
  let url = s.url;
  if (url.startsWith("/")) {
    if (!run.env.BASE_URL) die("URL is relative but BASE_URL is not set in the env file");
    url = run.env.BASE_URL.replace(/\/$/, "") + url;
  }

  const headers: Record<string, string> = { ...(s.headers ?? {}) };
  const has = (h: string) => Object.keys(headers).some((k) => k.toLowerCase() === h.toLowerCase());
  if (s.auth !== false) {
    if (run.env.QA_AUTH_HEADER) {
      const i = run.env.QA_AUTH_HEADER.indexOf(":");
      const k = run.env.QA_AUTH_HEADER.slice(0, i).trim();
      if (!has(k)) headers[k] = run.env.QA_AUTH_HEADER.slice(i + 1).trim();
    } else if (run.env.QA_TOKEN && !has("Authorization")) headers["Authorization"] = `Bearer ${run.env.QA_TOKEN}`;
    if (run.env.QA_COOKIE && !has("Cookie")) headers["Cookie"] = run.env.QA_COOKIE;
  }

  const ev = evidenceName(ctx, name);
  const tmp = join(run.dir, ".tmp", ev);
  mkdirSync(tmp, { recursive: true });
  const f = { hdrIn: join(tmp, "req-headers"), body: join(tmp, "req-body"), resBody: join(tmp, "res-body"), resHdr: join(tmp, "res-headers") };

  let bodyText: string | undefined;
  const bodyArgs: string[] = [];
  if (s.form) {
    for (const [k, v] of Object.entries(s.form)) bodyArgs.push("--form-string", `${k}=${v}`);
  } else if (s.body !== undefined) {
    bodyText = typeof s.body === "string" ? s.body : JSON.stringify(s.body);
    if (typeof s.body !== "string" && !has("Content-Type")) headers["Content-Type"] = "application/json";
    writeFileSync(f.body, bodyText);
    bodyArgs.push("--data-binary", `@${f.body}`);
  }
  if (!has("Accept")) headers["Accept"] = "application/json, */*";
  // Headers go through a file so secrets never appear in the process list.
  writeFileSync(f.hdrIn, Object.entries(headers).map(([k, v]) => `${k}: ${v}`).join("\n") + "\n");

  const args = ["curl", "-sS", "-X", method, "--max-time", String(s.timeout ?? 30), "-o", f.resBody, "-D", f.resHdr,
    "-w", "%{http_code} %{time_total}", "-H", `@${f.hdrIn}`, ...bodyArgs];
  if (run.env.QA_INSECURE === "1") args.push("-k");
  args.push(url);
  const p = Bun.spawnSync(args, { stdout: "pipe", stderr: "pipe" });

  const failures: string[] = [];
  const checks: { check: string; ok: boolean; detail?: string }[] = [];
  let status = 0, ms = 0, resText = "", resHeaders: Record<string, string> = {};
  const saved: Record<string, unknown> = {};

  if (p.exitCode !== 0) {
    failures.push(`curl error (exit ${p.exitCode}): ${p.stderr.toString().trim()}`);
  } else {
    const [code, t] = p.stdout.toString().trim().split(" ");
    status = Number(code);
    ms = Math.round(Number(t) * 1000);
    try { resText = readFileSync(f.resBody, "utf8"); } catch {}
    try {
      const blocks = readFileSync(f.resHdr, "utf8").trim().split(/\r?\n\r?\n/);
      for (const line of blocks[blocks.length - 1].split(/\r?\n/).slice(1)) {
        const i = line.indexOf(":");
        if (i > 0) resHeaders[line.slice(0, i).trim().toLowerCase()] = line.slice(i + 1).trim();
      }
    } catch {}

    const want = asList(s.expect?.status).map(Number);
    const statusOk = want.length ? want.includes(status) : status >= 200 && status < 300;
    checks.push({ check: `status ${want.length ? want.join("|") : "2xx"}`, ok: statusOk, detail: `got ${status}` });
    if (!statusOk) failures.push(`expected status ${want.length ? want.join(" or ") : "2xx"}, got ${status}`);

    if (s.expect?.max_ms !== undefined) {
      const ok = ms <= s.expect.max_ms;
      checks.push({ check: `time <= ${s.expect.max_ms}ms`, ok, detail: `${ms}ms` });
      if (!ok) failures.push(`slow: ${ms}ms > ${s.expect.max_ms}ms`);
    }
    for (const expr of asList(s.expect?.jq)) {
      const r = jqTrue(expr, resText);
      checks.push({ check: `jq ${expr}`, ok: r.ok, detail: r.err });
      if (!r.ok) failures.push(`jq assertion failed: ${expr}${r.err ? ` (${r.err})` : ""}`);
    }
    for (const [v, expr] of Object.entries(s.save ?? {})) {
      const r = jqValue(expr, resText);
      if (r.value === undefined) failures.push(`could not save ${v}: ${r.err}`);
      else saved[v] = r.value;
    }
    if (Object.keys(saved).length) saveVars(run, saved);
  }

  let parsed: unknown = resText;
  try { parsed = JSON.parse(resText); } catch {}
  const repro = ["curl", "-X", method, shellQuote(url), ...Object.entries(headers).map(([k, v]) => `-H ${shellQuote(`${k}: ${v}`)}`),
    ...(s.form ? Object.entries(s.form).map(([k, v]) => `--form-string ${shellQuote(`${k}=${v}`)}`) : []),
    ...(bodyText !== undefined ? [`--data-raw ${shellQuote(bodyText)}`] : [])].join(" ");

  const evidence = join(run.dir, "api", `${ev}.json`);
  const doc = { name, request: { method, url, headers, body: s.form ?? (bodyText !== undefined ? safeParse(bodyText) : undefined) },
    response: { status, time_ms: ms, headers: resHeaders, body: parsed }, checks, saved, repro };
  writeFileSync(evidence, redact(JSON.stringify(doc, null, 2), run));
  rmSync(tmp, { recursive: true, force: true });

  const ok = failures.length === 0;
  const savedTxt = Object.keys(saved).length ? ` saved ${Object.entries(saved).map(([k, v]) => `${k}=${JSON.stringify(v)}`).join(" ")}` : "";
  const summary = redact(`${method} ${url} -> ${status || "no response"} (${ms}ms)${savedTxt}`, run);
  if (!ok && resText) failures.push(`response body: ${redact(resText.slice(0, 400), run)}${resText.length > 400 ? "…" : ""}`);
  const result: StepResult = { ok, status: ok ? "pass" : "fail", failures: failures.map((x) => redact(x, run)), summary, evidence };
  logResult(run, { case: ctx.caseId, step: ctx.step, kind: "api", name, status: result.status, summary, failures: result.failures, evidence });
  return result;
}

function safeParse(t: string): unknown {
  try { return JSON.parse(t); } catch { return t; }
}

if (import.meta.main) {
  const a = parseArgs(Bun.argv.slice(2), ["header", "expect-status", "expect-jq", "save", "form"], ["no-auth"]);
  if (a.help || !a.url) die("usage: api.ts --run DIR --url URL [--method M] [-H 'K: V'] [--data JSON|@file] [--expect-status N] [--expect-jq EXPR] [--save var=JQ] [--name N] [--case ID] [--no-auth]", a.help ? 0 : 2);
  const run = loadRun(a.run);
  const split = (s: string, sep: string) => { const i = s.indexOf(sep); if (i < 0) die(`expected '${sep}' in ${s}`); return [s.slice(0, i).trim(), s.slice(i + 1).trim()]; };
  let body: unknown;
  if (a.data !== undefined) {
    const txt = a.data.startsWith("@") ? readFileSync(a.data.slice(1), "utf8") : a.data;
    body = safeParse(txt);
  }
  const step: ApiStep = {
    name: a.name ?? "request",
    method: a.method,
    url: a.url,
    headers: Object.fromEntries(a.header.map((h: string) => split(h, ":"))),
    body,
    form: a.form.length ? Object.fromEntries(a.form.map((x: string) => split(x, "="))) : undefined,
    expect: {
      status: a["expect-status"].length ? a["expect-status"].flatMap((x: string) => x.split(",")).map(Number) : undefined,
      jq: a["expect-jq"],
      max_ms: a["max-ms"] !== undefined ? Number(a["max-ms"]) : undefined,
    },
    save: Object.fromEntries(a.save.map((x: string) => split(x, "="))),
    auth: !a["no-auth"],
    timeout: a.timeout ? Number(a.timeout) : undefined,
  };
  const r = apiStep(run, step, { caseId: a.case, step: a.step });
  printResult("api", step.name!, r);
  process.exit(r.ok ? 0 : 1);
}
