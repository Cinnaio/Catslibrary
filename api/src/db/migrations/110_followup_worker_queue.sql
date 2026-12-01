ALTER TABLE scrape_jobs ADD COLUMN followup_worker boolean NOT NULL DEFAULT false;

-- Old processes may still be running an unmarked job across an upgrade.
CREATE INDEX scrape_followup_worker_queue ON scrape_jobs(started_at,id)
WHERE followup_worker AND status NOT IN ('completed','partial','failed','cancelled');
