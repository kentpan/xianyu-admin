/**
 * 市场监控引擎 (v3.0.1, 移植 ai-goofish-monitor scraper/scheduler/failure_guard/notification)。
 *
 * 流水线 (一次运行 = 一个 monitor_runs 行, 逐步推进、每步落库, 可跨多次 tick 续跑):
 *   搜索 (逐页, 全部商品入价格快照) → 新商品详情 → 卖家主页 → 判定 (关键词规则 / AI) →
 *   落库 monitor_results → 推荐商品通知 (站内通知中心 + 任务绑定的通知渠道)。
 *
 * 推进器 (同一份引擎, 两种驱动, 按监听所有权 engine_failover 仲裁, 见 isRemoteProxyServing):
 *   - 远程代理持有所有权: 代理轮询 /api/engine/monitor/tick (CF Pages 无常驻进程), 每次 tick 在预算内
 *     推进一步或数步, 抓取请求经既有 http_fetch 任务通道透传 (taskChannelTransport);
 *   - 其余情况 (未启用代理 / 内置引擎接管): server/plugins/monitor.ts 定时调用 monitorTick,
 *     服务端直连抓取 (与内置引擎订单同步同一通道)。
 *
 * 失败熔断 (原项目 FailureGuard): 连续失败达到阈值即暂停任务一段时间并通知, 手动运行解除暂停。
 */
import { getDb } from '../db'
import { D1_FREE_READ_LIMIT, D1_FREE_WRITE_LIMIT, flushD1Usage } from '../d1-metrics'
import type { MtopTransport } from '../xianyu/mtop'
import { fetchIdleSearch, type IdleSearchFilter } from '../xianyu/mtop'
import { isProxySyncChannelReady, taskChannelTransport } from '../xianyu/order-task'
import { FAILOVER_REMOTE, getFailoverOwner } from '../xianyu/failover'
import { persistCookieRotation } from '../xianyu/cookie-store'
import { sendChannelMessage } from '../channel-send'
import { nextCronTime } from './cron'
import { buildSearchText, evaluateKeywordRules } from './keyword-rules'
import { analyzeWithAi, downloadImages } from './ai'
import {
  buildItemPriceContext,
  fetchMonitorDetail,
  fetchSellerProfile,
  itemShareLink,
  itemWebLink,
  parsePriceValue,
  summarizePrices,
  type Json,
} from './xianyu-data'
import { MONITOR_BASE_PROMPT_DEFAULT } from './prompt'

type Db = Awaited<ReturnType<typeof getDb>>

export interface MonitorTaskRow {
  id: number
  name: string
  enabled: number
  keyword: string
  description: string
  decision_mode: string
  keyword_rules: string
  criteria: string
  analyze_images: number
  max_pages: number
  personal_only: number
  free_shipping: number
  publish_days: string
  min_price: string
  max_price: string
  region: string
  cookie_id: string
  ai_config_id: number
  notify_channel_ids: string
  cron: string
  is_running: number
  next_run_at: string | null
  last_run_at: string | null
  last_error: string
  consecutive_failures: number
  paused_until: string | null
}

interface RunRow {
  id: number
  task_id: number
  trigger_type: string
  status: string
  pages_done: number
  search_done: number
  not_before: string | null
  stats: string
}

interface RunStats {
  found: number
  new_items: number
  analyzed: number
  recommended: number
  failed: number
  total_results: number
  errors: string[]
}

export interface MonitorSettings {
  basePrompt: string
  failureThreshold: number
  failurePauseSeconds: number
  maxImages: number
}

export interface MonitorTickResult {
  started: number
  advanced: number
  running: boolean
  wait_ms: number
}

const RUN_MAX_MS = 60 * 60_000
const LEASE_MS = 90_000
const ITEM_DELAY_MS: [number, number] = [3000, 6000]
const PAGE_DELAY_MS: [number, number] = [8000, 12000]
const MAX_ERRORS_KEPT = 20
const TICK_START_LIMIT = 3
const HISTORY_WINDOW_DAYS = 30
const ACCOUNT_RETRY_DELAY_MS = 1500
const D1_TRANSIENT_RETRY_MS = 8000

const RISK_CONTROL_PATTERN = /RGV587_ERROR|FAIL_SYS_USER_VALIDATE|被挤爆啦|baxia-dialog|J_MIDDLEWARE_FRAME_WIDGET/i
const TRANSIENT_DB_PATTERN = /D1_ERROR|Currently processing a long-running import|database is locked|SQLITE_BUSY|too many concurrent/i

function isRiskControlError(message: string): boolean {
  return RISK_CONTROL_PATTERN.test(String(message || ''))
}

function isTransientDbError(e: any): boolean {
  return TRANSIENT_DB_PATTERN.test(String(e?.message || e || ''))
}

let tickInProgress = false
let quotaWarnDay = ''

/** 免费层 D1 用量保护阈值 (80%): 留 20% 给正常站点读写, 避免监控把当日额度打满导致全站 D1 拒绝服务。 */
const D1_QUOTA_GUARD_RATIO = 0.8

async function isD1QuotaNearLimit(db: Db): Promise<boolean> {
  if (db.driver !== 'd1') return false
  await flushD1Usage(db).catch((e: any) => console.error(`[monitor] D1 用量落盘失败: ${e?.message || e}`))
  const day = new Date().toISOString().slice(0, 10)
  const row = await db.get<{ rows_read: number; rows_written: number }>(
    'SELECT rows_read, rows_written FROM d1_usage_daily WHERE day = ?',
    [day],
  )
  return Number(row?.rows_read || 0) >= D1_FREE_READ_LIMIT * D1_QUOTA_GUARD_RATIO
    || Number(row?.rows_written || 0) >= D1_FREE_WRITE_LIMIT * D1_QUOTA_GUARD_RATIO
}

const iso = (ms: number) => new Date(ms).toISOString()
const nowIso = () => iso(Date.now())

/**
 * 历史数据低频清理 (免费层 D1 读取/存储额度保护): 每次监控 tick 以 1/180 概率触发
 * (~30 分钟一次, 依赖随机数节流, 无需持久化状态)。
 * - monitor_runs / monitor_run_items: 删除 7 天前已完成 (success/failed) 的运行及明细;
 * - engine_tasks: 删除 1 小时前的终态行 (done/failed/expired, 含代理领走未回报的残留)。
 * 表规模受控后, 所有按条件查询的扫描行数同步受控。
 */
const HISTORY_RETENTION_DAYS = 7
const HISTORY_CLEANUP_CHANCE = 1 / 180

async function cleanupMonitorHistory(db: Db): Promise<void> {
  try {
    const runCutoff = iso(Date.now() - HISTORY_RETENTION_DAYS * 86_400_000)
    const items = await db.run(
      `DELETE FROM monitor_run_items WHERE run_id IN (
         SELECT id FROM monitor_runs WHERE status IN ('success', 'failed')
           AND finished_at IS NOT NULL AND finished_at < ?
       )`,
      [runCutoff],
    )
    const runs = await db.run(
      `DELETE FROM monitor_runs WHERE status IN ('success', 'failed')
         AND finished_at IS NOT NULL AND finished_at < ?`,
      [runCutoff],
    )
    const tasks = await db.run(
      `DELETE FROM engine_tasks WHERE status IN ('done', 'failed', 'expired')
         AND updated_at < datetime('now', '-1 hours')`,
    )
    const i = Number(items?.changes || 0)
    const r = Number(runs?.changes || 0)
    const t = Number(tasks?.changes || 0)
    if (i || r || t) console.log(`[monitor] 历史数据清理: monitor_run_items ${i} 行, monitor_runs ${r} 行, engine_tasks ${t} 行`)
  } catch (e) {
    console.error(`[monitor] 历史数据清理失败: ${e?.stack || e}`)
  }
}

function parseJson<T>(text: string | null | undefined, fallback: T): T {
  if (!text) return fallback
  try {
    const v = JSON.parse(text)
    return (v ?? fallback) as T
  } catch {
    return fallback
  }
}

function parseJsonArray(text: string | null | undefined): string[] {
  const v = parseJson<any>(text, [])
  return Array.isArray(v) ? v.map((x) => String(x)) : []
}

function randomBetween(range: [number, number]): number {
  return range[0] + Math.floor(Math.random() * (range[1] - range[0]))
}

/**
 * 远程代理是否持有监听所有权 (启用且活跃 + engine_failover.owner = remote):
 * 仅此时由代理驱动推进并经任务通道透传; 内置引擎接管期间 (owner = builtin) 代理失联,
 * 由后台进程驱动并直连抓取。
 */
export async function isRemoteProxyServing(db: Db): Promise<boolean> {
  if (!(await isProxySyncChannelReady(db))) return false
  return (await getFailoverOwner(db)) === FAILOVER_REMOTE
}

/** 下次运行时间 (ISO): 未配置 cron 的任务仅手动运行, 返回 null。 */
function nextRunIso(cron: string): string | null {
  if (!cron) return null
  const next = nextCronTime(cron, new Date())
  return next ? iso(next.getTime()) : null
}

function fmtBj(ms: number): string {
  return new Date(ms + 8 * 3600_000).toISOString().slice(0, 19).replace('T', ' ')
}

function fmtNowBj(): string {
  return fmtBj(Date.now())
}

export async function loadMonitorSettings(db: Db): Promise<MonitorSettings> {
  const rows = await db
    .all<{ key_name: string; value: string }>(
      `SELECT key_name, value FROM system_settings
       WHERE key_name IN ('monitor_base_prompt', 'monitor_failure_threshold', 'monitor_failure_pause_seconds', 'monitor_max_images')`,
    )
  const map = new Map((rows || []).map((r) => [String(r.key_name), String(r.value ?? '')]))
  const num = (key: string, fallback: number) => {
    const n = Number(map.get(key))
    return Number.isFinite(n) && n >= 0 ? n : fallback
  }
  return {
    basePrompt: map.get('monitor_base_prompt') || MONITOR_BASE_PROMPT_DEFAULT,
    failureThreshold: Math.max(1, num('monitor_failure_threshold', 3)),
    failurePauseSeconds: num('monitor_failure_pause_seconds', 86400),
    maxImages: num('monitor_max_images', 6),
  }
}

export function buildSystemPrompt(basePrompt: string, criteria: string): string {
  return `${basePrompt.replace('{{CRITERIA_SECTION}}', criteria || '（本任务未配置分析标准，请按通用的二手交易常识评估商品价值与卖家可信度。）')}`.trim()
}

function buildTaskFilter(task: MonitorTaskRow): IdleSearchFilter {
  const filter: IdleSearchFilter = {}
  const quick: string[] = []
  if (task.personal_only) quick.push('filterPersonal')
  if (task.free_shipping) quick.push('filterFreePostage')
  if (quick.length) filter.quickFilters = quick
  const days = String(task.publish_days || '')
  if (days === '3' || days === '7' || days === '14') filter.publishDays = days
  const min = String(task.min_price || '').trim()
  const max = String(task.max_price || '').trim()
  if (min || max) filter.priceRange = { min, max }
  // 区域值沿用原项目格式「省/市/区」, 其中「全浙江」「全杭州」表示全省/全市 (请求中省略对应层级)
  const [province, city, area] = String(task.region || '')
    .split('/')
    .map((s) => s.trim())
    .filter((s) => s && s !== '全国' && !s.startsWith('全'))
  if (province) filter.region = { province, city, area }
  return filter
}

async function resolveAccountPool(db: Db, cookieId: string): Promise<{ id: string; value: string }[]> {
  if (cookieId) {
    const row = await db.get<{ id: string; value: string }>(
      `SELECT c.id, c.value FROM cookies c
       LEFT JOIN cookie_status cs ON cs.cookie_id = c.id
       WHERE c.id = ? AND COALESCE(cs.enabled, 1) = 1 AND c.value IS NOT NULL AND c.value != ''`,
      [cookieId],
    )
    return row ? [row] : []
  }
  return db.all<{ id: string; value: string }>(
    `SELECT c.id, c.value FROM cookies c
     LEFT JOIN cookie_status cs ON cs.cookie_id = c.id
     WHERE COALESCE(cs.enabled, 1) = 1 AND c.value IS NOT NULL AND c.value != ''
     ORDER BY c.id ASC`,
  )
}

async function resolveAiConfig(db: Db, aiConfigId: number): Promise<{ cfg: { id: number; name: string; model_name: string; api_key: string; base_url: string } | null; error: string }> {
  let row: { id: number; name: string; model_name: string; api_key: string; base_url: string } | null = null
  if (aiConfigId > 0) {
    row = await db
      .get<{ id: number; name: string; model_name: string; api_key: string; base_url: string; enabled: number }>(
        'SELECT id, name, model_name, api_key, base_url, enabled FROM ai_configs WHERE id = ?',
        [aiConfigId],
      )
    if (!row) return { cfg: null, error: `AI 配置 #${aiConfigId} 不存在` }
    if (!row.enabled) return { cfg: null, error: `AI 配置「${row.name}」已停用` }
  } else {
    row = await db
      .get<{ id: number; name: string; model_name: string; api_key: string; base_url: string }>(
        "SELECT id, name, model_name, api_key, base_url FROM ai_configs WHERE enabled = 1 AND api_key != '' ORDER BY id LIMIT 1",
      )
    if (!row) return { cfg: null, error: '未配置可用的 AI 配置 — 请先在「AI配置」页添加' }
  }
  if (row.base_url.includes('/apps/')) {
    return { cfg: null, error: `AI 配置「${row.name}」为 DashScope 应用地址, 市场监控需要 OpenAI 兼容接口 (chat/completions)` }
  }
  return { cfg: row, error: '' }
}

async function writeInAppNotification(db: Db, title: string, message: string, link: string): Promise<void> {
  const users = await db.all<{ id: number }>('SELECT id FROM users WHERE is_active = 1')
  for (const u of users) {
    const inserted = await db
      .run('INSERT INTO in_app_notifications (user_id, type, title, message, read, link) VALUES (?, ?, ?, ?, 0, ?)', [
        u.id,
        'monitor',
        title.slice(0, 255),
        message,
        link,
      ])
      .catch((e: any) => {
        console.error(`[monitor] 站内通知写入失败: ${e?.message || e}`)
        return null
      })
    if (inserted) {
      await db
        .run(
          `INSERT INTO user_notification_state (user_id, total, unread) VALUES (?, 1, 1)
           ON CONFLICT(user_id) DO UPDATE SET total = total + 1, unread = unread + 1, updated_at = CURRENT_TIMESTAMP`,
          [u.id],
        )
        .catch((e: any) => console.error(`[monitor] 通知未读计数更新失败: ${e?.message || e}`))
    }
  }
}

/** 通知推送: 站内通知中心 + 任务绑定的通知渠道 (渠道发送失败落系统日志)。 */
async function sendMonitorNotification(db: Db, task: MonitorTaskRow, title: string, lines: string[], link: string): Promise<void> {
  const text = [title, '', ...lines, '', `任务: ${task.name} · 关键词: ${task.keyword}`, `时间: ${fmtNowBj()}`].join('\n')
  await writeInAppNotification(db, title, text, link)
  const ids = parseJsonArray(task.notify_channel_ids)
  if (!ids.length) return
  const channels = await db
    .all<{ id: number; name: string; type: string; config: string }>(
      `SELECT id, name, type, config FROM notification_channels WHERE enabled = 1 AND id IN (${ids.map(() => '?').join(',')})`,
      ids,
    )
  for (const ch of channels) {
    const r = await sendChannelMessage(ch, text)
    if (!r.sent) {
      await db
        .run("INSERT INTO system_logs (level, module, message) VALUES ('WARN', 'monitor', ?)", [
          `通知渠道「${ch.name}」(${ch.type}) 发送失败 [market monitor]: ${r.error}`,
        ])
        .catch((e: any) => console.error(`[monitor] 渠道发送失败日志写入异常: ${e?.message || e}`))
    }
  }
}

async function logSystem(db: Db, level: 'INFO' | 'WARN' | 'ERROR', message: string): Promise<void> {
  await db.run('INSERT INTO system_logs (level, module, message) VALUES (?, ?, ?)', [level, 'monitor', message.slice(0, 1000)]).catch((e: any) => {
    console.error(`[monitor] 系统日志写入失败: ${e?.message || e}`)
  })
}

async function expireStaleRuns(db: Db): Promise<void> {
  const cutoff = iso(Date.now() - RUN_MAX_MS)
  const r = await db
    .run(`UPDATE monitor_runs SET status = 'failed', error = '执行超时 (超过 60 分钟未完成, 已自动终止)', finished_at = ?
         WHERE status = 'running' AND started_at < ?`, [nowIso(), cutoff])
    .catch((e: any) => {
      console.error(`[monitor] 超时运行清理失败: ${e?.message || e}`)
      return null
    })
  if (r && Number(r.changes) > 0) console.warn(`[monitor] 已终止 ${Number(r.changes)} 个超时的监控运行`)
  await db
    .run(`UPDATE monitor_tasks SET is_running = 0
          WHERE is_running = 1 AND NOT EXISTS (SELECT 1 FROM monitor_runs r WHERE r.task_id = monitor_tasks.id AND r.status IN ('queued', 'running'))`)
    .catch((e: any) => console.error(`[monitor] 任务运行标记回收失败: ${e?.message || e}`))
}

async function enqueueDueTasks(db: Db): Promise<void> {
  const now = nowIso()
  const due = await db
    .all<MonitorTaskRow>(
      `SELECT id FROM monitor_tasks
       WHERE enabled = 1 AND is_running = 0 AND cron != '' AND next_run_at IS NOT NULL AND next_run_at <= ?
         AND (paused_until IS NULL OR paused_until = '' OR paused_until <= ?)
       ORDER BY next_run_at LIMIT ?`,
      [now, now, TICK_START_LIMIT],
    )
  for (const task of due) {
    const claim = await db
      .run('UPDATE monitor_tasks SET is_running = 1, updated_at = ? WHERE id = ? AND is_running = 0', [now, task.id])
    if (!claim || Number(claim.changes) !== 1) continue
    await db
      .run("INSERT INTO monitor_runs (task_id, trigger_type, status, started_at) VALUES (?, 'schedule', 'queued', ?)", [task.id, now])
      .catch((e: any) => console.error(`[monitor] 任务 ${task.id} 定时运行入队失败: ${e?.message || e}`))
  }
}

interface AdvanceOutcome {
  finished: boolean
  waitMs: number
}

/** 运行统计解析: 库内默认值 '{}' 或历史缺字段均补齐全量计数字段。 */
function parseStats(text: string | null | undefined): RunStats {
  const parsed = parseJson<Partial<RunStats>>(text, {})
  return {
    found: Number(parsed.found) || 0,
    new_items: Number(parsed.new_items) || 0,
    analyzed: Number(parsed.analyzed) || 0,
    recommended: Number(parsed.recommended) || 0,
    failed: Number(parsed.failed) || 0,
    total_results: Number(parsed.total_results) || 0,
    errors: Array.isArray(parsed.errors) ? parsed.errors.map((e) => String(e)) : [],
  }
}

function pushError(stats: RunStats, message: string): void {
  stats.errors.push(String(message).slice(0, 300))
  if (stats.errors.length > MAX_ERRORS_KEPT) stats.errors.shift()
}

async function saveRunProgress(db: Db, run: RunRow, patch: Record<string, unknown>, delayMs?: [number, number]): Promise<void> {
  const sets: string[] = []
  const params: unknown[] = []
  for (const [k, v] of Object.entries(patch)) {
    sets.push(`${k} = ?`)
    params.push(v)
  }
  sets.push('not_before = ?')
  params.push(delayMs ? iso(Date.now() + randomBetween(delayMs)) : null)
  params.push(run.id)
  const r = await db.run(`UPDATE monitor_runs SET ${sets.join(', ')} WHERE id = ? AND status = 'running'`, params)
  if (r && Number(r.changes) === 0) console.warn(`[monitor] 运行 #${run.id} 状态已变化, 跳过进度写回`)
}

async function searchStep(db: Db, ctx: RunContext, run: RunRow): Promise<AdvanceOutcome> {
  ctx.useAccount(run.pages_done)
  // 增量抓取: 已入库最大页 + 1 开始, 库中总页数不超过任务 max_pages (无 schema 变更外的持久状态)
  const maxPage = await db
    .get<{ mp: number }>('SELECT MAX(page_no) AS mp FROM monitor_results WHERE task_id = ?', [ctx.task.id])
    .catch((e: any) => {
      console.error(`[monitor] 任务 ${ctx.task.id} 已入库页数查询失败: ${e?.stack || e}`)
      return null
    })
  const page = Math.max(Number(maxPage?.mp || 0), run.pages_done) + 1
  if (page > ctx.task.max_pages) {
    await saveRunProgress(db, run, { search_done: 1 })
    return { finished: false, waitMs: 0 }
  }
  let pg: Awaited<ReturnType<typeof fetchIdleSearch>>
  try {
    pg = await fetchIdleSearch(ctx.cookieStr, ctx.task.keyword, page, { filter: ctx.filter, transport: ctx.transport() })
  } catch (e: any) {
    pg = { items: [], nextPage: false, totalCount: 0, retMsg: `搜索请求异常: ${e?.message || e}`, finalCookieStr: ctx.cookieStr }
  }
  await ctx.rotateCookie(pg.finalCookieStr)
  if (pg.retMsg) {
    await failRun(db, ctx, run, `第 ${page} 页搜索失败: ${pg.retMsg}`)
    return { finished: true, waitMs: 0 }
  }
  const seen = new Set<string>()
  await db.transaction(async () => {
    for (const it of pg.items) {
      if (!it.item_id || seen.has(it.item_id)) continue
      seen.add(it.item_id)
      const price = parsePriceValue(it.price)
      if (price !== null) {
        await db.run(
          `INSERT INTO monitor_price_snapshots (task_id, run_id, item_id, title, price, snapshot_day, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(task_id, run_id, item_id) DO NOTHING`,
          [ctx.task.id, run.id, it.item_id, it.title || '', price, nowIso().slice(0, 10), nowIso()],
        )
      }
      // 搜索命中直接入库 (UNIQUE(task_id,item_id) 去重): 冲突仅刷新在售信息, 不触碰
      // 人工标识 (review_status/status) 与 AI 分析结果 (analysis_status/analysis 等)
      await db.run(
        `INSERT INTO monitor_results
           (task_id, item_id, run_id, title, price, price_display, original_price, want_count, area, seller_nick,
            seller_id, pic_url, link, publish_time, tags, page_no, analysis_status, review_status, status, first_seen_at, last_seen_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', '', 'active', ?, ?)
         ON CONFLICT(task_id, item_id) DO UPDATE SET
           last_seen_at = excluded.last_seen_at, run_id = excluded.run_id, want_count = excluded.want_count,
           price = excluded.price, price_display = excluded.price_display, original_price = excluded.original_price`,
        [
          ctx.task.id,
          it.item_id,
          run.id,
          String(it.title || ''),
          price,
          String(it.price || ''),
          String(it.original_price || ''),
          Number(String(it.want_count || '0').replace(/[^\d]/g, '')) || 0,
          String(it.area || ''),
          String(it.seller_nick || ''),
          String(it.seller_id || ''),
          String(it.pic_url || ''),
          itemWebLink(it.item_id),
          String(it.publish_time || ''),
          JSON.stringify(Array.isArray(it.tags) ? it.tags : []),
          page,
          nowIso(),
          nowIso(),
        ],
      )
    }
  })
  ctx.stats.found += pg.items.length
  ctx.stats.new_items += seen.size
  const total = await db
    .get<{ c: number }>('SELECT COUNT(*) AS c FROM monitor_results WHERE task_id = ?', [ctx.task.id])
    .catch((e: any) => {
      console.error(`[monitor] 任务 ${ctx.task.id} 结果总数查询失败: ${e?.stack || e}`)
      return null
    })
  ctx.stats.total_results = Number(total?.c || 0)
  const exhausted = !pg.nextPage || pg.items.length === 0
  await saveRunProgress(db, run, { pages_done: page, search_done: exhausted ? 1 : 0, stats: JSON.stringify(ctx.stats) }, PAGE_DELAY_MS)
  return { finished: false, waitMs: 0 }
}

async function buildPriceReference(db: Db, taskId: number, runId: number, itemId: string, currentPrice: number | null): Promise<Json> {
  const marketRows = await db
    .all<{ price: number }>('SELECT price FROM monitor_price_snapshots WHERE run_id = ? AND price IS NOT NULL', [runId])
  const since = iso(Date.now() - HISTORY_WINDOW_DAYS * 86_400_000).slice(0, 10)
  const historyRows = await db
    .all<{ price: number }>(
      `SELECT s.price FROM monitor_price_snapshots s
       JOIN (SELECT MAX(id) AS mid FROM monitor_price_snapshots WHERE task_id = ? AND snapshot_day >= ? GROUP BY item_id) l ON l.mid = s.id`,
      [taskId, since],
    )
  const itemRows = await db
    .all<{ price: number; created_at: string }>(
      'SELECT price, created_at FROM monitor_price_snapshots WHERE task_id = ? AND item_id = ? ORDER BY id',
      [taskId, itemId],
    )
  const market = summarizePrices(marketRows.map((r) => Number(r.price)))
  const history = summarizePrices(historyRows.map((r) => Number(r.price)))
  const itemPrices = itemRows.map((r) => Number(r.price)).filter((p) => Number.isFinite(p))
  return {
    当前搜索样本: market,
    历史价格概览: history,
    本商品价格位置: buildItemPriceContext(
      itemPrices,
      currentPrice,
      market.avg_price,
      itemRows[0]?.created_at || '',
      itemRows[itemRows.length - 1]?.created_at || '',
    ),
  }
}

function buildAiRecord(task: MonitorTaskRow, basic: Json, detail: Json, seller: Json, imageCount: number, priceRef: Json): Json {
  return {
    搜索关键字: task.keyword,
    任务名称: task.name,
    商品信息: {
      商品ID: String(basic.item_id || ''),
      商品标题: String(basic.title || detail.title || ''),
      当前售价: String(basic.price || ''),
      商品原价: String(basic.original_price || ''),
      '“想要”人数': basic.want_count ?? detail.want_count ?? '',
      浏览量: detail.browse_count ?? '',
      商品标签: Array.isArray(basic.tags) ? basic.tags : [],
      发货地区: String(basic.area || detail.location || ''),
      发布时间: String(basic.publish_time || ''),
      商品描述: String(detail.desc || ''),
      商品状态: String(detail.item_status || ''),
      商品图片数量: imageCount,
    },
    卖家信息: {
      卖家昵称: String(seller.nick || basic.seller_nick || ''),
      卖家个性签名: String(seller.introduction || ''),
      '卖家在售/已售商品数': seller.item_count ?? '',
      卖家收到的评价总数: seller.rate_count ?? '',
      卖家信用等级: String(seller.seller_credit_level || ''),
      买家信用等级: String(seller.buyer_credit_level || ''),
      卖家芝麻信用: String(detail.seller_credit || ''),
      卖家注册时长: String(detail.seller_reg_days || ''),
      作为卖家的好评数: seller.seller_total != null ? `${seller.seller_positive}/${seller.seller_total}` : '',
      作为卖家的好评率: String(seller.seller_rate || ''),
      作为买家的好评数: seller.buyer_total != null ? `${seller.buyer_positive}/${seller.buyer_total}` : '',
      作为买家的好评率: String(seller.buyer_rate || ''),
      卖家发布的商品列表: Array.isArray(seller.items) ? seller.items : [],
      卖家收到的评价列表: Array.isArray(seller.ratings) ? seller.ratings : [],
    },
    价格参考: priceRef,
  }
}

/** AI 分析队列行 (monitor_results 中 analysis_status='pending' 且未人工标识的商品)。 */
interface ResultQueueRow {
  id: number
  item_id: string
  title: string
  price_display: string
  original_price: string
  want_count: number
  area: string
  seller_nick: string
  pic_url: string
  publish_time: string
  tags: string
}

async function analyzeStep(db: Db, ctx: RunContext, run: RunRow, item: ResultQueueRow): Promise<{ ok: boolean; error: string }> {
  const basic: Json = {
    item_id: item.item_id,
    title: item.title,
    price: item.price_display,
    original_price: item.original_price,
    want_count: item.want_count,
    area: item.area,
    seller_nick: item.seller_nick,
    pic_url: item.pic_url,
    publish_time: item.publish_time,
    tags: parseJson<string[]>(item.tags, []),
  }
  const d = await fetchWithAccountRetry(ctx, `商品 ${item.item_id} 详情`, () => fetchMonitorDetail(db, ctx.cookieStr, item.item_id))
  await ctx.rotateCookie(d.cookieStr)
  // 详情失败即失败: 无详情数据 AI/关键词判定无意义, 由调用方记录失败并继续队列
  if (!d.ok) return { ok: false, error: d.error }
  const detail: Json = d.detail
  let seller: Json = {}
  const s = await fetchWithAccountRetry(ctx, `商品 ${item.item_id} 卖家主页`, () => fetchSellerProfile(db, ctx.cookieStr, String(detail.seller_id || '')))
  await ctx.rotateCookie(s.cookieStr)
  // 卖家主页为增强信息: 单项失败不阻塞分析, 与原链路一致
  if (s.ok) seller = s.seller
  const priceRef = await buildPriceReference(db, ctx.task.id, run.id, item.item_id, parsePriceValue(basic.price))
  let analysis: Json
  if (ctx.task.decision_mode === 'keyword') {
    analysis = evaluateKeywordRules(parseJsonArray(ctx.task.keyword_rules), buildSearchText(detail, seller))
  } else {
    const { cfg, error } = await resolveAiConfig(db, Number(ctx.task.ai_config_id) || 0)
    if (!cfg) {
      analysis = { analysis_source: 'ai', is_recommended: false, reason: error, risk_tags: [], score: 0, keyword_hit_count: 0, error }
    } else {
      const images = ctx.task.analyze_images ? await downloadImages(Array.isArray(detail.image_urls) ? detail.image_urls : [], ctx.settings.maxImages) : []
      const outcome = await analyzeWithAi(cfg, {
        systemPrompt: ctx.systemPrompt,
        record: buildAiRecord(ctx.task, basic, detail, seller, images.length, priceRef),
        images,
      })
      analysis = outcome.analysis
      if (outcome.error) {
        pushError(ctx.stats, `商品 ${item.item_id}: ${outcome.error}`)
        await logSystem(db, 'WARN', `市场监控「${ctx.task.name}」商品 ${item.item_id} ${outcome.error}`)
      }
    }
  }
  const recommended = analysis.is_recommended === true
  const price = parsePriceValue(basic.price)
  const tags = Array.isArray(analysis.risk_tags) ? analysis.risk_tags.map((t: unknown) => String(t)) : []
  const matched = Array.isArray(analysis.matched_keywords) ? analysis.matched_keywords.map((t: unknown) => String(t)) : []
  // 只更新 AI 判定字段与分析状态; review_status/status (人工标识) 与 page_no 不在此列, 永不覆盖
  await db.run(
    `UPDATE monitor_results SET
       run_id = ?, title = ?, price = ?, price_display = ?, original_price = ?, want_count = ?, area = ?,
       seller_nick = ?, seller_id = ?, pic_url = ?, publish_time = ?, tags = ?, detail = ?, seller = ?,
       price_ref = ?, is_recommended = ?, analysis_source = ?, score = ?, reason = ?, risk_tags = ?,
       analysis = ?, analysis_status = 'analyzed', last_seen_at = ?
     WHERE id = ? AND task_id = ?`,
    [
      run.id,
      String(basic.title || detail.title || ''),
      price,
      String(basic.price || ''),
      String(basic.original_price || ''),
      Number(basic.want_count) || 0,
      String(basic.area || ''),
      String(seller.nick || basic.seller_nick || ''),
      String(detail.seller_id || basic.seller_id || ''),
      String(basic.pic_url || ''),
      String(basic.publish_time || ''),
      JSON.stringify(Array.isArray(basic.tags) ? basic.tags : []),
      JSON.stringify({ ...basic, ...detail }),
      JSON.stringify(seller),
      JSON.stringify(priceRef),
      recommended ? 1 : 0,
      String(analysis.analysis_source || ''),
      Number(analysis.score) || 0,
      String(analysis.reason || ''),
      JSON.stringify(tags),
      JSON.stringify({ ...analysis, matched_keywords: matched }),
      nowIso(),
      item.id,
      ctx.task.id,
    ],
  )
  ctx.stats.analyzed += 1
  if (recommended && !ctx.manual) {
    ctx.stats.recommended += 1
    const rate = seller.seller_rate ? ` (卖家好评率 ${seller.seller_rate})` : ''
    await sendMonitorNotification(
      db,
      ctx.task,
      `🎯 市场监控发现推荐商品 · ${ctx.task.name}`,
      [
        `商品: ${String(basic.title || detail.title || '').slice(0, 120)}`,
        `价格: ${String(basic.price || '')}${basic.original_price ? ` (原价 ${basic.original_price})` : ''}`,
        `卖家: ${String(seller.nick || basic.seller_nick || '未知')}${rate}`,
        `地区: ${String(basic.area || '未知')}`,
        `判定: ${String(analysis.reason || '')}`,
        tags.length ? `风险提示: ${tags.join(' / ')}` : '',
        `链接: ${itemShareLink(item.item_id)}`,
      ].filter(Boolean),
      `/monitor/results?task_id=${ctx.task.id}`,
    )
  }
  return { ok: true, error: '' }
}

/** 分析队列步: 取「未分析且未人工标识」的商品逐件处理 (走 idx_monitor_results_queue 索引, 每次 1 行)。 */
async function itemStep(db: Db, ctx: RunContext, run: RunRow): Promise<AdvanceOutcome> {
  const item = await db
    .get<ResultQueueRow>(
      `SELECT id, item_id, title, price_display, original_price, want_count, area, seller_nick, pic_url, publish_time, tags
       FROM monitor_results
       WHERE task_id = ? AND analysis_status = 'pending' AND review_status = '' AND status != 'hidden'
       ORDER BY id LIMIT 1`,
      [ctx.task.id],
    )
  if (!item) {
    await finishRun(db, ctx, run)
    return { finished: true, waitMs: 0 }
  }
  ctx.useAccount(run.id + item.id)
  if (!ctx.currentAccount) {
    await failRun(db, ctx, run, `闲鱼风控拦截: 全部 ${ctx.poolSize} 个启用账号均不可用, 终止本轮运行`)
    return { finished: true, waitMs: 0 }
  }
  const outcome = await analyzeStep(db, ctx, run, item)
  if (!outcome.ok) {
    if (isRiskControlError(outcome.error) && ctx.riskBlockedAccounts.size >= ctx.poolSize) {
      await failRun(db, ctx, run, `闲鱼风控拦截 (商品 ${item.item_id}): 全部 ${ctx.poolSize} 个启用账号均失败 — ${outcome.error}`)
      return { finished: true, waitMs: 0 }
    }
    ctx.stats.failed += 1
    pushError(ctx.stats, `商品 ${item.item_id}: ${outcome.error}`)
    await logSystem(db, 'WARN', `市场监控「${ctx.task.name}」商品 ${item.item_id}: ${outcome.error}`)
  }
  await saveRunProgress(db, run, { stats: JSON.stringify(ctx.stats) }, ITEM_DELAY_MS)
  return { finished: false, waitMs: 0 }
}

async function finishRun(db: Db, ctx: RunContext, run: RunRow): Promise<void> {
  const done = await db.run("UPDATE monitor_runs SET status = 'done', stats = ?, finished_at = ?, not_before = NULL WHERE id = ? AND status = 'running'", [
    JSON.stringify(ctx.stats),
    nowIso(),
    run.id,
  ])
  if (!done || Number(done.changes) !== 1) return
  await db.run(`UPDATE monitor_tasks SET is_running = 0, last_run_at = ?, last_error = ?, consecutive_failures = 0, next_run_at = ?, updated_at = ?
                WHERE id = ? AND is_running = 1
                  AND NOT EXISTS (SELECT 1 FROM monitor_runs r WHERE r.task_id = monitor_tasks.id AND r.status IN ('queued', 'running'))`, [
    nowIso(),
    '',
    nextRunIso(ctx.task.cron),
    nowIso(),
    ctx.task.id,
  ])
  await logSystem(
    db,
    'INFO',
    `市场监控「${ctx.task.name}」运行完成: 搜索 ${ctx.stats.found} 件, 新商品 ${ctx.stats.new_items}, 分析 ${ctx.stats.analyzed}, 推荐 ${ctx.stats.recommended}, 失败 ${ctx.stats.failed}`,
  )
}

async function failRun(db: Db, ctx: RunContext, run: RunRow, message: string): Promise<void> {
  const failed = await db.run("UPDATE monitor_runs SET status = 'failed', error = ?, stats = ?, finished_at = ?, not_before = NULL WHERE id = ? AND status = 'running'", [
    message.slice(0, 1000),
    JSON.stringify(ctx.stats),
    nowIso(),
    run.id,
  ])
  if (!failed || Number(failed.changes) !== 1) return
  pushError(ctx.stats, message)
  const failures = Number(ctx.task.consecutive_failures || 0) + 1
  const paused = failures >= ctx.settings.failureThreshold ? iso(Date.now() + ctx.settings.failurePauseSeconds * 1000) : ctx.task.paused_until
  await db.run(
    `UPDATE monitor_tasks SET is_running = 0, last_run_at = ?, last_error = ?, consecutive_failures = ?, paused_until = ?, next_run_at = ?, updated_at = ?
     WHERE id = ? AND is_running = 1
       AND NOT EXISTS (SELECT 1 FROM monitor_runs r WHERE r.task_id = monitor_tasks.id AND r.status IN ('queued', 'running'))`,
    [nowIso(), message.slice(0, 1000), failures, paused, nextRunIso(ctx.task.cron), nowIso(), ctx.task.id],
  )
  ctx.task.consecutive_failures = failures
  await logSystem(db, 'WARN', `市场监控「${ctx.task.name}」运行失败 (${failures}/${ctx.settings.failureThreshold}): ${message}`)
  if (paused && paused !== ctx.task.paused_until) {
    await sendMonitorNotification(
      db,
      ctx.task,
      `⚠️ 市场监控任务已暂停 · ${ctx.task.name}`,
      [
        `原因: ${message.slice(0, 300)}`,
        `连续失败: ${failures}/${ctx.settings.failureThreshold} 次`,
        `暂停至: ${fmtBj(new Date(paused).getTime())} (北京时间)`,
        '处理: 修复问题 (如账号 Cookie 失效请重新扫码登录) 后手动运行即可解除暂停',
      ],
      `/monitor?task_id=${ctx.task.id}`,
    )
  }
}

interface RunContext {
  task: MonitorTaskRow
  settings: MonitorSettings
  filter: IdleSearchFilter
  systemPrompt: string
  stats: RunStats
  cookieStr: string
  currentAccount: { id: string; value: string } | null
  poolSize: number
  triedAccounts: Set<string>
  riskBlockedAccounts: Set<string>
  useAccount: (stepSeq: number) => void
  nextAccount: () => boolean
  transport: () => MtopTransport | undefined
  rotateCookie: (next: string) => Promise<void>
  /** 人工单件分析: 不发推荐通知、不写运行统计 */
  manual: boolean
}

async function fetchWithAccountRetry<T extends { ok: boolean; error: string; cookieStr: string }>(
  ctx: RunContext,
  label: string,
  call: () => Promise<T>,
): Promise<T> {
  let r = await call()
  while (!r.ok && isRiskControlError(r.error)) {
    await ctx.rotateCookie(r.cookieStr)
    if (ctx.currentAccount) ctx.riskBlockedAccounts.add(ctx.currentAccount.id)
    if (!ctx.nextAccount()) break
    console.warn(`[monitor] ${label} 触发风控, 切换账号 ${ctx.currentAccount?.id || '未知'} 重试`)
    await new Promise((resolve) => setTimeout(resolve, ACCOUNT_RETRY_DELAY_MS))
    r = await call()
  }
  return r
}

async function advanceRun(db: Db, run: RunRow, deadline: number): Promise<AdvanceOutcome> {
  const task = await db.get<MonitorTaskRow>('SELECT * FROM monitor_tasks WHERE id = ?', [run.task_id])
  if (!task) {
    await db.run("UPDATE monitor_runs SET status = 'failed', error = '任务已删除', finished_at = ? WHERE id = ?", [nowIso(), run.id])
    return { finished: true, waitMs: 0 }
  }
  const settings = await loadMonitorSettings(db)
  const stats = parseStats(run.stats)
  const pool = await resolveAccountPool(db, task.cookie_id)
  let accountIndex = 0
  const pickAvailable = (start: number, skip: Set<string>): number => {
    for (let step = 0; step < pool.length; step++) {
      const idx = (start + step) % pool.length
      if (!skip.has(pool[idx].id)) return idx
    }
    return -1
  }
  const ctx: RunContext = {
    task,
    settings,
    filter: buildTaskFilter(task),
    systemPrompt: buildSystemPrompt(settings.basePrompt, task.criteria || ''),
    stats,
    cookieStr: '',
    currentAccount: null,
    poolSize: pool.length,
    triedAccounts: new Set<string>(),
    riskBlockedAccounts: new Set<string>(),
    useAccount: (stepSeq: number) => {
      const idx = pickAvailable((run.id + stepSeq) % pool.length, ctx.riskBlockedAccounts)
      ctx.triedAccounts.clear()
      if (idx < 0) {
        accountIndex = 0
        ctx.currentAccount = null
        ctx.cookieStr = ''
        return
      }
      accountIndex = idx
      const cur = pool[idx]
      ctx.currentAccount = cur
      ctx.cookieStr = cur.value
      ctx.triedAccounts.add(cur.id)
    },
    manual: false,
    nextAccount: () => {
      const skip = new Set([...ctx.riskBlockedAccounts, ...ctx.triedAccounts])
      const idx = pickAvailable(accountIndex + 1, skip)
      if (idx < 0) return false
      accountIndex = idx
      ctx.currentAccount = pool[idx]
      ctx.cookieStr = pool[idx].value
      ctx.triedAccounts.add(pool[idx].id)
      return true
    },
    transport: () => undefined,
    rotateCookie: async () => {},
  }
  if (!pool.length) {
    await failRun(db, ctx, run, '无可用账号 Cookie — 搜索需要登录态, 请先在「账号管理」添加并启用闲鱼账号')
    return { finished: true, waitMs: 0 }
  }
  ctx.useAccount(0)
  if (await isRemoteProxyServing(db)) ctx.transport = () => taskChannelTransport(db, 15_000)
  ctx.rotateCookie = async (next: string) => {
    const cur = ctx.currentAccount
    if (!cur || !next || next === cur.value) return
    const updated = await persistCookieRotation(db, cur.id, cur.value, next)
    cur.value = updated
    ctx.cookieStr = updated
  }
  if (run.not_before && Date.parse(run.not_before) > Date.now()) {
    return { finished: false, waitMs: Date.parse(run.not_before) - Date.now() }
  }
  try {
    while (Date.now() < deadline) {
      const outcome = run.search_done ? await itemStep(db, ctx, run) : await searchStep(db, ctx, run)
      if (outcome.finished) return outcome
      const fresh = await db.get<RunRow>('SELECT id, task_id, trigger_type, status, pages_done, search_done, not_before, stats FROM monitor_runs WHERE id = ?', [run.id])
      if (!fresh || fresh.status !== 'running') return { finished: true, waitMs: 0 }
      Object.assign(run, fresh)
      // 步间人化延迟: 预算充裕 (内置引擎单次跑完整轮) 时原地等待后续跑; 预算紧张 (代理 tick) 时
      // 把等待时长交还调用方, 由其按 wait_ms 安排下一次推进
      const waitMs = run.not_before ? Date.parse(run.not_before) - Date.now() : 0
      if (waitMs > 0) {
        if (Date.now() + waitMs < deadline) {
          await new Promise((resolve) => setTimeout(resolve, waitMs))
        } else {
          return { finished: false, waitMs }
        }
      }
    }
  } catch (e: any) {
    if (isTransientDbError(e)) {
      console.error(`[monitor] 运行 #${run.id} 遇到暂时性数据库不可用, 保留运行并退避重试: ${e?.stack || e}`)
      await db.run("UPDATE monitor_runs SET not_before = ? WHERE id = ? AND status = 'running'", [iso(Date.now() + D1_TRANSIENT_RETRY_MS), run.id])
        .catch((err: any) => console.error(`[monitor] 运行 #${run.id} 退避时间写回失败: ${err?.stack || err}`))
      return { finished: false, waitMs: D1_TRANSIENT_RETRY_MS }
    }
    console.error(`[monitor] 运行 #${run.id} 推进异常: ${e?.stack || e}`)
    await failRun(db, ctx, run, `运行异常: ${e?.message || e}`).catch((err: any) => console.error(`[monitor] 运行 #${run.id} 失败落库异常: ${err?.message || err}`))
    return { finished: true, waitMs: 0 }
  }
  return { finished: false, waitMs: 0 }
}

/**
 * 推进一轮监控: 入队到期任务 → 启动排队运行 → 在预算内推进运行中的运行。
 * 进程内互斥 + 运行行租约 (lease_until) 保证同一运行同一时刻只有一个推进器。
 */
export async function monitorTick(budgetMs: number): Promise<MonitorTickResult> {
  const result: MonitorTickResult = { started: 0, advanced: 0, running: false, wait_ms: 0 }
  if (tickInProgress) return result
  tickInProgress = true
  try {
    const db = await getDb()
    const deadline = Date.now() + budgetMs
    if (Math.random() < HISTORY_CLEANUP_CHANCE) await cleanupMonitorHistory(db)
    await expireStaleRuns(db)
    // 免费层 D1 额度保护: 达到 80% 时不再启动新运行, 已运行任务继续推进收尾
    const quotaGuard = await isD1QuotaNearLimit(db)
    if (quotaGuard) {
      const day = new Date().toISOString().slice(0, 10)
      if (quotaWarnDay !== day) {
        quotaWarnDay = day
        console.warn('[monitor] 当日 D1 免费额度已使用 80%, 暂停启动新监控任务, 已运行任务继续收尾')
      }
    } else {
      await enqueueDueTasks(db)
    }
    const queued = quotaGuard
      ? []
      : await db
        .all<RunRow>("SELECT id, task_id FROM monitor_runs WHERE status = 'queued' ORDER BY id LIMIT ?", [TICK_START_LIMIT])
    for (const q of queued) {
      const claimed = await db
        .run("UPDATE monitor_runs SET status = 'running', started_at = ? WHERE id = ? AND status = 'queued'", [nowIso(), q.id])
      if (claimed && Number(claimed.changes) === 1) result.started += 1
    }
    while (Date.now() < deadline) {
      const run = await db
        .get<RunRow>("SELECT id, task_id, trigger_type, status, pages_done, search_done, not_before, stats FROM monitor_runs WHERE status = 'running' ORDER BY id LIMIT 1")
      if (!run) break
      const lease = await db
        .run('UPDATE monitor_runs SET lease_until = ? WHERE id = ? AND (lease_until IS NULL OR lease_until < ?)', [
          iso(Date.now() + LEASE_MS),
          run.id,
          nowIso(),
        ])
      if (!lease || Number(lease.changes) !== 1) break
      try {
        const outcome = await advanceRun(db, run, deadline)
        result.advanced += 1
        if (!outcome.finished) {
          result.running = true
          result.wait_ms = outcome.waitMs
          if (outcome.waitMs > 0 || Date.now() >= deadline) break
        }
      } finally {
        await db.run('UPDATE monitor_runs SET lease_until = NULL WHERE id = ?', [run.id]).catch((e: any) => console.error(`[monitor] 运行 #${run.id} 租约释放失败: ${e?.message || e}`))
      }
    }
  } finally {
    tickInProgress = false
  }
  return result
}

/**
 * 人工单件 AI 分析 (监控结果页手动触发): 详情 → 卖家主页 → AI/关键词判定 → 更新结果行。
 * 与自动队列同一套 analyzeStep 逻辑, manual=true 不发推荐通知; 不改变人工标识。
 */
export async function runManualAnalysis(
  taskId: number,
  resultId: number,
): Promise<{ ok: boolean; error: string; analysis?: Json }> {
  const db = await getDb()
  const row = await db
    .get<ResultQueueRow & { task_id: number; review_status: string }>(
      'SELECT id, task_id, item_id, title, price_display, original_price, want_count, area, seller_nick, pic_url, publish_time, tags, review_status FROM monitor_results WHERE id = ? AND task_id = ?',
      [resultId, taskId],
    )
    .catch((e: any) => {
      console.error(`[monitor] 手动分析读取结果 #${resultId} 失败: ${e?.stack || e}`)
      return null
    })
  if (!row) return { ok: false, error: '监控结果不存在' }
  if (row.review_status) {
    return { ok: false, error: `商品已被人工标识为「${row.review_status === 'rejected' ? '不推荐' : '推荐'}」, 请先取消标识后再分析` }
  }
  const task = await db.get<MonitorTaskRow>('SELECT * FROM monitor_tasks WHERE id = ?', [row.task_id])
  if (!task) return { ok: false, error: '监控任务不存在' }
  const settings = await loadMonitorSettings(db)
  const pool = await resolveAccountPool(db, task.cookie_id)
  if (!pool.length) return { ok: false, error: '无可用账号 Cookie — 请先在「账号管理」添加并启用闲鱼账号' }
  let accountIndex = 0
  const pickAvailable = (start: number, skip: Set<string>): number => {
    for (let step = 0; step < pool.length; step++) {
      const idx = (start + step) % pool.length
      if (!skip.has(pool[idx].id)) return idx
    }
    return -1
  }
  const ctx: RunContext = {
    task,
    settings,
    filter: buildTaskFilter(task),
    systemPrompt: buildSystemPrompt(settings.basePrompt, task.criteria || ''),
    stats: parseStats('{}'),
    cookieStr: '',
    currentAccount: null,
    poolSize: pool.length,
    triedAccounts: new Set<string>(),
    riskBlockedAccounts: new Set<string>(),
    useAccount: (stepSeq: number) => {
      const idx = pickAvailable(stepSeq % pool.length, ctx.riskBlockedAccounts)
      ctx.triedAccounts.clear()
      if (idx < 0) {
        ctx.currentAccount = null
        ctx.cookieStr = ''
        return
      }
      accountIndex = idx
      const cur = pool[idx]
      ctx.currentAccount = cur
      ctx.cookieStr = cur.value
      ctx.triedAccounts.add(cur.id)
    },
    nextAccount: () => {
      const skip = new Set([...ctx.riskBlockedAccounts, ...ctx.triedAccounts])
      const idx = pickAvailable(accountIndex + 1, skip)
      if (idx < 0) return false
      accountIndex = idx
      const cur = pool[idx]
      ctx.currentAccount = cur
      ctx.cookieStr = cur.value
      ctx.triedAccounts.add(cur.id)
      return true
    },
    transport: () => undefined,
    rotateCookie: async (next: string) => {
      const cur = ctx.currentAccount
      if (!cur || !next || next === cur.value) return
      const updated = await persistCookieRotation(db, cur.id, cur.value, next)
      cur.value = updated
      ctx.cookieStr = updated
    },
    manual: true,
  }
  ctx.useAccount(resultId)
  const run = { id: 0, task_id: task.id, trigger_type: 'manual', status: 'running', pages_done: 0, search_done: 1, not_before: null, stats: '{}' } as RunRow
  const outcome = await analyzeStep(db, ctx, run, row)
  if (!outcome.ok) return outcome
  const updated = await db
    .get<{ analysis: string }>('SELECT analysis FROM monitor_results WHERE id = ?', [resultId])
    .catch((e: any) => {
      console.error(`[monitor] 手动分析读取分析结果 #${resultId} 失败: ${e?.stack || e}`)
      return null
    })
  return { ok: true, error: '', analysis: parseJson<Json>(updated?.analysis || '{}', {}) }
}

/** 手动运行: 入队一次运行并清除失败暂停 (Node 模式下立即在后台推进一轮)。 */
export async function queueManualRun(taskId: number): Promise<{ queued: boolean; message: string }> {  const db = await getDb()
  const task = await db.get<MonitorTaskRow>('SELECT * FROM monitor_tasks WHERE id = ?', [taskId])
  if (!task) throw new Error('监控任务不存在')
  const next = task.cron ? nextCronTime(task.cron, new Date()) : null
  const claim = await db
    .run('UPDATE monitor_tasks SET is_running = 1, paused_until = NULL, consecutive_failures = 0, next_run_at = ?, updated_at = ? WHERE id = ? AND is_running = 0', [
      next ? next.toISOString() : null,
      nowIso(),
      taskId,
    ])
  if (!claim || Number(claim.changes) !== 1) return { queued: false, message: '任务正在运行中, 请等待当前运行结束' }
  const triggerType = task.cron ? 'schedule' : 'manual'
  await db.run('INSERT INTO monitor_runs (task_id, trigger_type, status, started_at) VALUES (?, ?, ?, ?)', [taskId, triggerType, 'queued', nowIso()])
  return { queued: true, message: '已加入执行队列' }
}

/** 停止当前运行与定时调度 (保留 cron 配置), 再次点击「立即运行」才恢复定时调度。 */
export async function stopTaskRun(taskId: number): Promise<{ stopped: boolean }> {
  const db = await getDb()
  const task = await db.get<{ id: number; name: string }>('SELECT id, name FROM monitor_tasks WHERE id = ?', [taskId])
  if (!task) throw new Error('监控任务不存在')
  const runs = await db.all<{ id: number }>("SELECT id FROM monitor_runs WHERE task_id = ? AND status IN ('queued', 'running')", [taskId])
  const message = '已手动停止运行'
  const at = nowIso()
  for (const r of runs) {
    await db.run(
      "UPDATE monitor_runs SET status = 'failed', error = ?, finished_at = ?, not_before = NULL, lease_until = NULL WHERE id = ? AND status IN ('queued', 'running')",
      [message, at, r.id],
    )
  }
  await db.run('UPDATE monitor_tasks SET next_run_at = NULL, is_running = 0, updated_at = ? WHERE id = ?', [at, taskId])
  await logSystem(db, 'INFO', `市场监控「${task.name}」已停止运行与定时调度`)
  return { stopped: true }
}
