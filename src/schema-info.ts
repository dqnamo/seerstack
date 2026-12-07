// What get_schema returns: enough for an agent to write correct SQL first try.

type Column = { name: string; type: string; description: string };

export const COLUMNS: Column[] = [
  {
    name: "project_id",
    type: "string",
    description: "Project ID from list_projects. Filter on it in every query.",
  },
  { name: "event_id", type: "string", description: "Unique ID" },
  { name: "timestamp", type: "timestamp (UTC)", description: "When the event happened" },
  { name: "received_at", type: "timestamp (UTC)", description: "When Seerstack received it" },
  {
    name: "event",
    type: "string",
    description: "Event name: $pageview, $identify, or a product event like signup",
  },
  {
    name: "distinct_id",
    type: "string",
    description:
      "user_id when known, otherwise anonymous_id. Use approx_distinct(distinct_id) for unique visitors/users.",
  },
  { name: "user_id", type: "string", description: "Your app's user ID ('' when anonymous)" },
  {
    name: "anonymous_id",
    type: "string",
    description:
      "Browser visitor ID. p_… = random ID kept in the browser (sites with data-persist), stable across days. c_… = cookieless hash that rotates daily. Servers may set their own.",
  },
  {
    name: "properties",
    type: "string (JSON)",
    description:
      "Event properties as JSON text. json_get_str(properties, 'plan'), json_get_float, json_get_int, json_get_bool, json_as_text (any value as text), json_contains (key exists)",
  },
  { name: "url", type: "string", description: "Full page URL" },
  { name: "host", type: "string", description: "Page hostname without www" },
  { name: "path", type: "string", description: "URL path, e.g. /pricing" },
  { name: "referrer", type: "string", description: "Full referrer URL" },
  {
    name: "referrer_domain",
    type: "string",
    description: "External referrer host without www ('' = direct or internal)",
  },
  { name: "utm_source", type: "string", description: "utm_source (or ?ref=) from the page URL" },
  { name: "utm_medium", type: "string", description: "utm_medium" },
  { name: "utm_campaign", type: "string", description: "utm_campaign" },
  { name: "utm_term", type: "string", description: "utm_term" },
  { name: "utm_content", type: "string", description: "utm_content" },
  { name: "country", type: "string", description: "ISO 3166-1 alpha-2 code (browser events only)" },
  { name: "region", type: "string", description: "Region/state name (browser events only)" },
  { name: "city", type: "string", description: "City name (browser events only)" },
  {
    name: "browser",
    type: "string",
    description: "Chrome, Safari, Firefox, Edge, Opera, Samsung Internet, Other",
  },
  { name: "os", type: "string", description: "macOS, Windows, iOS, Android, Linux, ChromeOS, Other" },
  { name: "device", type: "string", description: "desktop, mobile, tablet" },
  { name: "lib", type: "string", description: "Sender: seerstack-web, server, or what the caller set" },
];

export const NOTES = [
  "One table: seerstack.events, holding every project. Always write the full name, filter on project_id, and filter on a timestamp range (it decides how many files are read).",
  "Basin SQL (Apache DataFusion dialect, close to PostgreSQL), SELECT/WITH only, one statement per call. All times are UTC. Compare timestamps with CAST('2026-11-01T00:00:00Z' AS TIMESTAMP) or now() - INTERVAL '7 days'.",
  "Unique visitors/users: approx_distinct(distinct_id) (HyperLogLog, exact for small counts, within ~1% at scale). COUNT(DISTINCT ...) works on small ranges but may be rejected as too expensive on large ones. Multi-day counts are exact for p_ anonymous_ids and an upper bound for c_ ones (they rotate daily). Returning visitors: p_ IDs seen on more than one day.",
  "Buckets: date_trunc('day', timestamp), date_trunc('week', timestamp) (Mondays), date_trunc('hour', timestamp). Format with to_char(ts, '%Y-%m-%d').",
  "Sessions aren't stored: a visitor's pageviews more than 30 minutes apart start a new one (see the overview tool, or the sessions example).",
  "$identify events carry both anonymous_id and user_id, which links a visitor's anonymous activity to the user.",
  "Events show up in queries a minute or two after they're sent.",
  "Limits: 10,000 result rows (truncated: true when hit). Aggregate in SQL. Window functions and exact DISTINCT aggregates over very large ranges may be rejected: narrow the range or use approx_* aggregates.",
  "No writes, system tables or file-reading table functions.",
];

export const EXAMPLES: { question: string; sql: string }[] = [
  {
    question: "Daily visitors and pageviews, last 30 days",
    sql: "SELECT to_char(date_trunc('day', timestamp), '%Y-%m-%d') AS day, approx_distinct(distinct_id) AS visitors, COUNT(*) AS pageviews FROM seerstack.events WHERE project_id = 'my-site' AND event = '$pageview' AND timestamp >= date_trunc('day', now()) - INTERVAL '29 days' GROUP BY 1 ORDER BY day",
  },
  {
    question: "Traffic across every project this week",
    sql: "SELECT project_id, approx_distinct(distinct_id) AS visitors, SUM(CASE WHEN event = '$pageview' THEN 1 ELSE 0 END) AS pageviews, SUM(CASE WHEN event != '$pageview' THEN 1 ELSE 0 END) AS events FROM seerstack.events WHERE timestamp >= now() - INTERVAL '7 days' GROUP BY project_id ORDER BY visitors DESC",
  },
  {
    question: "Signups per day by source",
    sql: "SELECT to_char(date_trunc('day', timestamp), '%Y-%m-%d') AS day, CASE WHEN referrer_domain = '' THEN '(direct)' ELSE referrer_domain END AS source, COUNT(*) AS signups FROM seerstack.events WHERE project_id = 'my-app' AND event = 'signup' AND timestamp >= now() - INTERVAL '14 days' GROUP BY 1, 2 ORDER BY day, signups DESC",
  },
  {
    question: "Revenue by plan from a property",
    sql: "SELECT json_get_str(properties, 'plan') AS plan, COUNT(*) AS purchases, SUM(json_get_float(properties, 'amount')) AS revenue FROM seerstack.events WHERE project_id = 'my-app' AND event = 'purchase' AND timestamp >= now() - INTERVAL '30 days' GROUP BY 1 ORDER BY revenue DESC",
  },
  {
    question: "Weekly retention cohorts by first-seen week",
    sql: "WITH firsts AS (SELECT distinct_id, date_trunc('week', MIN(timestamp)) AS cohort FROM seerstack.events WHERE project_id = 'my-app' AND timestamp >= now() - INTERVAL '56 days' GROUP BY distinct_id) SELECT to_char(f.cohort, '%Y-%m-%d') AS cohort, CAST((to_unixtime(date_trunc('week', e.timestamp)) - to_unixtime(f.cohort)) / 604800 AS INT) AS week, approx_distinct(e.distinct_id) AS users FROM seerstack.events e JOIN firsts f ON e.distinct_id = f.distinct_id WHERE e.project_id = 'my-app' AND e.timestamp >= now() - INTERVAL '56 days' GROUP BY 1, 2 ORDER BY cohort, week",
  },
  {
    question: "Entry pages (first page of each visitor's day)",
    sql: "SELECT path AS entry, COUNT(*) AS visitors FROM (SELECT path, ROW_NUMBER() OVER (PARTITION BY distinct_id, date_trunc('day', timestamp) ORDER BY timestamp) AS n FROM seerstack.events WHERE project_id = 'my-site' AND event = '$pageview' AND timestamp >= now() - INTERVAL '7 days') AS views WHERE n = 1 GROUP BY path ORDER BY visitors DESC LIMIT 20",
  },
  {
    question: "Sessions per visitor (30-minute gap rule)",
    sql: "WITH marked AS (SELECT distinct_id, CASE WHEN LAG(timestamp) OVER (PARTITION BY distinct_id ORDER BY timestamp) IS NULL OR to_unixtime(timestamp) - to_unixtime(LAG(timestamp) OVER (PARTITION BY distinct_id ORDER BY timestamp)) > 1800 THEN 1 ELSE 0 END AS is_new FROM seerstack.events WHERE project_id = 'my-site' AND event = '$pageview' AND timestamp >= now() - INTERVAL '7 days') SELECT COUNT(*) AS visitors, SUM(sessions) AS sessions FROM (SELECT distinct_id, SUM(is_new) AS sessions FROM marked GROUP BY distinct_id) AS per_visitor",
  },
  {
    question: "Why did signups drop on a day? That day vs the same weekday over the previous 4 weeks, by source",
    sql: "SELECT CASE WHEN referrer_domain = '' THEN '(direct)' ELSE referrer_domain END AS source, SUM(CASE WHEN timestamp >= CAST('2026-10-27T00:00:00Z' AS TIMESTAMP) THEN 1 ELSE 0 END) AS that_day, round(SUM(CASE WHEN timestamp < CAST('2026-10-27T00:00:00Z' AS TIMESTAMP) THEN 1 ELSE 0 END) / 4.0, 1) AS typical FROM seerstack.events WHERE project_id = 'my-app' AND event = 'signup' AND date_part('dow', timestamp) = date_part('dow', CAST('2026-10-27T00:00:00Z' AS TIMESTAMP)) AND timestamp >= CAST('2026-09-29T00:00:00Z' AS TIMESTAMP) AND timestamp < CAST('2026-10-28T00:00:00Z' AS TIMESTAMP) GROUP BY 1 ORDER BY typical - that_day DESC LIMIT 20",
  },
];
