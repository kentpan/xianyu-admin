/**
 * GET /api/monitor/results — 市场监控结果。
 * Query: task_id / recommended (1=仅推荐, 0=仅不推荐, 空=全部) / source (ai|keyword) /
 *        status (active|hidden|expired|all, 默认 active) / q (标题/卖家模糊) / page / limit
 */
export default defineEventHandler(
  withApi(async (event) => {
    requireUser(event)
    const db = await getDb()
    const q = getQuery(event)
    const where: string[] = []
    const params: unknown[] = []
    const taskId = Number(q.task_id || 0)
    if (taskId) {
      where.push('task_id = ?')
      params.push(taskId)
    }
    if (q.recommended === '1' || q.recommended === '0') {
      where.push('is_recommended = ?')
      params.push(Number(q.recommended))
    }
    const source = String(q.source || '')
    if (source === 'ai' || source === 'keyword') {
      where.push('analysis_source = ?')
      params.push(source)
    }
    const status = String(q.status || 'active')
    if (status !== 'all') {
      if (!['active', 'hidden', 'expired'].includes(status)) throw new ApiError(400, '状态筛选无效')
      where.push('status = ?')
      params.push(status)
    }
    const keyword = String(q.q || '').trim()
    if (keyword) {
      where.push('(title LIKE ? OR seller_nick LIKE ?)')
      params.push(`%${keyword}%`, `%${keyword}%`)
    }
    const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : ''
    const page = Math.min(Math.max(Number(q.page) || 1, 1), 10000)
    const limit = Math.min(Math.max(Number(q.limit) || 24, 1), 100)
    const total = await db.get<{ c: number }>(`SELECT COUNT(*) AS c FROM monitor_results ${whereSql}`, params)
    const rows = await db.all<Record<string, any>>(
      `SELECT * FROM monitor_results ${whereSql} ORDER BY is_recommended DESC, last_seen_at DESC, id DESC LIMIT ? OFFSET ?`,
      [...params, limit, (page - 1) * limit],
    )
    const parse = (text: unknown, fallback: unknown) => {
      try {
        const v = JSON.parse(String(text ?? ''))
        return v ?? fallback
      } catch {
        return fallback
      }
    }
    const items = rows.map((r) => ({
      ...r,
      is_recommended: !!Number(r.is_recommended),
      notified: !!Number(r.notified),
      tags: parse(r.tags, []),
      risk_tags: parse(r.risk_tags, []),
      analysis: parse(r.analysis, {}),
      price_ref: parse(r.price_ref, {}),
      seller: parse(r.seller, {}),
      detail: parse(r.detail, {}),
    }))
    return ok({ total: Number(total?.c || 0), page, limit, items })
  }),
)
