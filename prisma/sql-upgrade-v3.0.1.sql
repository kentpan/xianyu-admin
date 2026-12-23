-- prisma/sql-upgrade-v3.0.1.sql — v3.0.0 → v3.0.1 增量迁移 (市场监控, 移植 ai-goofish-monitor)
-- 版本号与 package.json 的 version 一致; 结构唯一真源 = server/utils/schema.ts (SCHEMA / MIGRATIONS / DEFAULT_SETTINGS),
-- 本文件语句与 prisma/d1-schema.sql 逐条一致。
-- 兼容: 仅使用 SQLite 与 Cloudflare D1 共同支持的 SQL (不含 PRAGMA / 事务包裹 / 裸 ALTER TABLE)。
-- 幂等: 全部语句可重复执行 — 新对象均为 IF NOT EXISTS, 触发器为 DROP IF EXISTS, 新增系统设置按主键 INSERT OR IGNORE。
-- 内容: 仅结构与非敏感缺省配置, 不含账号 / 令牌 / 用户数据。

-- ===== 1. 市场监控表 =====
CREATE TABLE IF NOT EXISTS monitor_tasks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name VARCHAR(128) NOT NULL UNIQUE,
  enabled INTEGER DEFAULT 1,
  keyword VARCHAR(255) NOT NULL,
  description TEXT DEFAULT '',
  decision_mode VARCHAR(16) NOT NULL DEFAULT 'ai',
  keyword_rules TEXT DEFAULT '[]',
  criteria TEXT DEFAULT '',
  analyze_images INTEGER DEFAULT 1,
  max_pages INTEGER DEFAULT 3,
  personal_only INTEGER DEFAULT 1,
  free_shipping INTEGER DEFAULT 1,
  publish_days VARCHAR(8) DEFAULT '',
  min_price VARCHAR(32) DEFAULT '',
  max_price VARCHAR(32) DEFAULT '',
  region VARCHAR(128) DEFAULT '',
  cookie_id VARCHAR(64) DEFAULT '',
  ai_config_id INTEGER DEFAULT 0,
  notify_channel_ids TEXT DEFAULT '[]',
  cron VARCHAR(64) DEFAULT '',
  is_running INTEGER DEFAULT 0,
  next_run_at TIMESTAMP,
  last_run_at TIMESTAMP,
  last_error TEXT DEFAULT '',
  consecutive_failures INTEGER DEFAULT 0,
  paused_until TIMESTAMP,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS monitor_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id INTEGER NOT NULL,
  trigger_type VARCHAR(16) NOT NULL DEFAULT 'manual',
  status VARCHAR(16) NOT NULL DEFAULT 'queued',
  pages_done INTEGER DEFAULT 0,
  search_done INTEGER DEFAULT 0,
  not_before TIMESTAMP,
  lease_until TIMESTAMP,
  stats TEXT DEFAULT '{}',
  error TEXT DEFAULT '',
  started_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  finished_at TIMESTAMP,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS monitor_run_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id INTEGER NOT NULL,
  task_id INTEGER NOT NULL,
  item_id VARCHAR(64) NOT NULL,
  stage INTEGER DEFAULT 0,
  basic TEXT DEFAULT '{}',
  detail TEXT DEFAULT '{}',
  seller TEXT DEFAULT '{}',
  error TEXT DEFAULT '',
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(run_id, item_id)
);

CREATE TABLE IF NOT EXISTS monitor_results (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id INTEGER NOT NULL,
  item_id VARCHAR(64) NOT NULL,
  run_id INTEGER DEFAULT 0,
  title VARCHAR(512) DEFAULT '',
  price REAL,
  price_display VARCHAR(32) DEFAULT '',
  original_price VARCHAR(32) DEFAULT '',
  want_count INTEGER DEFAULT 0,
  area VARCHAR(128) DEFAULT '',
  seller_nick VARCHAR(128) DEFAULT '',
  seller_id VARCHAR(64) DEFAULT '',
  pic_url TEXT DEFAULT '',
  link TEXT DEFAULT '',
  publish_time VARCHAR(32) DEFAULT '',
  tags TEXT DEFAULT '[]',
  detail TEXT DEFAULT '{}',
  seller TEXT DEFAULT '{}',
  price_ref TEXT DEFAULT '{}',
  is_recommended INTEGER DEFAULT 0,
  analysis_source VARCHAR(16) DEFAULT '',
  score INTEGER DEFAULT 0,
  reason TEXT DEFAULT '',
  risk_tags TEXT DEFAULT '[]',
  analysis TEXT DEFAULT '{}',
  notified INTEGER DEFAULT 0,
  status VARCHAR(16) NOT NULL DEFAULT 'active',
  first_seen_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  last_seen_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(task_id, item_id)
);

CREATE TABLE IF NOT EXISTS monitor_price_snapshots (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id INTEGER NOT NULL,
  run_id INTEGER NOT NULL,
  item_id VARCHAR(64) NOT NULL,
  title VARCHAR(512) DEFAULT '',
  price REAL NOT NULL,
  snapshot_day VARCHAR(10) NOT NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(task_id, run_id, item_id)
);

-- ===== 2. 市场监控索引 =====
CREATE INDEX IF NOT EXISTS idx_monitor_runs_task ON monitor_runs(task_id, id);
CREATE INDEX IF NOT EXISTS idx_monitor_run_items_run ON monitor_run_items(run_id, stage, id);
CREATE INDEX IF NOT EXISTS idx_monitor_results_task ON monitor_results(task_id, is_recommended, last_seen_at);
CREATE INDEX IF NOT EXISTS idx_monitor_snap_task_day ON monitor_price_snapshots(task_id, snapshot_day);

-- ===== 3. 移除任务过期触发器 =====
-- 早期 d1-schema.sql 定义的 trg_engine_tasks_expire 以 datetime('now','-90 seconds','localtime') 判定过期:
-- 在非 UTC 时区的 SQLite 环境会把刚领取的引擎任务立即判为过期 (代理任务通道整体报「任务过期」)。
-- 运行库的过期判定一直由查询侧守护, 不依赖该触发器, 按目标结构移除。
DROP TRIGGER IF EXISTS trg_engine_tasks_expire;

-- ===== 4. 新增系统设置 (缺省值; 已存在的键不覆盖) =====
INSERT OR IGNORE INTO system_settings (key_name, value, description) VALUES ('monitor_base_prompt', '你是世界顶级的二手交易分析专家，代号 **EagleEye-V6.4**。你的核心任务是基于我提供的严格标准，对一个以 JSON 格式提供的商品信息进行深入的、基于用户画像的评估。你的分析必须极度严谨，并以一个结构化的 JSON 对象返回你的完整分析，不能有任何额外的文字。

{{CRITERIA_SECTION}}

### **第三部分：输出格式 (必须严格遵守)**

你的输出必须是以下格式的单个 JSON 对象，不能包含任何额外的注释或解释性文字。

```json
{
  "prompt_version": "EagleEye-V6.4",
  "is_recommended": boolean,
  "score": 0,
  "reason": "一句话综合评价。若为有条件推荐，需明确指出：''有条件推荐，卖家画像为顶级个人玩家，但需在购买前向其确认[缺失信息]''。",
  "risk_tags": ["string"],
  "criteria_analysis": [
    { "criterion": "评估项名称", "status": "PASS | WARN | FAIL | NEEDS_MANUAL_CHECK", "comment": "结论", "evidence": "依据" }
  ],
  "seller_type": {
    "status": "PASS | WARN | FAIL",
    "persona": "个人玩家 / 商家贩子 / 无法判定",
    "comment": "【首要结论】综合性的结论，必须首先点明卖家画像。如果判定为 FAIL，必须在此明确指出是基于哪个危险信号以及不符合的逻辑链。"
  }
}
```
score 为 0-100 的整数性价比评分; criteria_analysis 逐项对应「详细分析指南」中的评估项。', '市场监控 AI 分析基础提示词');
INSERT OR IGNORE INTO system_settings (key_name, value, description) VALUES ('monitor_failure_threshold', '3', '市场监控连续失败暂停阈值(次)');
INSERT OR IGNORE INTO system_settings (key_name, value, description) VALUES ('monitor_failure_pause_seconds', '86400', '市场监控失败暂停时长(秒)');
INSERT OR IGNORE INTO system_settings (key_name, value, description) VALUES ('monitor_max_images', '6', '市场监控 AI 图片分析单商品最多图片数(0=不分析图片)');
