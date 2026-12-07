import { writeFileSync } from "node:fs";
import { it } from "vitest";
import {
  activitySql,
  breakdownSql,
  eventsSql,
  funnelSql,
  overviewSql,
  propertySamplesSql,
  timeseriesSql,
} from "../src/analytics";
import { EXAMPLES } from "../src/schema-info";
import { validateSql, wrapForExecution } from "../src/sql-guard";

// Writes the SQL every tool builds (plus the get_schema examples) to
// $SQL_DUMP, for scripts/check-sql.py to run against DataFusion, the engine
// behind Basin SQL. Skipped in a normal `pnpm test`.
const range = { from: new Date("2026-11-01T00:00:00Z"), to: new Date("2026-11-08T00:00:00Z") };
it.runIf(process.env.SQL_DUMP)("dumps every query", () => {
  const out: Record<string, string> = {
    overview: overviewSql("site", range),
    overview_filtered: overviewSql("site", range, { country: "GB", "properties.plan": "pro" }),
    ts_hour: timeseriesSql(
      "site",
      { from: new Date("2026-11-02T00:00:00Z"), to: new Date("2026-11-03T00:00:00Z") },
      "hour",
      "$pageview",
    ),
    ts_day: timeseriesSql("site", range, "day", "$pageview"),
    ts_week: timeseriesSql("site", range, "week", "$pageview"),
    ts_month: timeseriesSql("site", range, "month", "$pageview"),
    breakdown_path: breakdownSql("site", range, "path", "$pageview", undefined, 10),
    breakdown_prop: breakdownSql("site", range, "properties.plan", "signup", undefined, 10),
    breakdown_prop_num: breakdownSql("site", range, "properties.amount", undefined, undefined, 10),
    breakdown_none: breakdownSql("site", range, "referrer_domain", "$pageview", { utm_source: "(none)" }, 10),
    breakdown_quotes: breakdownSql("site", range, "path", "$pageview", { path: "/it's \\'; DROP" }, 10),
    events: eventsSql("site", range),
    samples: propertySamplesSql("site", range),
    funnel: funnelSql(
      "site",
      range,
      [{ event: "$pageview", path: "/" }, { event: "signup" }, { event: "purchase" }],
      86400,
    ),
    activity: activitySql(new Date("2026-11-08T00:00:00Z").getTime()),
  };
  EXAMPLES.forEach((e, i) => {
    out[`example_${i}`] = wrapForExecution(validateSql(e.sql));
  });
  writeFileSync(process.env.SQL_DUMP as string, JSON.stringify(out, null, 2));
});
