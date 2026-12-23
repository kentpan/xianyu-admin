/**
 * DELETE /api/monitor/tasks/:id — 删除市场监控任务 (连同其运行记录/结果/价格快照)。
 */
import { findTask } from '../../../utils/monitor/tasks'

export default defineEventHandler(
  withApi(async (event) => {
    requireUser(event)
    const id = Number(getRouterParam(event, 'id') || 0)
    if (!id) throw new ApiError(400, '缺少任务 ID')
    const db = await getDb()
    const task = await findTask(db, id)
    if (!task) throw new ApiError(404, '监控任务不存在')
    await db.transaction(async () => {
      await db.run('DELETE FROM monitor_run_items WHERE task_id = ?', [id])
      await db.run('DELETE FROM monitor_runs WHERE task_id = ?', [id])
      await db.run('DELETE FROM monitor_price_snapshots WHERE task_id = ?', [id])
      await db.run('DELETE FROM monitor_results WHERE task_id = ?', [id])
      await db.run('DELETE FROM monitor_tasks WHERE id = ?', [id])
    })
    return ok({ id }, '监控任务已删除')
  }),
)
