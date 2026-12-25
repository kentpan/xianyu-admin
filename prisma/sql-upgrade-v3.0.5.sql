-- v3.0.5: 监控抓取与 AI 分析分离 (按 prisma/README.md 规则 11/12 合并了尚未发布的
-- v3.0.4 内容, v3.0.4 文件已删除, 本文件为当前版本唯一升级入口, 幂等可重跑)
-- 1) idx_monitor_runs_status: D1 读取行数优化, 监控 tick 热路径
--    (WHERE status='queued'/'running' ORDER BY id) 从全表扫描变索引范围扫描。
CREATE INDEX IF NOT EXISTS idx_monitor_runs_status ON monitor_runs(status, id);
-- 2) monitor_results 新增三列: page_no (搜索页码, 增量抓取依据) / review_status (人工标识:
--    '' 未处理 / 'rejected' 不推荐 / 'recommended' 推荐; 隐藏复用既有 status='hidden') /
--    analysis_status (AI 分析队列状态: 'pending' 未分析 / 'analyzed' 已分析)。
--    搜索命中商品直接入库, AI 只分析未分析且未标识的队列。
--    SQLite 无 ADD COLUMN IF NOT EXISTS, 裸 ALTER 的幂等由部署工作流的
--    d1-upgrade-filter.mjs (剔除远端已存在的列) 保证。
ALTER TABLE monitor_results ADD COLUMN page_no INTEGER DEFAULT 0;
ALTER TABLE monitor_results ADD COLUMN review_status VARCHAR(16) DEFAULT '';
ALTER TABLE monitor_results ADD COLUMN analysis_status VARCHAR(16) DEFAULT 'pending';
-- 3) AI 队列索引: 队列查询走 (task_id, analysis_status, id) 索引范围扫描, 不扫全表。
--    注意: 该索引引用本版本新增列, 仅在上述 ALTER 之后执行 (文件内语句顺序即执行顺序)。
CREATE INDEX IF NOT EXISTS idx_monitor_results_queue ON monitor_results(task_id, analysis_status, id);
