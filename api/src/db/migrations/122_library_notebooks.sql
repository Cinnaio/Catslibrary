-- The workspace survives deletion of every conversation. Existing book drafts stay untouched.
CREATE TABLE ai_library_workspaces (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  updated_at BIGINT NOT NULL,
  UNIQUE (user_id,id)
);
ALTER TABLE ai_library_sessions ADD COLUMN workspace_id TEXT;
ALTER TABLE ai_library_sessions ADD FOREIGN KEY (user_id,workspace_id) REFERENCES ai_library_workspaces(user_id,id);

-- NULL workspace denotes the author's personal reference shelf.
CREATE TABLE ai_library_notes (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  workspace_id TEXT,
  revision INTEGER NOT NULL,
  data JSONB NOT NULL,
  updated_at BIGINT NOT NULL,
  FOREIGN KEY (user_id,workspace_id) REFERENCES ai_library_workspaces(user_id,id)
);
CREATE INDEX library_notes_owner ON ai_library_notes(user_id,workspace_id,updated_at DESC);
CREATE TABLE ai_library_versions (
  note_id TEXT NOT NULL REFERENCES ai_library_notes(id) ON DELETE CASCADE,
  revision INTEGER NOT NULL,
  data JSONB NOT NULL,
  saved_at BIGINT NOT NULL,
  PRIMARY KEY(note_id,revision)
);
CREATE TABLE ai_library_uses (
  note_id TEXT NOT NULL REFERENCES ai_library_notes(id) ON DELETE CASCADE,
  session_id TEXT REFERENCES ai_library_sessions(id) ON DELETE CASCADE,
  workspace_id TEXT REFERENCES ai_library_workspaces(id) ON DELETE CASCADE,
  CHECK ((session_id IS NULL) <> (workspace_id IS NULL)),
  UNIQUE(note_id,session_id),
  UNIQUE(note_id,workspace_id)
);
CREATE INDEX library_uses_session ON ai_library_uses(session_id);
CREATE INDEX library_uses_project ON ai_library_uses(workspace_id);
ALTER TABLE ai_library_turns ADD COLUMN reference_versions JSONB NOT NULL DEFAULT '{}';
