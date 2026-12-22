BEGIN;
-- 子任务级运行索引：加速按 release_id + run_contract->>'task' 与 scheduleId 筛选运行历史。
CREATE INDEX IF NOT EXISTS task_package_input_subtask_idx
  ON task_package_input (tenant_id, release_id, (run_contract->>'task'), created_at DESC);
CREATE INDEX IF NOT EXISTS task_package_input_schedule_idx
  ON task_package_input (tenant_id, (run_contract->>'scheduleId'), created_at DESC)
  WHERE run_contract->>'scheduleId' IS NOT NULL;
COMMIT;
