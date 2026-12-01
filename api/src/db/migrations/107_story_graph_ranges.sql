-- Keep the legacy single-row cache readable until its exact source revision changes.
CREATE TABLE novel_story_graph_ranges (
  novel_id TEXT NOT NULL REFERENCES novels(id) ON DELETE CASCADE,
  anchor_chapter_id TEXT NOT NULL REFERENCES chapters(id) ON DELETE CASCADE,
  source_revision TEXT NOT NULL,
  graph_json TEXT NOT NULL,
  updated_at BIGINT NOT NULL,
  PRIMARY KEY (novel_id, anchor_chapter_id)
);
CREATE INDEX novel_story_graph_ranges_anchor_idx ON novel_story_graph_ranges(anchor_chapter_id);
