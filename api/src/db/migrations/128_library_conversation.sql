-- Keep the original discussion in its own access domain. No conversation text is copied.
ALTER TABLE ai_agent_sessions
  ADD COLUMN library_session_id TEXT UNIQUE REFERENCES ai_library_sessions(id) ON DELETE SET NULL,
  ADD COLUMN library_turn_ids BIGINT[] NOT NULL DEFAULT '{}';
