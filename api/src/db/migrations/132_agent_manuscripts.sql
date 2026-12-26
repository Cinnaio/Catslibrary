-- Keep incomplete manuscripts separate from publishable generations and assistant history.
CREATE TABLE ai_agent_manuscripts (
  task_id TEXT PRIMARY KEY REFERENCES ai_tasks(id) ON DELETE CASCADE,
  session_id TEXT NOT NULL REFERENCES ai_agent_sessions(id) ON DELETE CASCADE,
  content TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1,
  next_task_id TEXT,
  updated_at BIGINT NOT NULL
);
CREATE INDEX agent_manuscript_session ON ai_agent_manuscripts(session_id, updated_at DESC);
