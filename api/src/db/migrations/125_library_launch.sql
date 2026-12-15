CREATE TABLE ai_library_launches (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES ai_library_workspaces(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  title_key TEXT NOT NULL,
  input JSONB NOT NULL,
  digest TEXT NOT NULL,
  created_at BIGINT NOT NULL,
  novel_id TEXT,
  session_id TEXT
);
CREATE UNIQUE INDEX library_launched_title ON ai_library_launches(workspace_id,title_key) WHERE novel_id IS NOT NULL;
CREATE INDEX library_launch_history ON ai_library_launches(workspace_id,created_at);

CREATE TABLE ai_library_book_references (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  novel_id TEXT NOT NULL REFERENCES novels(id) ON DELETE CASCADE,
  workspace_id TEXT NOT NULL REFERENCES ai_library_workspaces(id) ON DELETE CASCADE,
  note_id TEXT NOT NULL REFERENCES ai_library_notes(id) ON DELETE CASCADE,
  revision INT NOT NULL,
  position INT NOT NULL,
  UNIQUE(user_id,novel_id,note_id)
);
