ALTER TABLE source_thought_lists
  ADD COLUMN retry_at BIGINT NOT NULL DEFAULT 0,
  ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0;

CREATE INDEX source_thought_lists_retry_idx
  ON source_thought_lists(chapter_id, retry_at) WHERE NOT complete;
