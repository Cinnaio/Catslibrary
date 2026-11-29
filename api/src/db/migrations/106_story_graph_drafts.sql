-- Validated batches are restartable but never exposed as a completed story graph.
CREATE TABLE novel_story_graph_drafts (
  novel_id TEXT NOT NULL REFERENCES novels(id) ON DELETE CASCADE,
  source_revision TEXT NOT NULL,
  draft_json JSONB NOT NULL,
  updated_at BIGINT NOT NULL,
  PRIMARY KEY (novel_id, source_revision)
);
