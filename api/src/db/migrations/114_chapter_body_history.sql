ALTER TABLE chapters ADD COLUMN content_saved_at timestamptz;
ALTER TABLE chapters ALTER COLUMN content_saved_at SET DEFAULT clock_timestamp();
ALTER TABLE chapters ADD COLUMN body_was_restricted boolean NOT NULL DEFAULT false;

CREATE TABLE chapter_body_versions (
  chapter_id text NOT NULL REFERENCES chapters(id) ON DELETE CASCADE,
  novel_id text NOT NULL REFERENCES novels(id) ON DELETE CASCADE,
  content_revision bigint NOT NULL,
  title text NOT NULL,
  content text NOT NULL,
  content_rating text NOT NULL,
  saved_at timestamptz,
  replaced_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (chapter_id,content_revision)
);

CREATE FUNCTION archive_chapter_body() RETURNS trigger AS $$
BEGIN
  INSERT INTO chapter_body_versions(chapter_id,novel_id,content_revision,title,content,content_rating,saved_at)
    SELECT OLD.id,OLD.novel_id,OLD.search_revision,OLD.title,OLD.content,
      CASE WHEN OLD.body_was_restricted THEN 'restricted' ELSE n.content_rating END,OLD.content_saved_at
    FROM novels n WHERE n.id=OLD.novel_id;
  NEW.content_saved_at := clock_timestamp();
  NEW.body_was_restricted := false;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER archive_chapter_body BEFORE UPDATE OF content ON chapters
FOR EACH ROW WHEN (OLD.content IS DISTINCT FROM NEW.content)
EXECUTE FUNCTION archive_chapter_body();

CREATE FUNCTION mark_restricted_chapter_bodies() RETURNS trigger AS $$
BEGIN
  UPDATE chapters SET body_was_restricted=true WHERE novel_id=OLD.id AND NOT body_was_restricted;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER keep_restricted_chapter_history BEFORE UPDATE OF content_rating ON novels
FOR EACH ROW WHEN (OLD.content_rating='restricted' AND NEW.content_rating<>'restricted')
EXECUTE FUNCTION mark_restricted_chapter_bodies();
