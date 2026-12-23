/**
 * POST /api/monitor/tasks — 新建市场监控任务。
 */
import { TASK_COLUMNS, validateTaskInput } from '../../../utils/monitor/tasks'
import { nextCronTime } from '../../../utils/monitor/cron'

export default defineEventHandler(
  withApi(async (event) => {
    requireUser(event)
    const db = await getDb()
    const body = await readBody(event).catch(() => ({})) || {}
    const task = await validateTaskInput(db, body)
    const dup = await db.get<{ id: number }>('SELECT id FROM monitor_tasks WHERE name = ?', [task.name])
    if (dup) throw new ApiError(400, `任务名称「${task.name}」已存在`)
    const placeholders = TASK_COLUMNS.map(() => '?').join(', ')
    const values = TASK_COLUMNS.map((col) => (task as any)[col])
    // 启用且配置了 cron 的任务立即算出下次运行时间 (调度器只入队 next_run_at 已到期的任务)
    const next = task.enabled && task.cron ? nextCronTime(task.cron, new Date()) : null
    const ins = await db.run(
      `INSERT INTO monitor_tasks (${TASK_COLUMNS.join(', ')}, next_run_at) VALUES (${placeholders}, ?)`,
      [...values, next ? next.toISOString() : null],
    )
    const row = await db.get<Record<string, any>>('SELECT * FROM monitor_tasks WHERE id = ?', [Number(ins.lastInsertId)])
    return ok(row, '监控任务已创建')
  }),
)
