/**
 * POST /api/monitor/tasks/:id/run — 立即运行一次市场监控任务 (入队并清除失败暂停)。
 */
import { findTask } from '../../../../utils/monitor/tasks'
import { monitorTick, queueManualRun } from '../../../../utils/monitor/engine'

export default defineEventHandler(
  withApi(async (event) => {
    requireUser(event)
    const id = Number(getRouterParam(event, 'id') || 0)
    if (!id) throw new ApiError(400, '缺少任务 ID')
    const db = await getDb()
    const task = await findTask(db, id)
    if (!task) throw new ApiError(404, '监控任务不存在')
    const queued = await queueManualRun(id)
    if (queued.queued) {
      // 入队后立即推进一小段 (内置引擎与独立代理模式均适用), 其余步骤由定时推进器续跑
      monitorTick(10_000).catch((e: any) => console.error(`[monitor] 手动运行首次推进失败 (任务 ${id}): ${e?.stack || e}`))
    }
    return ok({ queued: queued.queued }, queued.message)
  }),
)
