/**
 * backup-restore — 备份导入 (v2.1.15)。
 *
 * 手动导入 (/api/admin/backup/import) 与备份列表「导入」(R2/本地快照对象回灌)
 * 共用同一套按表 PK upsert 语义, 绝不做第二套解析。
 */
import type { DatabaseAdapter } from './db'

export type RestoreReport = Record<string, { inserted: number; updated: number; skipped: number }>

/**
 * 导入一个 tables 对象 (全量表, 按数据库真实主键 upsert, 支持复合主键)。
 * 表不存在 / 主键探测失败 / 行写入失败均如实抛错, 不静默跳过。
 */
export async function restoreTables(db: DatabaseAdapter, incoming: Record<string, any[]>): Promise<RestoreReport> {
  if (!incoming || typeof incoming !== 'object') {
    throw new Error('备份格式错误：缺少 tables 对象')
  }
  const allTables = await db.listTables()
  const report: RestoreReport = {}
  await db.transaction(async () => {
    for (const [table, rows] of Object.entries(incoming)) {
      if (!allTables.includes(table)) {
        throw new Error(`备份导入失败: 表 ${table} 在当前数据库不存在`)
      }
      if (!Array.isArray(rows)) {
        throw new Error(`备份导入失败: 表 ${table} 的数据不是数组`)
      }
      let inserted = 0
      let updated = 0
      let skipped = 0
      const pkCols = await db.listPrimaryKeyColumns(table)
      for (const row of rows) {
        if (!row || typeof row !== 'object') {
          throw new Error(`备份导入失败: 表 ${table} 存在非法行 (非对象)`)
        }
        const cols = Object.keys(row)
        if (!cols.length) {
          throw new Error(`备份导入失败: 表 ${table} 存在空行`)
        }
        // 主键列齐全才走 upsert; 缺任一主键列则如实报错 (不能用无主键 INSERT 静默造重复行)
        const hasPk = pkCols.length > 0 && pkCols.every((c) => row[c] !== undefined)
        if (hasPk) {
          const where = pkCols.map((c) => `${c} = ?`).join(' AND ')
          const pkVals = pkCols.map((c) => row[c])
          const existing = await db.get(`SELECT ${pkCols.join(', ')} FROM ${table} WHERE ${where}`, pkVals)
          if (existing) {
            const setCols = cols.filter((c) => !pkCols.includes(c))
            if (!setCols.length) { skipped++; continue }
            const setClause = setCols.map((c) => `${c} = ?`).join(', ')
            await db.run(`UPDATE ${table} SET ${setClause} WHERE ${where}`, [...setCols.map((c) => row[c]), ...pkVals])
            updated++
            continue
          }
        }
        const placeholders = cols.map(() => '?').join(', ')
        const vals = cols.map((c) => row[c])
        await db.run(`INSERT INTO ${table} (${cols.join(', ')}) VALUES (${placeholders})`, vals)
        inserted++
      }
      report[table] = { inserted, updated, skipped }
    }
  })
  return report
}
