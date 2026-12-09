/** DELETE /api/admin/data/:table — truncate a table (全库表, 表存在性校验; users 表保护保留)。 */
export default defineEventHandler(
  withApi(async (event) => {
    requireAdmin(event)
    const table = (getRouterParam(event, 'table') || '').trim()
    if (table === 'users') throw new ApiError(400, '不能清空 users 表')

    const body = await readBody(event).catch(() => ({})) || {}
    if (!body.confirm) throw new ApiError(400, '请在请求体中传入 confirm: true 以确认清空操作')

    const db = await getDb()
    const allTables = await db.listTables()
    if (!allTables.includes(table)) throw new ApiError(400, `表不存在: ${table}`)
    const r = await db.run(`DELETE FROM ${table}`, [])
    return ok({ table, deleted: r.changes }, `已清空表 ${table}`)
  }),
)
