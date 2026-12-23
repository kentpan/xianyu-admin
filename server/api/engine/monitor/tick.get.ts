/**
 * GET /api/engine/monitor/tick — 独立代理驱动市场监控定时推进 (v3.0.1)。
 *
 * 独立代理模式下后台 (CF Pages) 无常驻进程, 市场监控的定时推进由代理按间隔调用本端点触发:
 * 每次 tick 在预算内推进一步或数步 (搜索/详情/卖家主页请求经既有 http_fetch 任务通道由代理
 * 透传, 代理的任务轮询循环与本请求并行), 返回 { running, wait_ms } 供代理安排下一次推进
 * (运行中且无等待 → 快速续推; 等待中/空闲 → 按常规间隔)。
 * 鉴权: 标准 Authorization: Bearer <token> (与 /api/engine/* 同源, requireEngine), 仅使用中引擎生效。
 */
import { requireEngine } from '../../../utils/engine-auth'
import { consumeRate } from '../../../utils/rate-limit'
import { monitorTick } from '../../../utils/monitor/engine'

/** 单次推进预算: 任务通道单步 ≤ 15s + 余量, 整体控制在代理请求超时 (45s) 内。 */
const TICK_BUDGET_MS = 10_000

export default defineEventHandler(
  withApi(async (event) => {
    const engine = await requireEngine(event)
    if (!engine.is_active) return ok({ running: false, wait_ms: 0, started: 0, advanced: 0 })
    const rl = consumeRate(`engine:${engine.id}`, { capacity: 40, perMinute: 120 })
    if (!rl.ok) {
      setHeader(event, 'Retry-After', String(rl.retryAfterSeconds))
      throw new ApiError(429, `请求过于频繁, 请 ${rl.retryAfterSeconds}s 后重试`)
    }
    const r = await monitorTick(TICK_BUDGET_MS)
    return ok(r)
  }),
)
