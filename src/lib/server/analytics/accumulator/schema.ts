export const schema = `
CREATE TABLE IF NOT EXISTS do_meta (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  generation_id TEXT NOT NULL,
  initialized_at TEXT NOT NULL,
  ingest_start_day TEXT,
  pruned_through_day TEXT,
  last_prune_utc_day TEXT,
  recovery_hold_op_id TEXT,
  doco_headlines_cap INTEGER NOT NULL DEFAULT 150000,
  doco_versions_cap INTEGER NOT NULL DEFAULT 150000,
  search_cap INTEGER NOT NULL DEFAULT 100000,
  doco_breakdowns_cap INTEGER NOT NULL DEFAULT 40000,
  search_breakdowns_cap INTEGER NOT NULL DEFAULT 9000,
  mcp_breakdowns_cap INTEGER NOT NULL DEFAULT 1000,
  hll_subjects_cap INTEGER NOT NULL DEFAULT 50000,
  cohort_hll_subjects_cap INTEGER NOT NULL DEFAULT 100000
);

CREATE TABLE IF NOT EXISTS completed_recovery_ops (
  op_id TEXT PRIMARY KEY,
  generation_id TEXT NOT NULL,
  ingest_start_day TEXT NOT NULL,
  completed_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS epoch_keys (
  year INTEGER PRIMARY KEY,
  key_id TEXT NOT NULL,
  key_bytes BLOB NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS day_meta (
  day TEXT PRIMARY KEY,
  pinned_doco_headlines_cap INTEGER NOT NULL DEFAULT 150000,
  sealed INTEGER NOT NULL DEFAULT 0,
  seal_id TEXT,
  expected_counter_rows INTEGER,
  expected_breakdown_rows INTEGER,
  expected_hll_rows INTEGER,
  flushed INTEGER NOT NULL DEFAULT 0,
  capped_classes TEXT NOT NULL DEFAULT '',
  doco_headline_keys INTEGER NOT NULL DEFAULT 0,
  doco_version_keys INTEGER NOT NULL DEFAULT 0,
  search_keys INTEGER NOT NULL DEFAULT 0,
  mcp_keys INTEGER NOT NULL DEFAULT 0,
  doco_breakdown_keys INTEGER NOT NULL DEFAULT 0,
  search_breakdown_keys INTEGER NOT NULL DEFAULT 0,
  mcp_breakdown_keys INTEGER NOT NULL DEFAULT 0,
  hll_subjects INTEGER NOT NULL DEFAULT 0,
  cohort_hll_subjects INTEGER NOT NULL DEFAULT 0,
  daily_row_writes INTEGER NOT NULL DEFAULT 0,
  daily_non_headline_writes INTEGER NOT NULL DEFAULT 0,
  canary_slots_lo INTEGER NOT NULL DEFAULT 0,
  canary_slots_hi INTEGER NOT NULL DEFAULT 0,
  ingest_slots_lo INTEGER NOT NULL DEFAULT 0,
  ingest_slots_hi INTEGER NOT NULL DEFAULT 0,
  browser_ingest_slots_lo INTEGER NOT NULL DEFAULT 0,
  browser_ingest_slots_hi INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS counters (
  day TEXT NOT NULL,
  class TEXT NOT NULL,
  subject_type TEXT NOT NULL,
  subject_id TEXT NOT NULL,
  metric TEXT NOT NULL,
  bucket TEXT NOT NULL,
  n INTEGER NOT NULL,
  PRIMARY KEY (day, class, subject_type, subject_id, metric, bucket)
);

/* Byte 0 = 0x01 sparse sorted unique (u16_be idx, u8 rank) triples (0..512 entries; 1-byte 0x01 = empty)
   Byte 0 = 0x02 dense 2,048-byte Uint8Array */
CREATE TABLE IF NOT EXISTS hll_sketches (
  day TEXT NOT NULL,
  scope TEXT NOT NULL,
  subject_id TEXT NOT NULL,
  key_id TEXT NOT NULL,
  sketch BLOB NOT NULL,
  PRIMARY KEY (day, scope, subject_id)
);
`;
