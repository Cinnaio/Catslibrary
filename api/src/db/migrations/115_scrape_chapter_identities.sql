CREATE TABLE scrape_chapter_identities (
  novel_id text NOT NULL REFERENCES novels(id) ON DELETE CASCADE,
  source_scope text NOT NULL,
  source_key text NOT NULL,
  chapter_id text NOT NULL REFERENCES chapters(id) ON DELETE CASCADE,
  last_url text NOT NULL,
  PRIMARY KEY (novel_id,source_scope,source_key)
);
CREATE INDEX scrape_chapter_identities_by_chapter ON scrape_chapter_identities(chapter_id);
CREATE INDEX scrape_chapter_identities_by_url ON scrape_chapter_identities(novel_id,last_url);
