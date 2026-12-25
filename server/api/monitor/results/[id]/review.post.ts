/**
 * POST /api/monitor/results/:id/review — 人工标识监控结果 (与 AI 判定独立)。
 * body: { action: 'recommended' | 'rejected' | 'reset' }
 * 人工标识的商品跳过 AI 分析队列; 显示时以人工标识优先 (卡片打不同颜色角标)。
 */
export default defineEventHandler(
  withApi(async (event) => {
    requireUser(event)
    const id = Number(getRouterParam(event, 'id') || 0)
    if (!id) throw new ApiError(400, '缺少结果 ID')
    const body = await readBody(event).catch(() => ({})) || {}
    const action = String(body.action || '')
    const next = action === 'recommended' ? 'recommended' : action === 'rejected' ? 'rejected' : action === 'reset' ? '' : ''
    if (action !== 'reset' && !next) throw new ApiError(400, '标识动作无效 (recommended / rejected / reset)')
    const db = await getDb()
    const r = await db.run('UPDATE monitor_results SET review_status = ? WHERE id = ?', [next, id])
    if (Number(r.changes) !== 1) throw new ApiError(404, '监控结果不存在')
    return ok({ id, review_status: next }, next ? '人工标识已更新' : '已取消人工标识')
  }),
)
