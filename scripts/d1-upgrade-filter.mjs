#!/usr/bin/env node
/**
 * d1-upgrade-filter.mjs — 版本化升级 SQL 幂等过滤 (prisma/README.md 规则 6 的配套脚本,
 * 由 .github/workflows/pages-deploy.yml 的 "Apply versioned SQL upgrade" 步骤调用)。
 *
 * 输入:
 *   argv[2] 升级 SQL 文件 (prisma/sql-upgrade-v<package.json version>.sql, 只含增量)
 *   argv[3] 远端 D1 结构清单 JSON (wrangler d1 execute --remote --json --command
 *           "SELECT type, name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%'
 *            AND name NOT LIKE '_cf_%' AND name != '_sync_meta'" 的输出;
 *           兼容 wrangler 块数组 / sqlite3 -json 行数组 / {result:{results}} 三形态)
 *   argv[4] 输出 SQL 文件 (只含真实增量; 为空文件 = 远端已全部就位, 调用方零写入)
 *
 * 过滤规则 (与规则 6 契约一致):
 *   ① 剥离 PRAGMA / BEGIN-COMMIT 事务包裹;
 *   ② CREATE TABLE/INDEX/VIEW/TRIGGER 归一为 IF NOT EXISTS, 且远端已存在同名对象时剔除;
 *   ③ ALTER TABLE ... ADD COLUMN 远端已有该列时剔除 (SQLite 无 ADD COLUMN IF NOT EXISTS,
 *      裸 ALTER 的重跑幂等即由此过滤保证);
 *   ④ DROP <对象> [IF EXISTS] 远端已无该对象时剔除 (no-op), 存在则保留 (补 IF EXISTS);
 *   ⑤ INSERT / UPDATE / DELETE 等数据语句原样保留 (幂等写法是迁移文件作者的责任, 规则 3)。
 *
 * 退出码: 0 = 过滤完成 (输出可能为空); 1 = 用法/IO/解析错误 (部署须失败, 不得半迁移发布)。
 */
import { readFileSync, writeFileSync } from 'node:fs'

const [sqlPath, invPath, outPath] = process.argv.slice(2)
if (!sqlPath || !invPath || !outPath) {
  console.error('用法: node scripts/d1-upgrade-filter.mjs <sql-upgrade.sql> <remote-inventory.json> <out.sql>')
  process.exit(1)
}

/* ---- 远端清单加载 (三形态兼容, 与 pages-deploy.yml 内 d1-schema-diff.mjs 同语义) ---- */
function loadInventory(p) {
  const j = JSON.parse(readFileSync(p, 'utf8'))
  const blocks = Array.isArray(j) ? j : Array.isArray(j?.result) ? j.result : j?.result ? [j.result] : []
  const rows = blocks.flatMap((b) => {
    if (Array.isArray(b?.results)) return b.results
    return Array.isArray(b) ? b : [b]
  })
  return rows.filter((r) => r && r.name)
}

/* ---- 语句切分: 引号/方括号/反引号/注释感知, 顶层分号切句 ---- */
function splitStatements(sql) {
  const out = []
  let cur = ''
  let str = null
  for (let i = 0; i < sql.length; i++) {
    const c = sql[i]
    if (str) {
      cur += c
      if (c === str) {
        if (sql[i + 1] === str) cur += sql[++i]
        else str = null
      }
      continue
    }
    if (c === "'" || c === '"' || c === '`') { str = c; cur += c; continue }
    if (c === '[') { const j = sql.indexOf(']', i); cur += sql.slice(i, j === -1 ? sql.length : j + 1); if (j !== -1) i = j; continue }
    if (c === '-' && sql[i + 1] === '-') { const j = sql.indexOf('\n', i); i = j === -1 ? sql.length : j; continue }
    if (c === '/' && sql[i + 1] === '*') { const j = sql.indexOf('*/', i + 2); i = j === -1 ? sql.length : j + 1; continue }
    if (c === ';') { const t = cur.trim(); if (t) out.push(t); cur = ''; continue }
    cur += c
  }
  const tail = cur.trim()
  if (tail) out.push(tail)
  return out
}

/* ---- CREATE TABLE 括号体按顶层逗号切段 + 列名提取 (ALTER 已存在列判定用) ---- */
function topLevelParts(sql) {
  const parts = []
  let depth = 0
  let cur = ''
  let str = null
  for (let i = 0; i < sql.length; i++) {
    const c = sql[i]
    if (str) { cur += c; if (c === str) { if (sql[i + 1] === str) cur += sql[++i]; else str = null } continue }
    if (c === "'" || c === '"' || c === '`') { str = c; cur += c; continue }
    if (c === '[') { const j = sql.indexOf(']', i); cur += sql.slice(i, j === -1 ? sql.length : j + 1); if (j !== -1) i = j; continue }
    if (c === '(') { depth++; if (depth === 1) { cur = ''; continue } }
    if (c === ')') { depth--; if (depth === 0) { if (cur.trim()) parts.push(cur.trim()); return parts } }
    if (c === ',' && depth === 1) { if (cur.trim()) parts.push(cur.trim()); cur = ''; continue }
    if (depth >= 1) cur += c
  }
  if (cur.trim()) parts.push(cur.trim())
  return parts
}

const TABLE_CONSTRAINT = /^(PRIMARY\s+KEY|UNIQUE|CHECK|FOREIGN|CONSTRAINT)\b/i
function columnName(def) {
  if (TABLE_CONSTRAINT.test(def)) return null
  const m = def.match(/^"((?:[^"]|"")+)"/) || def.match(/^\[([^\]]+)\]/) || def.match(/^`([^`]+)`/) || def.match(/^([A-Za-z_][A-Za-z0-9_$]*)/)
  return m ? m[1].replace(/""/g, '"') : null
}

const unquote = (s) => String(s).replace(/^"(.*)"$/s, '$1').replace(/""/g, '"').replace(/^\[(.*)\]$/s, '$1').replace(/^`(.*)`$/s, '$1')

/* ---- 主流程 ---- */
const remote = loadInventory(invPath)
const remoteByKey = new Map()
const remoteTables = new Map()
for (const r of remote) {
  remoteByKey.set(`${String(r.type).toLowerCase()}:${unquote(r.name)}`, r)
  if (String(r.type).toLowerCase() === 'table') remoteTables.set(unquote(r.name), String(r.sql || ''))
}
const remoteColumns = (table) =>
  new Set(topLevelParts(remoteTables.get(table) || '').map(columnName).filter(Boolean))

const stmts = splitStatements(readFileSync(sqlPath, 'utf8'))
const kept = []
const skipped = []
for (const raw of stmts) {
  const head = raw.replace(/^\s+/, '')
  if (/^PRAGMA\b/i.test(head)) { skipped.push(`${head.slice(0, 60)}… → 剥离 PRAGMA`); continue }
  if (/^(BEGIN(\s+TRANSACTION)?|COMMIT|END)\b/i.test(head)) { skipped.push(`${head} → 剥离事务包裹`); continue }

  const create = head.match(/^CREATE\s+(?:UNIQUE\s+|TEMP\s+|TEMPORARY\s+)*(TABLE|INDEX|VIEW|TRIGGER)\s+(IF\s+NOT\s+EXISTS\s+)?("[^"]+"|\[[^\]]+\]|`[^`]+`|[A-Za-z_][A-Za-z0-9_$]*)/i)
  if (create) {
    const type = create[1].toUpperCase()
    const name = unquote(create[3])
    if (remoteByKey.has(`${type.toLowerCase()}:${name}`)) { skipped.push(`CREATE ${type} ${name} → 远端已存在`); continue }
    // 索引/触发器/视图挂在表上: 目标表远端不存在时剔除 (随后执行的"Apply D1 schema"全量
    // 建表语句自带完整列与索引; 若在此先执行会因表不存在/缺列直接报错, 反过来炸掉部署)。
    // CREATE TABLE 不受影响 —— 远端没有就该建。
    if (type !== 'TABLE') {
      const onTable = head.slice(create[0].length).match(/^\s*ON\s+("[^"]+"|\[[^\]]+\]|`[^`]+`|[A-Za-z_][A-Za-z0-9_$]*)/i)
      if (onTable && !remoteTables.has(unquote(onTable[1]))) { skipped.push(`CREATE ${type} ${name} → 目标表远端不存在 (由全量 schema 建表时一并创建)`); continue }
    }
    kept.push(create[2] ? head : head.replace(/^CREATE\s+(?:UNIQUE\s+|TEMP\s+|TEMPORARY\s+)*(TABLE|INDEX|VIEW|TRIGGER)\s+/i, (m, t) => m.trim().replace(/\s+$/, '') + ' IF NOT EXISTS '))
    continue
  }

  const alter = head.match(/^ALTER\s+TABLE\s+("[^"]+"|\[[^\]]+\]|`[^`]+`|[A-Za-z_][A-Za-z0-9_$]*)\s+ADD\s+(?:COLUMN\s+)?("[^"]+"|\[[^\]]+\]|`[^`]+`|[A-Za-z_][A-Za-z0-9_$]*)/i)
  if (alter) {
    const table = unquote(alter[1])
    const col = unquote(alter[2])
    if (remoteTables.has(table) && remoteColumns(table).has(col)) { skipped.push(`ALTER TABLE ${table} ADD ${col} → 远端已有该列`); continue }
    // 目标表远端不存在 (全新库首次部署): 剔除 ADD COLUMN, 表由后续全量 schema 按目标
    // 结构建表时天然包含该列, 否则 upgrade 先跑会报 no such table 炸掉部署。
    if (!remoteTables.has(table)) { skipped.push(`ALTER TABLE ${table} ADD ${col} → 目标表远端不存在 (由全量 schema 建表时一并创建)`); continue }
    kept.push(head)
    continue
  }

  const drop = head.match(/^DROP\s+(TABLE|INDEX|VIEW|TRIGGER)\s+(IF\s+EXISTS\s+)?("[^"]+"|\[[^\]]+\]|`[^`]+`|[A-Za-z_][A-Za-z0-9_$]*)/i)
  if (drop) {
    const type = drop[1].toUpperCase()
    const name = unquote(drop[3])
    if (!remoteByKey.has(`${type.toLowerCase()}:${name}`)) { skipped.push(`DROP ${type} ${name} → 远端已无该对象`); continue }
    kept.push(drop[2] ? head : head.replace(/^DROP\s+(TABLE|INDEX|VIEW|TRIGGER)\s+/i, (m) => m.trim().replace(/\s+$/, '') + ' IF EXISTS '))
    continue
  }

  kept.push(head)
}

writeFileSync(outPath, kept.map((s) => s.replace(/;\s*$/, '') + ';\n').join('\n'))
for (const s of skipped) console.log(`  - ${s}`)
console.log(`过滤完成: 语句 ${stmts.length} 条 → 保留 ${kept.length} 条, 剔除 ${skipped.length} 条 → ${outPath}${kept.length ? '' : ' (空 = 远端已就位, 零写入)'}`)
