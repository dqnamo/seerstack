# 0009 — Events live in R2: Pipelines to write, Basin SQL to read

**Status:** Accepted
**Date:** 2026-12-07
**Supersedes:** [0004](./0004-mcp-tools-as-query-templates.md), [0005](./0005-direct-events-api-writes.md)

## Context

Everything ran on Cloudflare except the events store, which was Tinybird (hosted ClickHouse). The owner wanted one platform, with no second vendor, account or set of tokens, and it still had to scale. By late 2026 Cloudflare had all three parts: Basin Pipelines (streams into R2), Basin Catalog (Iceberg tables on R2) and Basin SQL (a serverless query engine on Apache DataFusion, GA, with joins, CTEs, window functions and JSON functions).

## Options

- Keep Tinybird.
- Workers Analytics Engine: built in, but keeps 3 months by default, samples at volume, and has no joins or window functions, so funnels and sessions don't fit.
- D1 or Durable Object SQLite: 10 GB per database and single-threaded, so analytics would need sharding by hand.
- Pipelines into an Iceberg table in R2, queried with Basin SQL.

## Decision

Use Pipelines, Basin Catalog and Basin SQL.

- **Writes:** the Worker sends rows to the `seerstack_events` stream through the `EVENTS` binding. The stream has a fixed schema (`pipelines/events.schema.json`). A pipeline (`pipelines/events.sql`) copies it into the `seerstack.events` Iceberg table in the `seerstack-events` bucket. The sink writes files every 60 s, its minimum.
- **Reads:** `src/store.ts` posts SQL to Basin SQL's HTTP API with `BASIN_SQL_TOKEN`. Basin SQL has no bound parameters, so `literal()` in `src/analytics.ts` quotes every value: single quotes are doubled, and backslashes are spliced in with `chr(92)`, so a value means the same whatever the parser does with `\`.
- **Unique counts** use `approx_distinct` (HyperLogLog). Basin SQL checks exact `DISTINCT` aggregates against a memory budget before running and rejects big ones. HLL is exact for small counts and within about 1% at scale.
- **Funnels** don't have `windowFunnel`. Each step-1 event starts an attempt, a chain of CTE joins takes the earliest next step inside the window, and a person reaches step N if any attempt does. That's the same rule.

## Consequences

- One vendor. Storage is R2 pricing, and queries cost $2.50 per TB scanned (10 GB a month free). At personal scale that's close to nothing.
- Events take about a minute to become queryable, not seconds. The owner said minutes is fine.
- The stream buffers durably, and `send()` resolves only once rows are accepted. That removes 0005's window where browser events were lost if the store was down.
- Agents write DataFusion SQL (close to PostgreSQL) instead of ClickHouse SQL. `get_schema` lists the functions and examples.
- The table is partitioned by day on `__ingest_ts`, which Pipelines adds. Queries filter on `timestamp`, which prunes files by their min/max statistics. That works because `timestamp` closely tracks ingest time, except for server backfills.
- Basin SQL returns at most 10,000 rows, and only 500 without a `LIMIT`. Every tool query sets one, and `run_sql` appends one.
- There's no local Basin SQL. `scripts/check-sql.py` runs every query against DataFusion with seeded data.
- Stream schemas can't change after creation. Adding a column means a new stream and sink. The old table stays readable, but queries need a `UNION ALL` across both tables.

## Revisit when

Agents need answers within seconds of an event, query costs grow (then add rolled-up tables), or Basin SQL gains bound parameters (then drop `literal()`).
