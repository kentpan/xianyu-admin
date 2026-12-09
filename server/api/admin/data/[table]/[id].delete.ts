/** DELETE /api/admin/data/:table/:id — delete a single row by primary key (全库表, 动态主键)。 */
export default defineEventHandler(
  withApi(async (event) => {
    requireAdmin(event)
    const table = (getRouterParam(event, 'table') || '').trim()
    const id = getRouterParam(event, 'id') || ''
    if (!id) throw new ApiError(400, '缺少主键值')

    const db = await getDb()
    const allTables = await db.listTables()
    if (!allTables.includes(table)) throw new ApiError(400, `表不存在: ${table}`)

    // 主键: 已知表用硬编码映射 (快), 其余动态探测; 复合主键表 UI 只传单键,
    // 按单列删会误删多行 — 如实报错, 不静默退化
    const pkCols = TABLE_PK[table] ? [TABLE_PK[table]] : await db.listPrimaryKeyColumns(table)
    if (!pkCols.length) throw new ApiError(400, `表 ${table} 无主键, 不支持按行删除 (请用清空表或备份导入恢复)`)
    if (pkCols.length > 1) throw new ApiError(400, `表 ${table} 是复合主键 (${pkCols.join(', ')}), 不支持单键行删除`)
    const r = await db.run(`DELETE FROM ${table} WHERE ${pkCols[0]} = ?`, [id])
    if (!r.changes) throw new ApiError(404, '未找到要删除的行')
    return ok({ table, id }, '已删除')
  }),
)
