-- Current body attribution is independent of the mutable chapter link.
-- Incoming origin is consumed on the same statement. An older writer that
-- replaces content without providing one must not inherit the preceding writer.
ALTER TABLE chapters ADD COLUMN body_origin text,
  ADD COLUMN incoming_body_origin text CHECK (incoming_body_origin IS NULL);

CREATE FUNCTION set_chapter_body_origin() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.body_origin IS NULL THEN
      NEW.body_origin := CASE NEW.source_type
        WHEN 'ai' THEN 'AI 发布'
        WHEN 'editor' THEN '手动新增'
        WHEN 'import' THEN '章节导入'
      END;
    END IF;
  ELSIF NEW.content IS NOT DISTINCT FROM OLD.content THEN
    NEW.body_origin := OLD.body_origin;
  ELSE
    NEW.body_origin := NEW.incoming_body_origin;
  END IF;
  NEW.incoming_body_origin := NULL;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER set_chapter_body_origin BEFORE INSERT OR UPDATE OF content ON chapters
FOR EACH ROW EXECUTE FUNCTION set_chapter_body_origin();
