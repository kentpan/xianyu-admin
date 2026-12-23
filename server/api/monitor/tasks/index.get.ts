/**
 * GET /api/monitor/tasks — 市场监控任务列表 (含结果数/推荐数统计)。
 */
import { taskToApi } from '../../../utils/monitor/tasks'

export default defineEventHandler(
  withApi(async (event) => {
    requireUser(event)
    const db = await getDb()
    const rows = await db.all<Record<string, any>>(
      `SELECT t.*,
              (SELECT COUNT(*) FROM monitor_results r WHERE r.task_id = t.id) AS result_count,
              (SELECT COUNT(*) FROM monitor_results r WHERE r.task_id = t.id AND r.is_recommended = 1) AS recommended_count
       FROM monitor_tasks t
       ORDER BY t.id DESC`,
    )
    return ok(rows.map(taskToApi))
  }),
)
