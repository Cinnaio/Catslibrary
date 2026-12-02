CREATE TABLE creative_project_imports (
  user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  operation_id text NOT NULL,
  digest text NOT NULL,
  novel_id text REFERENCES novels(id) ON DELETE SET NULL,
  created_at bigint NOT NULL,
  PRIMARY KEY (user_id,operation_id)
);
