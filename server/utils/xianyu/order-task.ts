/**
 * xianyu/order-task — 代理模式任务分发 (后台 → engine_tasks 表 → 代理执行 → 结果回报)。
 *
 * 背景: Cloudflare Pages 出口到闲鱼 mtop 网关 (h5api.m.goofish.com) 被墙, 且代理部署
 * 形态为"主动外呼后台、无公网入站端口" — 后台无法直连代理, 代理也无法被直连。
 * 一切"需要可达闲鱼的机器执行"的工作 (订单拉取 / 手动发送消息 / 付款拉单兜底) 都以
 * 任务行中转: 后台写任务 (pending) → 代理轮询领取 (running) → 本地执行 →
 * events task_result 回报 (done/failed) → 后台轮询行状态取回结果。
 *
 * 为什么不用"后台直连代理 HTTP 透传": 代理部署在面板/内网机器 (无需公网入站是部署
 * 硬约束), CF 后台到代理不连通; 任务通道是等价的透传通道 (代理 3s 任务轮询, 实测
 * 写任务→回报→取回全程 ~1.6s), 且天然幂等可重试。
 *
 * CF serverless 同一动因 (与扫码登录会话落库 qr_login_sessions 相同): 任务行落库,
 * 跨实例/多进程可见, 内存队列不可用。
 */
import type { MtopTransport, SellerOrderItem, SellerOrderItemFull } from './mtop'
import { fetchSellerOrders, fetchSellerOrdersFull } from './mtop'
import { persistCookieRotation } from './cookie-store'
import { parseLosslessJson } from './lossless-json'
import { getDb } from '../db'

export interface ProxyOrdersResult {
  items: SellerOrderItem[]
  errors: string[]
  /** 任务通道是否参与 (代理模式 true); 调用方用于区分直连失败与代理失败。 */
  viaProxy: boolean
}

export interface ProxyTaskResult {
  ok: boolean
  /** 代理回报的业务数据 (done 时解析 result JSON)。 */
  data: Record<string, any>
  /** 失败/超时原因 (errors[0] 可透出到接口响应)。 */
  errors: string[]
}

/** 当前生效引擎是否为独立代理 (非内置)。代理模式下闲鱼 mtop 直连不可用, 必须走任务通道。 */
export async function isProxyEngineMode(db: Awaited<ReturnType<typeof getDb>>): Promise<boolean> {
  try {
    const row = await db.get<{ slug: string }>('SELECT slug FROM engines WHERE is_active = 1 LIMIT 1')
    return !!row && String(row.slug) !== 'builtin'
  } catch {
    return false
  }
}

/**
 * (v2.2.7) 全量订单同步专用分流判断: 代理必须「启用且活跃」才走任务通道。
 *
 * 为什么与 isProxyEngineMode 不同: 后台停用 (enabled=0) 的代理心跳可能仍短暂置
 * is_active=1, 但 /api/engine/tasks 领取端点对停用引擎一律 403 拒绝 — 任务永远无人
 * 领取, 逐页等待全部超时 (图 1 现场实锤: "任务通道整体时间预算耗尽")。
 * 本判断只供全量订单同步分流使用; 既有 isProxyEngineMode (自动发货付款拉单兑底/
 * 引擎监听/一键同步) 保持原语义零改动, 自动发货链路不受任何影响。
 */
export async function isProxySyncChannelReady(db: Awaited<ReturnType<typeof getDb>>): Promise<boolean> {
  try {
    const row = await db.get<{ slug: string }>(
      "SELECT slug FROM engines WHERE is_active = 1 AND enabled = 1 AND slug != 'builtin' LIMIT 1",
    )
    return !!row
  } catch {
    return false
  }
}

/** 过期清理: 写入/领取超 120s 仍 pending/running 判 expired (代理中断或无代理在线)。 */
async function sweepStaleTasks(db: Awaited<ReturnType<typeof getDb>>): Promise<void> {
  await db
    .run(
      `UPDATE engine_tasks SET status = 'expired', updated_at = CURRENT_TIMESTAMP
       WHERE status IN ('pending', 'running')
         AND updated_at < datetime('now', '-120 seconds')`,
    )
    .catch(() => {})
}

/** 任务轮询参数硬上限 (CF 请求预算内)。 */
const TASK_TIMEOUT_CAP_MS = 25_000

/**
 * 浏览器抓取任务等待硬上限: 代理侧 Chromium 串行执行单任务 10~22s, 监控多运行并行下发时
 * 任务会在代理排队 (单实例锁), 等待 = 排队 + 执行, 25s 必然间歇性超时。CF HTTP 请求无
 * wall-clock 硬限制 (SSE 长连接已验证), 提额到 90s; 须小于 sweepStaleTasks 的 120s 过期线。
 */
const BROWSER_TASK_TIMEOUT_CAP_MS = 90_000

/**
 * 通用任务分发: 写任务行 + 轮询等待代理回报 (同步语义, 调用方无感知)。
 * 超时/失败不抛异常 — errors 如实携带原因, data 可能为空。
 */
async function dispatchProxyTask(
  db: Awaited<ReturnType<typeof getDb>>,
  type: string,
  payload: Record<string, unknown>,
  timeoutMs: number,
): Promise<ProxyTaskResult> {
  const errors: string[] = []
  const waitMs = Math.min(Math.max(timeoutMs, 3_000), TASK_TIMEOUT_CAP_MS)

  const active = await db
    .get<{ id: number; slug: string }>('SELECT id, slug FROM engines WHERE is_active = 1 LIMIT 1')
    .catch(() => null)
  if (!active) return { ok: false, data: {}, errors: ['无生效监听引擎 (代理未激活)'] }

  await sweepStaleTasks(db)
  let taskId = 0
  try {
    const ins = await db.run(
      `INSERT INTO engine_tasks (type, payload, status, engine_id) VALUES (?, ?, 'pending', ?)`,
      [type, JSON.stringify(payload), active.id],
    )
    taskId = Number(ins?.lastInsertId || 0)
  } catch (e: any) {
    return { ok: false, data: {}, errors: [`任务写入失败: ${String(e?.message || e).slice(0, 120)}`] }
  }
  if (!taskId) return { ok: false, data: {}, errors: ['任务写入失败: 未取到任务ID'] }

  const deadline = Date.now() + waitMs
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 400))
    const row = await db
      .get<{ status: string; result: string }>('SELECT status, result FROM engine_tasks WHERE id = ?', [taskId])
      .catch(() => null)
    if (!row) break
    if (row.status === 'done' || row.status === 'failed') {
      let data: any = null
      try {
        data = row.result ? parseLosslessJson(String(row.result)) : null
      } catch {
        data = null
      }
      if (row.status === 'failed') {
        const msg = String(data?.error || data?.errors?.[0] || '代理执行失败')
        errors.push(msg)
      }
      await db.run('DELETE FROM engine_tasks WHERE id = ?', [taskId]).catch(() => {})
      return { ok: row.status === 'done', data: data || {}, errors }
    }
    if (row.status === 'expired') {
      await db.run('DELETE FROM engine_tasks WHERE id = ?', [taskId]).catch(() => {})
      return { ok: false, data: {}, errors: ['任务过期 (代理不在线或执行中断), 请重试或检查代理运行状态'] }
    }
    // pending/running → 继续等
  }
  await db.run('DELETE FROM engine_tasks WHERE id = ?', [taskId]).catch(() => {})
  return { ok: false, data: {}, errors: ['任务等待超时 (代理未及时领取/回报), 请重试或检查代理运行状态'] }
}

export interface FetchOrdersTaskOptions {
  /** 卖家订单列表查询码: ALL=全部状态 (一键同步), NOT_SHIP=待发货 (付款拉单兜底)。 */
  queryCode?: 'ALL' | 'NOT_SHIP'
  /** 拉取页数 (每页 30 单, 逐页任务透传, 页间由代理 400ms 限速)。 */
  pages?: number
  /** 整体时间预算毫秒 (CF 请求预算内: 一键同步 20s / 付款拉单兜底 12s), 逐页扣减。 */
  timeoutMs?: number
}

/**
 * 任务通道透传传输层: 把一次 mtop HTTP 请求 (后台已构造并签名) 打包为 http_fetch
 * 任务, 代理原样转发并回报原始响应文本 — 代理零解析, 响应回到本模块后经 mtopCall
 * 的无损解析层解析 (订单号精度主权在后台, 与直连/网关模式完全同源同语义)。
 * 导出供单订单详情刷新 ([id]/refresh) 等单请求链路复用: CF Pages 直连不可达时,
 * 与全量同步 (fetchOrdersFullViaProxy) 同一条任务通道, 代理零新增任务类型。
 */
export function taskChannelTransport(
  db: Awaited<ReturnType<typeof getDb>>,
  timeoutMs: number,
): MtopTransport {
  return async (url, init) => {
    const r = await dispatchProxyTask(
      db,
      'http_fetch',
      { requests: [{ url, method: init.method, headers: init.headers, body: init.body || '' }] },
      timeoutMs,
    )
    if (!r.ok) throw new Error(r.errors[0] || '代理透传任务执行失败')
    const resp = r.data?.responses?.[0]
    if (!resp) throw new Error('代理透传任务未返回响应')
    return {
      status: Number(resp.status || 0),
      text: String(resp.text || ''),
      setCookie: Array.isArray(resp.set_cookie) ? resp.set_cookie.map(String) : [],
    }
  }
}

export interface BrowserFetchPayload {
  cookie: string
  url: string
  capture_apis: string[]
  timeout_ms?: number
}

export interface BrowserFetchResponse {
  api: string
  url: string
  status: number
  text: string
}

export interface BrowserFetchResult {
  ok: boolean
  responses: BrowserFetchResponse[]
  setCookie: string[]
  errors: string[]
}

/**
 * 浏览器抓取任务分发 (browser_fetch): 仅用于 mtop HTTP 直连必触发 RGV587 风控的
 * 商品详情/卖家主页。与 http_fetch 任务完全隔离 — 代理本机 Playwright+Chromium 打开
 * 闲鱼页面拦截目标 mtop 原始响应文本回报, 解析主权 100% 留在后台。
 */
export async function browserFetchTask(
  db: Awaited<ReturnType<typeof getDb>>,
  payload: BrowserFetchPayload,
  timeoutMs = 90_000,
): Promise<BrowserFetchResult> {
  const empty: BrowserFetchResult = { ok: false, responses: [], setCookie: [], errors: [] }
  const waitMs = Math.min(Math.max(timeoutMs, 3_000), BROWSER_TASK_TIMEOUT_CAP_MS)
  const active = await db
    .get<{ id: number }>('SELECT id FROM engines WHERE is_active = 1 AND enabled = 1 AND slug != ?', ['builtin'])
    .catch((e: any) => {
      console.error(`[browser_fetch] 查询活跃代理引擎失败: ${e?.stack || e}`)
      return null
    })
  if (!active) {
    empty.errors.push('无启用且活跃的独立代理引擎 — 浏览器抓取需要代理本机安装 Playwright + Chromium')
    return empty
  }

  await sweepStaleTasks(db)
  let taskId = 0
  try {
    const ins = await db.run(
      `INSERT INTO engine_tasks (type, payload, status, engine_id) VALUES ('browser_fetch', ?, 'pending', ?)`,
      [JSON.stringify(payload), active.id],
    )
    taskId = Number(ins?.lastInsertId || 0)
  } catch (e: any) {
    console.error(`[browser_fetch] 任务写入失败: ${e?.stack || e}`)
    empty.errors.push(`浏览器抓取任务写入失败: ${String(e?.message || e).slice(0, 120)}`)
    return empty
  }
  if (!taskId) {
    empty.errors.push('浏览器抓取任务写入失败: 未取到任务ID')
    return empty
  }

  const deadline = Date.now() + waitMs
  while (Date.now() < deadline) {
    // 轮询间隔 1s: 浏览器任务等待窗口最长 90s, 400ms 轮询会产生 225 次/任务的 D1 读取,
    // 1s 间隔降为 90 次; 相比 10~22s 级的浏览器执行耗时, 额外延迟可忽略
    await new Promise((r) => setTimeout(r, 1000))
    const row = await db
      .get<{ status: string; result: string }>('SELECT status, result FROM engine_tasks WHERE id = ?', [taskId])
      .catch((e: any) => {
        console.error(`[browser_fetch] 查询任务 #${taskId} 失败: ${e?.stack || e}`)
        return null
      })
    if (!row) {
      empty.errors.push(`浏览器抓取任务 #${taskId} 行丢失`)
      return empty
    }
    if (row.status === 'done' || row.status === 'failed' || row.status === 'expired') {
      let data: any = {}
      try {
        data = row.result ? parseLosslessJson(String(row.result)) : {}
      } catch (e: any) {
        console.error(`[browser_fetch] 任务 #${taskId} 结果解析失败: ${e?.stack || e}`)
      }
      await db.run('DELETE FROM engine_tasks WHERE id = ?', [taskId]).catch((e: any) => console.error(`[browser_fetch] 清理任务 #${taskId} 失败: ${e?.message || e}`))
      const responses = Array.isArray(data?.responses) ? data.responses : []
      const setCookie = Array.isArray(data?.set_cookie) ? data.set_cookie.map(String) : []
      const errors = Array.isArray(data?.errors) ? data.errors.map(String) : []
      if (row.status !== 'done') {
        errors.push(String(data?.error || `代理浏览器抓取${row.status === 'expired' ? '任务过期 (代理未及时领取/回报)' : '执行失败'}`))
      }
      return { ok: row.status === 'done', responses, setCookie, errors }
    }
  }
  await db.run('DELETE FROM engine_tasks WHERE id = ?', [taskId]).catch((e: any) => console.error(`[browser_fetch] 清理超时任务 #${taskId} 失败: ${e?.message || e}`))
  empty.errors.push('浏览器抓取任务等待超时 (代理未及时领取/回报), 请检查代理浏览器通道状态')
  return empty
}

/**
 * 经任务通道拉取卖家订单列表 (逐页透传): Cookie 以数据库为唯一真源, 请求由后台
 * mtopCall 构造并签名 (含 _m_h5_tk 轮换/token 过期重试), 代理只做原样转发, 响应
 * 由后台无损解析并标准化。超时/失败不抛异常 — errors 如实携带原因, items 可能为空。
 */
export async function fetchOrdersViaProxy(
  db: Awaited<ReturnType<typeof getDb>>,
  cookieId: string,
  opts: FetchOrdersTaskOptions = {},
): Promise<ProxyOrdersResult> {
  const items: SellerOrderItem[] = []
  const errors: string[] = []
  const id = String(cookieId)
  const acct = await db.get<{ value: string }>('SELECT value FROM cookies WHERE id = ?', [id]).catch(() => null)
  let cookieStr = String(acct?.value || '')
  if (!cookieStr) return { items, errors: [`账号 ${id} Cookie 为空 (数据库无该账号凭证)`], viaProxy: true }

  const budgetMs = Math.min(Math.max(opts.timeoutMs || 20_000, 3_000), TASK_TIMEOUT_CAP_MS)
  const deadline = Date.now() + budgetMs
  const pages = Math.min(Math.max(opts.pages || 1, 1), 5)
  const queryCode = opts.queryCode === 'NOT_SHIP' ? 'NOT_SHIP' : 'ALL'
  let page = 1
  while (page <= pages) {
    const remain = deadline - Date.now()
    if (remain < 3_000) {
      errors.push('任务通道整体时间预算耗尽 (代理未及时领取/回报), 已拉取部分页')
      break
    }
    const pg = await fetchSellerOrders(cookieStr, page, queryCode, {
      transport: taskChannelTransport(db, remain),
    }).catch((e: any) => ({
      items: [] as SellerOrderItem[],
      nextPage: false,
      totalCount: 0,
      retMsg: String(e?.message || e).slice(0, 200),
      finalCookieStr: cookieStr,
    }))
    if (pg.finalCookieStr && pg.finalCookieStr !== cookieStr) cookieStr = pg.finalCookieStr
    if (pg.retMsg) {
      errors.push(String(pg.retMsg).slice(0, 200))
      break
    }
    items.push(...pg.items)
    if (!pg.nextPage || !pg.items.length) break
    page++
  }
  // _m_h5_tk 轮换回写 (与直连/网关模式同语义), 保证下次请求用最新签名凭证
  await persistCookieRotation(db, id, String(acct?.value || ''), cookieStr)
  return { items, errors, viaProxy: true }
}

/**
 * 下发 send_message 任务并等待代理回报 (消息管理页手动发送 — 代理模式下内置引擎
 * 未托管该账号, WS 发送只能由长连接所在代理执行)。
 * 返回 { ok, error }: ok=false 时 error 携带代理侧失败原因。
 */
export async function sendTextViaProxy(
  db: Awaited<ReturnType<typeof getDb>>,
  cookieId: string,
  chatId: string,
  toUserId: string,
  text: string,
  timeoutMs = 12_000,
): Promise<{ ok: boolean; error: string }> {
  const r = await dispatchProxyTask(
    db,
    'send_message',
    { cookie_id: String(cookieId), chat_id: String(chatId), to_user_id: String(toUserId), text: String(text || '').slice(0, 2000) },
    timeoutMs,
  )
  if (r.ok) return { ok: true, error: '' }
  const err = String(r.data?.error || r.errors[0] || '代理发送失败')
  return { ok: false, error: err }
}

/* ---------------- 全量订单同步 (v2.2.6): 任务通道逐页纯透传 ----------------
 * 解析主权收归后台铁律 (v2.2.6 定稿): 全量订单的签名/调用/解析全部在后台完成,
 * 代理只经既有 http_fetch 任务原样转发请求并回报原始响应文本 — 与直连/网关模式
 * 共用同一套后台解析层 (fetchSellerOrdersFull), 代理零解析零业务字段。
 * 早期试行的 fetch_orders_full 代理本地解析任务已废弃移除 (代理端与后台各解析
 * 一遍的双份维护重演 v2.1.9 前的精度丢失病灶), 改透传后与既有 http_fetch 通道
 * 完全重合, 直接合并 — 代理侧无任何新增任务类型。
 * 全量语义不变: 不判断区分账号, 拉到的全部订单回后台原样入库 (账号区分不做)。 */

export interface FetchOrdersFullTaskOptions {
  /** 拉取页数 (每页 30 单, 逐页任务透传, 页间 400ms 限速)。 */
  pages?: number
  /** 整体时间预算毫秒 (请求预算内, 逐页扣减)。 */
  timeoutMs?: number
}

/**
 * 经任务通道拉取卖家订单列表 (全量完整解析版, 逐页 http_fetch 纯透传):
 * 请求由后台 fetchSellerOrdersFull→mtopCall 构造并签名 (含 _m_h5_tk 轮换/token
 * 过期重试), 代理原样转发, 响应由后台无损解析并标准化完整字段 (19 位订单号/
 * 商品名称/买家昵称/状态时间不落 double) — 与既有 fetchOrdersViaProxy 完全同构,
 * 仅解析层为 Full 版。超时/失败不抛异常 — errors 如实携带原因, items 可能为空。
 */
export async function fetchOrdersFullViaProxy(
  db: Awaited<ReturnType<typeof getDb>>,
  cookieId: string,
  opts: FetchOrdersFullTaskOptions = {},
): Promise<{ items: SellerOrderItemFull[]; errors: string[]; viaProxy: boolean }> {
  const items: SellerOrderItemFull[] = []
  const errors: string[] = []
  const id = String(cookieId)
  const acct = await db.get<{ value: string }>('SELECT value FROM cookies WHERE id = ?', [id]).catch(() => null)
  let cookieStr = String(acct?.value || '')
  if (!cookieStr) return { items, errors: [`账号 ${id} Cookie 为空 (数据库无该账号凭证)`], viaProxy: true }

  const budgetMs = Math.min(Math.max(opts.timeoutMs || 20_000, 3_000), TASK_TIMEOUT_CAP_MS)
  const deadline = Date.now() + budgetMs
  const pages = Math.min(Math.max(opts.pages || 1, 1), 5)
  let page = 1
  while (page <= pages) {
    const remain = deadline - Date.now()
    if (remain < 3_000) {
      errors.push('任务通道整体时间预算耗尽 (代理未及时领取/回报), 已拉取部分页')
      break
    }
    const pg = await fetchSellerOrdersFull(cookieStr, page, 'ALL', {
      transport: taskChannelTransport(db, remain),
    }).catch((e: any) => ({
      items: [] as SellerOrderItemFull[],
      nextPage: false,
      totalCount: 0,
      retMsg: String(e?.message || e).slice(0, 200),
      finalCookieStr: cookieStr,
    }))
    if (pg.finalCookieStr && pg.finalCookieStr !== cookieStr) cookieStr = pg.finalCookieStr
    if (pg.retMsg) {
      errors.push(String(pg.retMsg).slice(0, 200))
      break
    }
    items.push(...pg.items)
    if (!pg.nextPage || !pg.items.length) break
    page++
  }
  // _m_h5_tk 轮换回写 (与直连/网关模式同语义), 保证下次请求用最新签名凭证
  await persistCookieRotation(db, id, String(acct?.value || ''), cookieStr)
  return { items, errors, viaProxy: true }
}
