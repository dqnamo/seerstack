import type { Env } from "./env";
import { QueryError } from "./errors";
import type { EventRow } from "./normalize";
import { MAX_RESULT_ROWS, validateSql, wrapForExecution } from "./sql-guard";

// Where events live: a Pipelines stream writes them into an Iceberg table in
// R2 (Basin Catalog), and Basin SQL reads them back over HTTP.

export const EVENTS_TABLE = "seerstack.events";

type WriteEnv = Pick<Env, "EVENTS">;
export type ReadEnv = Pick<Env, "CLOUDFLARE_ACCOUNT_ID" | "EVENTS_BUCKET" | "BASIN_SQL_TOKEN">;

export type QueryResult<T> = {
  columns: { name: string; type: string }[];
  rows: T[];
  stats: { elapsed_ms: number; bytes_scanned: number; files_scanned: number };
};

type BasinResponse<T> = {
  success: boolean;
  errors?: { code: number; message: string }[];
  result?: {
    schema?: { name: string; type?: unknown }[];
    rows?: T[];
    metrics?: { bytes_scanned?: number; files_scanned?: number };
  };
};

// The stream confirms once the rows are durably buffered; the sink writes them
// to the table within a minute or so.
export async function appendEvents(env: WriteEnv, rows: EventRow[]): Promise<void> {
  await env.EVENTS.send(rows);
}

function typeName(type: unknown): string {
  if (typeof type === "string") return type;
  if (type && typeof type === "object") return JSON.stringify(type);
  return "";
}

function toQueryError(status: number, raw: string): QueryError {
  let message = raw;
  let code: number | undefined;
  try {
    const body = JSON.parse(raw) as BasinResponse<unknown>;
    const first = body.errors?.[0];
    if (first) {
      message = body.errors?.map((e) => e.message).join("; ") ?? first.message;
      code = first.code;
    }
  } catch {}
  message = message.trim();

  if (status === 401 || status === 403) {
    return new QueryError(
      "Basin SQL rejected the token",
      "Check BASIN_SQL_TOKEN, CLOUDFLARE_ACCOUNT_ID and EVENTS_BUCKET.",
    );
  }
  if (status === 429) return new QueryError("Too many queries", "Wait a second and retry.");
  if (status === 408 || status === 504 || /timed? ?out|deadline/i.test(message)) {
    return new QueryError(
      "Query took too long",
      "Narrow the time range, filter by event, or use approx_distinct instead of COUNT(DISTINCT).",
    );
  }
  if (/budget|too much data|memory/i.test(message)) {
    return new QueryError(
      message.slice(0, 2000),
      "Filter on a shorter time range, or use approx_distinct/approx_median instead of exact aggregates.",
    );
  }
  if (status >= 500 || code === 80001) return new QueryError("Basin SQL is unavailable", "Retry in a moment.");
  return new QueryError(message.slice(0, 2000), "Fix the SQL and retry. Call get_schema for columns and examples.");
}

// Runs one read-only query. Basin SQL has no bound parameters, so callers
// build SQL with SqlBuilder, which quotes every value it's given.
export async function query<T = Record<string, unknown>>(env: ReadEnv, sql: string): Promise<QueryResult<T>> {
  const started = Date.now();
  const res = await fetch(
    `https://api.sql.cloudflarestorage.com/api/v1/accounts/${env.CLOUDFLARE_ACCOUNT_ID}/basin-sql/query/${env.EVENTS_BUCKET}`,
    {
      method: "POST",
      headers: { Authorization: `Bearer ${env.BASIN_SQL_TOKEN}`, "Content-Type": "application/json" },
      body: JSON.stringify({ warehouse: `${env.CLOUDFLARE_ACCOUNT_ID}_${env.EVENTS_BUCKET}`, query: sql }),
    },
  );
  const raw = await res.text();
  let body: BasinResponse<T> | undefined;
  try {
    body = JSON.parse(raw) as BasinResponse<T>;
  } catch {}
  if (!res.ok || !body?.success) throw toQueryError(res.status, raw);
  return {
    columns: (body.result?.schema ?? []).map((c) => ({ name: c.name, type: typeName(c.type) })),
    rows: body.result?.rows ?? [],
    stats: {
      elapsed_ms: Date.now() - started,
      bytes_scanned: body.result?.metrics?.bytes_scanned ?? 0,
      files_scanned: body.result?.metrics?.files_scanned ?? 0,
    },
  };
}

export type SqlResult = {
  columns: { name: string; type: string }[];
  rows: Record<string, unknown>[];
  row_count: number;
  truncated: boolean;
  stats: QueryResult<unknown>["stats"];
};

// Agent-written SQL: validated, then capped at MAX_RESULT_ROWS (Basin SQL's
// own maximum, so a full page may mean there were more rows).
export async function runSql(env: ReadEnv, sql: string): Promise<SqlResult> {
  const result = await query(env, wrapForExecution(validateSql(sql)));
  return {
    columns: result.columns,
    rows: result.rows,
    row_count: result.rows.length,
    truncated: result.rows.length >= MAX_RESULT_ROWS,
    stats: result.stats,
  };
}
