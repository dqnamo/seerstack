import type { Pipeline } from "cloudflare:pipelines";
import type { OAuthHelpers } from "@cloudflare/workers-oauth-provider";
import type { EventRow } from "./normalize";

export type Env = {
  /** Projects and their keys. */
  DB: D1Database;
  /** OAuth clients, grants and tokens (workers-oauth-provider). */
  OAUTH_KV: KVNamespace;
  /** Injected by OAuthProvider into the default handler. */
  OAUTH_PROVIDER: OAuthHelpers;
  /** The Pipelines stream that writes events into the `seerstack.events` Iceberg table. */
  EVENTS: Pipeline<EventRow>;
  /** The Cloudflare account that owns the R2 bucket (for the Basin SQL API). */
  CLOUDFLARE_ACCOUNT_ID: string;
  /** The R2 bucket whose Basin Catalog holds `seerstack.events`. */
  EVENTS_BUCKET: string;
  /** API token with Basin SQL Read, Basin Catalog and R2 Storage access to EVENTS_BUCKET. */
  BASIN_SQL_TOKEN: string;
  /** Salt for cookieless visitor IDs. */
  ANON_SALT: string;
  /** The GitHub OAuth App that signs you in on /authorize. */
  GITHUB_CLIENT_ID: string;
  GITHUB_CLIENT_SECRET: string;
  /** The only GitHub account (numeric user ID) allowed to authorize MCP clients. */
  ALLOWED_GITHUB_USER_ID: string;
};
