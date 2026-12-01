CREATE TABLE media_blobs (
  sha256 text PRIMARY KEY CHECK (length(sha256)=64),
  data bytea NOT NULL CHECK (octet_length(data)>0),
  created_at bigint NOT NULL
);

ALTER TABLE ai_cover_candidates
  ALTER COLUMN data DROP NOT NULL,
  ADD COLUMN media_sha256 text REFERENCES media_blobs(sha256) ON DELETE RESTRICT,
  ADD CONSTRAINT ai_cover_candidate_one_original CHECK ((data IS NULL) <> (media_sha256 IS NULL));
CREATE INDEX ai_cover_candidate_media_ref ON ai_cover_candidates(media_sha256) WHERE media_sha256 IS NOT NULL;
CREATE INDEX media_blob_created ON media_blobs(created_at);
