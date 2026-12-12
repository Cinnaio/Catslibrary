-- 老版本允许非 JSON 参数。只派生查询字段，原始参数、草稿和回执保持原样。
-- 一个任务可生成多章，且任务清理后草稿仍然有效，因此不设唯一约束或任务外键。
ALTER TABLE ai_generations
  ADD COLUMN generation_task_id text,
  ADD COLUMN has_writing_receipt boolean NOT NULL DEFAULT false;

CREATE FUNCTION derive_generation_task_lookup() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  params json;
  receipt_version json;
BEGIN
  NEW.generation_task_id := NULL;
  NEW.has_writing_receipt := false;
  BEGIN
    params := NEW.params_json::json;
    IF json_typeof(params->'taskId') = 'string' THEN
      NEW.generation_task_id := NULLIF(params->>'taskId', '');
      receipt_version := params->'writingInputReceipt'->'version';
      IF json_typeof(receipt_version) = 'number' THEN
        NEW.has_writing_receipt := receipt_version::text::numeric = 1;
      END IF;
    END IF;
  EXCEPTION WHEN data_exception OR program_limit_exceeded THEN
    -- 无法解析的历史参数不参加关联，不能中止整批迁移。
    NEW.has_writing_receipt := false;
  END;
  RETURN NEW;
END;
$$;

CREATE TRIGGER ai_generations_task_lookup
BEFORE INSERT OR UPDATE OF params_json, generation_task_id, has_writing_receipt ON ai_generations
FOR EACH ROW EXECUTE FUNCTION derive_generation_task_lookup();

-- 普通摘要等无任务的历史记录不必重写。兼容键名使用 Unicode 转义的 JSON。
UPDATE ai_generations SET generation_task_id = NULL
WHERE strpos(params_json, 'taskId') > 0 OR strpos(params_json, E'\\u') > 0;

CREATE INDEX idx_ai_generations_task_lookup ON ai_generations USING hash (generation_task_id)
  WHERE deleted_at = 0 AND generation_task_id IS NOT NULL;
CREATE INDEX idx_ai_generations_latest_receipt
  ON ai_generations (novel_id, created_by, created_at DESC, id DESC)
  WHERE deleted_at = 0 AND has_writing_receipt AND kind IN ('continue','write_chapter');
