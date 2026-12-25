/**
 * POST /api/monitor/results/:id/analyze — 人工单件 AI 分析 (监控结果页手动触发)。
 * 详情/卖家主页经代理浏览器通道, AI 判定与自动队列同一套逻辑; 结果写回结果行,
 * 不改变人工标识, 不发推荐通知。被人工标识的商品需先取消标识。
 */
import { runManualAnalysis } from '../../../../utils/monitor/engine'

export default defineEventHandler(
  withApi(async (event) => {
    requireUser(event)
    const id = Number(getRouterParam(event, 'id') || 0)
    if (!id) throw new ApiError(400, '缺少结果 ID')
    const db = await getDb()
    const row = await db.get<{ task_id: number }>('SELECT task_id FROM monitor_results WHERE id = ?', [id])
    if (!row) throw new ApiError(404, '监控结果不存在')
    const r = await runManualAnalysis(Number(row.task_id), id)
    if (!r.ok) throw new ApiError(502, r.error || '分析失败')
    return ok({ id, analysis: r.analysis || {} }, '分析完成')
  }),
)
