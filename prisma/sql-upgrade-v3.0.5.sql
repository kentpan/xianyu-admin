-- v3.0.5: 监控抓取与 AI 分析分离
-- 1) monitor_results 新增三列: page_no (搜索页码, 增量抓取依据) / review_status (人工标识:
--    '' 未处理 / 'rejected' 不推荐; 隐藏复用既有 status='hidden') / analysis_status (AI 分析队列状态:
--    'pending' 未分析 / 'analyzed' 已分析)。搜索命中商品直接入库, AI 只分析未分析且未标识的队列。
-- 2) 新增 AI 队列索引, 队列查询走 (task_id, analysis_status, id) 索引范围扫描, 不扫全表。
-- 幂等可重跑; SQLite 无 ADD COLUMN IF NOT EXISTS, 本地由 ensureAppSchema 列探测保证,
-- D1 侧由部署工作流 (scripts/d1-upgrade-filter.mjs) 剔除远端已存在的列后执行。
ALTER TABLE monitor_results ADD COLUMN page_no INTEGER DEFAULT 0;
ALTER TABLE monitor_results ADD COLUMN review_status VARCHAR(16) DEFAULT '';
ALTER TABLE monitor_results ADD COLUMN analysis_status VARCHAR(16) DEFAULT 'pending';
CREATE INDEX IF NOT EXISTS idx_monitor_results_queue ON monitor_results(task_id, analysis_status, id);
