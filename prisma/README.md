# SQLite / Cloudflare D1 数据库迁移规范

本项目使用 SQLite（Node/本地运行）与 Cloudflare D1（线上 Edge 运行）。两者共享
`prisma/schema.sql` 作为当前目标结构定义；`prisma/` 目录不代表项目使用 Prisma Client。

## 版本化迁移规则（强制）

1. **每次发版先比较 schema。** 对比上一发布版本与本次 `prisma/schema.sql`、实际 SQLite
   `sqlite_master` 和 D1 目标结构。只要表、列、索引、触发器或视图发生新增、修改、删除，
   必须创建 `prisma/sql-upgrade-v<版本号>.sql`，其中版本号必须与 `package.json` 完全一致。
2. **无结构变化不创建空文件。** 仅业务代码、配置 JSON 或查询逻辑变化，不属于 schema 迁移。
3. **迁移文件只写增量。** 不得用全量 dump 覆盖线上数据。新增对象优先使用
   `IF NOT EXISTS`；数据更新使用明确的 `WHERE` 条件；迁移可能重跑时必须幂等。
   注：SQLite 无 `ADD COLUMN IF NOT EXISTS`，裸 `ALTER TABLE ... ADD COLUMN` 无法在
   SQL 文件内自幂等 —— D1 侧的幂等由部署工作流保证（见规则 6），本地 SQLite 侧由
   应用层 `ensureAppSchema` 列探测保证，迁移文件本身照写裸 ALTER 即可。
4. **SQLite 与 D1 兼容。** 迁移 SQL 应使用两端共同支持的 SQLite SQL 子集。若某项操作两端
   不兼容，必须拆分并在工作流/本地迁移器中明确区分执行，不得静默跳过。
5. **破坏性变更先迁数据。** 删除/重命名列或表前，先新增目标结构、复制并校验数据、更新
   读写代码，确认回滚/备份策略后再清理旧结构。禁止直接删除仍有业务数据的字段。
6. **部署固定检测。** `.github/workflows/pages-deploy.yml` 根据 `package.json.version` 检测
   `prisma/sql-upgrade-v<版本号>.sql`：存在则先拉取线上 D1 `sqlite_master`，经
   `scripts/d1-upgrade-filter.mjs` 幂等过滤（CREATE 归一 `IF NOT EXISTS`、远端已存在的
   列剔除 `ADD COLUMN`、剥离 `PRAGMA`/事务包裹）后只执行真实增量；全部就位则零写入。
   不存在则跳过。迁移执行失败必须使部署失败，不得继续发布半迁移版本。重跑安全：
   线上列可能已被运行时 `ensureAppSchema` 或上次部署提前补齐，工作流不得假设
   "迁移只执行一次"。
7. **本地 SQLite 同步执行。** 发布/升级到 Node SQLite 实例时，必须在应用新代码前应用同一
   版本迁移脚本；不得只更新 D1 而遗漏本地 SQLite。执行后核对 `sqlite_master` 和关键数据行数。
8. **发版记录。** 每次 schema 变更在本文件追加版本、变更摘要、数据迁移说明和验证结果；
   无 schema 变更时记录“无 schema 变更”。
9. **测试要求。** 至少在旧版 SQLite 数据副本上测试迁移、重复执行测试（如声明幂等）、
   `PRAGMA integrity_check`、关键表行数/约束校验；D1 部署后检查结构与关键查询。
10. **敏感数据保护。** `sql-upgrade-v*.sql` 只能包含结构/必要的非敏感字典数据迁移，
    严禁写入 Token、密码、API Key、用户会话或真实用户个人数据。通用公开源码包不得携带
    生产 SQLite/全量 SQL dump；只有明确交付给数据所有者的私有升级包才可包含其数据库，
    且必须限制分发范围并提醒收件人按敏感备份保管。
11. **未发布的升级合并为单文件。** 生成 `sql-upgrade-v<版本号>.sql` 前先检测项目已提交版本：
    若已提交版本尚未包含上一次的升级 SQL（即上一次升级尚未发布），不得生成多个 upgrade
    文件，须把所有尚未发布的升级内容合并进同一个 `sql-upgrade-v<当前版本号>.sql`（并删除
    中间版本文件），版本号与 `package.json` 保持一致。合并动作本身无需再次升级版本号或
    另建 upgrade SQL；合并后的整文件仍须满足规则 3 的幂等要求。
12. **生成前检查未提交改动中的 upgrade SQL。** 生成 `sql-upgrade-v<版本号>.sql` 前必须先检查
    当前代码是否有未提交改动，并确认未提交改动中是否包含 `sql-upgrade-v*.sql`；若存在未提交的
    upgrade SQL，必须将其内容合并进最新版本号的新 upgrade SQL 中并删除旧的 upgrade SQL，
    不得让多个未提交/未发布的 upgrade 文件并存。规则 11 与规则 12 须一并执行；合并动作本身
    无需再次升级版本号或另建 upgrade SQL，合并后的整文件仍须满足规则 3 的幂等要求。

## 发版记录

- **v3.0.5**（监控抓取与 AI 分析分离）：
  - 变更摘要：`monitor_results` 新增列 `page_no INTEGER DEFAULT 0`（搜索页码, 增量抓取依据）、`review_status VARCHAR(16) DEFAULT ''`（人工标识: `''` 未处理 / `'rejected'` 不推荐; 隐藏复用既有 `status='hidden'`）、`analysis_status VARCHAR(16) DEFAULT 'pending'`（AI 队列状态: `'pending'`/`'analyzed'`）；新增索引 `idx_monitor_results_queue(task_id, analysis_status, id)`。
  - 流程变更：搜索命中商品直接入库（UNIQUE(task_id,item_id) 去重, 冲突仅刷新 last_seen_at/价格, 不覆盖人工标识与分析结果）；AI 分析改为从结果表队列逐件分析（未分析且未人工标识）；每次运行从库中已入库最大页 +1 增量抓取, `max_pages` 作为库中总页数上限；`monitor_run_items` 在监控链路中不再写入（表保留, 订单等其它功能未使用）; 运行 stats 新增 `total_results`（在库结果总数）。
  - 迁移文件：按规则 11/12 将 v3.0.4 内容（`idx_monitor_runs_status` 索引）合并进 `prisma/sql-upgrade-v3.0.5.sql`，`prisma/sql-upgrade-v3.0.4.sql` 已删除（D1 侧由部署工作流幂等过滤后执行，本地 SQLite 由 initSchema/ensureAppSchema 保证）。文件内语句顺序即执行顺序：先建 `idx_monitor_runs_status`（仅引用旧列），再 ADD 三列，最后建引用新列的 `idx_monitor_results_queue`。
  - 部署流程修复（本次报错根因）：`pages-deploy.yml` 中 `Apply versioned SQL upgrade` 原排在 `Apply D1 schema`（全量）之后 —— 全量步骤的 `CREATE TABLE IF NOT EXISTS` 对旧表跳过建表，但新索引引用本版本才新增的列，升级步骤还没跑到就先报 `no such column` 终止部署。已把版本化升级步骤移到全量 schema 之前；配套 `d1-upgrade-filter.mjs` 增强：目标表远端不存在时剔除 ALTER ADD COLUMN 与表级索引语句（表随后由全量 schema 按目标结构建齐），保证全新库首次部署同样安全。
  - 数据迁移说明：无删除/改写存量数据。
  - 验证结果：本地 SQLite 已应用（列探测 + 索引创建 + `PRAGMA integrity_check` ok）；队列查询 `EXPLAIN QUERY PLAN` 走 `idx_monitor_results_queue`；引擎重构后 `npm run build` 通过。

- **v3.0.4**（D1 读取行数优化）：
  - 变更摘要：`monitor_runs` 新增索引 `idx_monitor_runs_status(status, id)`。监控 tick 热路径（代理每 10~60s 触发的 `WHERE status='queued'/'running' ORDER BY id` 与 `expireStaleRuns` 的 `status='running'` 条件更新）此前因 status 无索引全表扫描，是当日 D1 读取行数的主要来源；加索引后走索引范围扫描。
  - 迁移文件：`prisma/sql-upgrade-v3.0.4.sql`（仅幂等 `CREATE INDEX IF NOT EXISTS`，无数据迁移；后按规则 11/12 合并进 v3.0.5，文件已删除）。
  - 数据迁移说明：无业务数据迁移。
  - 配套代码优化（无 schema 变更）：监控 tick 以 1/180 概率低频清理 7 天前完成运行的 `monitor_runs`/`monitor_run_items` 与 1 小时前终态 `engine_tasks`；`browserFetchTask` 等待轮询间隔 400ms→1s；`/api/engine/tasks` 领取端点移除每 3s 重复的过期扫描 UPDATE（领取查询已带时间过滤，过期标记由后台任务分发入口的 `sweepStaleTasks` 统一完成）。
  - 验证结果：本地 SQLite 应用迁移后 `EXPLAIN QUERY PLAN` 确认 tick 各 status 查询走 `idx_monitor_runs_status`；`PRAGMA integrity_check` ok；清理函数在内存库验证仅删除 7 天前终态运行/明细与 1 小时前终态任务行。

- **v3.0.3**（AI 配置流式响应默认开启）：
  - 变更摘要：经确认 Cloudflare Pages（workerd）支持标准 Web ReadableStream / SSE 出站读取，且网络等待不计入免费套餐 10ms CPU 限额，`ai_configs.stream` 默认值改为 `1`（默认开启流式，用于市场监控「AI 生成分析标准」避免慢速推理模型触发网关 520）；用户仍可在 AI 配置弹窗手动关闭。自动回复链路不受影响。
  - 迁移文件：`prisma/sql-upgrade-v3.0.3.sql`（含合并自 v3.0.2 的 `ALTER TABLE ai_configs ADD COLUMN stream INTEGER DEFAULT 0;`，以及幂等 `UPDATE ai_configs SET stream = 1 WHERE stream = 0;`）；`d1-schema.sql` / `schema.ts` 默认值为 1。
  - 数据迁移说明：仅将存量配置默认切为流式，不触碰密钥/账号数据。
  - 验证结果：本地 SQLite 已应用，`PRAGMA integrity_check` 为 ok；SSE 桩服务实测流式累加正文正常。

- **v3.0.2**（AI 配置流式响应开关）：
  - 变更摘要：`ai_configs` 新增列 `stream INTEGER DEFAULT 0`（默认关闭，非流式响应），供市场监控 AI 生成分析标准按需启用流式输出；自动回复链路不受影响。
  - 迁移文件：已按规则 11/12 合并至 `prisma/sql-upgrade-v3.0.3.sql`，`prisma/sql-upgrade-v3.0.2.sql` 已删除（D1 侧由部署工作流幂等过滤后执行，本地 SQLite 由 `initSchema` 列探测保证）。
  - 数据迁移说明：无业务数据迁移；存量配置 `stream` 默认为 0（非流式）。
  - 验证结果：本地 SQLite `ai_configs` 已含 `stream` 列（默认 0），`PRAGMA integrity_check` 为 ok；`nuxt build` 客户端/服务端编译通过；以本地 SSE 桩服务实测 `generateCriteria` 的 `stream=false`（非流式）与 `stream=true`（SSE 累加正文、忽略 reasoning_content）两条路径均正常返回；上游真实接口当前处于频道限流（429），流式模式对真实上游的端到端生成尚待限流恢复后验证。

- **v3.0.1**（市场监控，移植 ai-goofish-monitor）：
  - 变更摘要：
    - 新增表 `monitor_tasks` / `monitor_runs` / `monitor_run_items` / `monitor_results` / `monitor_price_snapshots`。
    - 新增索引 `idx_monitor_runs_task` / `idx_monitor_run_items_run` / `idx_monitor_results_task` / `idx_monitor_snap_task_day`。
    - 删除触发器 `trg_engine_tasks_expire`：其过期条件使用 `localtime`，在非 UTC 时区的 SQLite 环境会把刚领取的引擎任务立即判为过期；运行库的过期判定由查询侧守护，不依赖该触发器。
    - 新增系统设置缺省行（非敏感字典数据）：`monitor_base_prompt` / `monitor_failure_threshold` / `monitor_failure_pause_seconds` / `monitor_max_images`。
  - 迁移文件：`prisma/sql-upgrade-v3.0.1.sql`（版本号与 `package.json` 一致；仅增量；全部语句可重复执行；只使用 SQLite 与 D1 共同支持的 SQL，不含 `PRAGMA` / 事务包裹 / 裸 `ALTER TABLE`）。项目内此前没有任何 `sql-upgrade-v*.sql`，无需合并未发布的升级（规则 11）。
  - 数据迁移说明：无业务数据迁移；仅按主键补插 4 条缺省设置，已存在的键不覆盖。
  - 验证结果（本地 SQLite；取 v3.0.0 结构的数据副本 3 份：v3.0.0 包内数据库、部署首次启动前与启动后的快照）：
    - 首次执行后 5 张表 + 4 个索引全部就位，建表文本与 `prisma/d1-schema.sql`、`server/utils/schema.ts` 逐条一致；旧触发器已移除。
    - `system_settings` 由 61 行增至 65 行，其余 63 张表行数不变。
    - 重复执行无报错，结构与行数不变。
    - `PRAGMA integrity_check` 为 ok，`PRAGMA foreign_key_check` 无违规。
    - 迁移后执行新版应用启动期的建表与列迁移语句（`initSchema`）：不再新增任何结构对象；`engines.last_poll_host` 这一早于本版本的既有列迁移，在已迁移库与未升级库上的表现一致。
  - 未验证：Cloudflare D1 侧的实际执行（沙盒内没有 D1；`scripts/d1-upgrade-filter.mjs` 已用真实 v3.0.0 / v3.0.1 库构造的远端清单在本地全量测试，含三种 JSON 形态与端到端执行比对，见脚本头注释的过滤规则）。
  - 工作流接入：`.github/workflows/pages-deploy.yml` 已含「Apply versioned SQL upgrade」步骤（取自上传的 pages-deploy.yml）：按 `package.json.version` 检测 `prisma/sql-upgrade-v<版本号>.sql`，存在则拉取线上 `sqlite_master` 经 `scripts/d1-upgrade-filter.mjs` 幂等过滤后只执行真实增量，全部就位则零写入；不存在则跳过。上传文件中的另外两处新增（`npm run prebuild`、oxc-parser 护栏）未采纳：本项目 `package.json` 没有 `prebuild` 脚本，整文件覆盖会导致构建步骤直接失败。
