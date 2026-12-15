CREATE TABLE ai_library_sessions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title TEXT NOT NULL DEFAULT '',
  updated_at BIGINT NOT NULL
);
CREATE INDEX library_session_owner ON ai_library_sessions(user_id,updated_at DESC,id);

-- References live in the turn, never own the conversation.
CREATE TABLE ai_library_turns (
  id BIGSERIAL PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES ai_library_sessions(id) ON DELETE CASCADE,
  request_id TEXT NOT NULL,
  task_id TEXT UNIQUE NOT NULL,
  question TEXT NOT NULL,
  selection JSONB NOT NULL,
  answer TEXT,
  restricted BOOLEAN NOT NULL DEFAULT FALSE,
  dependencies TEXT[] NOT NULL DEFAULT '{}',
  sources JSONB NOT NULL DEFAULT '[]',
  UNIQUE(session_id,request_id)
);
CREATE INDEX library_turn_history ON ai_library_turns(session_id,id DESC);
