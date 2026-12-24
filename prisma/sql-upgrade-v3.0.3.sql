-- prisma/sql-upgrade-v3.0.3.sql — v3.0.1 → v3.0.3 增量迁移 (合并 v3.0.2 的 AI 配置流式响应开关 + v3.0.3 的默认开启流式响应)
-- 版本号与 package.json 的 version 一致; 结构唯一真源 = server/utils/schema.ts (SCHEMA / MIGRATIONS / DEFAULT_SETTINGS),
-- 本文件语句与 prisma/d1-schema.sql 逐条一致。
-- 兼容: 仅使用 SQLite 与 Cloudflare D1 共同支持的 SQL (不含 PRAGMA / 事务包裹)。
-- 幂等: 本地 SQLite 由 initSchema 列探测保证; D1 侧由部署工作流 scripts/d1-upgrade-filter.mjs
--       对照远端 sqlite_master 剔除已存在的列后执行, UPDATE 仅将未开启流式的存量配置切换为默认开启, 重跑安全。
-- 内容: 仅结构变更与非敏感配置缺省值更新, 不含账号 / 令牌 / 用户数据。

ALTER TABLE ai_configs ADD COLUMN stream INTEGER DEFAULT 0;
UPDATE ai_configs SET stream = 1 WHERE stream = 0;
