// Shared helpers for the qa-* skills: run directories, env files, templating,
// secret redaction, result logging and argument parsing.
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export type Run = {
  dir: string;
  id: string;
  tag: string;
  envName: string;
  env: Record<string, string>;
  vars: Record<string, unknown>;
};

export type Ctx = { caseId?: string; step?: number | string };

export type StepResult = { ok: boolean; status: "pass" | "fail" | "info"; failures: string[]; summary: string; evidence?: string };

export type ResultRecord = {
  ts?: string;
  case?: string;
  step?: number | string;
  kind: string;
  name?: string;
  status: "pass" | "fail" | "error" | "skip" | "info";
  summary?: string;
  failures?: string[];
  evidence?: string;
  title?: string;
};

const SECRET_NAME = /TOKEN|SECRET|PASS|COOKIE|KEY|AUTH|CREDENTIAL|DATABASE_URL|SESSION/i;

export function die(msg: string, code = 2): never {
  console.error(msg);
  process.exit(code);
}

export function parseEnvFile(path: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const raw of readFileSync(path, "utf8").split("\n")) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const m = line.match(/^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
    if (!m) continue;
    let v = m[2].trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    out[m[1]] = v;
  }
  return out;
}

export function loadRun(dir: string | undefined): Run {
  if (!dir) die("missing --run <run dir> (start one with ~/.claude/skills/qa-run/scripts/qa-init.ts)");
  const metaPath = join(dir, "run.json");
  if (!existsSync(metaPath)) die(`no run.json in ${dir}; start a run with qa-init.ts first`);
  const meta = JSON.parse(readFileSync(metaPath, "utf8"));
  const env = parseEnvFile(meta.envFile);
  // QA_* values from the real environment fill gaps (lets secrets stay out of the file).
  for (const [k, v] of Object.entries(process.env)) if (k.startsWith("QA_") && v && !(k in env)) env[k] = v;
  const varsPath = join(dir, "vars.json");
  const vars = existsSync(varsPath) ? JSON.parse(readFileSync(varsPath, "utf8")) : {};
  return { dir, id: meta.runId, tag: meta.runTag, envName: meta.env, env, vars };
}

export function saveVars(run: Run, add: Record<string, unknown>) {
  Object.assign(run.vars, add);
  writeFileSync(join(run.dir, "vars.json"), JSON.stringify(run.vars, null, 2));
}

function lookup(name: string, run: Run): unknown {
  if (name === "RUN_ID") return run.id;
  if (name === "RUN_TAG" || name === "tag") return run.tag;
  if (name in run.vars) return run.vars[name];
  if (name in run.env) return run.env[name];
  throw new Error(`unknown template variable {{${name}}}`);
}

const TOKEN = /\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/g;

/** Replace {{var}} in a string (always returns a string). */
export function renderStr(s: string, run: Run): string {
  return s.replace(TOKEN, (_, n) => {
    const v = lookup(n, run);
    return typeof v === "string" ? v : JSON.stringify(v);
  });
}

/** Render templates deeply. A string that is exactly "{{var}}" takes the var's raw JSON value (number, object...). */
export function render<T>(value: T, run: Run): T {
  if (typeof value === "string") {
    const whole = value.match(/^\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}$/);
    return (whole ? lookup(whole[1], run) : renderStr(value, run)) as T;
  }
  if (Array.isArray(value)) return value.map((v) => render(v, run)) as T;
  if (value && typeof value === "object")
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, render(v, run)])) as T;
  return value;
}

export function redact(text: string, run: Run): string {
  let out = text;
  const secrets: [string, string][] = [];
  for (const [k, v] of Object.entries(run.env)) if (SECRET_NAME.test(k) && v && v.length >= 4) secrets.push([k, v]);
  for (const [k, v] of Object.entries(run.vars))
    if (SECRET_NAME.test(k) && typeof v === "string" && v.length >= 4) secrets.push([k, v]);
  secrets.sort((a, b) => b[1].length - a[1].length);
  for (const [k, v] of secrets) out = out.split(v).join(`<${k}>`);
  return out.replace(/(postgres(?:ql)?:\/\/[^:/\s]+:)[^@\s]+@/g, "$1***@");
}

export function logResult(run: Run, rec: ResultRecord) {
  const line = JSON.stringify({ ts: new Date().toISOString(), ...rec });
  appendFileSync(join(run.dir, "results.jsonl"), redact(line, run) + "\n");
}

export function readResults(dir: string): ResultRecord[] {
  const p = join(dir, "results.jsonl");
  if (!existsSync(p)) return [];
  return readFileSync(p, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l));
}

export function safeName(s: string): string {
  return s.replace(/[^\w.-]+/g, "_").slice(0, 80);
}

export function evidenceName(ctx: Ctx, name: string): string {
  return safeName([ctx.caseId, ctx.step !== undefined ? `s${ctx.step}` : undefined, name].filter(Boolean).join("-"));
}

export function jq(expr: string, input: string, opts: string[] = []) {
  const p = Bun.spawnSync(["jq", ...opts, expr], { stdin: new TextEncoder().encode(input), stdout: "pipe", stderr: "pipe" });
  return { code: p.exitCode ?? 1, out: p.stdout.toString(), err: p.stderr.toString().trim() };
}

/** jq -e: true when the expression's last output is neither false nor null. */
export function jqTrue(expr: string, input: string): { ok: boolean; err?: string } {
  const r = jq(expr, input, ["-e"]);
  return r.code === 0 ? { ok: true } : { ok: false, err: r.err || `jq result: ${r.out.trim() || "(no output)"}` };
}

/** jq -c: returns parsed JSON value, or undefined if null/empty/error. */
export function jqValue(expr: string, input: string): { value?: unknown; err?: string } {
  const r = jq(expr, input, ["-c"]);
  if (r.code !== 0) return { err: r.err || "jq failed" };
  const lines = r.out.trim().split("\n").filter(Boolean);
  if (!lines.length || lines[lines.length - 1] === "null") return { err: `${expr} -> null` };
  return { value: JSON.parse(lines[lines.length - 1]) };
}

export function shellQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

export function parseArgs(argv: string[], multi: string[] = [], bool: string[] = []) {
  const o: Record<string, any> = { _: [] as string[] };
  for (const m of multi) o[m] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "-h" || a === "--help") {
      o.help = true;
    } else if (a.startsWith("--") || a === "-H") {
      let key = a === "-H" ? "header" : a.slice(2);
      let val: string | undefined;
      const eq = key.indexOf("=");
      if (eq >= 0) [key, val] = [key.slice(0, eq), key.slice(eq + 1)];
      if (bool.includes(key)) {
        o[key] = true;
        continue;
      }
      if (val === undefined) val = argv[++i];
      if (val === undefined) die(`missing value for --${key}`);
      if (multi.includes(key)) o[key].push(val);
      else o[key] = val;
    } else o._.push(a);
  }
  return o;
}

export function asList<T>(v: T | T[] | undefined): T[] {
  return v === undefined || v === null ? [] : Array.isArray(v) ? v : [v];
}

export function printResult(kind: string, name: string, r: StepResult) {
  const tag = r.status === "pass" ? "PASS" : r.status === "info" ? "INFO" : "FAIL";
  console.log(`${tag} ${kind} ${name}: ${r.summary}`);
  for (const f of r.failures) console.log(`  - ${f}`);
  if (r.evidence) console.log(`  evidence: ${r.evidence}`);
}
