-- Personal excerpts are never eligible for notebook or prompt queries.
CREATE TABLE ai_library_inspirations (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  title TEXT NOT NULL,
  category TEXT NOT NULL,
  content TEXT NOT NULL,
  origin TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1,
  updated_at BIGINT NOT NULL,
  PRIMARY KEY (user_id,id)
);
