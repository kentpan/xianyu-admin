/**
 * GET /api/admin/backup/tables — 可备份表清单 (全库枚举 + 行数), 备份页多选导出消费。
 */
export default defineEventHandler(
  withApi(async (event) => {
    requireAdmin(event)
    const db = await getDb()
    const tables = []
    for (const name of await db.listTables()) {
      const r = await db.get<{ c: number }>(`SELECT COUNT(*) as c FROM ${name}`).catch((e: any) => {
        throw new Error(`统计表 ${name} 行数失败: ${e?.message || e}`)
      })
      tables.push({ name, rows: Number(r?.c || 0) })
    }
    return ok({ tables, driver: db.driver })
  }),
)
