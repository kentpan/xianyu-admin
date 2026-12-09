/** GET /api/admin/data — 全库表清单 + 行数 (数据库元信息实时枚举, 与备份全量同口径)。 */
export default defineEventHandler(
  withApi(async (event) => {
    requireAdmin(event)
    const db = await getDb()

    const tables: { name: string; rows: number }[] = []
    for (const name of await db.listTables()) {
      const r = await db.get<{ c: number }>(`SELECT COUNT(*) as c FROM ${name}`).catch((e: any) => {
        throw new Error(`统计表 ${name} 行数失败: ${e?.message || e}`)
      })
      tables.push({ name, rows: Number(r?.c || 0) })
    }
    const total = tables.reduce((a, b) => a + b.rows, 0)
    return ok({ tables, total })
  }),
)
