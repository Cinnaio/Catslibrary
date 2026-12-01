-- Legacy rows keep their existing opaque write token until their first change.
ALTER TABLE chapters ADD COLUMN write_revision bigint NOT NULL DEFAULT 0;

CREATE TABLE chapter_revisions (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  novel_id text NOT NULL,
  chapter_id text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('created','updated','deleted')),
  previous_revision bigint NOT NULL,
  content_changed boolean NOT NULL,
  title_changed boolean NOT NULL,
  order_changed boolean NOT NULL,
  source_changed boolean NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX chapter_revisions_history ON chapter_revisions (novel_id,chapter_id,id DESC);

CREATE FUNCTION record_chapter_revision() RETURNS trigger AS $$
DECLARE
  body_changed boolean;
  name_changed boolean;
  position_changed boolean;
  origin_changed boolean;
BEGIN
  IF TG_OP = 'DELETE' THEN
    INSERT INTO chapter_revisions(novel_id,chapter_id,kind,previous_revision,content_changed,title_changed,order_changed,source_changed)
    VALUES (OLD.novel_id,OLD.id,'deleted',OLD.write_revision,true,true,true,true);
    RETURN OLD;
  END IF;
  IF TG_OP = 'INSERT' THEN
    INSERT INTO chapter_revisions(novel_id,chapter_id,kind,previous_revision,content_changed,title_changed,order_changed,source_changed)
    VALUES (NEW.novel_id,NEW.id,'created',0,true,true,true,true)
    RETURNING id INTO NEW.write_revision;
    RETURN NEW;
  END IF;
  body_changed := OLD.content IS DISTINCT FROM NEW.content;
  name_changed := OLD.title IS DISTINCT FROM NEW.title;
  position_changed := OLD.sort_order IS DISTINCT FROM NEW.sort_order;
  origin_changed := OLD.source_url IS DISTINCT FROM NEW.source_url OR OLD.novel_id IS DISTINCT FROM NEW.novel_id;
  NEW.write_revision := OLD.write_revision;
  IF body_changed OR name_changed OR position_changed OR origin_changed THEN
    INSERT INTO chapter_revisions(novel_id,chapter_id,kind,previous_revision,content_changed,title_changed,order_changed,source_changed)
    VALUES (NEW.novel_id,NEW.id,'updated',OLD.write_revision,body_changed,name_changed,position_changed,origin_changed)
    RETURNING id INTO NEW.write_revision;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

-- Covers every writer, including older binaries, batch imports and adapter writes.
CREATE TRIGGER record_chapter_revision
BEFORE INSERT OR UPDATE OR DELETE ON chapters
FOR EACH ROW EXECUTE FUNCTION record_chapter_revision();
