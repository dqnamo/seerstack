import { describe, expect, it } from "vitest";
import { breakdownSql, funnelSql, isoTime, literal, overviewSql, timeseriesSql } from "../src/analytics";
import { QueryError } from "../src/errors";
import { stripLiterals } from "../src/sql-guard";

const RANGE = { from: new Date("2026-10-27T00:00:00Z"), to: new Date("2026-11-02T00:00:00Z") };
const HOSTILE = "x' OR 1=1 --";

describe("literal", () => {
  it("doubles quotes and splices backslashes in with chr(92)", () => {
    expect(literal("plain")).toBe("'plain'");
    expect(literal(HOSTILE)).toBe("'x'' OR 1=1 --'");
    expect(literal("a\\'b")).toBe("concat('a', chr(92), '''b')");
  });
});

describe("query builders", () => {
  it("quote every value, so nothing escapes its literal", () => {
    const sql = breakdownSql("site", RANGE, "properties.plan", HOSTILE, { path: HOSTILE, country: "(none)" }, 10);
    // With every literal blanked out, no value text is left behind as SQL.
    const bare = stripLiterals(sql);
    expect(bare).not.toContain("OR 1=1");
    expect(bare).not.toContain("site");
    expect(sql).toContain("project_id = 'site'");
    expect(sql).toContain("path = 'x'' OR 1=1 --'");
    expect(sql).toContain("country = ''");
    expect(sql).toContain("json_as_text(properties, 'plan')");
    expect(sql).toContain("timestamp >= CAST('2026-10-27T00:00:00.000Z' AS TIMESTAMP)");
  });

  it("reject unknown dimensions and filters", () => {
    expect(() => breakdownSql("site", RANGE, "event_id; DROP", undefined, undefined, 10)).toThrow(QueryError);
    expect(() => timeseriesSql("site", RANGE, "day", "$pageview", { "1=1 OR path": "x" })).toThrow(/Unknown dimension/);
  });

  it("validate limits and funnel steps", () => {
    expect(() => breakdownSql("site", RANGE, "path", undefined, undefined, 0)).toThrow(/limit/);
    expect(() => funnelSql("site", RANGE, [{ event: "a" }], 3600)).toThrow(/2-10 steps/);
    expect(() => funnelSql("site", RANGE, [{ event: "a" }, { event: "b" }], 0)).toThrow(/window/);
    const sql = funnelSql("site", RANGE, [{ event: "$pageview", path: "/pricing" }, { event: "signup" }], 3600);
    expect(sql).toContain("to_unixtime(p.start) + 3600");
    expect(sql).toContain("path = '/pricing'");
    expect(sql).toContain("event = '$identify'");
    expect(sql).toMatch(/SELECT 2 AS step/);
  });

  it("derive sessions from 30 minute gaps", () => {
    expect(overviewSql("site", RANGE)).toContain("> 1800");
  });

  it("always set a LIMIT (Basin SQL returns 500 rows without one)", () => {
    for (const sql of [
      overviewSql("site", RANGE),
      timeseriesSql("site", RANGE, "hour", "$pageview"),
      breakdownSql("site", RANGE, "path", undefined, undefined, 10),
      funnelSql("site", RANGE, [{ event: "a" }, { event: "b" }], 60),
    ])
      expect(sql).toMatch(/LIMIT \d+$/);
  });
});

it("isoTime normalizes the timestamp formats Basin SQL may return", () => {
  expect(isoTime("2026-11-07 08:00:00+00:00")).toBe("2026-11-07T08:00:00.000Z");
  expect(isoTime("2026-11-07T08:00:00")).toBe("2026-11-07T08:00:00.000Z");
  expect(isoTime("2026-11-07T08:00:00.123Z")).toBe("2026-11-07T08:00:00.123Z");
  expect(isoTime(Date.UTC(2026, 10, 7))).toBe("2026-11-07T00:00:00.000Z");
  expect(isoTime(null)).toBeNull();
});
