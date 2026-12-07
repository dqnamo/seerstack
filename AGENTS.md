# Seerstack

Personal web and product analytics: one Cloudflare Worker (Hono) at seerstack.com that ingests events into an Iceberg table in R2 (Pipelines in, Basin SQL out) and serves an OAuth-protected MCP server where agents create projects and query data. No UI beyond a static homepage and the OAuth consent page.

## Project context

Before changing anything, read:
- `.context/concepts.md`: domain vocabulary and invariants
- `.context/architecture.md`: how the system works now
- `.context/decisions/index.md`: architectural decisions and why they were made
- `.context/plans/index.md`: work in progress
- `.context/guidance.md`: project conventions

Open the relevant ADRs and active plans before changing the areas they cover. After meaningful work, update whichever of these changed, in the same change as the code.

## Commands

- `pnpm dev`: run the Worker locally (needs `.dev.vars`; the stream is simulated, queries hit the real table)
- `pnpm test`, `pnpm typecheck`, `pnpm check`
- `SQL_DUMP=/tmp/q.json pnpm exec vitest run test/sql-dump.test.ts && python3 scripts/check-sql.py /tmp/q.json`: run every query against DataFusion with seeded events (needs `pip install datafusion pyarrow`)
- `pnpm exec wrangler basin sql query <warehouse> "SELECT …"`: run SQL against the real table
- `pnpm exec wrangler d1 migrations apply seerstack --remote` (or `--local`): apply D1 migrations
- `pnpm run deploy`: deploy the Worker
