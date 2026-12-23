/**
 * GET /api/monitor/tasks/:id/runs — 市场监控任务运行记录 (最近 30 次)。
 */
import { findTask } from '../../../../utils/monitor/tasks'

export default defineEventHandler(
  withApi(async (event) => {
    requireUser(event)
    const id = Number(getRouterParam(event, 'id') || 0)
    if (!id) throw new ApiError(400, '缺少任务 ID')
    const db = await getDb()
    const task = await findTask(db, id)
    if (!task) throw new ApiError(404, '监控任务不存在')
    const rows = await db.all<Record<string, any>>(
      'SELECT id, trigger_type, status, pages_done, search_done, stats, error, started_at, finished_at FROM monitor_runs WHERE task_id = ? ORDER BY id DESC LIMIT 30',
      [id],
    )
    return ok(
      rows.map((r) => {
        let stats: any = {}
        try {
          stats = JSON.parse(String(r.stats || '{}'))
        } catch (e: any) {
          console.error(`[monitor] 运行 #${r.id} stats 解析失败: ${e?.message || e}`)
        }
        return { ...r, stats }
      }),
    )
  }),
)
