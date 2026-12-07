/**
 * GET /api/auto-reply-logs — 回复决策日志列表 (监听引擎写入)。
 *
 * 查询参数: cookie_id 可选, keyword 可选(模糊匹配来源消息/命中关键词/回复内容),
 *          limit 默认 100, offset 默认 0,
 *          test=1 只看仿真测试日志 (is_test=1, v2.2.4), since_id=N 只取 id>N 的增量
 *          (自动发货页模拟终端实时拉取同一份日志数据用)
 *          on_sale=1 只看账号下已同步在售商品(item_info)关联日志 (回复决策日志页用,
 *          发货页仿真终端不传此参数, 不受影响)
 */
export default defineEventHandler(
  withApi(async (event) => {
    requireUser(event)
    const q = getQuery(event)
    const db = await getDb()

    const cookieId = (q.cookie_id || '').toString().trim()
    const keyword = (q.keyword || '').toString().trim()
    const strategy = (q.strategy || '').toString().trim()
    const testOnly = (q.test || '').toString() === '1'
    const onSaleOnly = (q.on_sale || '').toString() === '1'
    const sinceId = Math.max(parseInt(q.since_id as string, 10) || 0, 0)
    const limit = Math.min(Math.max(parseInt(q.limit as string, 10) || 100, 1), 500)
    const offset = Math.max(parseInt(q.offset as string, 10) || 0, 0)

    const conds: string[] = []
    const params: any[] = []
    if (cookieId) {
      conds.push('l.cookie_id = ?')
      params.push(cookieId)
    }
    if (testOnly) {
      conds.push('COALESCE(l.is_test, 0) = 1')
    }
    if (onSaleOnly) {
      conds.push('EXISTS (SELECT 1 FROM item_info i WHERE i.cookie_id = l.cookie_id AND i.item_id = l.item_id)')
    }
    if (sinceId > 0) {
      conds.push('l.id > ?')
      params.push(sinceId)
    }
    if (keyword) {
      conds.push('(l.source_message LIKE ? OR l.matched_keyword LIKE ? OR l.reply_text LIKE ? OR l.sender_user_name LIKE ?)')
      const like = `%${keyword}%`
      params.push(like, like, like, like)
    }
    if (strategy) {
      // (v2.1.19) 发货失败专项筛选: delivery_failed 是 decision_reason (reply_strategy 恒为 none),
      // 沿用 reply_strategy = ? 永远查不到 — 按决策原因语义映射, 用户可一眼筛出全部发货失败记录
      if (strategy === 'delivery_failed') {
        conds.push("(l.process_status = 'skipped' AND l.decision_reason = 'delivery_failed')")
      } else {
        conds.push('l.reply_strategy = ?')
        params.push(strategy)
      }
    }

    const where = conds.length ? `WHERE ${conds.join(' AND ')}` : ''
    const rows = await db.all<any>(
      `SELECT l.*, c.remark AS cookie_remark
       FROM auto_reply_logs l
       LEFT JOIN cookies c ON c.id = l.cookie_id
       ${where}
       ORDER BY l.id DESC LIMIT ? OFFSET ?`,
      [...params, limit, offset],
    )
    const totalRow = await db.get<any>(
      `SELECT COUNT(*) AS total FROM auto_reply_logs l ${where}`,
      params,
    )

    return ok({ logs: rows, total: totalRow?.total || 0, limit, offset })
  }),
)
