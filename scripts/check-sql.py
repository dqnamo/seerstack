"""Runs the SQL Seerstack builds against DataFusion, the engine behind Basin SQL.

Unit tests only check how queries are built. This seeds a small events table,
runs every tool query and get_schema example, and checks the numbers.

    python3 -m pip install datafusion pyarrow
    SQL_DUMP=/tmp/seerstack-sql.json pnpm exec vitest run test/sql-dump.test.ts
    python3 scripts/check-sql.py /tmp/seerstack-sql.json

Basin SQL's JSON functions (json_get_str, json_as_text, ...) aren't in the
DataFusion Python package, so small stand-ins are registered here.
"""

import datetime as dt
import json
import sys

import pyarrow as pa
from datafusion import SessionContext, udf

COLUMNS = [
    "project_id", "event_id", "timestamp", "received_at", "event", "distinct_id", "user_id", "anonymous_id",
    "properties", "url", "host", "path", "referrer", "referrer_domain", "utm_source", "utm_medium",
    "utm_campaign", "utm_term", "utm_content", "country", "region", "city", "browser", "os", "device", "lib",
]
NOW = "2026-11-08T00:00:00Z"  # stands in for now() in the examples
rows = []


def at(iso):
    return dt.datetime.fromisoformat(iso.replace("Z", "+00:00"))


def event(ts, name, anon="", user="", path="", props=None, project="site", country="GB", ref="", utm=""):
    row = {c: "" for c in COLUMNS}
    row.update(
        project_id=project, event_id=str(len(rows)), timestamp=at(ts), received_at=at(ts), event=name,
        distinct_id=user or anon, user_id=user, anonymous_id=anon, properties=json.dumps(props or {}),
        host="site.com", path=path, referrer_domain=ref, utm_source=utm, country=country,
    )
    rows.append(row)


# a: two sessions on Nov 2 (a 2h gap): 3 views over 20 minutes, then 1 view
event("2026-11-02T10:00:00Z", "$pageview", "a", path="/")
event("2026-11-02T10:10:00Z", "$pageview", "a", path="/pricing")
event("2026-11-02T10:20:00Z", "$pageview", "a", path="/")
event("2026-11-02T12:30:00Z", "$pageview", "a", path="/blog", ref="news.com")
# b: bounces, identifies as u1, signs up and buys the same day
event("2026-11-03T09:00:00Z", "$pageview", "b", path="/")
event("2026-11-03T09:05:00Z", "$identify", "b", user="u1")
event("2026-11-03T09:06:00Z", "signup", "b", user="u1", props={"plan": "pro"})
event("2026-11-03T20:00:00Z", "purchase", user="u1", props={"plan": "pro", "amount": 49})
# c: lands, then signs up two days later (outside a 1-day funnel window)
event("2026-11-04T08:00:00Z", "$pageview", "c", path="/", country="US", utm="x")
event("2026-11-06T08:00:00Z", "$identify", "c", user="u2")
event("2026-11-06T08:00:01Z", "signup", "c", user="u2", props={"plan": "free", "n": 3})
# d: two attempts; only the second reaches signup within the window
event("2026-11-05T08:00:00Z", "$pageview", "d", path="/")
event("2026-11-07T08:00:00Z", "$pageview", "d", path="/")
event("2026-11-07T09:00:00Z", "signup", "d", props={"plan": "pro"})
# e: a path full of quotes and backslashes
event("2026-11-05T09:00:00Z", "$pageview", "e", path="/it's \\'; DROP")
# outside the range, and another project
event("2026-10-20T08:00:00Z", "$pageview", "z", path="/")
event("2026-11-02T08:00:00Z", "$pageview", "q", path="/", project="other")

ctx = SessionContext()
ctx.sql("CREATE SCHEMA seerstack").collect()
schema = pa.schema([(c, pa.timestamp("us", tz="UTC") if c in ("timestamp", "received_at") else pa.string()) for c in COLUMNS])
ctx.register_record_batches("seerstack.events", [[pa.RecordBatch.from_pylist(rows, schema=schema)]])


def json_udf(name, convert, kind):
    def impl(docs, keys):
        out = []
        for doc, key in zip(docs.to_pylist(), keys.to_pylist()):
            try:
                value = json.loads(doc).get(key)
            except (ValueError, AttributeError):
                value = None
            out.append(convert(value))
        return pa.array(out, type=kind)

    ctx.register_udf(udf(impl, [pa.string(), pa.string()], kind, "immutable", name))


number = lambda v: isinstance(v, (int, float)) and not isinstance(v, bool)
json_udf("json_get_str", lambda v: v if isinstance(v, str) else None, pa.string())
json_udf("json_as_text", lambda v: None if v is None else v if isinstance(v, str) else json.dumps(v), pa.string())
json_udf("json_get_float", lambda v: float(v) if number(v) else None, pa.float64())
json_udf("json_get_int", lambda v: v if isinstance(v, int) and not isinstance(v, bool) else None, pa.int64())
json_udf("json_get_bool", lambda v: v if isinstance(v, bool) else None, pa.bool_())
json_udf("json_contains", lambda v: v is not None, pa.bool_())

EXPECTED = {
    "overview": [{"visitors": 5, "pageviews": 9, "sessions": 7, "bounces": 6, "session_seconds": 1200, "events": 6}],
    "overview_filtered": [{"visitors": 0, "pageviews": 0, "sessions": 0, "bounces": 0, "session_seconds": 0, "events": 3}],
    "ts_hour": [
        {"bucket": "2026-11-02 10:00:00", "visitors": 1, "events": 3},
        {"bucket": "2026-11-02 12:00:00", "visitors": 1, "events": 1},
    ],
    "ts_week": [{"bucket": "2026-11-02", "visitors": 5, "events": 9}],
    "ts_month": [{"bucket": "2026-11-01", "visitors": 5, "events": 9}],
    "breakdown_prop": [{"value": "pro", "visitors": 2, "events": 2}, {"value": "free", "visitors": 1, "events": 1}],
    "breakdown_quotes": [{"value": "/it's \\'; DROP", "visitors": 1, "events": 1}],
    "funnel": [{"step": 1, "people": 4}, {"step": 2, "people": 2}, {"step": 3, "people": 1}],
}

queries = json.load(open(sys.argv[1]))
failed = 0
for name, sql in queries.items():
    if name.startswith("example_"):
        sql = sql.replace("now()", f"CAST('{NOW}' AS TIMESTAMP)").replace("'my-site'", "'site'").replace("'my-app'", "'site'")
    try:
        result = ctx.sql(sql).to_pylist()
    except Exception as error:  # noqa: BLE001
        failed += 1
        print(f"FAIL {name}: {str(error)[:500]}")
        continue
    if name in EXPECTED and result != EXPECTED[name]:
        failed += 1
        print(f"FAIL {name}: got {result}, expected {EXPECTED[name]}")
    else:
        print(f"ok   {name} ({len(result)} rows)")
sys.exit(1 if failed else 0)
