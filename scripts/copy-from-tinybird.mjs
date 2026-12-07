// One-off: copies every event from the old Tinybird `events` datasource into
// the `seerstack_events` stream, one day at a time, so history survives the move.
//
//   TINYBIRD_HOST=https://api.europe-west2.gcp.tinybird.co \
//   TINYBIRD_READ_TOKEN=... \
//   STREAM_URL=https://<stream-id>.ingest.cloudflare.com \
//   STREAM_TOKEN=... \
//   node scripts/copy-from-tinybird.mjs 2026-11-01 2026-12-08
//
// STREAM_TOKEN needs Basin Pipelines Send, and the stream's HTTP ingest must be
// on with authentication. The range is [from, to) in UTC. Re-running a day sends
// it again, so copy each day once.

const { TINYBIRD_HOST, TINYBIRD_READ_TOKEN, STREAM_URL, STREAM_TOKEN } = process.env;
const [from, to] = process.argv.slice(2);
if (!TINYBIRD_HOST || !TINYBIRD_READ_TOKEN || !STREAM_URL || !STREAM_TOKEN || !from || !to) {
  console.error("Set TINYBIRD_HOST, TINYBIRD_READ_TOKEN, STREAM_URL and STREAM_TOKEN, and pass <from> <to> dates.");
  process.exit(1);
}

const DAY = 86_400_000;
const BATCH = 2_000; // well under the stream's 5 MB request limit
// Tinybird returns "YYYY-MM-DD HH:MM:SS.sss" in UTC; the stream wants RFC 3339.
const iso = (value) => `${String(value).replace(" ", "T")}Z`;

async function readDay(day) {
  const next = new Date(Date.parse(day) + DAY).toISOString().slice(0, 10);
  const sql = `SELECT * FROM events WHERE timestamp >= toDateTime64('${day} 00:00:00', 3, 'UTC') AND timestamp < toDateTime64('${next} 00:00:00', 3, 'UTC') ORDER BY timestamp FORMAT JSON`;
  const res = await fetch(`${TINYBIRD_HOST}/v0/sql`, {
    method: "POST",
    headers: { Authorization: `Bearer ${TINYBIRD_READ_TOKEN}`, "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ q: sql }),
  });
  if (!res.ok) throw new Error(`Tinybird ${res.status}: ${await res.text()}`);
  return (await res.json()).data;
}

async function send(rows) {
  const res = await fetch(STREAM_URL, {
    method: "POST",
    headers: { Authorization: `Bearer ${STREAM_TOKEN}`, "Content-Type": "application/json" },
    body: JSON.stringify(rows),
  });
  if (!res.ok) throw new Error(`Stream ${res.status}: ${await res.text()}`);
}

let total = 0;
for (let t = Date.parse(from); t < Date.parse(to); t += DAY) {
  const day = new Date(t).toISOString().slice(0, 10);
  const rows = (await readDay(day)).map((row) => ({
    ...row,
    timestamp: iso(row.timestamp),
    received_at: iso(row.received_at),
  }));
  for (let i = 0; i < rows.length; i += BATCH) await send(rows.slice(i, i + BATCH));
  total += rows.length;
  console.log(`${day}: ${rows.length} events`);
}
console.log(`Copied ${total} events.`);
