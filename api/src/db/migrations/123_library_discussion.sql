ALTER TABLE ai_library_turns ADD COLUMN review_state TEXT NOT NULL DEFAULT ''
  CHECK (review_state IN ('', 'saved', 'ignored'));
ALTER TABLE ai_library_turns ADD COLUMN material_log JSONB NOT NULL DEFAULT '[]';
