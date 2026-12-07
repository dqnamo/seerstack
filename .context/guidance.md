# Guidance

- **SQL values go through `SqlBuilder.bind()` (`literal()`).** Basin SQL has no bound parameters, so this quoting is the only thing between a value and the SQL. Never interpolate a user or agent value into tool SQL any other way. Column names come from `DIMENSIONS` or `properties.<key>` (whose key is quoted). Numbers are validated before they're inlined.
- **Verify SQL against DataFusion, then Basin SQL.** Unit tests only check how queries are built. After changing any query or `get_schema` example, run `SQL_DUMP=/tmp/q.json pnpm exec vitest run test/sql-dump.test.ts` and `python3 scripts/check-sql.py /tmp/q.json` (needs `pip install datafusion pyarrow`). It seeds events and checks the numbers. Then try it for real with `wrangler basin sql query <warehouse> "..."`.
- **Every query sets a LIMIT.** Basin SQL returns only 500 rows without one, and rejects anything over 10,000.
- **Agent-facing errors are `QueryError(message, hint)`.** The hint says what to try next. Unexpected errors are logged and returned as a generic retry message.
- **Tool results are JSON with the resolved `range`** (ISO strings), so an agent always knows which period it got. Convert counts with `num()` and timestamps with `isoTime()`, whatever form Basin SQL returns them in.
- **Project management is MCP tools, not config.** Anything the owner would do routinely (add a site, change domains, rotate keys) should be a tool call, not a code edit and redeploy.
- **The consent page renders client-supplied strings.** Wrap every one in `escapeHtml()`. JavaScript's global `escape()` URL-encodes instead, and it typechecks, so it's an easy XSS mistake.
- **UTC everywhere.** There are no per-project timezones yet.
- **Tests** run in Node with Vitest: `pnpm test`.
  - Mock `fetch` for Basin SQL and GitHub. `env.EVENTS` is a fake whose `send` records rows.
  - `test/d1.ts` is a D1 stand-in on `node:sqlite` that applies the real migrations.
  - `cloudflare:workers` is aliased to a stub in `vitest.config.ts`.
  - App tests call `app.request(...)` or `mcpHandler.fetch(...)` with a fake env and execution context. OAuth tests mock `env.OAUTH_PROVIDER`.
- **Schema changes** are new files in `migrations/`, applied with `wrangler d1 migrations apply seerstack --remote` before deploying.
- **Before committing:** `pnpm check` (Biome), `pnpm typecheck`, `pnpm test`.
- **Dependencies:** pnpm 11 refuses packages published less than a day ago, so pin ranges that allow a slightly older release.
