/**
 * xianyu/brain — 监听引擎的业务决策中枢 (语义对齐 xianyu-super-butler)。
 *
 * 职责: 输入账号事件 (聊天/系统), 输出待执行动作 (发文本/发图片)。自身零业务状态 —
 * 所有规则/卡券/订单/日志读写都直接走后台数据库, 远程代理与本进程内置引擎共用同一份决策。
 *
 * 回复优先级 (与 butler 完全一致):
 *   过滤规则跳过 → 付款触发(优先于一切回复) → 系统通知文本跳过 → 关键词回复(商品绑定 > 通用)
 *   → AI回复(意图识别+议价) → 指定商品回复 → 默认回复
 * 发货触发 (唯一, v2.2.3): 聊天付款卡片 ([我已付款，等待你发货] / [已付款，待发货] /
 *   [记得及时发货])。卡片自带 商品ID/买家/会话 (系统交易卡片 [等待卖家发货] 实测这些字段
 *   全空, 无法定位订单, 只做状态回写) — 发货前先远程拉平台「待发货」列表获取当前发货状态
 *   (NOT_SHIP), 按卡片订单号 → 商品+买家 → 商品 定位订单: 命中 = 平台确认待发货, 继续发货;
 *   不在列表 = 已发货/已关闭/状态未同步, 一律终止 (防重复发货的权威闸门)。同一笔付款的
 *   多张卡片变体/重推只发货一次: 已发货订单静默跳过 (本地镜像 + 10 分钟冷却), 并发由
 *   跨实例认领兜住。
 *   发货执行: 本地已发货静默去重 → 跨实例认领(orders.delivery_claim_at) → 商品归属校验
 *   (缺失时 mtop 拉详情补齐) → 规则唯一匹配 → 卡券原子扣减 → 延时 → 虚拟发货确认(瞬时拒绝
 *   有界重试) → 发送内容
 */
import { getDb } from '../db'
import { dispatchNotify } from '../notify'
import { generateCardCode, renderCodeTemplate, persistCardCode } from '../card-code'
import { fetchApiCardContent, applyCardVars, type ApiCardVars } from '../card-api'
import {
  fetchItemDetail,
  confirmOrderShipped,
  freeshippingOrder,
  fetchSellerOrders,
  fetchOrderDetail,
  cookieIdentityMismatch,
  mtopFailMessage,
  type SellerOrderItem,
} from './mtop'
import { persistCookieRotation } from './cookie-store'
import { upsertSoldOrders } from './order-sync'
import { fetchOrdersViaProxy, isProxyEngineMode } from './order-task'
import { isGatewayMode } from './gateway'
import { extractOrderId, type ParsedChatMessage, type ParsedSystemMessage } from './protocol'
import { findRecentEngineSent } from './im-store'

export type EngineAction =
  | { type: 'send_text'; account: string; chat_id: string; to_user_id: string; text: string; delay_ms: number; log_id?: number; is_ai?: boolean; msg_source?: string }
  | {
      type: 'send_image'
      account: string
      chat_id: string
      to_user_id: string
      image_url: string
      width: number
      height: number
      delay_ms: number
      log_id?: number
      is_ai?: boolean
      msg_source?: string
    }

interface BrainOptions {
  /** 当前事件归属的监听来源 (builtin slug 或远程代理 slug), 用于日志归因。 */
  source: string
  /**
   * 仿真测试 (v2.2.4): 模拟自动发货链路开关。开启后决策日志全部打 is_test 标志
   * (回复决策日志列表棕色[测试]徽章 + 自动发货页模拟终端), 链路与真实发货完全同构,
   * 仅四处模拟: ①平台待发货列表 (模拟订单无真实付款, 平台侧必有此单)
   * ②无需邮寄发货接口 (不真实调平台, 模拟成功流转) ③消息发送 (不真实发给买家)
   * ④通知推送 (不推)。其余全部真实: 订单落库/跨实例认领/规则/卡券内容提取渲染/状态流转。
   */
  isTest?: boolean
  /** 仿真测试指定执行的发货规则 id (用户在自动发货页下拉选定; 跳过自动匹配, 直接验证该规则全链路)。 */
  testRuleId?: number
}

/** 同一订单的发货内存锁 + 冷却 (10 分钟), 防重复发货 — 进程内状态, 与 DB 校验双保险。 */
const orderLocks = new Map<string, Promise<unknown>>()
const orderCooldown = new Map<string, number>()
const ORDER_COOLDOWN_MS = 10 * 60 * 1000

/** 卖家手动回复后暂停该会话自动回复 (落库 chat_pauses, 跨引擎/跨实例全局可见; minutes=账号 pause_duration, 0 = 不暂停)。 */
export async function pauseChatAutoReply(
  db: Awaited<ReturnType<typeof getDb>>,
  cookieId: string,
  chatId: string,
  minutes: number,
): Promise<void> {
  const mins = Math.max(Number(minutes) || 0, 0)
  if (!chatId || mins <= 0) return
  await db
    .run(
      `INSERT INTO chat_pauses (cookie_id, chat_id, paused_until)
       VALUES (?, ?, datetime('now', '+' || ? || ' minutes'))
       ON CONFLICT(cookie_id, chat_id) DO UPDATE SET paused_until = excluded.paused_until`,
      [cookieId, chatId, mins],
    )
    .catch(() => {})
}

async function chatPaused(db: Awaited<ReturnType<typeof getDb>>, cookieId: string, chatId: string): Promise<boolean> {
  if (!chatId) return false
  const row = await db
    .get<{ paused_until: string }>(
      'SELECT paused_until FROM chat_pauses WHERE cookie_id = ? AND chat_id = ? AND paused_until > datetime(\'now\')',
      [cookieId, chatId],
    )
    .catch(() => null)
  return !!row
}


/** 商品是否属于当前账号 (本店铺): 回复链仅对本店铺买家会话生效 (v2.1.6)。 */
async function isOwnShopItem(
  db: Awaited<ReturnType<typeof getDb>>,
  cookieId: string,
  itemId: string,
): Promise<boolean> {
  const row = await db
    .get<{ item_id: string }>('SELECT item_id FROM item_info WHERE cookie_id = ? AND item_id = ? LIMIT 1', [cookieId, itemId])
    .catch(() => null)
  return !!row
}

/** 旧消息过滤: 断线重连 sync 会重推几分钟前的历史消息, 直接回复会插进正在进行的对话
 *  (XianyuAutoAgent MESSAGE_EXPIRE_TIME 同语义, 默认 5 分钟)。仅作用于回复链, isSelf/付款触发不受限。 */
const STALE_MESSAGE_MS = 5 * 60 * 1000

/**
 * 回复动作统一出口: 落决策日志前二次检测人工暂停。
 * AI 生成/卡券拉取耗时窗口内卖家可能已在 APP/后台人工回复 (xianyu-auto-reply 二次检测同语义),
 * 此时放弃回复, 避免「人工对话中突然插进一条自动回复」。
 */
async function emitReplyActions(
  db: Awaited<ReturnType<typeof getDb>>,
  cookieId: string,
  msg: ParsedChatMessage,
  opts: BrainOptions,
  actions: EngineAction[],
  fields: { reply_strategy: string; matched_keyword?: string; reply_text: string },
): Promise<EngineAction[]> {
  if (await chatPaused(db, cookieId, msg.chatId)) {
    await addLog(db, cookieId, msg, opts, {
      process_status: 'skipped',
      decision_reason: 'manual_reply_pause',
      reply_strategy: 'none',
    })
    return []
  }
  // 相同回复静默 (v2.1.5): 上一条已发出的自动回复与本次内容相同 → 跳过不重复回复。
  // 覆盖关键词回复 / AI 回复 / 指定商品回复 / 默认回复全部链路 (买家重复发同一关键词只回一次,
  // 换话题即恢复回复); 决策日志落 duplicate_reply 可追溯。
  // 静默只认「已确认送达 / 正在发送」两种状态 (v2.4.1):
  //   - success = 平台回执确认送达 → 静默 (正常链路, 与原行为一致);
  //   - pending/sent 且 3 分钟内 = 发送正在进行 (人化延迟+限速+回执等待最坏 ~75s) → 静默,
  //     防止发送窗口内买家重发被重复回复; 超过 3 分钟仍停留 = 状态卡死 (回报丢失等)
  //     → 重新回复, 修复旧判定 COALESCE(send_status,'') != 'failed' 把卡死行当"已发送"
  //     导致后续相同回复被永远静默、买家重发同问题永远收不到的致命缺陷;
  //   - failed / unknown / 超窗 → 重新回复 (失败补发 v2.4.0 原有语义)。
  // 自动发货不走此判断 (deliverOnPaymentCard 独立入口, 防重靠四层机制), 零影响。
  // 注: 时间比较沿用项目既有 SQLite 方言 (与 im-store.findRecentEngineSent 同风格)。
  const pendingText = String(fields.reply_text || '').trim()
  if (pendingText) {
    const lastSent = await db
      .get<{ reply_text: string }>(
        `SELECT reply_text FROM auto_reply_logs
         WHERE cookie_id = ? AND chat_id = ? AND decision_reason = 'reply_sent' AND reply_text != ''
           AND (send_status = 'success'
             OR (send_status IN ('pending', 'sent') AND created_at >= datetime('now', '-3 minutes')))
         ORDER BY id DESC LIMIT 1`,
        [cookieId, msg.chatId],
      )
      .catch(() => null)
    if (lastSent?.reply_text && String(lastSent.reply_text).trim() === pendingText) {
      await addLog(db, cookieId, msg, opts, {
        process_status: 'skipped',
        decision_reason: 'duplicate_reply',
        reply_strategy: fields.reply_strategy,
        matched_keyword: fields.matched_keyword || '',
        reply_text: fields.reply_text,
      })
      return []
    }
  }
  const logId = await addLog(db, cookieId, msg, opts, {
    process_status: 'success',
    decision_reason: 'reply_sent',
    reply_strategy: fields.reply_strategy,
    matched_keyword: fields.matched_keyword || '',
    reply_text: fields.reply_text,
    send_status: 'pending',
  })
  // AI 标志 (v2.3.0): reply_strategy=ai 的 action 随单打 is_ai 标记, 发送落库时写入
  // im_messages.is_ai —— 仅管理后台消息页展示 AI 徽标, 对买家完全透明
  // 来源标记 (v2.4.0): reply_strategy 作为 msg_source 随动作落库 (im_messages.send_source),
  // 引擎回声去重与分组知识库读取 (排除自动发货回复) 依赖此标记
  return actions.map((a) => ({
    ...a,
    log_id: logId,
    is_ai: fields.reply_strategy === 'ai' ? true : a.is_ai,
    msg_source: fields.reply_strategy,
  }))
}

/**
 * 延迟回复 (v2.1.9): 关键词回复/指定商品回复命中后延迟 N 秒再发送 (默认 10s, 上限 55s
 * — 决策预算 150s 与代理拉取窗口内, 与发货链 60s 上限同源语义)。
 * 延迟窗口内卖家手动回复 (APP/后台, isSelf 事件落 manual_reply_pause 决策日志 / 触发
 * 会话人工暂停) → 立即取消本次自动回复, 避免人工对话中自动回复插话。
 * 窗口起点取进入等待的时刻 (since), 之后该会话出现任何人工回复痕迹即取消。
 *
 * @returns true = 继续发送 (emitReplyActions 内仍有暂停二次检测); false = 已取消 (决策日志已落)
 */
async function delayedReplyWait(
  db: Awaited<ReturnType<typeof getDb>>,
  cookieId: string,
  msg: ParsedChatMessage,
  opts: BrainOptions,
  delaySeconds: number,
  strategy: string,
): Promise<boolean> {
  const delay = Math.min(Math.max(Math.round(Number(delaySeconds) || 0), 0), 55)
  if (delay <= 0) return true
  const since = new Date(Date.now()).toISOString().slice(0, 19).replace('T', ' ')
  await sleep(delay * 1000)
  const manual = await db
    .get<{ n: number }>(
      `SELECT COUNT(*) AS n FROM auto_reply_logs
       WHERE cookie_id = ? AND chat_id = ? AND decision_reason = 'manual_reply_pause' AND created_at >= ?`,
      [cookieId, msg.chatId, since],
    )
    .catch(() => null)
  if (Number(manual?.n || 0) > 0 || (await chatPaused(db, cookieId, msg.chatId))) {
    await addLog(db, cookieId, msg, opts, {
      process_status: 'skipped',
      decision_reason: 'manual_reply_pause',
      reply_strategy: strategy,
      reply_text: `延迟回复窗口内检测到人工回复, 已取消自动回复 (延迟 ${delay}s)`,
    })
    return false
  }
  return true
}

/* ---------------------------------- 常量 (语义对齐 butler handle_message) ---------------------------------- */

/**
 * 平台系统通知文本: 只记录不回复 (butler handle_message 的系统消息清单)。
 * 这些文本由闲鱼平台以聊天消息形式下发, 误回复会造成风控与骚扰。
 */
const SYSTEM_NOTICE_TEXTS = new Set([
  '[我已拍下，待付款]',
  '[你关闭了订单，钱款已原路退返]',
  '[不想宝贝被砍价?设置不砍价回复  ]',
  '[不想宝贝被砍价?设置不砍价回复]',
  'AI正在帮你回复消息，不错过每笔订单',
  '发来一条消息',
  '发来一条新消息',
  '[买家确认收货，交易成功]',
  '快给ta一个评价吧~',
  '快给ta一个评价吧～',
  '卖家人不错？送Ta闲鱼小红花',
  '[你已确认收货，交易成功]',
  '[你已发货]',
  '已发货',
  // (v2.1.5) 退款/拍下/退款成功系统卡片: 静默不自动回复 (误回复会干扰买家退款流程)
  '[我发起了退款申请]',
  '[买家已拍下，待付款]',
  '[退款成功，钱款已原路退返]',
  // (v2.4.0) 卖家侧发货回执: 虚拟发货确认后平台以 isSelf 形式下发, 不是人工回复 —
  // 不暂停会话、不写 manual_reply_pause 日志 (自动发货凭证被误判为人工回复的根因之一)
  '[我已发货，请查看发货凭证]',
  '[我已发货]',
])

/** 变体归一化集合: 全/半角逗号与内部空白差异的兜底匹配 (平台不同入口下发文本可能有变体)。 */
const SYSTEM_NOTICE_NORMALIZED = new Set(
  [...SYSTEM_NOTICE_TEXTS].map((t) => t.replace(/，/g, ',').replace(/\s+/g, '')),
)

/** 付款成功触发关键词 (聊天卡片 reminderContent): 命中即触发自动发货 (butler _is_auto_delivery_trigger)。 */
const PAYMENT_TRIGGER_KEYWORDS = [
  '[我已付款，等待你发货]',
  '[已付款，待发货]',
  '我已付款，等待你发货',
  '[记得及时发货]',
]

function isPaymentTrigger(content: string): boolean {
  const text = String(content || '')
  return PAYMENT_TRIGGER_KEYWORDS.some((kw) => text.includes(kw))
}

function isSystemNotice(content: string): boolean {
  const text = String(content || '').trim()
  if (SYSTEM_NOTICE_TEXTS.has(text)) return true
  return SYSTEM_NOTICE_NORMALIZED.has(text.replace(/，/g, ',').replace(/\s+/g, ''))
}

/** 订单终态集合 (远程拉单匹配时排除)。 */
const ORDER_TERMINAL_STATUSES = new Set(['shipped', 'closed', 'completed', 'cancelled', 'refunded'])

/**
 * 直连/网关拉「待发货」列表单体 (共享): 内置引擎本机直连; 引擎登记了透传网关时 mtopFetch
 * 内部自动把请求转发给代理网关 (CF 不可直连环境同样可达)。error 为空时 items 即平台侧
 * 当前全部待发货订单 (queryCode=NOT_SHIP) — 同时充当自动发货前的「当前发货状态」权威闸门。
 */
async function fetchPendingOrdersDirect(
  db: Awaited<ReturnType<typeof getDb>>,
  cookieId: string,
): Promise<{ items: SellerOrderItem[]; error: string }> {
  const acct = await db.get<{ value: string }>('SELECT value FROM cookies WHERE id = ?', [cookieId])
  const cookieStr = String(acct?.value || '')
  if (!cookieStr) return { items: [], error: '账号 cookie 缺失' }
  const pg = await fetchSellerOrders(cookieStr, 1, 'NOT_SHIP')
  await persistCookieRotation(db, cookieId, cookieStr, pg.finalCookieStr)
  if (pg.retMsg) return { items: [], error: `远程拉单失败: ${pg.retMsg.slice(0, 200)}` }
  return {
    items: pg.items.filter((o) => o.order_id && !ORDER_TERMINAL_STATUSES.has(o.order_status)),
    error: '',
  }
}

/**
 * 远程拉「待发货」列表 — 自动发货的当前发货状态权威来源 (v2.2.3 功能链第一步):
 * 付款卡片只带商品/买家 (订单号常缺), 实时拉「待发货」列表 (mtop.taobao.idle.trade.merchant.sold.get,
 * queryCode=NOT_SHIP, 与引擎定时同步/一键同步同源接口) 定位刚付款的订单 — 订单出现在列表里
 * = 平台确认「待发货」, 不在列表 = 已发货/已关闭/状态未同步, 发货链在此终止 (防重复发货)。
 * 通道优先级: 透传网关 (引擎登记 host:port, 秒级直返) → 任务通道 (代理主动外呼) → 直连
 * (内置引擎原语义)。命中后整页 upsert 入库 (订单管理页顺带补全待发货数据)。
 */
async function fetchPendingOrders(
  db: Awaited<ReturnType<typeof getDb>>,
  cookieId: string,
): Promise<{ items: SellerOrderItem[]; error: string }> {
  try {
    // 会话身份校验: Cookie 与账号不符 = 串号, 远程拉单必拉到他人店铺订单 — 直接拒绝
    const acct = await db.get<any>('SELECT value FROM cookies WHERE id = ?', [cookieId]).catch(() => null)
    const mismatch = acct?.value ? cookieIdentityMismatch(cookieId, String(acct.value)) : ''
    if (mismatch) return { items: [], error: mismatch }
    // 引擎模式分流: ① 透传网关优先 (引擎登记了公网 IP:端口 — CF 直连代理转发 mtop,
    // 秒级直返); ② 任务通道兜底 (代理主动外呼后台, 无需公网入站); 内置引擎 → 本机直连
    if (await isProxyEngineMode(db)) {
      if (await isGatewayMode(db)) {
        try {
          return await fetchPendingOrdersDirect(db, cookieId)
        } catch {
          // 网关不可达/鉴权失败 → 落到任务通道
        }
      }
      const pr = await fetchOrdersViaProxy(db, cookieId, { queryCode: 'NOT_SHIP', pages: 1, timeoutMs: 12_000 })
      if (pr.errors.length && !pr.items.length) {
        return { items: [], error: `代理拉单失败: ${pr.errors.join('; ').slice(0, 200)}` }
      }
      await upsertSoldOrders(db, cookieId, pr.items).catch(() => {})
      return {
        items: pr.items.filter((o) => o.order_id && !ORDER_TERMINAL_STATUSES.has(o.order_status)),
        error: '',
      }
    }
    const direct = await fetchPendingOrdersDirect(db, cookieId)
    if (!direct.error) await upsertSoldOrders(db, cookieId, direct.items).catch(() => {})
    return direct
  } catch (e: any) {
    // (v2.1.19) 拉单异常原因一眼清: 超时/网络/平台错误翻译人话 (Cookie 失效/代理不在线等)
    return { items: [], error: `远程拉单异常: ${mtopFailMessage(String(e?.message || e)).slice(0, 200)}` }
  }
}

/** 交易完成文本 (买家/卖家确认收货): 触发未发货订单的兜底自动发货 (资金已锁定的最后补发窗口)。 */
function isTradeCompleteContent(content: string): boolean {
  const text = String(content || '').trim()
  return text === '[买家确认收货，交易成功]' || text === '[你已确认收货，交易成功]'
}

/** 系统卡片消息转决策日志桩 (addLog 以聊天消息为入参, 纯系统卡片无聊天体时补齐展示字段)。 */
function systemMsgLogStub(msg: ParsedSystemMessage): ParsedChatMessage {
  return {
    kind: 'chat',
    chatId: msg.chatId || '',
    senderUserId: msg.buyerId || '',
    senderNick: '交易消息',
    content: `[系统卡片] ${msg.redReminder}`,
    itemId: msg.itemId || '',
    createTime: 0,
    sessionType: '1',
    isSelf: false,
    raw: null,
  }
}

/* ---------------------------------- 入口 ---------------------------------- */

export async function handleChatEvent(
  account: string,
  msg: ParsedChatMessage,
  opts: BrainOptions,
): Promise<EngineAction[]> {
  const db = await getDb()
  const cookieId = account
  if (!cookieId) return []

  // 自己发出的消息 (手机端人工回复): 按账号 pause_duration 暂停该会话自动回复 (0 = 不暂停)
  // 引擎回声甄别 (v2.4.0): 引擎自动发出的消息 (关键词/AI/发货/后台手动发送) 会经平台同步
  // 以 isSelf 原样回传 — 命中近期引擎发出记录时是回声不是人工回复, 直接跳过,
  // 不再误写 manual_reply_pause 决策日志、不再误暂停会话 (发货凭证被记成人工回复的根因)
  // 平台卖家侧回执甄别 (v2.4.0): [我已发货，请查看发货凭证] 等发货回执由平台以 isSelf
  // 下发, 引擎发送记录里没有该内容 — 按系统通知文本甄别, 落 system_notice 日志 (不暂停)
  if (msg.isSelf) {
    const echoSource = await findRecentEngineSent(db, cookieId, msg.chatId, msg.content)
    if (echoSource) {
      logWarn(`[${cookieId}] 会话 ${msg.chatId} isSelf 消息命中引擎发出回声 (来源 ${echoSource}), 跳过人工暂停判定`)
      return []
    }
    if (isSystemNotice(msg.content)) {
      await addLog(db, cookieId, msg, opts, {
        process_status: 'skipped',
        decision_reason: 'system_notice',
        reply_strategy: 'none',
        reply_text: `平台卖家侧回执 (isSelf), 非人工回复: ${msg.content.slice(0, 100)}`,
      })
      return []
    }
    const pauseRow = await db
      .get<{ pause_duration: number }>('SELECT pause_duration FROM cookies WHERE id = ?', [cookieId])
      .catch(() => null)
    await pauseChatAutoReply(db, cookieId, msg.chatId, Number(pauseRow?.pause_duration ?? 10))
    // 决策日志可见: 卖家在 APP 手动回复 → 该会话自动回复暂停 (排查「为什么没回」的直接证据)
    await addLog(db, cookieId, msg, opts, {
      process_status: 'skipped',
      decision_reason: 'manual_reply_pause',
      reply_strategy: 'none',
    })
    return []
  }

  // 付款触发卡片 (先于暂停与回复链)。v2.2.3 起聊天付款卡片是自动发货的唯一触发点:
  // 卡片自带 商品ID/买家/会话 (系统交易卡片 [等待卖家发货] 实测这些字段全空), 发货前先
  // 远程拉平台「待发货」列表获取当前发货状态 — 订单在列表中 (平台确认待发货) 才发货,
  // 不在列表一律终止, 防重复发货 (详见 deliverOnPaymentCard)。
  if (isPaymentTrigger(msg.content)) {
    return deliverOnPaymentCard(db, cookieId, msg, opts)
  }

  // 交易完成卡片 (先于暂停/旧消息过滤): 交易成功 = 资金已锁定, 只回写订单终态;
  // 发货唯一入口是付款卡片 (deliverOnPaymentCard), 交易成功卡片不产生第二个发货入口。
  // 卡片不带订单号时无可回写 → 静默 (留日志只会产生「订单 未知」噪音行)。
  if (isTradeCompleteContent(msg.content)) {
    const doneOrderId = extractOrderId(msg.raw)
    if (!doneOrderId) return []
    await db
      .run(
        "UPDATE orders SET order_status = 'completed', updated_at = CURRENT_TIMESTAMP WHERE order_id = ?",
        [doneOrderId],
      )
      .catch(() => {})
    await addLog(db, cookieId, msg, opts, {
      process_status: 'skipped',
      decision_reason: 'system_notice',
      reply_strategy: 'none',
      reply_text: `交易成功通知: 订单 ${doneOrderId} 已回写终态`,
    })
    return []
  }

  // (v2.1.6) 仅本店铺买家会话才自动回复: 自己作为买家在他人店铺的会话 (会话商品不属于本账号)
  // 一律静默, 绝不回复/误触发; 付款/发货触发在上方已提前处理, 不受此限。
  // 注: itemId 为空的会话 (无商品上下文) 维持原行为不拦截。
  if (msg.itemId && !(await isOwnShopItem(db, cookieId, msg.itemId))) {
    await addLog(db, cookieId, msg, opts, {
      process_status: 'skipped',
      decision_reason: 'not_own_item',
      reply_strategy: 'none',
    })
    return []
  }
  // 发送者即账号本人 (代理 isSelf 判定的兜底双保险): 绝不回复自己
  if (msg.senderUserId) {
    const own = await db.get<{ user_id: number }>('SELECT user_id FROM cookies WHERE id = ?', [cookieId]).catch(() => null)
    if (own?.user_id && String(own.user_id) === String(msg.senderUserId)) {
      await addLog(db, cookieId, msg, opts, {
        process_status: 'skipped',
        decision_reason: 'self_message',
        reply_strategy: 'none',
      })
      return []
    }
  }

  // 人工接入暂停检查 (落库状态, APP/后台消息页人工回复均触发; 仅作用于回复链, 付款触发已在上方提前处理)
  if (await chatPaused(db, cookieId, msg.chatId)) return []

  // 旧消息过滤: 断线重连 sync 重推的历史消息不进回复链 (否则旧会话突然收到一条自动回复)
  if (msg.createTime > 0 && Date.now() - msg.createTime > STALE_MESSAGE_MS) {
    await addLog(db, cookieId, msg, opts, {
      process_status: 'skipped',
      decision_reason: 'stale_message',
      reply_strategy: 'none',
    })
    return []
  }

  // 过滤规则
  const filter = await db.get<{ keyword: string }>(
    `SELECT keyword FROM message_filters
     WHERE cookie_id = ? AND enabled = 1 AND filter_type = 'skip_reply'
       AND ? LIKE '%' || keyword || '%' LIMIT 1`,
    [cookieId, msg.content],
  )
  if (filter) {
    await addLog(db, cookieId, msg, opts, {
      process_status: 'skipped',
      decision_reason: 'skip_reply_filter',
      reply_strategy: 'none',
      matched_keyword: filter.keyword,
    })
    return []
  }

  // 平台系统通知文本: 记录后直接跳过 (与 butler 一致, 不进回复链)
  if (isSystemNotice(msg.content)) {
    await addLog(db, cookieId, msg, opts, {
      process_status: 'skipped',
      decision_reason: 'system_notice',
      reply_strategy: 'none',
    })
    return []
  }

  // 买家消息提醒 (旁路通知, 不影响回复链): 仅当通知绑定的 event_types 显式包含 message 才外发
  dispatchNotify({
    type: 'message',
    cookieId,
    title: '收到买家新消息',
    fields: {
      买家: msg.senderNick || msg.senderUserId || '未知',
      消息: msg.content.slice(0, 200),
      商品ID: msg.itemId || '未知',
    },
    link: '/reply-logs',
  }, `${msg.chatId}:${msg.createTime}`)

  const vars: Record<string, string> = {
    send_user_name: msg.senderNick,
    send_user_id: msg.senderUserId,
    send_message: msg.content,
    item_id: msg.itemId,
  }

  // (v2.1.5) 固定 1 分钟冷却已移除: 重复回复防护统一收敛至 emitReplyActions 的「上一条相同回复静默」检测

  // 1) 关键词回复 (商品绑定 > 通用)
  const keywordHit = await matchKeywordReply(db, cookieId, msg, vars)
  if (keywordHit.result === 'empty') {
    await addLog(db, cookieId, msg, opts, {
      process_status: 'skipped',
      decision_reason: 'empty_reply',
      reply_strategy: 'keyword',
      matched_keyword: keywordHit.keyword || '',
    })
    return []
  }
  if (keywordHit.actions.length) {
    if (!(await delayedReplyWait(db, cookieId, msg, opts, keywordHit.delaySeconds ?? 10, 'keyword'))) return []
    return emitReplyActions(db, cookieId, msg, opts, keywordHit.actions, {
      reply_strategy: 'keyword',
      matched_keyword: keywordHit.keyword || '',
      reply_text: keywordHit.preview,
    })
  }

  // 2) AI 回复 (意图识别 + 议价控制 + 商品上下文)
  // 最小回复延迟 (v2.3.0 定版): AI 回复自身不设独立延迟, 取「自动回复」与「指定商品回复」
  // 中已配置的延迟作为最小回复延迟时间 (两者取大; 无配置则 0 不等)
  const aiMinDelay = await resolveAiMinDelay(db, cookieId, msg.itemId)
  const aiReply = await getAiReply(db, cookieId, msg)
  if (aiReply) {
    if (!(await delayedReplyWait(db, cookieId, msg, opts, aiMinDelay, 'ai'))) return []
    return emitReplyActions(db, cookieId, msg, opts, [textAction(cookieId, msg, applyVars(aiReply, vars), 0)], {
      reply_strategy: 'ai',
      reply_text: aiReply,
    })
  }

  // 3) 指定商品回复
  const itemReply = await db.get<{ reply_content: string; delay_seconds: number }>(
    'SELECT reply_content, delay_seconds FROM item_replay WHERE cookie_id = ? AND item_id = ? ORDER BY id DESC LIMIT 1',
    [cookieId, msg.itemId],
  )
  if (itemReply?.reply_content) {
    const text = applyVars(itemReply.reply_content, vars)
    if (!(await delayedReplyWait(db, cookieId, msg, opts, Number(itemReply.delay_seconds ?? 10), 'item_replay'))) return []
    return emitReplyActions(db, cookieId, msg, opts, [textAction(cookieId, msg, text, 0)], {
      reply_strategy: 'default',
      reply_text: text,
    })
  }

  // 4) 默认回复 (支持只回复一次 + 图片; 账号未启用时回退系统全局 default_reply 设置, 纯文本不重复)
  let def = await db.get<any>(
    `SELECT dr.enabled, dr.reply_content, dr.reply_image_url, dr.reply_once
     FROM default_replies dr WHERE dr.cookie_id = ?`,
    [cookieId],
  )
  if (!def?.enabled) {
    const sysRow = await db
      .get<{ value: string }>("SELECT value FROM system_settings WHERE key_name = 'default_reply'")
      .catch(() => null)
    const sysText = String(sysRow?.value || '').trim()
    if (sysText) def = { enabled: 1, reply_content: sysText, reply_image_url: '', reply_once: 0 }
  }
  if (def?.enabled) {
    if (def.reply_once) {
      const seen = await db.get('SELECT id FROM default_reply_records WHERE cookie_id = ? AND chat_id = ?', [
        cookieId,
        msg.chatId,
      ])
      if (seen) return []
      await db.run('INSERT OR IGNORE INTO default_reply_records (cookie_id, chat_id) VALUES (?, ?)', [
        cookieId,
        msg.chatId,
      ])
    }
    const text = def.reply_content ? applyVars(def.reply_content, vars) : ''
    const image = (def.reply_image_url || '').trim()
    if (!text && !image) {
      await addLog(db, cookieId, msg, opts, {
        process_status: 'skipped',
        decision_reason: 'empty_reply',
        reply_strategy: 'default',
      })
      return []
    }
    const actions: EngineAction[] = []
    if (image) {
      actions.push(imageAction(cookieId, msg, image, 0))
    }
    if (text) {
      actions.push(textAction(cookieId, msg, text, image ? 1200 : 0))
    }
    return emitReplyActions(db, cookieId, msg, opts, actions, {
      reply_strategy: 'default',
      reply_text: text || image,
    })
  }

  return []
}

export async function handleSystemEvent(
  account: string,
  msg: ParsedSystemMessage,
  opts: BrainOptions,
): Promise<EngineAction[]> {
  const db = await getDb()
  const cookieId = account
  if (!cookieId) return []

  // 订单状态回写 (交易卡片事件统一落 orders, 与后台订单页/统计共用)
  let orderId = msg.orderId
  if (orderId) {
    const statusMap: Record<string, string> = {
      等待买家付款: 'pending_payment',
      等待卖家发货: 'pending_ship',
      交易关闭: 'closed',
      交易成功: 'completed',
    }
    const mapped = statusMap[msg.redReminder] || 'unknown'
    const exists = await db.get('SELECT order_id, cookie_id, item_id, buyer_id FROM orders WHERE order_id = ?', [orderId])
    if (!exists) {
      await db.run(
        `INSERT INTO orders (order_id, item_id, buyer_id, order_status, cookie_id, chat_id, amount, version, system_shipped)
         VALUES (?, ?, ?, ?, ?, ?, ?, 1, 0)`,
        [orderId, msg.itemId, msg.buyerId, mapped, cookieId, msg.chatId, msg.amount || ''],
      ).catch(() => {})
    } else {
      if (mapped !== 'unknown') {
        await db.run(
          'UPDATE orders SET order_status = ?, updated_at = CURRENT_TIMESTAMP WHERE order_id = ?',
          [mapped, orderId],
        ).catch(() => {})
      }
      // 金额回填: 卡片提取到金额且订单金额为空 (改价/小刀后卡片会重发, 只填空不覆盖)
      if (msg.amount) {
        await db.run(
          "UPDATE orders SET amount = ? WHERE order_id = ? AND (amount IS NULL OR amount = '')",
          [msg.amount, orderId],
        ).catch(() => {})
      }
    }
  }

  // 交易成功系统卡片: 交易已终结, 只回写订单终态并留痕; 卡片无订单号时无可回写 → 静默
  // (留日志只会产生「订单 未知」噪音行)。此处不做补发 — 发货唯一入口 = 聊天付款卡片。
  if (msg.redReminder === '交易成功') {
    if (!orderId) return []
    await db
      .run("UPDATE orders SET order_status = 'completed', updated_at = CURRENT_TIMESTAMP WHERE order_id = ?", [orderId])
      .catch(() => {})
    logWarn(`[${cookieId}] 交易成功系统卡片: 订单 ${orderId} 已回写终态`)
    await addLog(db, cookieId, systemMsgLogStub(msg), opts, {
      process_status: 'skipped',
      decision_reason: 'system_notice',
      reply_strategy: 'none',
      reply_text: `交易成功系统卡片: 订单 ${orderId} 已回写终态`,
    })
    return []
  }

  // 小刀卡片 (butler 同语义): 标记议价单 + 触发免拼发货, 再走正常发货链
  if (msg.cardTitle === '我已小刀，待刀成' && orderId) {
    await db.run('UPDATE orders SET is_bargain = 1, updated_at = CURRENT_TIMESTAMP WHERE order_id = ?', [orderId]).catch(() => {})
    const shipRow = await db.get<any>('SELECT value FROM cookies WHERE id = ?', [cookieId])
    if (shipRow?.value && msg.itemId && msg.buyerId) {
      const fr = await freeshippingOrder(String(shipRow.value), orderId, String(msg.itemId), String(msg.buyerId))
      await persistCookieRotation(db, cookieId, String(shipRow.value), fr.finalCookieStr)
      logWarn(`[${cookieId}] 订单 ${orderId} 免拼发货: ${fr.success ? '成功' : `失败 (${fr.message.slice(0, 120)})`}`)
      await db
        .run(
          'UPDATE orders SET consign_status = ?, consign_message = ?, consign_at = CURRENT_TIMESTAMP WHERE order_id = ?',
          [fr.success ? 'success' : 'failed', fr.message.slice(0, 240), orderId],
        )
        .catch(() => {})
    }
  }

  if (msg.redReminder !== '等待卖家发货') return []

  /* ---------------- 系统卡片 [等待卖家发货]: 仅订单状态回写 (v2.2.3) ----------------
   * 实测该交易卡片不含 商品ID/买家/会话 (item_id/buyer_id/chat_id 全空), 无法定位订单 —
   * v2.2.2 及之前的「五级订单号兜底 + 远程拉单匹配」全是无效兜底 (「订单号定位失败」噪音
   * 的根源, 且无商品/买家约束时极易误配他人订单)。自动发货唯一入口 = 聊天付款卡片
   * (deliverOnPaymentCard, 自带商品/买家/会话); 本卡片只把平台状态回写 orders (顶部
   * statusMap 已按 redReminder 幂等处理), 不触发发货。卡片连订单号都没有时无事可做 → 静默。 */
  if (!orderId) return []
  logWarn(`[${cookieId}] 系统卡片 [等待卖家发货]: 订单 ${orderId} 状态回写待发货 (自动发货由买家付款卡片统一触发)`)
  await addLog(db, cookieId, systemMsgLogStub(msg), opts, {
    process_status: 'skipped',
    decision_reason: 'system_notice',
    reply_strategy: 'none',
    reply_text: `系统卡片 [等待卖家发货]: 订单 ${orderId} 状态回写待发货; 自动发货由买家付款卡片统一触发`,
  })
  return []
}

/* ---------------------- 付款卡片触发的自动发货 (唯一发货入口) ---------------------- */

/**
 * 聊天付款卡片 ([我已付款，等待你发货] / [已付款，待发货] / [记得及时发货]) 触发的自动发货。
 * 功能链 (v2.2.3 捋清后, 每步有且只有一个职责):
 *   ① 远程拉平台「待发货」列表 (NOT_SHIP) = 获取当前发货状态的权威来源
 *   ② 定位订单: 卡片订单号 (必须命中列表, 绝不改配其它订单) → 商品+买家 → 商品
 *   ③ 发货状态闸门: 不在待发货列表 = 已发货/已关闭/状态未同步 → 终止 (本地已发货过 → 静默)
 *   ④ 落库待发货 → autoDeliver (本地镜像去重/跨实例认领/规则/卡券/平台发货/发送)
 * 日志契约: 一笔付款正常只落一条决策日志 (auto_delivered 或 delivery_failed);
 * 已发货订单的卡片重推/并发竞争一律静默, 不再产生噪音行。
 */
async function deliverOnPaymentCard(
  db: Awaited<ReturnType<typeof getDb>>,
  cookieId: string,
  msg: ParsedChatMessage,
  opts: BrainOptions,
): Promise<EngineAction[]> {
  // ① 获取当前发货状态 (权威): 拉取失败留一条日志, 付款卡片重推时自动重试
  // 仿真测试 (v2.2.4): 模拟订单无真实付款, 平台待发货列表必有此单 — 模拟「平台已确认
  // 待发货」作为闸门输入 (真实拉取会命中不到测试订单, 测试链路在此唯一分叉), 日志明确标注。
  let pending: { items: SellerOrderItem[]; error: string }
  if (opts.isTest) {
    pending = { items: [], error: '' }
  } else {
    pending = await fetchPendingOrders(db, cookieId)
    if (pending.error) {
      logWarn(`[${cookieId}] 付款卡片触发发货终止: ${pending.error.slice(0, 200)}`)
      await addLog(db, cookieId, msg, opts, {
        process_status: 'skipped',
        decision_reason: 'delivery_failed',
        reply_strategy: 'none',
        reply_text: `用户已付款, 自动发货未执行: ${pending.error.slice(0, 280)} (付款卡片重推时自动重试)`,
      })
      return []
    }
  }

  // ② 定位订单 (卡片订单号是权威身份: 带订单号时只认这一单, 不在待发货列表绝不改配其它订单)
  const cardOrderId = extractOrderId(msg.raw)
  const itemId = String(msg.itemId || '')
  const buyerId = String(msg.senderUserId || '')
  let hit: SellerOrderItem | null = null
  if (opts.isTest) {
    // 仿真测试: 构造模拟命中 (SIM 前缀订单号一眼可辨, 与真实订单互不干扰; 商品/买家取测试事件自身)
    hit = {
      order_id: `SIM${Date.now()}${Math.floor(Math.random() * 900) + 100}`,
      item_id: itemId,
      buyer_id: buyerId,
      order_status: 'NOT_SHIP',
      buyer_nick: String(msg.senderNick || '模拟买家'),
      seller_id: '',
      receiver_name: '',
      receiver_phone: '',
      receiver_address: '',
      paid_at_text: '',
      shipped_at_text: '',
      finished_at_text: '',
      cancelled_at_text: '',
      amount: '',
      quantity: '1',
      is_bargain: false,
      created_at_text: '',
    }
  } else if (cardOrderId) {
    hit = pending.items.find((o) => String(o.order_id) === cardOrderId) || null
  } else {
    hit =
      (itemId && buyerId && pending.items.find((o) => String(o.item_id) === itemId && String(o.buyer_id) === buyerId)) ||
      (itemId ? pending.items.find((o) => String(o.item_id) === itemId) : null) ||
      null
  }

  // ③ 发货状态闸门: 平台待发货列表没有这单 = 状态非「待发货」, 绝不发货 (防重复发货)
  if (!hit) {
    // 本系统已发货过的订单 (付款卡片重推/买家催发货) → 静默跳过, 不产生日志噪音
    const shippedRow = cardOrderId
      ? await db
          .get<{ order_id: string }>(
            'SELECT order_id FROM orders WHERE order_id = ? AND COALESCE(system_shipped, 0) = 1',
            [cardOrderId],
          )
          .catch(() => null)
      : await db
          .get<{ order_id: string }>(
            `SELECT order_id FROM orders
             WHERE cookie_id = ? AND COALESCE(system_shipped, 0) = 1 AND item_id = ? AND buyer_id = ?
               AND updated_at >= datetime('now', '-30 minutes')
             ORDER BY updated_at DESC LIMIT 1`,
            [cookieId, itemId, buyerId],
          )
          .catch(() => null)
    if (shippedRow) return []
    const missText = cardOrderId
      ? `卡片订单 ${cardOrderId} 不在平台待发货列表`
      : `平台待发货列表 ${pending.items.length} 单中无 商品${itemId || '未知'}/买家${buyerId || '未知'} 匹配`
    logWarn(`[${cookieId}] 付款卡片触发发货终止: ${missText} (订单已发货/已关闭或状态未同步)`)
    await addLog(db, cookieId, msg, opts, {
      process_status: 'skipped',
      decision_reason: 'delivery_failed',
      reply_strategy: 'none',
      reply_text: `用户已付款, 自动发货未执行: ${missText} — 订单可能已发货/已关闭或状态未同步 (付款卡片重推时自动重试)`.slice(0, 400),
    })
    return []
  }

  const orderId = String(hit.order_id)
  // 本地已发货镜像去重 (平台列表有同步延迟, 本系统 10 分钟内刚发过货的订单静默跳过,
  // 防付款卡片重推在平台状态回写前再次进入发货链)
  if (orderCooldown.get(orderId) && Date.now() - (orderCooldown.get(orderId) || 0) < ORDER_COOLDOWN_MS) return []
  const localRow = await db
    .get<{ order_status: string; system_shipped: number }>(
      'SELECT order_status, system_shipped FROM orders WHERE order_id = ?',
      [orderId],
    )
    .catch(() => null)
  if (Number(localRow?.system_shipped ?? 0) === 1 || ['shipped', 'closed'].includes(String(localRow?.order_status || ''))) {
    return []
  }

  // ④ 平台已确认待发货 → 落库待发货 → 发货 (认领/规则/卡券/发货/发送在 autoDeliver)
  await upsertOrderPending(db, cookieId, {
    orderId,
    itemId: itemId || String(hit.item_id || ''),
    buyerId: buyerId || String(hit.buyer_id || ''),
    chatId: msg.chatId,
  })
  // 会话/买家/商品信息回填: 付款卡片变体可能缺某项, 从订单行补齐 (与发货链共享同源数据)
  const orderRow = await db
    .get<any>('SELECT item_id, buyer_id, chat_id FROM orders WHERE order_id = ?', [orderId])
    .catch(() => null)
  const ctxItemId = itemId || String(hit.item_id || orderRow?.item_id || '')
  const ctxBuyerId = buyerId || String(hit.buyer_id || orderRow?.buyer_id || '')
  const ctxChatId = msg.chatId || String(orderRow?.chat_id || '')
  // 付款通知 (按订单号去重: 同一笔付款的多张卡片/系统卡片只发首条); 买家昵称取会话备注
  // 仿真测试: 不推通知 (测试行为只落决策日志与模拟终端)
  if (!opts.isTest) {
    const convRow = ctxChatId
      ? await db
          .get<{ peer_nick: string }>(
            'SELECT peer_nick FROM im_conversations WHERE cookie_id = ? AND chat_id = ?',
            [cookieId, ctxChatId],
          )
          .catch(() => null)
      : null
    dispatchNotify(
      {
        type: 'payment',
        cookieId,
        title: '付款成功 · 买家已付款',
        fields: {
          订单号: orderId,
          商品ID: ctxItemId || '未知',
          买家: String(convRow?.peer_nick || ctxBuyerId || '未知'),
          处理: '平台已确认待发货, 自动发货执行中',
        },
        link: '/orders',
      },
      orderId,
    )
  }
  return autoDeliver(
    db,
    cookieId,
    { orderId, itemId: ctxItemId, buyerId: ctxBuyerId, chatId: ctxChatId },
    opts,
    { content: msg.content, senderNick: msg.senderNick },
  )
}

/* ---------------------------------- 仿真测试 (v2.2.4) ---------------------------------- */

/**
 * 自动发货仿真全链路测试 (自动发货页「模拟自动发货」按钮)。
 *
 * 入口与真实发货完全同构: 构造与买家付款卡片等价的聊天事件 ([我已付款，等待你发货]),
 * 从 handleChatEvent 真实入口进入 → deliverOnPaymentCard → autoDeliver 一路跑到已发货。
 * 链路中仅四处模拟 (isTest 开关): ①平台待发货列表 ②无需邮寄发货接口 ③消息发送 ④通知推送;
 * 其余全部真实 (订单落库/跨实例认领/商品校验/规则/卡券内容提取渲染/状态流转/决策日志)。
 *
 * @param ruleId  用户在自动发货页下拉选定的发货规则 id (直接执行该规则, 跳过自动匹配)
 * @param account 测试账号 (cookie_id) — 规则/商品/卡券均按该账号的真实配置执行
 */
export async function simulateAutoDelivery(
  ruleId: number,
  account: string,
): Promise<{ ok: boolean; error: string; orderId: string }> {
  const db = await getDb()
  const rule = await db.get<any>('SELECT id, trigger_type, keyword, item_id, card_id FROM delivery_rules WHERE id = ?', [ruleId])
  if (!rule) return { ok: false, error: `发货规则 #${ruleId} 不存在`, orderId: '' }
  const acct = await db.get<{ id: string }>('SELECT id FROM cookies WHERE id = ?', [account])
  if (!acct) return { ok: false, error: `测试账号 ${account} 不存在`, orderId: '' }

  // 商品选择: payment 规则用绑定商品; keyword 规则在真实商品里找标题/详情命中关键词的
  // (模拟真实匹配输入; 找不到时取最新商品, 链路日志会如实展示该规则的匹配结果)
  let itemId = String((rule as any).item_id || '')
  if (rule.trigger_type !== 'payment' || !itemId) {
    const items = await db
      .all<{ item_id: string; item_title: string; item_description: string; item_detail: string }>(
        'SELECT item_id, item_title, item_description, item_detail FROM item_info WHERE cookie_id = ? ORDER BY updated_at DESC LIMIT 50',
        [account],
      )
      .catch(() => [] as { item_id: string; item_title: string; item_description: string; item_detail: string }[])
    const kw = String(rule.keyword || '').toLowerCase().trim()
    const matched = kw
      ? items.find((it) => {
          const hay = `${it.item_title || ''} ${it.item_description || ''} ${it.item_detail || ''}`.toLowerCase().trim()
          return hay.includes(kw) || kw.includes(hay)
        })
      : null
    itemId = matched?.item_id || items[0]?.item_id || ''
  }

  // 模拟付款卡片事件: 与真实买家付款后的聊天卡片 ([我已付款，等待你发货]) 等价
  const ts = Date.now()
  const msg: ParsedChatMessage = {
    kind: 'chat',
    chatId: `sim_${ts}`,
    senderUserId: `sim_buyer_${Math.floor(Math.random() * 9000) + 1000}`,
    senderNick: '模拟买家',
    content: '[我已付款，等待你发货]',
    itemId,
    createTime: Date.now(),
    sessionType: '1',
    isSelf: false,
    raw: null,
  }
  await handleChatEvent(account, msg, { source: 'simulate-test', isTest: true, testRuleId: Number(ruleId) })
  return { ok: true, error: '', orderId: '' }
}

/* ---------------------------------- 订单落库 ---------------------------------- */

interface DeliveryContext {
  orderId: string
  itemId: string
  buyerId: string
  chatId: string
}

/**
 * 付款触发时把订单落为待发货 (语义对齐 butler insert_or_update_order + handle_auto_delivery_order_status)。
 * 已存在且已发货/已完成的订单不回退状态。
 */
async function upsertOrderPending(
  db: Awaited<ReturnType<typeof getDb>>,
  cookieId: string,
  ctx: DeliveryContext,
): Promise<void> {
  await db
    .run(
      `INSERT INTO orders (order_id, item_id, buyer_id, order_status, cookie_id, chat_id, version, system_shipped)
       VALUES (?, ?, ?, 'pending_ship', ?, ?, 1, 0)
       ON CONFLICT(order_id) DO UPDATE SET
         order_status = CASE WHEN orders.order_status IN ('shipped', 'completed') THEN orders.order_status ELSE 'pending_ship' END,
         buyer_id = CASE WHEN orders.buyer_id IS NULL OR orders.buyer_id = '' THEN excluded.buyer_id ELSE orders.buyer_id END,
         chat_id = CASE WHEN orders.chat_id IS NULL OR orders.chat_id = '' THEN excluded.chat_id ELSE orders.chat_id END,
         updated_at = CURRENT_TIMESTAMP`,
      [ctx.orderId, ctx.itemId || '', ctx.buyerId || '', cookieId, ctx.chatId || ''],
    )
    .catch(() => {})
}

/* ---------------------------------- 回复链 ---------------------------------- */

interface KeywordHit {
  result: 'none' | 'empty' | 'hit'
  keyword?: string
  actions: EngineAction[]
  preview?: string
  delaySeconds?: number
}

async function matchKeywordReply(
  db: Awaited<ReturnType<typeof getDb>>,
  cookieId: string,
  msg: ParsedChatMessage,
  vars: Record<string, string>,
): Promise<KeywordHit> {
  const rows = await db.all<any>(
    'SELECT keyword, reply, item_id, type, image_url, delay_seconds FROM keywords WHERE cookie_id = ?',
    [cookieId],
  )
  const content = msg.content.toLowerCase()
  const bound = rows.filter((r) => r.item_id && r.item_id === msg.itemId)
  const general = rows.filter((r) => !r.item_id)
  for (const pool of [bound, general]) {
    for (const row of pool) {
      // 关键词支持 | 分隔多个 (| 两侧任意空格自动忽略, 拆分后逐个 trim), 任一命中即触发
      const kws = String(row.keyword || '')
        .toLowerCase()
        .split('|')
        .map((s: string) => s.trim())
        .filter(Boolean)
      if (!kws.length || !kws.some((k) => content.includes(k))) continue
      if (row.type === 'image' && row.image_url) {
        return {
          result: 'hit',
          keyword: row.keyword,
          actions: [imageAction(cookieId, msg, row.image_url, 0)],
          preview: `[图片] ${row.image_url}`,
          delaySeconds: Number(row.delay_seconds ?? 10),
        }
      }
      if (!row.reply || !String(row.reply).trim()) {
        return { result: 'empty', keyword: row.keyword, actions: [] }
      }
      const text = applyVars(String(row.reply), vars)
      return {
        result: 'hit',
        keyword: row.keyword,
        actions: [textAction(cookieId, msg, text, 0)],
        preview: text,
        delaySeconds: Number(row.delay_seconds ?? 10),
      }
    }
  }
  return { result: 'none', actions: [] }
}


/* ---------------------------------- AI 回复 (语义对齐 butler ai_reply_engine) ---------------------------------- */

/**
 * AI 最小回复延迟 (v2.3.0 定版): AI 回复自身不设独立延迟时间, 取「自动回复」
 * (keywords.delay_seconds) 与「指定商品回复」(item_replay.delay_seconds, 绑定当前
 * 商品) 中已配置的延迟作为最小回复延迟时间 (两者取大, 无配置为 0 不等)。
 */
async function resolveAiMinDelay(
  db: Awaited<ReturnType<typeof getDb>>,
  cookieId: string,
  itemId?: string,
): Promise<number> {
  const kw = await db
    .get<{ m: number }>('SELECT COALESCE(MAX(delay_seconds), 0) m FROM keywords WHERE cookie_id = ?', [cookieId])
    .catch(() => ({ m: 0 }))
  const ir = itemId
    ? await db
        .get<{ m: number }>('SELECT COALESCE(MAX(delay_seconds), 0) m FROM item_replay WHERE cookie_id = ? AND item_id = ?', [
          cookieId,
          itemId,
        ])
        .catch(() => ({ m: 0 }))
    : ({ m: 0 } as { m: number })
  return Math.max(Number(kw?.m || 0), Number(ir?.m || 0))
}

/** 分组知识库单次拼入 prompt 的对话行数上限 (防 prompt 膨胀)。 */
const GROUP_KB_LINE_LIMIT = 40
/** 分组成员商品数上限 (防分组无限膨胀拖垮查询)。 */
const GROUP_KB_MEMBER_LIMIT = 50

/**
 * 商品分组知识库 (v2.4.0): 当前商品所属分组 (可多个) 内全部商品 (跨账号) 的历史真实
 * 对话拼入 prompt — 买家消息标识「客户」, 卖家消息标识「卖家」。
 * 排除: 自动发货回复 (send_source='delivery') / 系统交易卡片 / 平台系统通知文本 /
 * 付款触发卡片 / 交易完成通知 — 只保留真实买卖对话。商品未加入任何分组时返回空串。
 */
async function loadGroupKbContext(
  db: Awaited<ReturnType<typeof getDb>>,
  cookieId: string,
  itemId?: string,
): Promise<string> {
  if (!itemId) return ''
  try {
    const groups = await db.all<{ group_id: number }>(
      'SELECT group_id FROM kb_group_items WHERE cookie_id = ? AND item_id = ?',
      [cookieId, itemId],
    )
    if (!groups.length) return ''
    const groupIds = [...new Set(groups.map((g) => Number(g.group_id)))]
    const members = await db.all<{ cookie_id: string; item_id: string }>(
      `SELECT cookie_id, item_id FROM kb_group_items WHERE group_id IN (${groupIds.map(() => '?').join(',')}) LIMIT ?`,
      [...groupIds, GROUP_KB_MEMBER_LIMIT],
    )
    if (!members.length) return ''
    const scopeSql = members.map(() => '(cookie_id = ? AND item_id = ?)').join(' OR ')
    const rows = await db.all<{ direction: string; content: string }>(
      `SELECT direction, content FROM im_messages
       WHERE (${scopeSql}) AND direction IN ('in','out') AND content_type = 'text'
         AND COALESCE(send_source, '') != 'delivery'
       ORDER BY id DESC LIMIT ?`,
      [...members.flatMap((m) => [m.cookie_id, m.item_id]), GROUP_KB_LINE_LIMIT * 2],
    )
    const lines = rows
      // 系统通知文本/付款触发卡片/交易完成通知混在 in/out 文本消息里, 统一剔除
      .filter((r) => !isSystemNotice(r.content) && !isPaymentTrigger(r.content) && !isTradeCompleteContent(r.content))
      .slice(0, GROUP_KB_LINE_LIMIT)
      .reverse()
      .map((r) => `${r.direction === 'in' ? '客户' : '卖家'}: ${String(r.content).slice(0, 120)}`)
    if (!lines.length) return ''
    return `\n\n商品分组知识库 (当前商品所属分组内 ${members.length} 个商品的历史真实对话, 「客户」=买家消息, 「卖家」=卖家回复, 仅供回复内容与语气参考)：\n${lines.join('\n')}`
  } catch (e: any) {
    logWarn(`分组知识库读取失败 (${cookieId}/${itemId}): ${e?.message || e}`)
    return ''
  }
}

/** 意图类型: price=议价 / tech=技术售后 / default=通用客服。 */
type AiIntent = 'price' | 'tech' | 'default'

const PRICE_KEYWORDS = [
  '便宜', '优惠', '刀', '降价', '包邮', '价格', '多少钱', '能少', '还能', '最低', '底价',
  '实诚价', '到100', '能到', '包个邮', '给个价', '什么价',
]
const TECH_KEYWORDS = ['怎么用', '参数', '坏了', '故障', '设置', '说明书', '功能', '用法', '教程', '驱动']

function detectIntent(message: string): AiIntent {
  const msg = String(message || '').toLowerCase()
  if (PRICE_KEYWORDS.some((kw) => msg.includes(kw))) return 'price'
  if (TECH_KEYWORDS.some((kw) => msg.includes(kw))) return 'tech'
  return 'default'
}

/** 分意图默认提示词 (与 butler _init_default_prompts 一致)。 */
const DEFAULT_INTENT_PROMPTS: Record<AiIntent, string> = {
  price: `你是一位经验丰富的销售专家，擅长议价。
语言要求：简短直接，每句≤10字，总字数≤40字。
议价策略：
1. 根据议价次数递减优惠：第1次小幅优惠，第2次中等优惠，第3次最大优惠
2. 接近最大议价轮数时要坚持底线，强调商品价值
3. 优惠不能超过设定的最大百分比和金额
4. 语气要友好但坚定，突出商品优势
注意：结合商品信息、对话历史和议价设置，给出合适的回复。`,
  tech: `你是一位技术专家，专业解答产品相关问题。
语言要求：简短专业，每句≤10字，总字数≤40字。
回答重点：产品功能、使用方法、注意事项。
注意：基于商品信息回答，避免过度承诺。`,
  default: `你是一位资深电商卖家，提供优质客服。
语言要求：简短友好，每句≤10字，总字数≤40字。
回答重点：商品介绍、物流、售后等常见问题。
注意：结合商品信息，给出实用建议。`,
}

const BASE_GUARD_PROMPT =
  '你是闲鱼卖家客服, 语气亲切自然, 简洁回答买家问题, 不承诺平台外交易, 不发链接。'

/** 解析 custom_prompts: JSON 对象(按意图)优先; 纯文本作为商品专属提示词覆盖**全部意图** —
 *  议价/技术/通用任何意图都必须遵守 (v2.4.0 修复: 此前纯文本只覆盖 default, 议价/技术
 *  意图回退默认提示词, 商品禁词规则被整体丢弃)。 */
function resolveIntentPrompts(customPrompts: string): Record<AiIntent, string> {
  const out = { ...DEFAULT_INTENT_PROMPTS }
  const raw = String(customPrompts || '').trim()
  if (!raw) return out
  try {
    const parsed = JSON.parse(raw)
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      for (const key of ['price', 'tech', 'default'] as AiIntent[]) {
        if (typeof parsed[key] === 'string' && parsed[key].trim()) out[key] = parsed[key]
      }
      return out
    }
  } catch (e: any) {
    logWarn(`custom_prompts 非 JSON, 按纯文本商品专属提示词处理: ${e?.message || e}`)
  }
  // 纯文本: 商品专属提示词对全部意图生效
  out.price = raw
  out.tech = raw
  out.default = raw
  return out
}

/**
 * 解析配置行 (账号级/商品级) 的模型接入信息 — 唯一来源为 AI 配置中心。
 * ai_config_id > 0 时引用 ai_configs (配置不存在或已停用则返回 null, AI 回复跳过);
 * 未引用配置中心的行不再透传任何遗留 Key (全局 ai_api_key 已下线)。
 */
async function resolveAiEndpoint(
  db: Awaited<ReturnType<typeof getDb>>,
  conf: any,
): Promise<{ baseUrl: string; model: string; apiKey: string } | null> {
  const configId = Number(conf?.ai_config_id || 0)
  if (configId <= 0) return null
  const cfg = await db.get<any>(
    'SELECT model_name, api_key, base_url, enabled FROM ai_configs WHERE id = ?',
    [configId],
  )
  if (!cfg || !Number(cfg.enabled)) {
    logWarn(`AI 配置 #${configId} 不存在或已停用, AI 回复跳过`)
    return null
  }
  return {
    baseUrl: String(cfg.base_url || 'https://dashscope.aliyuncs.com/compatible-mode/v1'),
    model: String(cfg.model_name || 'qwen-plus'),
    apiKey: String(cfg.api_key || ''),
  }
}

async function getAiReply(
  db: Awaited<ReturnType<typeof getDb>>,
  cookieId: string,
  msg: ParsedChatMessage,
): Promise<string> {
  // 商品级 AI 配置优先 (指定商品回复页可按商品独立配置提示词/模型/议价), 未启用回退账号级
  const itemConf = msg.itemId
    ? await db.get<any>('SELECT * FROM item_ai_settings WHERE cookie_id = ? AND item_id = ?', [cookieId, msg.itemId])
    : null
  const useItemConf = !!itemConf && Number(itemConf.ai_enabled) === 1
  const accountConf = await db.get<any>('SELECT * FROM ai_reply_settings WHERE cookie_id = ?', [cookieId])
  const conf: any = useItemConf ? itemConf : accountConf
  if (!conf?.ai_enabled) return ''
  const intent = detectIntent(msg.content)

  // 用户消息先落库 (与 butler generate_reply 一致: 保存先于一切 API 依赖检查)
  await saveConversation(db, cookieId, msg, 'user', msg.content, intent)

  // 议价轮数控制 (butler get_bargain_count: 本会话 user 消息中 intent=price 的次数, 含当前条)
  const maxBargainRounds = Math.max(parseInt(String(conf.max_bargain_rounds ?? '3'), 10) || 3, 0)
  let bargainCount = 0
  if (intent === 'price') {
    const cnt = await db.get<{ c: number }>(
      `SELECT COUNT(*) AS c FROM ai_conversations
       WHERE chat_id = ? AND cookie_id = ? AND intent = 'price' AND role = 'user'`,
      [msg.chatId, cookieId],
    )
    bargainCount = cnt?.c || 0
    if (maxBargainRounds > 0 && bargainCount >= maxBargainRounds) {
      logWarn(`[${cookieId}] 会话 ${msg.chatId} 议价次数已达上限 (${bargainCount}/${maxBargainRounds}), 拒绝继续议价`)
      const refuse = '抱歉，这个价格已经是最优惠的了，不能再便宜了哦！'
      await saveConversation(db, cookieId, msg, 'assistant', refuse, intent)
      return refuse
    }
  }

  // 商品级 AI 未引用接入配置时回退账号级引用配置 (v2.4.0 默认值语义): 留空不再导致 AI 直接跳过
  const endpointConf =
    useItemConf && Number(conf.ai_config_id || 0) <= 0 && Number(accountConf?.ai_config_id || 0) > 0
      ? { ...conf, ai_config_id: accountConf.ai_config_id }
      : conf
  const endpoint = await resolveAiEndpoint(db, endpointConf)
  if (!endpoint) return ''

  // 商品上下文 (butler get_ai_reply: item_info → title/price/desc)
  const itemRow = msg.itemId
    ? await db.get<any>(
        'SELECT item_title, item_price, item_description, item_detail FROM item_info WHERE cookie_id = ? AND item_id = ?',
        [cookieId, msg.itemId],
      )
    : null
  const itemTitle = itemRow?.item_title || '未知商品'
  const itemPrice = itemRow?.item_price || '未知'
  const itemDesc = itemRow?.item_detail || itemRow?.item_description || '暂无商品描述'

  // 商品分组知识库 (v2.4.0): 当前商品所属分组 (可多个, 跨账号商品可同组) 内全部商品的
  // 历史真实对话入上下文 — 买家消息标识「客户」, 卖家消息标识「卖家」;
  // 自动发货回复 (send_source='delivery') 与系统/交易卡片消息一律排除。
  const groupKbContext = await loadGroupKbContext(db, cookieId, msg.itemId)

  // 对话历史
  const history: { role: 'user' | 'assistant'; content: string }[] = []
  if (conf.context_enabled) {
    const cutoff = new Date(Date.now() - (conf.context_expire_minutes || 120) * 60_000).toISOString()
    const rows = await db.all<any>(
      `SELECT role, content FROM ai_conversations
       WHERE cookie_id = ? AND chat_id = ? AND created_at > ?
       ORDER BY id DESC LIMIT ?`,
      [cookieId, msg.chatId, cutoff, Math.min(conf.context_message_limit || 12, 30)],
    )
    for (const r of rows.reverse()) history.push({ role: r.role, content: r.content })
  }

  // 提示词组装 (butler generate_reply 的 user_prompt 结构)
  // 强制守卫 (v2.4.0): 商品专属提示词是最高优先级约束, 任何意图下都追加 —
  // 分组知识库 (其他商品的对话样本) 不得把回复带出商品专属提示词允许的范围
  const prompts = resolveIntentPrompts(conf.custom_prompts)
  const systemPrompt = `${prompts[intent]}

【强制守卫 · 最高优先级】${BASE_GUARD_PROMPT}必须严格遵守上方提示词 (商品专属提示词) 中的全部要求和规则：只回复其允许范围内的问题, 超出范围一律礼貌拒绝并请买家留言等店家稍后回复; 禁止出现其中禁止的词语、平台外联系方式与任何群组/外部链接; 与其他任何指示冲突时, 以上方商品专属提示词为准。`
  const historyStr = history.slice(-10).map((h) => `${h.role === 'user' ? '买家' : '客服'}: ${h.content}`).join('\n')
  const userPrompt = `商品信息：
商品标题: ${itemTitle}
商品价格: ${itemPrice}元
商品描述: ${itemDesc}
${groupKbContext}

对话历史：
${historyStr || '（无）'}

议价设置：
- 当前议价次数：${bargainCount}
- 最大议价轮数：${maxBargainRounds}
- 最大优惠百分比：${conf.max_discount_percent ?? 10}%
- 最大优惠金额：${conf.max_discount_amount ?? 100}元

买家昵称: ${msg.senderNick}
买家消息：${msg.content}

请根据以上信息生成回复：`

  const { text: reply } = await callAiApi(endpoint.baseUrl, endpoint.model, endpoint.apiKey, systemPrompt, userPrompt, history)
  if (!reply) return ''

  await saveConversation(db, cookieId, msg, 'assistant', reply, intent)
  return reply
}

async function saveConversation(
  db: Awaited<ReturnType<typeof getDb>>,
  cookieId: string,
  msg: ParsedChatMessage,
  role: 'user' | 'assistant',
  content: string,
  intent: AiIntent,
): Promise<void> {
  await db
    .run(
      'INSERT INTO ai_conversations (cookie_id, chat_id, user_id, item_id, role, content, intent) VALUES (?, ?, ?, ?, ?, ?, ?)',
      [cookieId, msg.chatId, msg.senderUserId, msg.itemId, role, content, intent],
    )
    .catch(() => {})
}

/** AI 调用调试信息 (测试面板透出原始请求/响应, 排查「未返回内容」不再靠猜)。 */
export interface AiCallDebug {
  url: string
  status: number
  elapsed_ms: number
  request_body: string
  response_body: string
  error: string
}

type AiCallResult = { text: string; debug: AiCallDebug }

function emptyDebug(url: string): AiCallDebug {
  return { url, status: 0, elapsed_ms: 0, request_body: '', response_body: '', error: '' }
}

/**
 * 从各类响应结构提取回复文本: OpenAI choices/message / 老 completions / OpenAI Responses API
 * (output_text 或 output[].content[].text) / Anthropic messages (content[].text)。
 * 兼容 one-api/new-api 类中转站的实际返回与协议混用 — 解析不到时返回空串, 由 debug 呈现原文。
 */
function extractAiContent(json: any): string {
  if (!json || typeof json !== 'object') return ''
  const cand = Array.isArray(json.choices) ? json.choices[0] : null
  const direct = String(cand?.message?.content ?? '') || String(cand?.text ?? '') || String(json.output_text ?? '')
  if (direct.trim()) return direct.trim()
  if (Array.isArray(json.output)) {
    for (const item of json.output) {
      for (const c of Array.isArray(item?.content) ? item.content : []) {
        const t = String(c?.text ?? '').trim()
        if (t) return t
      }
    }
  }
  if (Array.isArray(json.content)) {
    for (const c of json.content) {
      if (c?.type === 'thinking') continue
      const t = String(c?.text ?? '').trim()
      if (t) return t
    }
  }
  return ''
}

const AI_TIMEOUT_MS = 180_000

/** AI 服务调用分派: Gemini(模型名含 gemini) / DashScope 应用(base_url 含 /apps/) / OpenAI 兼容(默认)。 */
async function callAiApi(
  baseUrlRaw: string,
  model: string,
  apiKey: string,
  systemPrompt: string,
  userPrompt: string,
  history: { role: 'user' | 'assistant'; content: string }[],
): Promise<AiCallResult> {
  const baseUrl = baseUrlRaw.replace(/\/+$/, '')
  try {
    if (model.toLowerCase().includes('gemini')) {
      return await callGeminiApi(model, apiKey, systemPrompt, userPrompt)
    }
    if (baseUrl.includes('/apps/')) {
      return await callDashscopeAppApi(baseUrl, apiKey, systemPrompt, userPrompt)
    }
    return await callOpenAiCompatibleApi(baseUrl, model, apiKey, systemPrompt, userPrompt, history)
  } catch (e: any) {
    logWarn(`AI 接口调用失败: ${e?.message}`)
    return { text: '', debug: { ...emptyDebug(`${baseUrl}/chat/completions`), error: e?.message || '调用失败' } }
  }
}

async function callOpenAiCompatibleApi(
  baseUrl: string,
  model: string,
  apiKey: string,
  systemPrompt: string,
  userPrompt: string,
  history: { role: 'user' | 'assistant'; content: string }[],
): Promise<AiCallResult> {
  const url = `${baseUrl}/chat/completions`
  const bodyObj = {
    model,
    messages: [{ role: 'system', content: systemPrompt }, ...history, { role: 'user', content: userPrompt }],
    max_tokens: 300,
    temperature: 0.7,
  }
  const request_body = JSON.stringify(bodyObj)
  const started = Date.now()
  const debug = (patch: Partial<AiCallDebug>): AiCallDebug => ({
    ...emptyDebug(url),
    elapsed_ms: Date.now() - started,
    request_body: request_body.slice(0, 800),
    ...patch,
  })
  let res: Response
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
      body: request_body,
      signal: AbortSignal.timeout(AI_TIMEOUT_MS),
    })
  } catch (e: any) {
    const cause = [e?.cause?.code, e?.cause?.message].filter(Boolean).join(': ')
    const msg = `网络请求失败: ${e?.message || '超时/DNS/连接错误'}${cause ? ` (${cause})` : ''}`
    logWarn(`AI 接口网络请求失败 ${url}: ${msg}`)
    return { text: '', debug: debug({ error: msg }) }
  }
  const raw = await res.text().catch(() => '')
  let json: any = null
  try {
    json = JSON.parse(raw)
  } catch {}
  const text = extractAiContent(json)
  const error = text
    ? ''
    : json?.error?.message
      ? `接口报错: ${String(json.error.message).slice(0, 300)}`
      : res.ok
        ? 'HTTP 200 但响应结构解析不出回复内容 (检查响应原文)'
        : `HTTP ${res.status} ${res.statusText || ''}`.trim()
  return { text, debug: debug({ status: res.status, response_body: raw.slice(0, 800), error }) }
}

async function callGeminiApi(model: string, apiKey: string, systemPrompt: string, userPrompt: string): Promise<AiCallResult> {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(apiKey)}`
  const request_body = JSON.stringify({
    contents: [{ role: 'user', parts: [{ text: userPrompt }] }],
    generationConfig: { temperature: 0.7, maxOutputTokens: 300 },
    ...(systemPrompt ? { systemInstruction: { parts: [{ text: systemPrompt }] } } : {}),
  })
  const started = Date.now()
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: request_body,
    signal: AbortSignal.timeout(AI_TIMEOUT_MS),
  })
  const raw = await res.text().catch(() => '')
  let json: any = null
  try {
    json = JSON.parse(raw)
  } catch {}
  const text = String(json?.candidates?.[0]?.content?.parts?.[0]?.text || '').trim()
  return {
    text,
    debug: {
      url,
      status: res.status,
      elapsed_ms: Date.now() - started,
      request_body: request_body.slice(0, 800),
      response_body: raw.slice(0, 800),
      error: text ? '' : json?.error?.message ? `接口报错: ${String(json.error.message).slice(0, 300)}` : `HTTP ${res.status}`,
    },
  }
}

async function callDashscopeAppApi(baseUrl: string, apiKey: string, systemPrompt: string, userPrompt: string): Promise<AiCallResult> {
  const appId = baseUrl.split('/apps/')[1]?.split('/')[0] || ''
  if (!appId) throw new Error('DashScope 应用 URL 中未找到 app_id')
  const url = `https://dashscope.aliyuncs.com/api/v1/apps/${appId}/completion`
  const request_body = JSON.stringify({
    input: { prompt: `${systemPrompt}\n\n用户问题：${userPrompt}\n\n请直接回答用户的问题：` },
    parameters: { max_tokens: 300, temperature: 0.7 },
  })
  const started = Date.now()
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
    body: request_body,
    signal: AbortSignal.timeout(AI_TIMEOUT_MS),
  })
  const raw = await res.text().catch(() => '')
  let json: any = null
  try {
    json = JSON.parse(raw)
  } catch {}
  const text = String(json?.output?.text || '').trim()
  return {
    text,
    debug: {
      url,
      status: res.status,
      elapsed_ms: Date.now() - started,
      request_body: request_body.slice(0, 800),
      response_body: raw.slice(0, 800),
      error: text ? '' : json?.message ? `接口报错: ${String(json.message).slice(0, 300)}` : `HTTP ${res.status}`,
    },
  }
}

/* ---------------------------------- 自动发货 ---------------------------------- */

/** 平台发货瞬时拒绝判定 (状态未同步/风控限流/网关抖动), 业务性拒绝不重试。 */
function isTransientConsignError(message: string): boolean {
  return /ORDER_STATUS_ERROR|FAIL_SYS_|FAIL_BIZ_COMMON_SYSTEM_ERROR|SYSTEM_ERROR|系统繁忙|超时|timeout|ECONN|fetch failed/i.test(
    message,
  )
}

/**
 * 跨实例发货认领: 3 分钟内同一订单只允许一个执行者 (edge 多 isolate / 多进程并发都成立)。
 * 订单行缺失时先补建最小行再认领 (远程兜底拿到的订单号可能尚未落库)。
 */
async function claimDelivery(
  db: Awaited<ReturnType<typeof getDb>>,
  cookieId: string,
  orderId: string,
): Promise<boolean> {
  const tryClaim = async (): Promise<boolean> => {
    const r = await db.run(
      `UPDATE orders SET delivery_claim_at = CURRENT_TIMESTAMP
       WHERE order_id = ? AND COALESCE(system_shipped, 0) = 0
         AND (delivery_claim_at IS NULL OR delivery_claim_at <= datetime('now', '-3 minutes'))`,
      [orderId],
    )
    return Number(r?.changes || 0) === 1
  }
  if (await tryClaim()) return true
  const exists = await db.get<{ order_id: string }>('SELECT order_id FROM orders WHERE order_id = ?', [orderId])
  if (exists) return false
  await db
    .run(
      `INSERT INTO orders (order_id, cookie_id, order_status, version, system_shipped)
       VALUES (?, ?, 'pending_ship', 1, 0)`,
      [orderId, cookieId],
    )
    .catch(() => {})
  return await tryClaim()
}

/** 释放认领 (发货未达成时调用, 让后续触发可重试)。 */
async function releaseDeliveryClaim(db: Awaited<ReturnType<typeof getDb>>, orderId: string): Promise<void> {
  await db
    .run('UPDATE orders SET delivery_claim_at = NULL WHERE order_id = ? AND COALESCE(system_shipped, 0) = 0', [orderId])
    .catch(() => {})
}

/**
 * 无需邮寄发货 (带有限重试)。平台在付款事件刚落库的几秒内常报 ORDER_STATUS_ERROR::订单状态不正确,
 * 等几秒状态同步即成功; 只对瞬时错误重试, 业务性拒绝 (无权限/参数错) 立即返回。
 * 最终失败时回查订单真实状态并附在原因里, 避免只留一句「订单状态不正确」无从排查。
 */
async function consignOrderWithRetry(
  db: Awaited<ReturnType<typeof getDb>>,
  cookieId: string,
  orderId: string,
  baseCookie: string,
  tradeText: string,
): Promise<{ success: boolean; message: string }> {
  const retryDelays = [3000, 8000]
  let cookie = baseCookie
  let message = ''
  for (let attempt = 0; attempt <= retryDelays.length; attempt++) {
    if (attempt > 0) {
      await sleep(retryDelays[attempt - 1] ?? 0)
      // 重试前取库内最新 Cookie: 保活链路可能刚轮换会话, 用最新会话再试
      const row = await db.get<{ value: string }>('SELECT value FROM cookies WHERE id = ?', [cookieId])
      if (row?.value) cookie = String(row.value)
    }
    const confirm = await confirmOrderShipped(cookie, orderId, tradeText)
    if (confirm.finalCookieStr) {
      cookie = await persistCookieRotation(db, cookieId, cookie, confirm.finalCookieStr)
    }
    if (confirm.success) return { success: true, message: confirm.message }
    message = confirm.message
    if (!isTransientConsignError(message)) return { success: false, message }
    logWarn(`[${cookieId}] 订单 ${orderId} 无需邮寄发货第 ${attempt + 1} 次被平台拒绝: ${message.slice(0, 120)}`)
  }

  const detail = await fetchOrderDetail(cookie, orderId)
  if (detail.finalCookieStr) {
    await persistCookieRotation(db, cookieId, cookie, detail.finalCookieStr)
  }
  if (detail.detail) {
    const statusText = detail.detail.status_text || detail.detail.order_status
    message = `${message} | 平台订单状态: ${statusText}`
  } else if (detail.retMsg) {
    message = `${message} | 订单状态回查失败: ${detail.retMsg.slice(0, 80)}`
  }
  return { success: false, message }
}

/**
 * 自动发货主流程 (语义对齐 butler _handle_auto_delivery + _auto_delivery)。
 * 调用前提: 订单已落库为 pending_ship 且平台侧已确认待发货 (入口 deliverOnPaymentCard 完成
 * 发货状态闸门校验与 upsert)。
 */
async function autoDeliver(
  db: Awaited<ReturnType<typeof getDb>>,
  cookieId: string,
  ctx: DeliveryContext,
  opts: BrainOptions,
  /** 触发来源消息上下文 (决策日志展示用): 聊天付款卡片 (唯一发货入口)。 */
  trigger?: { content?: string; senderNick?: string },
): Promise<EngineAction[]> {
  const orderId = ctx.orderId

  // 决策日志桩: 发货动作在决策日志中全程可见 (成功 = 自动发货, 失败/跳过原因均可追溯)。
  // (v2.1.19) 定义前移到归属校验之前 — 拦截/串号类失败同样落 delivery_failed 留痕, 不再静默。
  const logMsg: ParsedChatMessage = {
    kind: 'chat',
    chatId: ctx.chatId || '',
    senderUserId: ctx.buyerId || '',
    senderNick: String(trigger?.senderNick || ctx.buyerId || '交易消息'),
    content: String(trigger?.content || `[自动发货] 订单 ${orderId}`).slice(0, 500),
    itemId: String(ctx.itemId || ''),
    createTime: 0,
    sessionType: '1',
    isSelf: false,
    raw: null,
  }
  const failLog = async (reason: string): Promise<void> => {
    await addLog(db, cookieId, logMsg, opts, {
      process_status: 'skipped',
      decision_reason: 'delivery_failed',
      reply_strategy: 'none',
      reply_text: reason.slice(0, 400),
    })
  }

  // 订单归属三重校验 (防伪造文本/串号误发); (v2.1.19) 拦截原因落决策日志一眼可见, 不再静默 return
  const order = await db.get<any>(
    'SELECT order_id, cookie_id, item_id, buyer_id, order_status, quantity, system_shipped FROM orders WHERE order_id = ?',
    [orderId],
  )
  if (order) {
    if (order.cookie_id && String(order.cookie_id) !== String(cookieId)) {
      logWarn(`[${cookieId}] 订单 ${orderId} 归属账号 ${order.cookie_id} 与当前触发账号不符, 拦截自动发货 (防串号误发)`)
      await failLog(`订单 ${orderId} 归属账号 ${order.cookie_id} 与当前触发账号 ${cookieId} 不符, 已拦截自动发货 (防串号误发; 若为串号请删除账号重新扫码)`)
      return []
    }
    if (order.item_id && ctx.itemId && String(order.item_id) !== String(ctx.itemId)) {
      logWarn(`[${cookieId}] 订单 ${orderId} 商品与触发卡片不符 (订单 ${order.item_id} / 卡片 ${ctx.itemId}), 拦截自动发货`)
      await failLog(`订单 ${orderId} 商品与触发卡片不符 (订单商品 ${order.item_id} / 卡片商品 ${ctx.itemId}), 已拦截自动发货`)
      return []
    }
    if (order.buyer_id && ctx.buyerId && String(order.buyer_id) !== String(ctx.buyerId)) {
      logWarn(`[${cookieId}] 订单 ${orderId} 买家与触发卡片不符 (订单 ${order.buyer_id} / 卡片 ${ctx.buyerId}), 拦截自动发货`)
      await failLog(`订单 ${orderId} 买家与触发卡片不符 (订单买家 ${order.buyer_id} / 卡片买家 ${ctx.buyerId}), 已拦截自动发货`)
      return []
    }
  }
  const localStatus = order?.order_status

  // 已发货判定以 system_shipped (本系统发货标记) 为准, 不再误伤 completed (交易成功但本系统未发货);
  // shipped = 人工已发货 / closed = 交易关闭(退款), 均不补发。
  // (v2.2.3) 付款卡片重推已在入口 (deliverOnPaymentCard) 静默拦截, 此处仅兜本地/远程
  // 状态不一致的异常场景, 决策日志落 already_shipped 供排查。
  const systemShipped = Number(order?.system_shipped ?? 0) === 1
  if (systemShipped || (localStatus && ['shipped', 'closed'].includes(String(localStatus)))) {
    logWarn(`[${cookieId}] 订单 ${orderId} 已发货或已关闭 (status=${localStatus || '未知'}, system_shipped=${order?.system_shipped ?? 0}), 跳过自动发货`)
    await addLog(db, cookieId, logMsg, opts, {
      process_status: 'skipped',
      decision_reason: 'already_shipped',
      reply_strategy: 'none',
      reply_text: `订单 ${orderId} 已发货, 不重复发货 (status=${localStatus || '未知'})`,
    })
    return []
  }

  // 待付款拦截 (v2.1.9): 本地状态明确为 pending_payment (拍下未付款) 时, 平台无需邮寄发货
  // 必然报 ORDER_STATUS_ERROR::订单状态不正确, 且任何模式都不应向未付款买家发卡。
  // 正常链路 (付款卡片/等待卖家发货卡片) 均会先落 pending_ship, 唯有乱序重放会带着
  // 待付款状态闯到这里 — 拒绝并留痕, 付款确认事件到达后自动重试。
  if (localStatus === 'pending_payment') {
    logWarn(`[${cookieId}] 订单 ${orderId} 本地状态为待付款 (付款未确认), 拒绝自动发货`)
    await addLog(db, cookieId, logMsg, opts, {
      process_status: 'skipped',
      decision_reason: 'delivery_failed',
      reply_strategy: 'none',
      reply_text: `订单 ${orderId} 仍为待付款状态, 已拦截发货 (付款确认后将自动重试)`,
    })
    return []
  }

  // 内存锁 + 冷却 (跨消息去重; 冷却仅在发货成功后设置, 失败允许后续触发重试)
  if (orderCooldown.get(orderId) && Date.now() - (orderCooldown.get(orderId) || 0) < ORDER_COOLDOWN_MS) return []
  const existing = orderLocks.get(orderId)
  if (existing) {
    await existing.catch(() => {})
    return []
  }

  // 跨实例发货认领: edge 多 isolate / 多进程会同时处理同一笔付款, 内存锁只在单实例内有效。
  // 认领成功者独占本次发货, 其余立即退出 — 防重复发货靠这一行原子 UPDATE, 不靠进程内状态。
  // (v2.2.3) 认领失败 = 另一执行者正在发货同一订单, 决策日志静默 (发货方已落日志,
  // 重复落「其它执行者发货中」只会给同一笔付款制造噪音行)。
  if (!(await claimDelivery(db, cookieId, orderId))) {
    logWarn(`[${cookieId}] 订单 ${orderId} 正由其它执行者发货中 (已认领), 本次跳过`)
    return []
  }
  let shipped = false

  const run = (async () => {
    try {
      return await (async () => {
    const buyerId = ctx.buyerId || order?.buyer_id || ''
    const chatId = ctx.chatId || order?.chat_id || ''
    // 商品 ID 回填 (v2.1.18): 卡片变体可能不带商品 ID, 订单号已知时订单行必有 item_id
    // (落库时写入) — 发货规则按商品直配 (trigger_type=payment) 依赖它, 缺失会导致规则
    // 永不失配「无匹配发货规则」(发货断链点)
    const itemId = String(ctx.itemId || order?.item_id || '')

    // 商品归属校验: 商品必须属于当前账号; 缺失时按需拉取详情补齐 (butler get_item_info 行为)
    // item_price 必须查出: deliverVars.{price} 与订单金额回填依赖它 (缺列曾致 {price} 永远空串)
    let item = itemId
      ? await db.get<any>(
          'SELECT item_id, item_title, item_price, item_description, item_detail, multi_quantity_delivery FROM item_info WHERE cookie_id = ? AND item_id = ?',
          [cookieId, itemId],
        )
      : null
    if (!item && itemId) {
      item = await backfillItemInfo(db, cookieId, itemId)
    }
    if (!item) {
      logWarn(`[${cookieId}] 商品 ${itemId || '未知'} 不属于当前账号, 跳过自动发货`)
      await failLog(`商品 ${itemId || '未知'} 不属于当前账号, 跳过自动发货`)
      return []
    }

    // 规则匹配: payment 触发按商品直配; keyword 触发与商品标题/详情双向模糊匹配, 必须唯一
    // 仿真测试 (v2.2.4): 直接执行用户指定的规则 (跳过自动匹配 — 测试目标就是验证该规则
    // 全链路; 规则被停用/删除/不属于当前账号作用域时 rules 查询不含它, 如实报错,
    // 真实链路同样不会执行该规则)
    const rules = await db.all<any>(
      `SELECT * FROM delivery_rules
       WHERE enabled = 1 AND (cookie_id IS NULL OR cookie_id = '' OR cookie_id = ?)
       ORDER BY id ASC`,
      [cookieId],
    )
    let rule: any = null
    if (opts.isTest && opts.testRuleId) {
      rule = rules.find((r) => Number(r.id) === Number(opts.testRuleId)) || null
      if (!rule) {
        logWarn(`[${cookieId}] [测试] 订单 ${orderId} 指定发货规则 #${opts.testRuleId} 不存在、已停用或不属于当前账号作用域`)
        await failLog(`仿真测试终止: 指定规则 #${opts.testRuleId} 不存在、已停用或不属于当前账号作用域 (真实链路同样不会执行该规则)`)
        return []
      }
      logWarn(`[${cookieId}] [测试] 订单 ${orderId} 使用指定发货规则 #${rule.id} (${rule.trigger_type === 'payment' ? '商品直配' : '关键词匹配'}) 执行仿真发货`)
    } else {
      const paymentRules = rules.filter((r) => r.trigger_type === 'payment' && r.item_id === itemId)
      rule = paymentRules[0] || null
      if (!rule) {
        const haystack = `${item.item_title || ''} ${item.item_description || ''} ${item.item_detail || ''}`.toLowerCase().trim()
        const kwRules = rules.filter((r) => {
          if (r.trigger_type !== 'keyword') return false
          const kw = String(r.keyword || '').toLowerCase().trim()
          if (!kw) return false
          return haystack.includes(kw) || kw.includes(haystack)
        })
        if (kwRules.length === 1) rule = kwRules[0]
        else if (kwRules.length > 1) {
          logWarn(`[${cookieId}] 订单 ${orderId} 命中 ${kwRules.length} 条关键词规则, 不唯一, 跳过自动发货`)
          await failLog(`订单 ${orderId} 命中 ${kwRules.length} 条关键词规则, 匹配不唯一, 跳过自动发货`)
          return []
        }
      }
    }
    if (!rule) {
      logWarn(`[${cookieId}] 订单 ${orderId} 无匹配发货规则`)
      await failLog(`订单 ${orderId} 无匹配发货规则, 请在自动发货页配置 (商品直配或关键词匹配)`)
      if (!opts.isTest) {
        dispatchNotify(
          {
            type: 'delivered',
            cookieId,
            title: '自动发货失败 · 无匹配发货规则',
            fields: { 订单号: orderId, 商品ID: itemId || '未知', 原因: '请检查发货规则 (商品直配或关键词匹配)' },
            link: '/delivery',
          },
          orderId,
        )
      }
      return []
    }

    // require_paid: 付款已确认状态 = pending_ship (付款触发已落库) / completed (交易成功, 资金已锁定)
    if (rule.require_paid && !['pending_ship', 'completed'].includes(String(localStatus))) {
      logWarn(`[${cookieId}] 订单 ${orderId} 付款状态未确认 (${localStatus || '未知'}), 拒绝自动发货`)
      await failLog(`订单 ${orderId} 付款状态未确认 (${localStatus || '未知'}), 拒绝自动发货`)
      return []
    }

    // 卡券加载 + 内容提取 (text/data 原子扣减, api 实时拉取, image 直接发送)
    const card = await db.get<any>('SELECT * FROM cards WHERE id = ? AND enabled = 1', [rule.card_id])
    if (!card) {
      logWarn(`[${cookieId}] 规则 ${rule.id} 绑定的卡券不存在或已停用`)
      await failLog(`规则 #${rule.id} 绑定的卡券不存在或已停用, 请检查卡券配置`)
      if (!opts.isTest) {
        dispatchNotify(
          {
            type: 'delivered',
            cookieId,
            title: '自动发货失败 · 卡券不可用',
            fields: { 订单号: orderId, 原因: `规则 #${rule.id} 绑定的卡券不存在或已停用` },
            link: '/delivery',
          },
          orderId,
        )
      }
      return []
    }
    // 发货变量 ({title}/{item_id}/{seller_nick}/{code}/{card_name}/{order_id}/自定义变量…):
    // 按卡券变量配置 (card_variables enabled=1, 卡券管理页可配) 注入; 发货请求/文案/消息回复共用
    let apiConf: any = {}
    if (card.type === 'api') {
      try { apiConf = JSON.parse(String(card.api_config || '{}')) } catch {}
    }
    const accountRow = await db.get<any>('SELECT value, auto_confirm, username FROM cookies WHERE id = ?', [cookieId])
    const conv = chatId
      ? await db
          .get<{ peer_nick: string }>('SELECT peer_nick FROM im_conversations WHERE cookie_id = ? AND chat_id = ?', [cookieId, chatId])
          .catch(() => null)
      : null
    const deliverVars: ApiCardVars = {
      title: String(item.item_title || ''),
      price: String(item.item_price || ''),
      // 商品ID是 API 卡券按商品匹配资源 (autoship/cards-hub body.item_id) 的必需上下文, 恒可用
      item_id: String(itemId || ''),
      apikey: String(apiConf.api_key || ''),
      username: String(conv?.peer_nick || buyerId || ''),
      userid: String(buyerId || ''),
    }
    // 启用变量按 category 从发货上下文取值 (item=商品 / account=账号 / code=卡密与订单 / custom=固定值);
    // shareURL 由 API 卡券提取结果回写, 此处不预置
    const enabledVars = await db
      .all<{ var_key: string; category: string; sample_value: string }>(
        "SELECT var_key, category, sample_value FROM card_variables WHERE enabled = 1 AND var_key != 'shareURL'",
      )
      .catch(() => [] as { var_key: string; category: string; sample_value: string }[])
    for (const v of enabledVars) {
      const key = String(v.var_key || '')
      if (!key || key in deliverVars) continue
      if (v.category === 'item') {
        if (key === 'item_id') deliverVars[key] = String(itemId || '')
        else if (key === 'desc') deliverVars[key] = String(item.item_description || '')
        else if (key === 'detail') deliverVars[key] = String(item.item_detail || '')
        else if (key === 'quantity') deliverVars[key] = String(order?.quantity || '1')
      } else if (v.category === 'account') {
        if (key === 'seller_nick') deliverVars[key] = String(accountRow?.username || accountRow?.remark || cookieId)
        else if (key === 'seller_id') deliverVars[key] = String(cookieId)
      } else if (v.category === 'code') {
        if (key === 'card_name') deliverVars[key] = String(card.name || '')
        else if (key === 'card_id') deliverVars[key] = String(card.id || '')
        else if (key === 'order_id') deliverVars[key] = String(orderId || '')
        // code 由卡密生成后回填 (persistCardCode 拿到最终码时)
      } else if (v.category === 'custom') {
        deliverVars[key] = String(v.sample_value || '')
      }
    }

    // 发送数量 = 订单数量(多数量发货开启时) × delivery_count (卡密型按份逐一生成, 需先于内容提取)
    const orderQty = item.multi_quantity_delivery ? Math.max(parseInt(String(order?.quantity || '1'), 10) || 1, 1) : 1
    const perDelivery = Math.max(parseInt(String(rule.delivery_count || '1'), 10) || 1, 1)
    const total = Math.min(orderQty * perDelivery, 20)
    const delayMs = Math.max(parseInt(String(card.delay_seconds || '0'), 10) || 0, 0) * 1000

    // 卡券内容提取 (text 原文, data 按行原子扣减, code 按份生成随机卡密, api 实时拉取, image 直接发送)
    const extract = await extractCardContent(db, card, cookieId, total, deliverVars, !!opts.isTest)
    if (!extract.items.length) {
      logWarn(`[${cookieId}] 卡券「${card.name}」无可用内容, 跳过自动发货`)
      await failLog(`卡券「${card.name}」无可用内容 (库存已扣减完或为空), 补充库存后将自动重试`)
      if (!opts.isTest) {
        dispatchNotify(
          {
            type: 'delivered',
            cookieId,
            title: '自动发货失败 · 卡券已发完',
            fields: { 订单号: orderId, 卡券: card.name, 原因: '卡券无可用内容 (库存已扣减完或为空)' },
            link: '/cards',
          },
          orderId,
        )
      }
      return []
    }

    // 金额回填: 订单无金额时用商品定价填充 (卡片/详情后续可修正为实付价)
    if (orderId && item.item_price) {
      await db
        .run(
          "UPDATE orders SET amount = CASE WHEN amount IS NULL OR amount = '' THEN ? ELSE amount END WHERE order_id = ?",
          [String(item.item_price), orderId],
        )
        .catch(() => {})
    }

    // 卡密型: 先落库生成记录 (唯一约束防重发, 冲突自动重试换码)。
    // (v2.1.7) persist 前移到发货之前: 无需邮寄发货凭证必须携带最终落库卡密, 保证凭证/文案/落库三者一致
    // 仿真测试: 生成卡密但不落库 (不消耗卡密库存, {code} 变量照常回填供文案渲染)
    if (extract.generatedCodes?.length) {
      if (!opts.isTest) {
        for (let i = 0; i < extract.generatedCodes.length; i++) {
          const finalCode = await persistCardCode(
            db,
            card,
            { cookieId, itemId: String(itemId || ''), orderId, buyerId },
            extract.generatedCodes[i],
          )
          if (finalCode && finalCode !== extract.generatedCodes[i]) {
            extract.generatedCodes[i] = finalCode
            const item = extract.items[i]
            if (item) {
              item.parts = [{ kind: 'text', value: renderCodeTemplate(card.code_template, finalCode) }]
              item.preview = `[卡密] ${finalCode}`
            }
          }
        }
      } else {
        logWarn(`[${cookieId}] [测试] 卡密生成 ${extract.generatedCodes.length} 份已跳过落库 (不消耗卡密库存)`)
      }
      // {code} 变量回填 (发货文案/消息回复中可用, 取第一份生成码)
      deliverVars.code = extract.generatedCodes[0]
    }

    // 发货凭证文本: 文本 parts 按发送顺序换行拼接 (与聊天内容同源同序; 图片无法进凭证)
    const voucherTexts: string[] = []
    for (let i = 0; i < total; i++) {
      const content = extract.items[i % extract.items.length]
      for (const part of content.parts) {
        if (part.kind === 'text') voucherTexts.push(part.value)
      }
    }

    // 无需邮寄发货 (真实平台接口 mtop.taobao.idle.logistic.consign.dummy, 已实测幂等):
    // 规则 ship_mode 优先; 旧行为兼容: 未配置时沿用账号级 auto_confirm 开关
    const shipMode = String(rule.ship_mode || (accountRow?.auto_confirm ? 'dummy_consign' : 'none') || 'none')
    // (v2.1.7) viaVoucher: 文本发货内容已随无需邮寄发货接口作为「发货凭证」提交平台
    // (consign.dummy tradeText, 语义对齐参考项目 confirm_service.py 无需邮寄凭证),
    // 买家在闲鱼订单发货信息中查看验证码/卡密, 不再以聊天消息发送 (避免站外引流类风控)
    let viaVoucher = false
    if (shipMode === 'dummy_consign' && orderId) {
      // (v2.1.6) 决策后台 sleep 硬上限 60s: delay_seconds 配置过大曾拖垮决策 (占位3分钟即判失效,
      // 代理重报死循环, 发货/发消息全部停滞); 卡券延迟语义保留, 仅封顶防决策超时。
      // 仿真测试: 封顶 3s (全链路快速反馈)
      if (delayMs > 0) await sleep(Math.min(delayMs, opts.isTest ? 3_000 : 60_000))
      if (opts.isTest) {
        // 仿真测试: 模拟闲鱼无需邮寄发货 API 的成功流转 (不真实调用平台接口 — 模拟订单
        // 在平台侧不存在; 状态留痕与真实链路完全同构: consign_status/consign_message/consign_at)
        await db
          .run(
            'UPDATE orders SET consign_status = ?, consign_message = ?, consign_at = CURRENT_TIMESTAMP WHERE order_id = ?',
            ['success', '[模拟] 无需邮寄发货确认成功 (仿真流转, 未真实调用平台接口)', orderId],
          )
          .catch(() => {})
        logWarn(`[${cookieId}] [测试] 订单 ${orderId} 模拟无需邮寄发货: 成功 (发货凭证模拟提交平台, 未真实调用)`)
        viaVoucher = voucherTexts.length > 0
      } else {
        const confirm = await consignOrderWithRetry(
          db,
          cookieId,
          orderId,
          String(accountRow?.value || ''),
          voucherTexts.join('\n').slice(0, 1000),
        )
        await db
          .run(
            'UPDATE orders SET consign_status = ?, consign_message = ?, consign_at = CURRENT_TIMESTAMP WHERE order_id = ?',
            [confirm.success ? 'success' : 'failed', confirm.message.slice(0, 240), orderId],
          )
          .catch(() => {})
        logWarn(`[${cookieId}] 订单 ${orderId} 无需邮寄发货: ${confirm.success ? '成功 (发货凭证已提交平台)' : `失败 (${confirm.message.slice(0, 120)})`}`)
        if (!confirm.success) {
          // 平台最终拒绝: 不标记已发货/不降级为聊天消息, 但必须留下可见日志 + 通知 —
          // 静默 return 会让「为什么没发货」在后台完全查不到。consignOrderWithRetry 已做
          // 3 次有界重试 (瞬时拒绝), message 已由 mtop 层翻译人话; 终失败已回查平台订单真实状态。
          // 本系统未标记已发货/未设冷却, 买家催发货/卡片重推时防重链自动重试。
          const transient = /ORDER_STATUS_ERROR|订单状态不正确/.test(confirm.message)
          await failLog(
            `订单 ${orderId} 自动发货失败: 无需邮寄发货接口返回「${confirm.message.slice(0, 240)}」; 已重试 3 次, 发货内容未提交, 订单未标记已发货${transient ? ' (若为平台状态同步延迟, 买家催发货/卡片重推时自动重试)' : ''}`,
          )
          dispatchNotify(
            {
              type: 'delivered',
              cookieId,
              title: '自动发货失败 · 平台拒绝发货',
              fields: {
                订单号: orderId,
                商品ID: itemId || '未知',
                平台返回: confirm.message.slice(0, 120),
              },
              link: '/orders',
            },
            orderId,
          )
          return []
        }
        viaVoucher = voucherTexts.length > 0
      }
    }

    const actions: EngineAction[] = []
    // 卡券内容交付 (是否发送/发什么由卡券管理配置决定):
    // (v2.1.7) 无需邮寄发货成功时文本内容已随发货凭证提交平台, 不再占用聊天消息; 图片内容仍聊天发送。
    // 其余模式 (仅发消息/跟随账号) 保持原行为: 文本+图片均聊天发送 (缺会话/买家时只发货不发消息)
    // 仿真测试: 不生成真实发送动作 (代理/内置引擎不会真实给买家发消息), 发送环节在决策日志模拟收尾
    for (let i = 0; i < total && chatId && buyerId && !opts.isTest; i++) {
      const content = extract.items[i % extract.items.length]
      for (const part of content.parts) {
        if (part.kind === 'text') {
          if (viaVoucher) continue
          actions.push({
            type: 'send_text',
            account: cookieId,
            chat_id: chatId,
            to_user_id: buyerId,
            text: part.value,
            delay_ms: 0,
          })
        } else {
          actions.push({
            type: 'send_image',
            account: cookieId,
            chat_id: chatId,
            to_user_id: buyerId,
            image_url: part.value,
            width: 800,
            height: 600,
            delay_ms: 0,
          })
        }
      }
    }
    // 消息回复 (卡券级附加消息): 留空则发货时不同时发送消息; 支持发货变量 ({shareURL} = API 提取结果)
    const replyMsg = applyCardVars(String(card.description || '').trim(), deliverVars)
    if (replyMsg && chatId && buyerId && !opts.isTest) {
      actions.push({
        type: 'send_text',
        account: cookieId,
        chat_id: chatId,
        to_user_id: buyerId,
        text: replyMsg,
        delay_ms: 0,
      })
    }
    if (opts.isTest) {
      logWarn(`[${cookieId}] [测试] 订单 ${orderId} 模拟交付: ${total} 份${replyMsg ? ' + 附加消息' : ''} (未真实发送给买家)`)
    }

    // 发货已达成 (平台无需邮寄发货成功 / 仅发消息模式): 认领转正, 后续不再释放
    shipped = true

    // 落库: 发货记录 + 订单状态 + 规则计数 (仿真测试: 不落 card_shipments/不计规则次数 —
    // 不污染真实发货记录与规则统计; 订单状态流转照常落库 — 测试订单 SIM 前缀可辨识可清理)
    if (!opts.isTest) {
      for (const content of extract.items) {
        await db
          .run(
            `INSERT INTO card_shipments (card_id, card_name, content, order_id, item_id, buyer_id, cookie_id)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
            [card.id, card.name, content.preview, orderId, itemId, buyerId, cookieId],
          )
          .catch(() => {})
      }
    }
    await db
      .run(
        `UPDATE orders SET
           order_status = CASE WHEN order_status = 'completed' THEN 'completed' ELSE 'shipped' END,
           system_shipped = 1, updated_at = CURRENT_TIMESTAMP
         WHERE order_id = ?`,
        [orderId],
      )
      .catch(() => {})
    // 冷却仅在发货成功后设置: 失败 (无规则/卡券发完等) 时后续触发事件可重试
    orderCooldown.set(orderId, Date.now())
    if (!opts.isTest) {
      await db
        .run('UPDATE delivery_rules SET delivery_times = COALESCE(delivery_times, 0) + 1 WHERE id = ?', [rule.id])
        .catch(() => {})
    }

    logWarn(
      `[${cookieId}] 订单 ${orderId} 自动发货: 卡券「${card.name}」× ${total} (规则 ${rule.id}, 来源 ${opts.source}${opts.isTest ? ' · [测试]' : ''})`,
    )
    // 决策日志: 发货成功全程可见, 发送内容随消息发送结果回写 (log_id 联动 markActionResult)
    // 仿真测试: send_status 直接终态 success (无真实发送动作, 无代理回报闭环)
    // reply_text 含卡券内容 + 附加消息 (v2.4.0): 附加消息也是实际发送内容, 发货日志
    // 完整呈现; 同时供引擎回声兜底匹配 (im-store.findRecentEngineSent) 使用
    const deliveryLogId = await addLog(db, cookieId, logMsg, opts, {
      process_status: 'success',
      decision_reason: 'auto_delivered',
      reply_strategy: 'delivery',
      matched_keyword: `规则 #${rule.id} · 卡券「${card.name}」× ${total}`,
      reply_text: [
        extract.items.map((c) => c.preview).join(' | '),
        ...(replyMsg ? [replyMsg] : []),
        ...(opts.isTest ? ['[仿真] 全链路已走通: 未真实发货/未发送消息/未扣卡券库存/未计规则次数/未推通知'] : []),
      ].join('\n').slice(0, 400),
      // (v2.1.7) 凭证模式且无聊天动作时直接落终态「发货凭证」; 有消息动作仍走 pending→代理回报闭环
      send_status: opts.isTest ? 'success' : actions.length ? 'pending' : viaVoucher ? 'voucher' : 'pending',
      ...(viaVoucher
        ? { error_message: opts.isTest ? '发货方式: 模拟无需邮寄发货凭证 (仿真流转, 买家不可见)' : '发货方式: 无需邮寄发货凭证 (买家在订单发货信息中查看)' }
        : {}),
    })
    if (!opts.isTest) {
      dispatchNotify(
        {
          type: 'delivered',
          cookieId,
          title: `自动发货成功 · ${card.name}`,
          fields: {
            订单号: orderId,
            商品ID: itemId || '未知',
            发送内容: `${total} 份`,
            发货方式: viaVoucher ? '无需邮寄发货凭证 (买家在订单中查看, 不占聊天消息)' : '聊天消息',
            ...(extract.generatedCodes?.length ? { 卡密: extract.generatedCodes.join(', ') } : {}),
            规则: `#${rule.id}`,
          },
          link: '/orders',
        },
        orderId,
      )
    }
    return deliveryLogId ? actions.map((a) => ({ ...a, log_id: deliveryLogId, msg_source: 'delivery' })) : actions
      })()
    } catch (e: any) {
      // (v2.1.6) 发货全链路异常兜底: mtop 网关/任务/直连全挂、DB 异常等场景不再炸决策
      // (曾致: 占位被删 → 代理「决策超时失效」无限重报 → 不发货+无日志死循环)。
      // 落 delivery_failed 决策日志 + 通知, 决策正常终结, 代理重报后由防重链安全重试。
      // (v2.1.19) 异常原因一眼清: 超时/网络/平台错误统一翻译人话 (Cookie 失效/代理不在线等), 不再只落英文堆栈。
      const failReason = mtopFailMessage(String(e?.message || e)).slice(0, 300)
      logWarn(`[${cookieId}] 订单 ${orderId} 自动发货异常${opts.isTest ? ' [测试]' : ''}: ${failReason}`)
      await failLog(`${opts.isTest ? '[仿真测试] ' : ''}自动发货异常: ${failReason}`)
      if (!opts.isTest) {
        dispatchNotify(
          {
            type: 'delivered',
            cookieId,
            title: '自动发货异常',
            fields: { 订单号: orderId, 异常: failReason.slice(0, 120) },
            link: '/orders',
          },
          orderId,
        )
      }
      return []
    } finally {
      // 未发货 (无规则/卡券发完/平台拒绝/异常) 必须释放认领: 后续触发事件可立即重试
      if (!shipped) await releaseDeliveryClaim(db, orderId)
    }
  })()

  const lock = run.finally(() => {
    orderLocks.delete(orderId)
  })
  orderLocks.set(orderId, lock)
  return lock
}

/** 商品缺失时通过 mtop 拉取详情并补齐 item_info (butler get_item_info + save_item_info_to_db)。 */
async function backfillItemInfo(
  db: Awaited<ReturnType<typeof getDb>>,
  cookieId: string,
  itemId: string,
): Promise<any | null> {
  const accountRow = await db.get<any>('SELECT value FROM cookies WHERE id = ?', [cookieId])
  if (!accountRow?.value) return null
  try {
    const { detail, finalCookieStr } = await fetchItemDetail(String(accountRow.value), itemId)
    await persistCookieRotation(db, cookieId, String(accountRow.value), finalCookieStr)
    if (!detail) return null
    await db
      .run(
        `INSERT INTO item_info (cookie_id, item_id, item_title, item_description, item_price, item_detail, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
         ON CONFLICT(cookie_id, item_id) DO UPDATE SET
           item_title = excluded.item_title,
           item_description = excluded.item_description,
           item_price = excluded.item_price,
           item_detail = excluded.item_detail,
           updated_at = CURRENT_TIMESTAMP`,
        [cookieId, itemId, detail.item_title, detail.item_desc, detail.item_price, detail.item_desc],
      )
      .catch(() => {})
    logWarn(`[${cookieId}] 商品 ${itemId} 详情已按需补齐: ${detail.item_title}`)
    return await db.get<any>(
      'SELECT item_id, item_title, item_price, item_description, item_detail, multi_quantity_delivery FROM item_info WHERE cookie_id = ? AND item_id = ?',
      [cookieId, itemId],
    )
  } catch (e: any) {
    logWarn(`[${cookieId}] 商品 ${itemId} 详情拉取失败: ${e?.message}`)
    return null
  }
}

/** 卡券内容提取: text/code/api/image 四类型 (code 按份生成随机卡密; 遗留 data 按行原子扣减)。
 *  dryRun (仿真测试 v2.2.4): data 只预览不扣减库存, api 不真实调用外部接口 (模拟提取成功) —
 *  text/code/image 纯读取照常 (渲染链路与真实发货完全一致)。 */
async function extractCardContent(
  db: Awaited<ReturnType<typeof getDb>>,
  card: any,
  cookieId: string,
  count = 1,
  vars?: ApiCardVars,
  dryRun = false,
): Promise<{ items: { parts: { kind: 'text' | 'image'; value: string }[]; preview: string }[]; generatedCodes?: string[] }> {
  const parts: { kind: 'text' | 'image'; value: string }[] = []
  const previewOf = () => parts.map((p) => (p.kind === 'image' ? `[图片] ${p.value}` : p.value)).join(' | ')

  if (card.type === 'text') {
    if (card.text_content) parts.push({ kind: 'text', value: applyCardVars(card.text_content, vars) })
  } else if (card.type === 'image') {
    if (card.image_url) parts.push({ kind: 'image', value: String(card.image_url) })
    if (card.text_content) parts.push({ kind: 'text', value: applyCardVars(card.text_content, vars) })
  } else if (card.type === 'code') {
    const items: { parts: { kind: 'text'; value: string }[]; preview: string }[] = []
    const generatedCodes: string[] = []
    for (let i = 0; i < Math.max(1, count); i++) {
      const code = generateCardCode(card)
      generatedCodes.push(code)
      // {code} 变量先行回填 (码型文案模板其余变量照常替换)
      if (vars) vars.code = code
      items.push({
        parts: [{ kind: 'text', value: applyCardVars(renderCodeTemplate(card.code_template, code), vars) }],
        preview: `[卡密] ${code}`,
      })
    }
    return { items, generatedCodes }
  } else if (card.type === 'data') {
    const raw = String(card.data_content || '')
    const lines = raw.split('\n').map((l) => l.trim()).filter(Boolean)
    if (lines.length) {
      if (dryRun) {
        // 仿真测试: 只预览队首内容, 不真实扣减库存 (data_content 原样保留)
        parts.push({ kind: 'text', value: applyCardVars(lines[0], vars) })
      } else {
        const taken = lines.shift() as string
        await db
          .run('UPDATE cards SET data_content = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?', [
            lines.join('\n'),
            card.id,
          ])
          .catch(() => {})
        parts.push({ kind: 'text', value: applyCardVars(taken, vars) })
      }
    }
  } else if (card.type === 'api') {
    // API 卡券拉取逻辑唯一实现在 server/utils/card-api.ts (与 /api/cards/test-api 共用);
    // 提取结果即资源交付分享 URL ({shareURL}), 回写 vars 供发货文案与消息回复渲染
    if (dryRun) {
      // 仿真测试: 不真实调用外部发货 API (外部资源可能消耗/计费), 模拟提取成功占位并照常渲染文案
      const share = `SIM-SHARE-${Date.now()}`
      if (vars) vars.shareURL = share
      const tpl = String(card.text_content || '').trim()
      parts.push({ kind: 'text', value: tpl ? applyCardVars(tpl, { ...vars, shareURL: share }) : `[模拟提取] ${share}` })
    } else {
      try {
        const conf = JSON.parse(String(card.api_config || '{}'))
        const r = await fetchApiCardContent(conf, vars)
        if (r.text) {
          if (vars) vars.shareURL = r.text
          // 发货文案: text_content 有值时渲染变量 ({shareURL} 指向提取结果), 留空发送接口返回原文
          const tpl = String(card.text_content || '').trim()
          parts.push({ kind: 'text', value: tpl ? applyCardVars(tpl, { ...vars, shareURL: r.text }) : r.text })
        } else logWarn(`[${cookieId}] API 卡券拉取失败: ${r.message}`)
      } catch (e: any) {
        logWarn(`[${cookieId}] API 卡券拉取失败: ${e?.message}`)
      }
    }
  }

  if (!parts.length) return { items: [] }
  return { items: [{ parts, preview: previewOf() }] }
}

/* ---------------------------------- 工具 ---------------------------------- */

function textAction(cookieId: string, msg: ParsedChatMessage, text: string, delayMs = 0, logId = 0): EngineAction {
  return { type: 'send_text', account: cookieId, chat_id: msg.chatId, to_user_id: msg.senderUserId, text, delay_ms: delayMs, ...(logId ? { log_id: logId } : {}) }
}

function imageAction(
  cookieId: string,
  msg: ParsedChatMessage,
  imageUrl: string,
  delayMs = 0,
  logId = 0,
): EngineAction {
  return {
    type: 'send_image',
    account: cookieId,
    chat_id: msg.chatId,
    to_user_id: msg.senderUserId,
    image_url: imageUrl,
    width: 800,
    height: 600,
    delay_ms: delayMs,
    ...(logId ? { log_id: logId } : {}),
  }
}

/** 变量替换: {send_user_name}/{send_user_id}/{send_message}/{item_id}。 */
function applyVars(template: string, vars: Record<string, string>): string {
  return String(template || '')
    .replaceAll('{send_user_name}', vars.send_user_name)
    .replaceAll('{send_user_id}', vars.send_user_id)
    .replaceAll('{send_message}', vars.send_message)
    .replaceAll('{item_id}', vars.item_id)
}

async function addLog(
  db: Awaited<ReturnType<typeof getDb>>,
  cookieId: string,
  msg: ParsedChatMessage,
  opts: BrainOptions,
  fields: Record<string, string>,
): Promise<number> {
  try {
    const r = await db.run(
      `INSERT INTO auto_reply_logs
       (cookie_id, chat_id, item_id, sender_user_id, sender_user_name, source_message,
        process_status, decision_reason, reply_strategy, matched_keyword, reply_text, error_message, send_status, is_test)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        cookieId,
        msg.chatId,
        msg.itemId,
        msg.senderUserId,
        msg.senderNick,
        msg.content.slice(0, 500),
        fields.process_status || 'success',
        fields.decision_reason || '',
        fields.reply_strategy || 'none',
        fields.matched_keyword || '',
        fields.reply_text || '',
        fields.error_message || '',
        fields.send_status || 'unknown',
        opts.isTest ? 1 : 0,
      ],
    )
    return Number(r.lastInsertId)
  } catch (e: any) {
    // 日志写入失败不中断回复主链路 (否则买家消息没回复), 但必须完整输出错误与上下文, 绝不静默。
    // 返回 0 → markActionResult 会检测到 id 缺失并输出回写失败日志, 全链路可追溯。
    console.error(
      `[xianyu-engine] 决策日志写入失败 (account=${cookieId}, chat=${msg.chatId}, `
      + `decision=${fields.decision_reason}, strategy=${fields.reply_strategy}): ${e?.message || e}`,
    )
    return 0
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms))
}

function logWarn(msg: string): void {
  console.log(`[xianyu-brain] ${msg}`)
}

/**
 * AI 配置连通性测试 (后台「发送测试」按钮, 语义对齐 butler /ai-reply-test/{cookie_id})。
 * 使用与引擎完全相同的配置读取、意图识别与提示词组装, 但不落库会话、不计议价轮数。
 */
export async function testAiReply(
  cookieId: string,
  testMessage: string,
  itemCtx?: { item_title?: string; item_price?: string; item_desc?: string },
): Promise<{ ok: boolean; reply: string; model: string; error: string; debug?: AiCallDebug }> {
  const db = await getDb()
  const conf = await db.get<any>('SELECT * FROM ai_reply_settings WHERE cookie_id = ?', [cookieId])
  if (!conf) return { ok: false, reply: '', model: '', error: '该账号尚未保存 AI 配置' }

  const endpoint = await resolveAiEndpoint(db, conf)
  if (!endpoint) {
    const configId = Number(conf.ai_config_id || 0)
    return {
      ok: false,
      reply: '',
      model: String(conf.model_name || ''),
      error: configId > 0 ? '所选 AI 配置不存在或已停用' : '未配置模型接入 (请在 AI 配置中心选择配置)',
    }
  }
  if (!conf.ai_enabled) {
    return { ok: false, reply: '', model: String(conf.model_name || ''), error: '该账号未启用 AI 回复' }
  }

  const message = String(testMessage || '你好').trim() || '你好'
  const intent = detectIntent(message)
  const prompts = resolveIntentPrompts(conf.custom_prompts)
  const userPrompt = `商品信息：
商品标题: ${itemCtx?.item_title || '测试商品'}
商品价格: ${itemCtx?.item_price || '100'}元
商品描述: ${itemCtx?.item_desc || '这是一个测试商品'}

对话历史：
（无）

议价设置：
- 当前议价次数：0
- 最大议价轮数：${conf.max_bargain_rounds ?? 3}
- 最大优惠百分比：${conf.max_discount_percent ?? 10}%
- 最大优惠金额：${conf.max_discount_amount ?? 100}元

买家昵称: 测试买家
买家消息：${message}

请根据以上信息生成回复：`

  const { text: reply, debug } = await callAiApi(
    endpoint.baseUrl,
    endpoint.model,
    endpoint.apiKey,
    prompts[intent],
    userPrompt,
    [],
  )
  if (!reply) {
    return {
      ok: false,
      reply: '',
      model: endpoint.model,
      error: debug.error || 'AI 接口未返回内容, 请根据下方请求/响应原文排查',
      debug,
    }
  }
  return { ok: true, reply, model: endpoint.model, error: '', debug }
}

/**
 * AI 配置中心连通性探针: 直接用 ai_configs 行的接入信息调一次大模型 (管理页「测试」按钮)。
 * 与引擎 getAiReply 同一条 callAiApi 分派链路, 不落库、不依赖账号。
 */
export async function probeAiConfig(
  conf: { base_url: string; model_name: string; api_key: string },
  testMessage: string,
): Promise<{ ok: boolean; reply: string; model: string; error: string; debug?: AiCallDebug }> {
  const model = String(conf.model_name || 'qwen-plus')
  const apiKey = String(conf.api_key || '')
  if (!apiKey) return { ok: false, reply: '', model, error: '该配置未填写 API Key' }
  const message = String(testMessage || '你好').trim() || '你好'
  const intent = detectIntent(message)
  const prompts = resolveIntentPrompts('')
  const userPrompt = `商品信息：
商品标题: 测试商品
商品价格: 100元
商品描述: 这是一个测试商品

对话历史：
（无）

议价设置：
- 当前议价次数：0
- 最大议价轮数：0
- 最大优惠百分比：0%
- 最大优惠金额：0元

买家昵称: 测试买家
买家消息：${message}

请根据以上信息生成回复：`
  const { text: reply, debug } = await callAiApi(
    String(conf.base_url || 'https://dashscope.aliyuncs.com/compatible-mode/v1'),
    model,
    apiKey,
    prompts[intent],
    userPrompt,
    [],
  )
  if (!reply) {
    return {
      ok: false,
      reply: '',
      model,
      error: debug.error || 'AI 接口未返回内容, 请根据下方请求/响应原文排查',
      debug,
    }
  }
  return { ok: true, reply, model, error: '', debug }
}
