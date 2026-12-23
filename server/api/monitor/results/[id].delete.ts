/**
 * DELETE /api/monitor/results/:id — 删除一条监控结果 (再次搜到该商品会按新商品重新分析)。
 */
export default defineEventHandler(
  withApi(async (event) => {
    requireUser(event)
    const id = Number(getRouterParam(event, 'id') || 0)
    const db = await getDb()
    const r = await db.run('DELETE FROM monitor_results WHERE id = ?', [id])
    if (Number(r.changes) !== 1) throw new ApiError(404, '监控结果不存在')
    return ok({ id }, '监控结果已删除')
  }),
)
