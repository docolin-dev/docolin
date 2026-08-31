// One-time backfill of versions.tab_labels. The sync path derives the column going forward
// (alongside body_text), but versions written before it existed have the empty default, which
// would make the rollup drop every `tab_choice` on them as naming a tab the doco does not have.
// Idempotent: it recomputes each version's labels from its stored body, so it is safe to re-run.
//
// Bodies are read in batches, because reading them all at once is the exact cost this column was
// added to remove. Only bodies containing the tab marker are fetched: the marker is a literal
// substring of every tab opener, so a body without it declares no labels and keeps the default.
//
// Run after the migration that adds the column:  bun scripts/backfill-tab-labels.ts
import "dotenv/config";
import { Pool, neonConfig } from "@neondatabase/serverless";
import ws from "ws";
import { TAB_MARKER, tabLabelsInSource } from "../src/lib/markdown/tab-labels";

neonConfig.webSocketConstructor = ws;

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) {
  throw new Error("DATABASE_URL is not set. Add it to .env or your shell environment.");
}

const BATCH_SIZE = 200;
const pool = new Pool({ connectionString: databaseUrl });

let cursor = "00000000-0000-0000-0000-000000000000";
let scanned = 0;
let updated = 0;

for (;;) {
  const batch = await pool.query<{ id: string; body_text: string }>(
    `SELECT id, body_text
       FROM versions
      WHERE id > $1
        AND body_text LIKE $2
      ORDER BY id
      LIMIT $3`,
    [cursor, `%${TAB_MARKER}%`, BATCH_SIZE],
  );
  if (batch.rows.length === 0) break;

  for (const row of batch.rows) {
    scanned += 1;
    cursor = row.id;
    const labels = [...tabLabelsInSource(row.body_text)];
    if (labels.length === 0) continue;
    await pool.query(`UPDATE versions SET tab_labels = $1 WHERE id = $2`, [labels, row.id]);
    updated += 1;
  }
  console.log(`  scanned ${String(scanned)}, updated ${String(updated)}`);
}

console.log(`tab_labels backfilled: ${String(updated)} of ${String(scanned)} versions with tabs`);
await pool.end();
