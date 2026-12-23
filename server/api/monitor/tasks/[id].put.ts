/**
 * PUT /api/monitor/tasks/:id — 更新市场监控任务 (部分更新); cron 变化后重算下次运行时间。
 */
import { TASK_COLUMNS, findTask, taskToApi, validateTaskInput, type MonitorTaskInput, type NormalizedTask } from '../../../utils/monitor/tasks'
import { nextCronTime } from '../../../utils/monitor/cron'

export default defineEventHandler(
  withApi(async (event) => {
    requireUser(event)
    const id = Number(getRouterParam(event, 'id') || 0)
    if (!id) throw new ApiError(400, '缺少任务 ID')
    const db = await getDb()
    const existing = await findTask(db, id)
    if (!existing) throw new ApiError(404, '监控任务不存在')
    const body = (await readBody(event).catch(() => ({})) || {}) as MonitorTaskInput
    const current = {
      ...existing,
      keyword_rules: JSON.parse(String(existing.keyword_rules || '[]')),
      notify_channel_ids: JSON.parse(String(existing.notify_channel_ids || '[]')),
    } as unknown as MonitorTaskInput
    const task = await validateTaskInput(db, body, current as unknown as NormalizedTask)
    const dup = await db.get<{ id: number }>('SELECT id FROM monitor_tasks WHERE name = ? AND id != ?', [task.name, id])
    if (dup) throw new ApiError(400, `任务名称「${task.name}」已存在`)
    const next = task.cron ? nextCronTime(task.cron, new Date()) : null
    const values = TASK_COLUMNS.map((col) => (task as any)[col])
    await db.run(`UPDATE monitor_tasks SET ${TASK_COLUMNS.map((c) => `${c} = ?`).join(', ')}, next_run_at = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?`, [
      ...values,
      task.enabled ? (next ? next.toISOString() : null) : null,
      id,
    ])
    const row = await findTask(db, id)
    return ok(row ? taskToApi(row) : row, '监控任务已更新')
  }),
)
