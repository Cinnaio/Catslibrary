CREATE TABLE followup_trace_events (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  job_id text NOT NULL REFERENCES scrape_jobs(id) ON DELETE CASCADE,
  phase text NOT NULL CHECK (phase IN ('queued','claimed','directory','finished')),
  detail jsonb NOT NULL DEFAULT '{}',
  created_at bigint NOT NULL
);
CREATE INDEX followup_trace_by_job ON followup_trace_events(job_id,id DESC);
