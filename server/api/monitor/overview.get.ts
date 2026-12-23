/**
 * GET /api/monitor/overview — 市场监控概览聚合 (v3.0.1, 参考 ai-goofish-monitor 监控概览)。
 *
 * 输出:
 *  - summary        全局统计: 任务总数/启用/运行中, 已收录商品/推荐商品 (AI 与关键词拆分)
 *  - task_summaries 任务维度摘要: 每任务收录数/推荐数/最近发现时间/最近推荐商品
 *  - focus          重点任务 (最近运行过的任务) 价格洞察: 最近一次运行的搜索样本均价 vs 30 天历史均价
 *  - activities     最近动态: 运行事件 + 推荐发现按时间倒序合并
 */
import { summarizePrices } from '../../utils/monitor/xianyu-data'

interface FocusPriceSummary {
  sample_count: number
  avg_price: number | null
  median_price: number | null
  min_price: number | null
  max_price: number | null
}

export default defineEventHandler(
  withApi(async (event) => {
    requireUser(event)
    const db = await getDb()

    const taskAgg = await db.get<{ total: number; enabled: number; running: number }>(
      'SELECT COUNT(*) AS total, COALESCE(SUM(enabled), 0) AS enabled, COALESCE(SUM(is_running), 0) AS running FROM monitor_tasks',
    )
    const resultAgg = await db.get<{ total: number; recommended: number; ai: number; keyword: number }>(
      `SELECT COUNT(*) AS total,
              COALESCE(SUM(is_recommended), 0) AS recommended,
              COALESCE(SUM(CASE WHEN is_recommended = 1 AND analysis_source = 'ai' THEN 1 ELSE 0 END), 0) AS ai,
              COALESCE(SUM(CASE WHEN is_recommended = 1 AND analysis_source = 'keyword' THEN 1 ELSE 0 END), 0) AS keyword
       FROM monitor_results WHERE status = 'active'`,
    )

    const taskRows = await db.all<Record<string, any>>(
      `SELECT t.id, t.name, t.keyword, t.enabled, t.is_running, t.cron, t.decision_mode, t.last_run_at, t.last_error,
              COALESCE(r.total, 0) AS total_items,
              COALESCE(r.rec, 0) AS recommended_items,
              r.latest AS latest_seen_at
       FROM monitor_tasks t
       LEFT JOIN (
         SELECT task_id, COUNT(*) AS total, SUM(is_recommended) AS rec, MAX(last_seen_at) AS latest
         FROM monitor_results GROUP BY task_id
       ) r ON r.task_id = t.id
       ORDER BY t.id DESC`,
    )
    const taskSummaries = taskRows.map((r) => ({
      id: Number(r.id),
      name: String(r.name || ''),
      keyword: String(r.keyword || ''),
      enabled: !!Number(r.enabled),
      is_running: !!Number(r.is_running),
      cron: String(r.cron || ''),
      decision_mode: String(r.decision_mode || 'ai'),
      last_run_at: r.last_run_at ? String(r.last_run_at) : null,
      total_items: Number(r.total_items) || 0,
      recommended_items: Number(r.recommended_items) || 0,
      latest_seen_at: r.latest ? String(r.latest) : null,
      latest_recommended: null as { title: string; price: number | null; last_seen_at: string } | null,
    }))
    const latestRecRows = await db.all<{ task_id: number; title: string; price: number | null; last_seen_at: string }>(
      'SELECT task_id, title, price, last_seen_at FROM monitor_results WHERE is_recommended = 1 ORDER BY last_seen_at DESC, id DESC',
    )
    for (const row of latestRecRows) {
      const t = taskSummaries.find((x) => x.id === Number(row.task_id))
      if (t && !t.latest_recommended) {
        t.latest_recommended = { title: String(row.title || ''), price: row.price == null ? null : Number(row.price), last_seen_at: String(row.last_seen_at || '') }
      }
    }

    // 重点任务 = 最近运行过的任务; 价格洞察对齐引擎内 buildPriceReference 口径
    // (当前搜索样本 = 最近一次 run 的快照; 历史概览 = 近 30 天每商品最新快照)
    const focusTask = [...taskSummaries]
      .filter((t) => t.last_run_at || t.latest_seen_at)
      .sort((a, b) => String(b.last_run_at || b.latest_seen_at).localeCompare(String(a.last_run_at || a.latest_seen_at)))[0] || null
    let focus: { task_id: number; task_name: string; keyword: string; market: FocusPriceSummary; history: FocusPriceSummary } | null = null
    if (focusTask) {
      const lastRun = await db.get<{ id: number }>(
        "SELECT id FROM monitor_runs WHERE task_id = ? ORDER BY id DESC LIMIT 1",
        [focusTask.id],
      )
      const since = new Date(Date.now() - 30 * 86_400_000).toISOString().slice(0, 10)
      const marketRows = lastRun
        ? await db.all<{ price: number }>('SELECT price FROM monitor_price_snapshots WHERE run_id = ? AND price IS NOT NULL', [lastRun.id])
        : []
      const historyRows = await db.all<{ price: number }>(
        `SELECT s.price FROM monitor_price_snapshots s
         JOIN (SELECT MAX(id) AS mid FROM monitor_price_snapshots WHERE task_id = ? AND snapshot_day >= ? GROUP BY item_id) l ON l.mid = s.id`,
        [focusTask.id, since],
      )
      focus = {
        task_id: focusTask.id,
        task_name: focusTask.name,
        keyword: focusTask.keyword,
        market: summarizePrices(marketRows.map((r) => Number(r.price))) as FocusPriceSummary,
        history: summarizePrices(historyRows.map((r) => Number(r.price))) as FocusPriceSummary,
      }
    }

    const RUN_LIMIT = 8
    const REC_LIMIT = 8
    const runRows = await db.all<Record<string, any>>(
      `SELECT r.id, r.task_id, r.trigger_type, r.status, r.stats, r.error, r.started_at, r.finished_at, t.name AS task_name, t.keyword
       FROM monitor_runs r LEFT JOIN monitor_tasks t ON t.id = r.task_id
       ORDER BY r.id DESC LIMIT ?`,
      [RUN_LIMIT],
    )
    const recRows = await db.all<Record<string, any>>(
      `SELECT r.id, r.task_id, r.title, r.price, r.score, r.analysis_source, r.last_seen_at, t.name AS task_name, t.keyword
       FROM monitor_results r LEFT JOIN monitor_tasks t ON t.id = r.task_id
       WHERE r.is_recommended = 1 ORDER BY r.last_seen_at DESC, r.id DESC LIMIT ?`,
      [REC_LIMIT],
    )
    const parseStats = (text: unknown) => {
      try {
        const v = JSON.parse(String(text ?? '{}'))
        return v && typeof v === 'object' ? v : {}
      } catch {
        return {}
      }
    }
    interface Activity { type: 'run' | 'recommend'; task_name: string; keyword: string; timestamp: string; status: string; detail: string }
    const activities: Activity[] = [
      ...runRows.map((r) => ({
        type: 'run' as const,
        task_name: String(r.task_name || ''),
        keyword: String(r.keyword || ''),
        timestamp: String(r.finished_at || r.started_at || ''),
        status: String(r.status || ''),
        detail: r.status === 'failed'
          ? String(r.error || '运行失败')
          : `搜索 ${parseStats(r.stats).found ?? 0} 件 · 分析 ${parseStats(r.stats).analyzed ?? 0} · 推荐 ${parseStats(r.stats).recommended ?? 0}`,
      })),
      ...recRows.map((r) => ({
        type: 'recommend' as const,
        task_name: String(r.task_name || ''),
        keyword: String(r.keyword || ''),
        timestamp: String(r.last_seen_at || ''),
        status: String(r.analysis_source || ''),
        detail: `${String(r.title || '')}${r.price != null ? ` · ¥${r.price}` : ''}`,
      })),
    ]
      .filter((a) => a.timestamp)
      .sort((a, b) => b.timestamp.localeCompare(a.timestamp))
      .slice(0, 12)

    return ok({
      summary: {
        total_tasks: Number(taskAgg?.total || 0),
        enabled_tasks: Number(taskAgg?.enabled || 0),
        running_tasks: Number(taskAgg?.running || 0),
        total_items: Number(resultAgg?.total || 0),
        recommended_items: Number(resultAgg?.recommended || 0),
        ai_recommended_items: Number(resultAgg?.ai || 0),
        keyword_recommended_items: Number(resultAgg?.keyword || 0),
      },
      task_summaries: taskSummaries,
      focus,
      activities,
    })
  }),
)
