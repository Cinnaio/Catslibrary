ALTER TABLE supplementary_bindings DROP CONSTRAINT supplementary_bindings_update_mode_check;
ALTER TABLE supplementary_bindings ADD CHECK (update_mode IN ('manual','preview','append','backup'));
DROP INDEX idx_supplementary_one_auto_writer;
CREATE UNIQUE INDEX idx_supplementary_one_auto_writer ON supplementary_bindings(novel_id) WHERE update_mode IN ('append','backup');

CREATE TABLE followup_backup_runs (
  job_id text PRIMARY KEY,
  novel_id text NOT NULL REFERENCES novels(id) ON DELETE CASCADE,
  binding_id text NOT NULL,
  primary_label text NOT NULL,
  backup_label text NOT NULL,
  created_at bigint NOT NULL,
  manual boolean NOT NULL,
  lease_until bigint NOT NULL DEFAULT 0,
  primary_result jsonb,
  outcome jsonb
);
CREATE INDEX followup_backup_by_book ON followup_backup_runs(novel_id,created_at DESC);
CREATE INDEX followup_backup_pending ON followup_backup_runs(lease_until,created_at) WHERE outcome IS NULL;

ALTER TABLE book_import_runs ADD COLUMN supplementary_backup_job_id text NOT NULL DEFAULT '';
ALTER TABLE chapters ADD COLUMN followup_backup_number bigint;
CREATE INDEX chapters_followup_backup ON chapters(novel_id,followup_backup_number) WHERE followup_backup_number IS NOT NULL;
