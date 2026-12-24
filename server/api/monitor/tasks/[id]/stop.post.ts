import { findTask } from '../../../../utils/monitor/tasks'
import { stopTaskRun } from '../../../../utils/monitor/engine'

export default defineEventHandler(
  withApi(async (event) => {
    requireUser(event)
    const id = Number(getRouterParam(event, 'id') || 0)
    if (!id) throw new ApiError(400, '缺少任务 ID')
    const db = await getDb()
    const task = await findTask(db, id)
    if (!task) throw new ApiError(404, '监控任务不存在')
    const r = await stopTaskRun(id)
    return ok({ stopped: r.stopped }, r.stopped ? '已停止当前运行' : '任务当前未在运行')
  }),
)
