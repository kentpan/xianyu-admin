/**
 * PUT /api/monitor/results/:id/status — 更新监控结果状态 (active 正常 / hidden 隐藏 / expired 已下架)。
 */
export default defineEventHandler(
  withApi(async (event) => {
    requireUser(event)
    const id = Number(getRouterParam(event, 'id') || 0)
    const body = await readBody(event).catch(() => ({})) || {}
    const status = String(body.status || '')
    if (!['active', 'hidden', 'expired'].includes(status)) throw new ApiError(400, '状态无效')
    const db = await getDb()
    const r = await db.run('UPDATE monitor_results SET status = ? WHERE id = ?', [status, id])
    if (Number(r.changes) !== 1) throw new ApiError(404, '监控结果不存在')
    return ok({ id, status }, '状态已更新')
  }),
)
