import { toIsoTime } from "./enrich";
import { QueryError } from "./errors";
import { BUCKET_SQL, bucketKeys, type Interval, previousRange, type Range } from "./periods";
import { EVENTS_TABLE, query, type ReadEnv } from "./store";

// The prebuilt questions behind the MCP tools. Each `*Sql` function returns
// Basin SQL; the matching function runs it and shapes the result.

type Db = ReadEnv;

export const DIMENSIONS = [
  "event",
  "path",
  "host",
  "referrer_domain",
  "referrer",
  "utm_source",
  "utm_medium",
  "utm_campaign",
  "utm_term",
  "utm_content",
  "country",
  "region",
  "city",
  "browser",
  "os",
  "device",
] as const;

// Empty values (direct traffic, no UTM, ...) are shown as "(none)", and
// filtering on "(none)" matches them.
const NONE = "(none)";
const PAGEVIEW = "$pageview";
const IDENTIFY = "$identify";
const SESSION_GAP_SECONDS = 30 * 60;
// Basin SQL returns at most this many rows, and only 500 without a LIMIT.
const MAX_ROWS = 10_000;

export type Filters = Record<string, string>;

// Basin SQL has no bound parameters, so every value goes through literal():
// single quotes are doubled, and backslashes are spliced in with chr(92) so the
// literal means the same thing whether or not the parser treats `\` as an
// escape. Only allowlisted column names and validated numbers are written into
// the SQL directly.
export function literal(value: string): string {
  const quote = (part: string) => `'${part.replace(/'/g, "''")}'`;
  if (!value.includes("\\")) return quote(value);
  return `concat(${value.split("\\").map(quote).join(", chr(92), ")})`;
}

export class SqlBuilder {
  bind(value: string): string {
    return literal(value);
  }

  column(dimension: string): string {
    if ((DIMENSIONS as readonly string[]).includes(dimension)) return dimension;
    const property = /^properties\.(.+)$/.exec(dimension)?.[1];
    if (property) return `coalesce(json_as_text(properties, ${this.bind(property)}), '')`;
    throw new QueryError(
      `Unknown dimension "${dimension}"`,
      `Use one of ${DIMENSIONS.join(", ")}, or properties.<key>.`,
    );
  }

  time(ms: number): string {
    return `CAST(${this.bind(toIsoTime(ms))} AS TIMESTAMP)`;
  }

  scope(project: string, range: Range, filters: Filters = {}): string[] {
    return [
      `project_id = ${this.bind(project)}`,
      `timestamp >= ${this.time(range.from.getTime())}`,
      `timestamp < ${this.time(range.to.getTime())}`,
      ...Object.entries(filters).map(
        ([dimension, value]) => `${this.column(dimension)} = ${this.bind(value === NONE ? "" : value)}`,
      ),
    ];
  }
}

const where = (conditions: string[]) => `WHERE ${conditions.join("\n  AND ")}`;
const num = (value: unknown) => Number(value ?? 0);
const rangeJson = (range: Range) => ({ from: range.from.toISOString(), to: range.to.toISOString() });

// Timestamps come back as strings or epoch numbers; tools always return ISO.
export function isoTime(value: unknown): string | null {
  if (value === null || value === undefined || value === "") return null;
  const ms =
    typeof value === "number"
      ? value
      : Date.parse(/[zZ]|[+-]\d\d:?\d\d$/.test(String(value)) ? String(value) : `${String(value).replace(" ", "T")}Z`);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : String(value);
}

function positiveInt(value: number, name: string, max: number): number {
  if (!Number.isInteger(value) || value < 1 || value > max) throw new QueryError(`${name} must be 1-${max}`);
  return value;
}

// --- overview -------------------------------------------------------------

const METRICS = [
  "visitors",
  "pageviews",
  "sessions",
  "bounce_rate",
  "avg_session_seconds",
  "views_per_session",
  "events",
] as const;
type Metrics = Record<(typeof METRICS)[number], number>;

const T = EVENTS_TABLE;

// Sessions are derived, not tracked: a visitor's pageviews more than 30
// minutes apart start a new session. Rates are worked out in TypeScript.
export function overviewSql(project: string, range: Range, filters?: Filters): string {
  const b = new SqlBuilder();
  const scope = b.scope(project, range, filters);
  const pageview = b.bind(PAGEVIEW);
  const previous = "LAG(timestamp) OVER (PARTITION BY distinct_id ORDER BY timestamp)";
  return `WITH
  views AS (
    SELECT distinct_id, timestamp FROM ${T}
    ${where([...scope, `event = ${pageview}`])}
  ),
  marked AS (
    SELECT distinct_id, timestamp,
      CASE WHEN ${previous} IS NULL OR to_unixtime(timestamp) - to_unixtime(${previous}) > ${SESSION_GAP_SECONDS} THEN 1 ELSE 0 END AS is_new
    FROM views
  ),
  numbered AS (
    SELECT distinct_id, timestamp,
      SUM(is_new) OVER (PARTITION BY distinct_id ORDER BY timestamp ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) AS session
    FROM marked
  ),
  sessions AS (
    SELECT distinct_id, session, COUNT(*) AS views, to_unixtime(MAX(timestamp)) - to_unixtime(MIN(timestamp)) AS seconds
    FROM numbered
    GROUP BY distinct_id, session
  ),
  totals AS (
    SELECT
      approx_distinct(distinct_id) AS visitors,
      COALESCE(SUM(views), 0) AS pageviews,
      COUNT(*) AS sessions,
      COALESCE(SUM(CASE WHEN views = 1 THEN 1 ELSE 0 END), 0) AS bounces,
      COALESCE(SUM(seconds), 0) AS session_seconds
    FROM sessions
  ),
  others AS (
    SELECT COUNT(*) AS events FROM ${T}
    ${where([...scope, `event != ${pageview}`])}
  )
SELECT visitors, pageviews, sessions, bounces, session_seconds, events
FROM totals CROSS JOIN others
LIMIT 1`;
}

const round = (value: number, places: number) => Math.round(value * 10 ** places) / 10 ** places;

async function metrics(db: Db, project: string, range: Range, filters?: Filters): Promise<Metrics> {
  const row = (await query(db, overviewSql(project, range, filters))).rows[0] ?? {};
  const sessions = num(row.sessions);
  const pageviews = num(row.pageviews);
  return {
    visitors: num(row.visitors),
    pageviews,
    sessions,
    bounce_rate: sessions === 0 ? 0 : round((num(row.bounces) / sessions) * 100, 1),
    avg_session_seconds: sessions === 0 ? 0 : Math.round(num(row.session_seconds) / sessions),
    views_per_session: sessions === 0 ? 0 : round(pageviews / sessions, 2),
    events: num(row.events),
  };
}

export async function overview(db: Db, project: string, range: Range, filters?: Filters, compare = true) {
  const previous = previousRange(range);
  const [now, before] = await Promise.all([
    metrics(db, project, range, filters),
    compare ? metrics(db, project, previous, filters) : undefined,
  ]);
  if (!before) return { project, range: rangeJson(range), metrics: now };
  const change = Object.fromEntries(
    METRICS.map((m) => [m, before[m] === 0 ? null : Math.round(((now[m] - before[m]) / before[m]) * 1000) / 10]),
  );
  return {
    project,
    range: rangeJson(range),
    metrics: now,
    previous: { range: rangeJson(previous), metrics: before },
    change_pct: change,
  };
}

// --- timeseries -----------------------------------------------------------

export function timeseriesSql(
  project: string,
  range: Range,
  interval: Interval,
  event: string,
  filters?: Filters,
): string {
  const b = new SqlBuilder();
  const conditions = [...b.scope(project, range, filters), `event = ${b.bind(event)}`];
  return `SELECT ${BUCKET_SQL[interval]} AS bucket, approx_distinct(distinct_id) AS visitors, COUNT(*) AS events
FROM ${T}
${where(conditions)}
GROUP BY ${BUCKET_SQL[interval]}
ORDER BY bucket
LIMIT ${MAX_ROWS}`;
}

export async function timeseries(
  db: Db,
  project: string,
  range: Range,
  interval: Interval,
  event: string,
  filters?: Filters,
) {
  const keys = bucketKeys(range, interval);
  const sql = timeseriesSql(project, range, interval, event, filters);
  const rows = (await query<{ bucket: string; visitors: unknown; events: unknown }>(db, sql)).rows;
  const byBucket = new Map(rows.map((r) => [r.bucket, r]));
  return {
    project,
    range: rangeJson(range),
    interval,
    event,
    series: keys.map((bucket) => {
      const row = byBucket.get(bucket);
      return { bucket, visitors: num(row?.visitors), events: num(row?.events) };
    }),
  };
}

// --- breakdown ------------------------------------------------------------

export function breakdownSql(
  project: string,
  range: Range,
  dimension: string,
  event: string | undefined,
  filters: Filters | undefined,
  limit: number,
): string {
  const b = new SqlBuilder();
  const conditions = b.scope(project, range, filters);
  if (event) conditions.push(`event = ${b.bind(event)}`);
  const column = b.column(dimension);
  return `SELECT ${column} AS value, approx_distinct(distinct_id) AS visitors, COUNT(*) AS events
FROM ${T}
${where(conditions)}
GROUP BY ${column}
ORDER BY visitors DESC, events DESC
LIMIT ${positiveInt(limit, "limit", 1000)}`;
}

export async function breakdown(
  db: Db,
  project: string,
  range: Range,
  dimension: string,
  event: string | undefined,
  filters: Filters | undefined,
  limit: number,
) {
  const sql = breakdownSql(project, range, dimension, event, filters, limit);
  const rows = (await query<{ value: string | null; visitors: unknown; events: unknown }>(db, sql)).rows;
  return {
    project,
    range: rangeJson(range),
    dimension,
    event: event ?? "(all events)",
    rows: rows.map((r) => ({
      value: r.value === "" || r.value === null ? NONE : r.value,
      visitors: num(r.visitors),
      events: num(r.events),
    })),
  };
}

// --- events ---------------------------------------------------------------

const MAX_PROPERTY_KEYS = 50;
const PROPERTY_SAMPLES_PER_EVENT = 20;

export function eventsSql(project: string, range: Range): string {
  const b = new SqlBuilder();
  return `SELECT event, COUNT(*) AS events, approx_distinct(distinct_id) AS users, MAX(timestamp) AS last_seen
FROM ${T}
${where(b.scope(project, range))}
GROUP BY event
ORDER BY events DESC
LIMIT 500`;
}

// There's no JSON-keys aggregate, so property keys come from each event's
// most recent non-empty properties.
export function propertySamplesSql(project: string, range: Range): string {
  const b = new SqlBuilder();
  return `SELECT event, properties FROM (
  SELECT event, properties, ROW_NUMBER() OVER (PARTITION BY event ORDER BY timestamp DESC) AS n
  FROM ${T}
  ${where([...b.scope(project, range), "properties != '{}'"])}
) AS recent
WHERE n <= ${PROPERTY_SAMPLES_PER_EVENT}
LIMIT ${MAX_ROWS}`;
}

function propertyKeys(samples: { event: string; properties: string }[]): Map<string, string[]> {
  const keys = new Map<string, Set<string>>();
  for (const { event, properties } of samples) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(properties);
    } catch {
      continue;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
    const set = keys.get(event) ?? new Set<string>();
    for (const key of Object.keys(parsed)) if (set.size < MAX_PROPERTY_KEYS) set.add(key);
    keys.set(event, set);
  }
  return new Map([...keys].map(([event, set]) => [event, [...set].sort()]));
}

export async function listEvents(db: Db, project: string, range: Range) {
  const [events, samples] = await Promise.all([
    query<{ event: string; events: unknown; users: unknown; last_seen: unknown }>(db, eventsSql(project, range)),
    // Keys are a nice-to-have: a large project shouldn't fail the whole tool.
    query<{ event: string; properties: string }>(db, propertySamplesSql(project, range)).catch((e) => {
      console.warn("property key sample failed", e);
      return { rows: [] };
    }),
  ]);
  const keys = propertyKeys(samples.rows);
  return {
    project,
    range: rangeJson(range),
    events: events.rows.map((r) => ({
      event: r.event,
      events: num(r.events),
      users: num(r.users),
      last_seen: isoTime(r.last_seen),
      property_keys: keys.get(r.event) ?? [],
    })),
  };
}

// --- funnel ---------------------------------------------------------------

export type FunnelStep = { event: string; path?: string };

// People are user_id when known. Anonymous visitors who later called identify
// (same anonymous_id) count as that user, so a funnel can start before signup.
//
// Every step-1 event starts an attempt. Each later step takes the person's
// earliest matching event after the previous step and within the window of
// the attempt's start (the same rule as ClickHouse's windowFunnel). A person
// reaches step N if any attempt does.
export function funnelSql(project: string, range: Range, steps: FunnelStep[], windowSeconds: number): string {
  if (steps.length < 2 || steps.length > 10) throw new QueryError("A funnel needs 2-10 steps");
  const window = positiveInt(windowSeconds, "window", 90 * 86_400);
  const b = new SqlBuilder();
  const flags = steps.map((s, i) => {
    const condition = s.path ? `event = ${b.bind(s.event)} AND path = ${b.bind(s.path)}` : `event = ${b.bind(s.event)}`;
    return `CASE WHEN ${condition} THEN 1 ELSE 0 END AS s${i + 1}`;
  });
  const names = [...new Set(steps.map((s) => s.event))].map((e) => b.bind(e));
  const chain = steps.slice(1).map(
    (_, i) => `  step${i + 2} AS (
    SELECT p.person, p.start, MIN(h.ts) AS at
    FROM step${i + 1} p
    JOIN hits h ON h.person = p.person
    WHERE h.s${i + 2} = 1 AND h.ts > p.at AND to_unixtime(h.ts) <= to_unixtime(p.start) + ${window}
    GROUP BY p.person, p.start
  )`,
  );
  const counts = steps.map(
    (_, i) =>
      `SELECT ${i + 1} AS step, COUNT(*) AS people FROM (SELECT person FROM step${i + 1} GROUP BY person) AS reached${i + 1}`,
  );
  return `WITH
  aliases AS (
    SELECT anonymous_id AS alias_anonymous_id, MIN(user_id) AS alias FROM ${T}
    WHERE project_id = ${b.bind(project)} AND event = ${b.bind(IDENTIFY)} AND user_id != '' AND anonymous_id != ''
    GROUP BY anonymous_id
  ),
  hits AS (
    SELECT
      coalesce(nullif(user_id, ''), nullif(alias, ''), anonymous_id) AS person,
      timestamp AS ts,
      ${flags.join(",\n      ")}
    FROM ${T}
    LEFT JOIN aliases ON alias_anonymous_id = anonymous_id
    ${where([...b.scope(project, range), `event IN (${names.join(", ")})`])}
  ),
  step1 AS (
    SELECT DISTINCT person, ts AS start, ts AS at FROM hits WHERE s1 = 1 AND person != ''
  ),
${chain.join(",\n")}
${counts.join("\nUNION ALL\n")}
ORDER BY step
LIMIT ${MAX_ROWS}`;
}

export async function funnel(db: Db, project: string, range: Range, steps: FunnelStep[], windowSeconds: number) {
  const sql = funnelSql(project, range, steps, windowSeconds);
  const rows = (await query<{ step: unknown; people: unknown }>(db, sql)).rows;
  const byStep = new Map(rows.map((r) => [num(r.step), num(r.people)]));
  const reached = steps.map((_, i) => byStep.get(i + 1) ?? 0);
  const pct = (a: number, b: number | undefined) => (b ? Math.round((a / b) * 1000) / 10 : null);
  return {
    project,
    range: rangeJson(range),
    window_seconds: windowSeconds,
    steps: steps.map((s, i) => ({
      step: i + 1,
      ...s,
      people: reached[i] ?? 0,
      conversion_from_previous_pct: i === 0 ? 100 : pct(reached[i] ?? 0, reached[i - 1]),
      conversion_overall_pct: pct(reached[i] ?? 0, reached[0]),
    })),
  };
}

// --- projects -------------------------------------------------------------

export function activitySql(now = Date.now()): string {
  const b = new SqlBuilder();
  return `SELECT project_id, COUNT(*) AS events, approx_distinct(distinct_id) AS visitors, MAX(timestamp) AS last_event
FROM ${T}
WHERE timestamp >= ${b.time(now - 30 * 86_400_000)}
GROUP BY project_id
LIMIT ${MAX_ROWS}`;
}

export async function projectActivity(db: Db) {
  const rows = (
    await query<{ project_id: string; events: unknown; visitors: unknown; last_event: unknown }>(db, activitySql())
  ).rows;
  return new Map(
    rows.map((r) => [
      r.project_id,
      { events_30d: num(r.events), visitors_30d: num(r.visitors), last_event: isoTime(r.last_event) },
    ]),
  );
}
