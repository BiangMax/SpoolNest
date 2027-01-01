CREATE TABLE spool_change_log (
  id TEXT PRIMARY KEY,
  spool_id TEXT NOT NULL,
  action TEXT NOT NULL,
  source TEXT NOT NULL,
  changed_fields TEXT NOT NULL DEFAULT '[]',
  before_json TEXT NOT NULL DEFAULT '{}',
  after_json TEXT NOT NULL DEFAULT '{}',
  delta_mg INTEGER,
  transaction_id TEXT,
  related_id TEXT,
  result TEXT NOT NULL DEFAULT 'success',
  error TEXT NOT NULL DEFAULT '',
  notes TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);
CREATE INDEX spool_change_log_spool ON spool_change_log(spool_id,created_at);
CREATE INDEX spool_change_log_created ON spool_change_log(created_at);
CREATE TRIGGER spool_change_log_immutable_update BEFORE UPDATE ON spool_change_log
BEGIN SELECT RAISE(ABORT,'spool change log is append-only'); END;
CREATE TRIGGER spool_change_log_immutable_delete BEFORE DELETE ON spool_change_log
BEGIN SELECT RAISE(ABORT,'spool change log is append-only'); END;

CREATE TABLE spool_backup (
  id TEXT PRIMARY KEY,
  label TEXT NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  kind TEXT NOT NULL DEFAULT 'manual',
  spool_count INTEGER NOT NULL,
  active_count INTEGER NOT NULL,
  total_remaining_mg INTEGER NOT NULL,
  checksum TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX spool_backup_created ON spool_backup(created_at DESC,id DESC);

CREATE TABLE spool_restore_log (
  id TEXT PRIMARY KEY,
  backup_id TEXT NOT NULL,
  request_id TEXT NOT NULL UNIQUE,
  mode TEXT NOT NULL,
  restored_count INTEGER NOT NULL,
  skipped_count INTEGER NOT NULL,
  result_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX spool_restore_log_backup ON spool_restore_log(backup_id,created_at);
