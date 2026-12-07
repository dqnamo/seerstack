import { QueryError } from "./errors";

// Defense in depth for agent-written SQL. Basin SQL is read-only and its token
// only reaches the events bucket anyway; this rejects anything that isn't a
// plain read and turns common mistakes into errors an agent can act on.

export const MAX_SQL_LENGTH = 100_000;
// Basin SQL's largest LIMIT.
export const MAX_RESULT_ROWS = 10_000;

// Table functions that would read files instead of the events table.
const BLOCKED_TABLE_FUNCTIONS = new Set([
  "read_csv",
  "read_json",
  "read_parquet",
  "read_avro",
  "read_arrow",
  "iceberg_scan",
]);

const invalid = (message: string, hint?: string) => new QueryError(message, hint);

// Replaces string literals and comments with spaces and quoted identifiers
// with a bare-word form, so keyword checks can't be fooled by quoting.
export function stripLiterals(sql: string): string {
  let out = "";
  let i = 0;
  while (i < sql.length) {
    const ch = sql[i] as string;
    const next = sql[i + 1];
    if (ch === "-" && next === "-") {
      while (i < sql.length && sql[i] !== "\n") i++;
      out += " ";
    } else if (ch === "/" && next === "*") {
      const end = sql.indexOf("*/", i + 2);
      if (end === -1) throw invalid("Unterminated /* comment");
      i = end + 2;
      out += " ";
    } else if (ch === "'") {
      i++;
      while (i < sql.length) {
        if (sql[i] === "'" && sql[i + 1] === "'") i += 2;
        else if (sql[i] === "'") break;
        else i++;
      }
      if (i >= sql.length) throw invalid("Unterminated string literal");
      i++;
      out += " '' ";
    } else if (ch === '"' || ch === "`") {
      const end = sql.indexOf(ch, i + 1);
      if (end === -1) throw invalid(`Unterminated ${ch} identifier`);
      out += sql.slice(i + 1, end).replace(/[^a-zA-Z0-9_.]/g, "_");
      i = end + 1;
    } else {
      out += ch;
      i++;
    }
  }
  return out;
}

// Returns the query trimmed and without trailing semicolons, or throws a
// QueryError with a hint.
export function validateSql(input: string): string {
  if (typeof input !== "string" || !input.trim()) throw invalid("SQL is empty", "Pass a single SELECT statement.");
  if (input.length > MAX_SQL_LENGTH) throw invalid(`SQL is longer than ${MAX_SQL_LENGTH} characters`);

  const sql = input.trim().replace(/;\s*$/, "").trim();
  const bare = stripLiterals(sql);

  if (bare.includes(";")) throw invalid("Only one statement per query", "Run extra statements as separate queries.");
  if (!/^\s*(\(\s*)*(select|with)\b/i.test(bare)) {
    throw invalid("Only SELECT queries are allowed", "Start the query with SELECT or WITH. Seerstack is read-only.");
  }
  if (/\b(system|information_schema)\s*\./i.test(bare)) {
    throw invalid("System tables aren't available", "Query seerstack.events. Call get_schema for columns.");
  }
  if (/\binto\b/i.test(bare)) throw invalid("INTO isn't allowed", "Remove the INTO clause.");

  for (const match of bare.matchAll(/\b([a-zA-Z_][a-zA-Z0-9_]*)\s*\(/g)) {
    const name = (match[1] as string).toLowerCase();
    if (BLOCKED_TABLE_FUNCTIONS.has(name)) {
      throw invalid(`The ${match[1]}() table function isn't allowed`, "Query seerstack.events only.");
    }
  }
  return sql;
}

// Caps rows. Wrapping in `SELECT * FROM (...) LIMIT n` would drop the query's
// ORDER BY, so the limit is appended instead, unless the query already ends
// with one. Basin SQL rejects LIMITs over MAX_RESULT_ROWS, so a full page
// means the result may have been cut off.
export function wrapForExecution(sql: string): string {
  const tail = /\blimit\s+(\d+)(\s*(,|offset)\s*\d+)?\s*$/i.exec(stripLiterals(sql));
  if (!tail) return `${sql}\nLIMIT ${MAX_RESULT_ROWS}`;
  if (Number(tail[1]) > MAX_RESULT_ROWS) {
    throw invalid(`LIMIT can be at most ${MAX_RESULT_ROWS}`, "Aggregate in SQL instead of fetching raw rows.");
  }
  return sql;
}
