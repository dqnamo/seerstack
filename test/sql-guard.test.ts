import { describe, expect, it } from "vitest";
import { QueryError } from "../src/errors";
import { stripLiterals, validateSql, wrapForExecution } from "../src/sql-guard";

describe("validateSql", () => {
  it("accepts reads and trims trailing semicolons", () => {
    expect(validateSql("SELECT COUNT(*) FROM seerstack.events;")).toBe("SELECT COUNT(*) FROM seerstack.events");
    expect(validateSql("WITH x AS (SELECT 1) SELECT * FROM x")).toContain("WITH");
    expect(validateSql("SELECT 'drop; insert into' AS s FROM events")).toContain("drop; insert into");
  });

  it.each([
    ["", /empty/],
    ["INSERT INTO events VALUES (1)", /Only SELECT/],
    ["SELECT 1; SELECT 2", /one statement/],
    ["SELECT * FROM system.tables", /System tables/],
    ["SELECT 1 INTO OUTFILE 'x'", /INTO/],
    ["SELECT * FROM read_parquet('s3://x/y.parquet')", /read_parquet\(\)/],
    ["SELECT * FROM information_schema.tables", /System tables/],
    ["SELECT 'unterminated", /Unterminated/],
  ])("rejects %s", (sql, message) => {
    expect(() => validateSql(sql)).toThrow(QueryError);
    expect(() => validateSql(sql)).toThrow(message);
  });

  it("can't be fooled by comments or quoting", () => {
    expect(() => validateSql("SELECT 1 /* ok */; DROP TABLE events")).toThrow(/one statement/);
    expect(() => validateSql('SELECT * FROM "system".tables')).toThrow(/System tables/);
  });
});

describe("stripLiterals", () => {
  it("blanks strings and comments", () => {
    expect(stripLiterals("SELECT 'a;b' -- c;\n, /* d; */ 'it''s;'")).not.toContain(";");
  });

  it("treats backslashes as plain characters, like standard SQL", () => {
    // 'x\' is a complete string, so the semicolon after it is code.
    expect(() => validateSql("SELECT 'x\\'; SELECT 1")).toThrow(/one statement/);
  });
});

describe("wrapForExecution", () => {
  it("appends a row cap and keeps the query's ORDER BY", () => {
    expect(wrapForExecution("SELECT a FROM seerstack.events ORDER BY a")).toBe(
      "SELECT a FROM seerstack.events ORDER BY a\nLIMIT 10000",
    );
  });

  it("keeps a LIMIT the query already ends with, up to the cap", () => {
    expect(wrapForExecution("SELECT a FROM t LIMIT 20")).toBe("SELECT a FROM t LIMIT 20");
    expect(wrapForExecution("SELECT a FROM t LIMIT 20 OFFSET 40")).toBe("SELECT a FROM t LIMIT 20 OFFSET 40");
    expect(wrapForExecution("SELECT * FROM (SELECT a FROM t LIMIT 5) AS x")).toMatch(/LIMIT 10000$/);
    expect(() => wrapForExecution("SELECT a FROM t LIMIT 50000")).toThrow(/at most 10000/);
  });
});
