-- Long-term archive of every print record pulled from Bambu cloud.
-- Rows are written once per source + record_key and never overwritten.
CREATE TABLE print_archive (
  id TEXT PRIMARY KEY,
  source TEXT NOT NULL,
  record_key TEXT NOT NULL,
  external_id TEXT,
  external_device_id TEXT NOT NULL DEFAULT '',
  device_model TEXT,
  device_name TEXT,
  task_name TEXT NOT NULL DEFAULT '',
  print_status TEXT NOT NULL DEFAULT 'unknown',
  started_at TEXT,
  finished_at TEXT,
  duration_seconds INTEGER,
  total_mg INTEGER,
  materials_json TEXT NOT NULL DEFAULT '[]',
  thumbnail TEXT,
  raw_json TEXT NOT NULL,
  fetched_at TEXT NOT NULL,
  UNIQUE(source, record_key)
);
CREATE INDEX print_archive_started ON print_archive(started_at);
CREATE INDEX print_archive_external ON print_archive(external_id);
