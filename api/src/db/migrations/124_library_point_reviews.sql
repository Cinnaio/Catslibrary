-- Keep previous whole-turn decisions intact. New multi-point turns record each choice separately.
ALTER TABLE ai_library_turns ADD COLUMN point_reviews JSONB NOT NULL DEFAULT '{}'
  CHECK (jsonb_typeof(point_reviews) = 'object');
