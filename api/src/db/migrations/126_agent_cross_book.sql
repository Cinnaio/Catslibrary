-- Only authors create source links. Keep chapter identity on deletion so a missing source fails closed.
ALTER TABLE ai_agent_writing_references ADD COLUMN source JSONB;
CREATE TABLE ai_agent_reference_defaults (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  novel_id TEXT NOT NULL REFERENCES novels(id) ON DELETE CASCADE,
  ids JSONB NOT NULL,
  revision INT NOT NULL DEFAULT 1,
  PRIMARY KEY(user_id,novel_id)
);
