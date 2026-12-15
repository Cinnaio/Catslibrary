-- Derived data only. Opt in before backfilling or queuing chapter changes.
CREATE TABLE library_search_control (
  singleton boolean PRIMARY KEY DEFAULT true CHECK(singleton),
  enabled boolean NOT NULL DEFAULT false,
  paused boolean NOT NULL DEFAULT false,
  scanning boolean NOT NULL DEFAULT false,
  cursor_id text,
  version integer NOT NULL DEFAULT 1,
  prefer_queue boolean NOT NULL DEFAULT true,
  budget_mib integer NOT NULL DEFAULT 1024 CHECK(budget_mib IN (256,1024,4096,16384,65536)),
  batch_size integer NOT NULL DEFAULT 4 CHECK(batch_size BETWEEN 1 AND 12),
  failure text NOT NULL DEFAULT '',
  last_tick bigint NOT NULL DEFAULT 0
);
INSERT INTO library_search_control DEFAULT VALUES;
CREATE TABLE library_search_queue (
  chapter_id text PRIMARY KEY REFERENCES chapters(id) ON DELETE CASCADE,
  queued_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX library_search_queue_order ON library_search_queue(queued_at,chapter_id);
CREATE TABLE library_search_chapters (
  chapter_id text PRIMARY KEY REFERENCES chapters(id) ON DELETE CASCADE,
  novel_id text NOT NULL REFERENCES novels(id) ON DELETE CASCADE,
  revision bigint NOT NULL,
  version integer NOT NULL,
  skipped boolean NOT NULL,
  indexed_at bigint NOT NULL
);
CREATE INDEX library_search_skipped ON library_search_chapters(chapter_id) WHERE skipped;
CREATE INDEX library_search_scope ON library_search_chapters(novel_id);
CREATE TABLE library_search_passages (
  chapter_id text NOT NULL REFERENCES library_search_chapters(chapter_id) ON DELETE CASCADE,
  start_pos integer NOT NULL,
  terms integer[] NOT NULL,
  features text[] NOT NULL,
  names text[] NOT NULL,
  PRIMARY KEY(chapter_id,start_pos)
);
CREATE INDEX library_search_terms ON library_search_passages USING gin(terms);
CREATE INDEX library_search_features ON library_search_passages USING gin(features);
CREATE INDEX library_search_names ON library_search_passages USING gin(names);

CREATE FUNCTION notify_library_search() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (SELECT FROM library_search_control WHERE enabled) THEN
    IF TG_TABLE_NAME='chapters' THEN
      IF TG_OP='UPDATE' AND OLD.write_revision=NEW.write_revision THEN RETURN NULL; END IF;
      INSERT INTO library_search_queue(chapter_id) VALUES(NEW.id) ON CONFLICT DO NOTHING;
    ELSE
      INSERT INTO library_search_queue(chapter_id)
        SELECT id FROM chapters WHERE id=CASE WHEN TG_OP='DELETE' THEN OLD.chapter_id ELSE NEW.chapter_id END
        ON CONFLICT DO NOTHING;
    END IF;
  END IF;
  RETURN NULL;
END;
$$;
CREATE TRIGGER library_search_revision AFTER INSERT OR UPDATE ON chapters
  FOR EACH ROW EXECUTE FUNCTION notify_library_search();
CREATE TRIGGER library_search_memory AFTER INSERT OR UPDATE OR DELETE ON novel_story_memory_chapters
  FOR EACH ROW EXECUTE FUNCTION notify_library_search();
