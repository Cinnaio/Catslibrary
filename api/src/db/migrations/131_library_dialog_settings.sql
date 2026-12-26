ALTER TABLE ai_library_sessions
  ADD COLUMN dialog_settings JSONB,
  ADD COLUMN settings_revision INTEGER NOT NULL DEFAULT 0;
