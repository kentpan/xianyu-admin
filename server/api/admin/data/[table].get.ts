/** GET /api/admin/data/:table — paginated rows of a table (全库表, 表存在性校验 + 动态主键)。 */
export default defineEventHandler(
  withApi(async (event) => {
    requireAdmin(event)
    const table = (getRouterParam(event, 'table') || '').trim()

    const db = await getDb()
    const allTables = await db.listTables()
    if (!allTables.includes(table)) throw new ApiError(400, `表不存在: ${table}`)
    const q = getQuery(event)
    const page = Math.max(1, Number(q.page || 1))
    const pageSize = Math.min(200, Math.max(1, Number(q.pageSize || 20)))

    const totalRow = await db.get<{ c: number }>(`SELECT COUNT(*) as c FROM ${table}`)
    const total = totalRow?.c ?? 0
    const offset = (page - 1) * pageSize

    // 主键: 已知表用硬编码映射 (快), 其余按数据库真实元信息动态探测 (复合主键多列排序)
    const pkCols = TABLE_PK[table] ? [TABLE_PK[table]] : await db.listPrimaryKeyColumns(table)
    const orderSql = pkCols.length ? ` ORDER BY ${pkCols.join(', ')} DESC` : ''
    const rows = await db.all(`SELECT * FROM ${table}${orderSql} LIMIT ? OFFSET ?`, [pageSize, offset])

    return ok({ table, columns: rows.length ? Object.keys(rows[0]) : [], rows, total, page, pageSize })
  }),
)
