CREATE TABLE ai_provider_calls (
  id text PRIMARY KEY,
  user_id text NOT NULL,
  novel_id text NOT NULL REFERENCES novels(id) ON DELETE CASCADE,
  operation text NOT NULL CHECK (operation IN ('cover_inspect','cover_edit')),
  operation_key text NOT NULL,
  request_hash text NOT NULL,
  provider text NOT NULL,
  model text NOT NULL,
  status text NOT NULL CHECK (status IN ('dispatching','received','completed','not_sent','failed','uncertain')),
  response jsonb,
  response_bytes bytea,
  receipt jsonb,
  created_at bigint NOT NULL,
  updated_at bigint NOT NULL,
  UNIQUE (user_id,operation,operation_key)
);
CREATE INDEX ai_provider_calls_owner_book ON ai_provider_calls(user_id,novel_id,created_at DESC,id DESC);
CREATE INDEX ai_provider_calls_pending_save ON ai_provider_calls(updated_at) WHERE status='received';
