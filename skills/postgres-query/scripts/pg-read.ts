#!/usr/bin/env bun
/**
 * Read-only PostgreSQL query runner (Bun, no psql needed).
 *
 * Only lets through SELECT / WITH / TABLE / VALUES / SHOW / EXPLAIN (no ANALYZE),
 * and runs them inside a READ ONLY transaction that is always rolled back.
 *
 * Usage:
 *   pg-read.ts [--db CONN] [--limit N] [--csv|--json] [--timeout SECONDS] "SQL"
 *   echo "SQL" | pg-read.ts [options] -
 *
 * CONN is a postgres URL (postgresql://user@host:5432/db?sslmode=require) or a
 * service name from ~/.pg_service.conf. Falls back to $DATABASE_URL, then to the
 * PG* env vars. Missing passwords are looked up in ~/.pgpass.
 */
import { SQL } from "bun";
import { homedir } from "node:os";
import { join } from "node:path";

const ALLOWED_START = new Set(["SELECT", "WITH", "TABLE", "VALUES", "SHOW", "EXPLAIN"]);
const ROW_RETURNING = new Set(["SELECT", "WITH", "TABLE", "VALUES"]);

// Any of these words anywhere in the (comment/string-stripped) query -> rejected.
const FORBIDDEN_WORDS = new Set([
  "INSERT", "UPDATE", "DELETE", "MERGE", "UPSERT", "DROP", "ALTER", "CREATE",
  "TRUNCATE", "GRANT", "REVOKE", "COPY", "CALL", "DO", "EXECUTE", "PREPARE",
  "DEALLOCATE", "LOCK", "VACUUM", "ANALYZE", "ANALYSE", "CLUSTER", "REINDEX",
  "REFRESH", "COMMENT", "SECURITY", "IMPORT", "LISTEN", "NOTIFY", "UNLISTEN",
  "SET", "RESET", "DISCARD", "BEGIN", "START", "COMMIT", "ROLLBACK", "END",
  "ABORT", "SAVEPOINT", "RELEASE", "CHECKPOINT", "LOAD", "INTO", "REASSIGN",
  "OWNER",
]);

// Functions with side effects or that touch the server filesystem/processes.
const FORBIDDEN_FUNCS = new RegExp(
  String.raw`\b(pg_terminate_backend|pg_cancel_backend|pg_reload_conf|pg_rotate_logfile` +
    String.raw`|pg_switch_wal|pg_create_\w+|pg_drop_\w+|pg_promote|pg_sleep\w*` +
    String.raw`|pg_advisory\w*|pg_try_advisory\w*|pg_read_file|pg_read_binary_file` +
    String.raw`|pg_ls_\w+|pg_stat_reset\w*|pg_file_\w+|lo_\w+|dblink\w*|set_config` +
    String.raw`|nextval|setval|query_to_xml\w*|table_to_xml\w*|cursor_to_xml\w*` +
    String.raw`|pg_logical_\w+|pg_replication_\w+|pg_import_system_collations` +
    String.raw`|pg_notify|txid_current|pg_current_xact_id)\s*\(`,
  "i",
);

export class Rejected extends Error {}

function reject(msg: string): never {
  throw new Rejected(msg);
}

/**
 * Remove comments, string literals and quoted identifiers, returning the
 * skeleton used for keyword checks. Rejects dollar quoting and backslashes.
 */
export function stripSql(sql: string): string {
  let out = "";
  let i = 0;
  const n = sql.length;
  while (i < n) {
    const c = sql[i];
    const two = sql.slice(i, i + 2);
    if (two === "--") {
      const j = sql.indexOf("\n", i);
      i = j === -1 ? n : j;
      out += " ";
    } else if (two === "/*") {
      let depth = 1;
      i += 2;
      while (i < n && depth) {
        const t = sql.slice(i, i + 2);
        if (t === "/*") (depth++, (i += 2));
        else if (t === "*/") (depth--, (i += 2));
        else i++;
      }
      if (depth) reject("unterminated block comment");
      out += " ";
    } else if (c === "'") {
      // E'...' strings allow backslash escapes; plain strings use ''.
      const escaped = i > 0 && /[eE]/.test(sql[i - 1]);
      i++;
      while (i < n) {
        if (escaped && sql[i] === "\\") { i += 2; continue; }
        if (sql[i] === "'") {
          if (sql[i + 1] === "'") { i += 2; continue; }
          break;
        }
        i++;
      }
      if (i >= n) reject("unterminated string literal");
      i++;
      out += " '' ";
    } else if (c === '"') {
      let j = sql.indexOf('"', i + 1);
      while (j !== -1 && sql[j + 1] === '"') j = sql.indexOf('"', j + 2);
      if (j === -1) reject("unterminated quoted identifier");
      i = j + 1;
      out += ' "" ';
    } else if (c === "$" && /^\$[A-Za-z_]*\$/.test(sql.slice(i)) && (i === 0 || !/\w/.test(sql[i - 1]))) {
      reject("dollar-quoted strings are not allowed");
    } else if (c === "\\") {
      reject("backslash / psql meta-commands are not allowed");
    } else {
      out += c;
      i++;
    }
  }
  return out;
}

export function validate(sql: string): { first: string; sql: string } {
  const skel = stripSql(sql).trim().replace(/;\s*$/, "");
  if (skel.includes(";")) reject("only a single statement is allowed");
  if (!skel) reject("empty query");
  const words = skel.match(/[A-Za-z_][A-Za-z0-9_$]*/g) ?? [];
  const first = (words[0] ?? "").toUpperCase();
  if (!ALLOWED_START.has(first)) {
    reject(`statement must start with one of ${[...ALLOWED_START].join(", ")}, got '${first}'`);
  }
  const bad = [...new Set(words.map((w) => w.toUpperCase()))].filter((w) => FORBIDDEN_WORDS.has(w)).sort();
  if (bad.length) reject(`forbidden keyword(s): ${bad.join(", ")}`);
  const fn = FORBIDDEN_FUNCS.exec(skel);
  if (fn) reject(`forbidden function: ${fn[1]}`);
  if (/\bFOR\s+(NO\s+KEY\s+)?(UPDATE|SHARE|KEY\s+SHARE)\b/i.test(skel)) {
    reject("row-locking clauses (FOR UPDATE/SHARE) are not allowed");
  }
  return { first, sql: sql.trim().replace(/;\s*$/, "") };
}

// ---------- connection resolution ----------

type Conn = { hostname: string; port: number; username: string; password?: string; database: string; tls: boolean };

async function readText(path: string): Promise<string | null> {
  const f = Bun.file(path);
  return (await f.exists()) ? f.text() : null;
}

async function serviceParams(name: string): Promise<Record<string, string>> {
  const path = process.env.PGSERVICEFILE ?? join(homedir(), ".pg_service.conf");
  const text = await readText(path);
  if (text === null) reject(`service '${name}' requested but ${path} does not exist`);
  let current: string | null = null;
  const params: Record<string, string> = {};
  let found = false;
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const sec = line.match(/^\[(.+)\]$/);
    if (sec) { current = sec[1]; found ||= current === name; continue; }
    if (current !== name) continue;
    const eq = line.indexOf("=");
    if (eq > 0) params[line.slice(0, eq).trim()] = line.slice(eq + 1).trim();
  }
  if (!found) reject(`service '${name}' not found in ${path}`);
  return params;
}

async function pgpassLookup(c: Conn): Promise<string | undefined> {
  const path = process.env.PGPASSFILE ?? join(homedir(), ".pgpass");
  const text = await readText(path);
  if (text === null) return undefined;
  const want = [c.hostname, String(c.port), c.database, c.username];
  for (const raw of text.split("\n")) {
    if (!raw.trim() || raw.startsWith("#")) continue;
    const fields: string[] = [];
    let cur = "";
    for (let i = 0; i < raw.length; i++) {
      if (raw[i] === "\\" && i + 1 < raw.length) cur += raw[++i];
      else if (raw[i] === ":" && fields.length < 4) (fields.push(cur), (cur = ""));
      else cur += raw[i];
    }
    fields.push(cur);
    if (fields.length !== 5) continue;
    if (want.every((v, k) => fields[k] === "*" || fields[k] === v)) return fields[4];
  }
  return undefined;
}

function fromParams(p: Record<string, string | undefined>): Conn {
  const username = p.user || process.env.PGUSER || process.env.USER || "postgres";
  const sslmode = p.sslmode || process.env.PGSSLMODE || "disable";
  return {
    hostname: p.host || process.env.PGHOST || "localhost",
    port: Number(p.port || process.env.PGPORT || 5432),
    username,
    password: p.password || process.env.PGPASSWORD || undefined,
    database: p.dbname || process.env.PGDATABASE || username,
    tls: ["require", "verify-ca", "verify-full"].includes(sslmode),
  };
}

async function resolveConn(db?: string): Promise<Conn> {
  const spec = db ?? process.env.DATABASE_URL;
  let conn: Conn;
  if (!spec) {
    conn = fromParams(process.env.PGSERVICE ? await serviceParams(process.env.PGSERVICE) : {});
  } else if (spec.includes("://")) {
    const u = new URL(spec);
    conn = fromParams({
      host: decodeURIComponent(u.hostname) || undefined,
      port: u.port || undefined,
      user: decodeURIComponent(u.username) || undefined,
      password: decodeURIComponent(u.password) || undefined,
      dbname: decodeURIComponent(u.pathname.replace(/^\//, "")) || undefined,
      sslmode: u.searchParams.get("sslmode") ?? undefined,
    });
  } else {
    conn = fromParams(await serviceParams(spec));
  }
  conn.password ??= await pgpassLookup(conn);
  return conn;
}

// ---------- output ----------

function fmt(v: unknown): string {
  if (v === null || v === undefined) return "";
  if (v instanceof Date) return v.toISOString();
  if (v instanceof Uint8Array) return "\\x" + Buffer.from(v).toString("hex");
  if (typeof v === "object") return JSON.stringify(v, (_, x) => (typeof x === "bigint" ? x.toString() : x));
  return String(v);
}

function printTable(rows: Record<string, unknown>[]) {
  if (!rows.length) return console.log("(0 rows)");
  const cols = Object.keys(rows[0]);
  const cells = rows.map((r) => cols.map((c) => fmt(r[c]).replace(/\n/g, "\\n")));
  const w = cols.map((c, k) => Math.max(c.length, ...cells.map((r) => r[k].length)));
  const line = (vals: string[]) => " " + vals.map((v, k) => v.padEnd(w[k])).join(" | ");
  console.log(line(cols));
  console.log(w.map((x) => "-".repeat(x + 2)).join("+"));
  for (const r of cells) console.log(line(r));
  console.log(`(${rows.length} row${rows.length === 1 ? "" : "s"})`);
}

function printCsv(rows: Record<string, unknown>[]) {
  if (!rows.length) return;
  const cols = Object.keys(rows[0]);
  const q = (s: string) => (/[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s);
  console.log(cols.map(q).join(","));
  for (const r of rows) console.log(cols.map((c) => q(fmt(r[c]))).join(","));
}

// ---------- main ----------

function parseArgs(argv: string[]) {
  const o = { db: undefined as string | undefined, limit: 200, format: "table", timeout: 30, sql: undefined as string | undefined };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const val = () => argv[++i] ?? reject(`${a} needs a value`);
    if (a === "--db") o.db = val();
    else if (a === "--limit") o.limit = Number(val());
    else if (a === "--timeout") o.timeout = Number(val());
    else if (a === "--csv") o.format = "csv";
    else if (a === "--json") o.format = "json";
    else if (a === "-h" || a === "--help") (console.log(USAGE), process.exit(0));
    else if (o.sql === undefined) o.sql = a;
    else reject(`unexpected argument: ${a} (quote the SQL as one argument)`);
  }
  if (o.sql === undefined) reject("no SQL given\n" + USAGE);
  if (!Number.isInteger(o.limit) || o.limit < 0) reject("--limit must be a non-negative integer");
  if (!Number.isInteger(o.timeout) || o.timeout <= 0) reject("--timeout must be a positive integer");
  return o as typeof o & { sql: string };
}

const USAGE = `usage: pg-read.ts [--db URL|SERVICE] [--limit N] [--csv|--json] [--timeout SEC] "SQL" | -`;

async function main() {
  const args = parseArgs(Bun.argv.slice(2));
  const raw = args.sql === "-" ? await Bun.stdin.text() : args.sql;
  let { first, sql } = validate(raw);
  if (args.limit > 0 && ROW_RETURNING.has(first)) {
    sql = `SELECT * FROM (\n${sql}\n) AS _readonly_q LIMIT ${args.limit}`;
  }

  const conn = await resolveConn(args.db);
  const db = new SQL({ ...conn, max: 1, connectionTimeout: 10 });
  const c = await db.reserve();
  let rows: Record<string, unknown>[];
  try {
    // Session default plus explicit READ ONLY transaction, always rolled back.
    await c.unsafe("SET SESSION CHARACTERISTICS AS TRANSACTION READ ONLY");
    await c.unsafe("BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY");
    await c.unsafe(`SET LOCAL statement_timeout = ${args.timeout * 1000}`);
    await c.unsafe("SET LOCAL lock_timeout = 5000");
    await c.unsafe("SET LOCAL application_name = 'claude-readonly'");
    try {
      rows = [...(await c.unsafe(sql))];
    } finally {
      await c.unsafe("ROLLBACK");
    }
  } finally {
    c.release();
    await db.close();
  }

  if (args.format === "json") {
    console.log(JSON.stringify(rows, (_, x) => (typeof x === "bigint" ? x.toString() : x), 2));
  } else if (args.format === "csv") printCsv(rows);
  else printTable(rows);
  if (args.limit > 0 && ROW_RETURNING.has(first) && rows.length === args.limit) {
    console.error(`note: output capped at ${args.limit} rows (use --limit N or --limit 0)`);
  }
}

if (import.meta.main) {
  main().catch((e) => {
    if (e instanceof Rejected) console.error(`REJECTED: ${e.message}`);
    else console.error(`ERROR: ${e?.message ?? e}`);
    process.exit(e instanceof Rejected ? 2 : 1);
  });
}
