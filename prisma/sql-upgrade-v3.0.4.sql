-- v3.0.4: D1 读取行数优化
-- monitor_runs 的 status 无索引导致监控 tick 热路径 (每 10~60s 一次的
-- `WHERE status='queued'/'running' ORDER BY id`) 全表扫描, 是当日 D1 读取行数
-- 的主要来源; 补充 (status, id) 索引后走索引范围扫描。幂等可重跑。
CREATE INDEX IF NOT EXISTS idx_monitor_runs_status ON monitor_runs(status, id);
