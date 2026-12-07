# Architecture

One Cloudflare Worker (Hono) at https://seerstack.com. Projects live in D1, OAuth state in KV, and events in one Iceberg table in R2, written by a Pipelines stream and read with Basin SQL. Everything runs on Cloudflare. The only UI is a static homepage and the OAuth consent page.

```mermaid
flowchart LR
  browser["Your sites<br/>(/s.js + public key)"] -- "POST /e" --> worker
  servers["Your backends"] -- "POST /e + secret key" --> worker
  agents["Agents<br/>(Claude, Cursor…)"] -- "/mcp + OAuth token" --> worker
  worker["seerstack Worker"] -- "projects, keys" --> d1[("D1")]
  worker -- "OAuth clients, grants, tokens" --> kv[("KV")]
  worker -- "EVENTS binding<br/>send()" --> stream["Pipelines stream<br/>seerstack_events"]
  stream -- "pipeline + sink<br/>(files every 60 s)" --> r2[("R2: seerstack-events<br/>Iceberg seerstack.events")]
  worker -- "Basin SQL API<br/>BASIN_SQL_TOKEN" --> r2
  worker -. "sign-in" .-> gh["GitHub OAuth"]
```

## Routes

`src/index.ts` exports an `OAuthProvider`. Requests to `/mcp` with a valid token go to `mcpHandler`. The provider itself answers `/token`, `/register` and the `/.well-known/oauth-*` discovery documents. Everything else goes to the Hono app.

- `GET /`: the homepage (`src/home.ts`), one static HTML string with inline CSS and no JavaScript. Grays come from `@radix-ui/colors` (light and dark via `light-dark()`); brand logos are inline SVGs in `src/logos.ts`. Fonts load from Google Fonts. The base styles (fonts, grays, wordmark, buttons) live in `src/styles.ts` and are shared with the OAuth pages in `src/auth.ts`.
- `GET /s.js`: the tracker (`src/tracker.ts`). It sends pageviews on load and on `pushState`/`popstate`, and exposes `window.seerstack.track/identify`. It reads the public key from `data-key`. By default it stores nothing; with `data-persist` it keeps a random visitor ID in localStorage and sends it as `anonymous_id` (ADR 0008).
- `POST /e`: ingest. Takes one event, or `{ batch: [...] }` up to 500.
  - A bearer header means a server event: the key is resolved as a secret key.
  - Otherwise it's a browser event: the public key comes from `key` in the body, and the Origin must match the project's domains.
  - The body is parsed as JSON whatever the Content-Type (beacons send `text/plain` to avoid a CORS preflight). `src/normalize.ts` turns events into rows.
  - Rows go to the stream with `env.EVENTS.send()`. Browser rows are sent in `waitUntil`. Server rows are awaited, so a failed send returns 502. Rows become queryable about a minute later, once the sink writes its next file.
- `GET/POST /authorize` and `GET /callback`: OAuth sign-in for MCP clients (`src/auth.ts`).
  1. The consent page shows the client's name and where the token goes.
  2. Allow redirects to GitHub with PKCE.
  3. The callback completes only for `ALLOWED_GITHUB_USER_ID`.
  - The library's `beginConsent`/`approveConsent`/`beginUpstream`/`finishUpstream` bind each step to the browser.
- `/mcp`: a stateless Streamable HTTP MCP server (`src/mcp.ts`), with a fresh server per request. `mcpHandler` re-checks the GitHub ID in the token's props.

## Projects

`src/projects.ts` reads and writes the D1 `projects` table (`migrations/`). Public keys are stored as-is, secret keys as SHA-256 hashes. Key lookups on ingest are cached per isolate for 60 s.

## Querying

- Prebuilt tools (`overview`, `timeseries`, `breakdown`, `list_events`, `funnel`, and activity in `list_projects`) are in `src/analytics.ts`. Each builds Basin SQL (Apache DataFusion's dialect). Every value is quoted by `literal()`, and only allowlisted column names and validated integers are inlined (ADR 0009). Every query sets a `LIMIT`.
  - Unique counts use `approx_distinct`.
  - Sessions use `LAG`/`SUM` window functions.
  - Funnels are a chain of CTE joins that follows `windowFunnel`'s rule.
  - `list_events` reads property keys from up to 20 recent `properties` per event, parsed in TypeScript.
- `run_sql` runs agent-written SQL. `src/sql-guard.ts` checks it (single SELECT/WITH, no INTO/system tables/file-reading table functions), then appends `LIMIT 10000` unless the query already ends with a smaller one.
- `src/store.ts` posts the SQL to `https://api.sql.cloudflarestorage.com/api/v1/accounts/<account>/basin-sql/query/<bucket>` and maps errors to `QueryError` hints.

## Storage

- Stream `seerstack_events`: structured, schema in `pipelines/events.schema.json` (every column is required; `timestamp`/`received_at` are RFC 3339). Schemas can't change after creation.
- Pipeline: `pipelines/events.sql` copies the stream into the sink unchanged.
- Sink `seerstack_events_sink`: Basin Catalog, bucket `seerstack-events`, table `seerstack.events`, Parquet (zstd), roll interval 60 s. Pipelines adds `__ingest_ts` and partitions by day on it.
- Compaction is on in the bucket's catalog, so small files get merged.
- Duplicates aren't collapsed.

## Config

- `wrangler.jsonc`:
  - Bindings: `DB` (D1 `seerstack`), `OAUTH_KV` and `EVENTS` (the `seerstack_events` stream).
  - Vars: `CLOUDFLARE_ACCOUNT_ID`, `EVENTS_BUCKET`, `GITHUB_CLIENT_ID`, `ALLOWED_GITHUB_USER_ID`.
  - Custom domain: `seerstack.com`.
- Secrets: `BASIN_SQL_TOKEN` (Basin SQL Read, Basin Catalog and R2 Storage on `seerstack-events`), `ANON_SALT`, `GITHUB_CLIENT_SECRET`.
- Production:
  - Cloudflare account jp@interface.london (the zone and the Worker).
  - R2 bucket `seerstack-events` and the `seerstack_events` stream, sink and pipeline, in the same account.
  - GitHub OAuth App "Seerstack" with callback https://seerstack.com/callback.
  - `ANON_SALT` is also kept in the gitignored `.env.production`.
- Local dev reads `.dev.vars`. `wrangler dev` simulates the stream, so events sent locally go nowhere. Queries still go to the real Basin SQL table with `BASIN_SQL_TOKEN`. Run `wrangler d1 migrations apply seerstack --local` first.
