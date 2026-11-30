/**
 * xianyu/im-store — IM 会话/消息落库 + 进程内事件总线 (SSE 实时推送数据源)。
 *
 * 数据源 (源头采集, 非轮询):
 *   - 入站: ws-client 同步包解析后的 chat/system 消息 (engine-manager onChat/onSystem)
 *   - 出站: 引擎动作发送 (engine-manager executeActions) 与后台手动发送 (messages/send API)
 * 去重: message_key = md5(cookie|chat|sender|createTime|content|direction), UNIQUE(cookie_id, message_key)。
 * 广播: onImEvent 订阅 → /api/messages/stream SSE 直推前端, 零轮询。
 */
import crypto from 'node:crypto'
import { getDb } from '../db'
import { publishToHub } from '../realtime'
import type { ParsedChatMessage, ParsedSystemMessage } from './protocol'

export type ImEvent =
  | { type: 'chat'; cookieId: string; chatId: string; message: Record<string, any> }
  | { type: 'system'; cookieId: string; chatId: string; message: Record<string, any> }
  | { type: 'conversation'; cookieId: string; chatId: string }
  | { type: 'sent'; cookieId: string; chatId: string; message: Record<string, any> }

type Listener = (e: ImEvent) => void

const g = globalThis as any
if (!g.__xianyuImListeners) {
  g.__xianyuImListeners = new Set<Listener>()
}
const listeners = g.__xianyuImListeners as Set<Listener>

export function onImEvent(fn: Listener): () => void {
  listeners.add(fn)
  return () => listeners.delete(fn)
}

export function emitImEvent(e: ImEvent): void {
  for (const fn of [...listeners]) {
    try {
      fn(e)
    } catch {}
  }
  // edge (DO hub): 事件 isolate 内的本地监听器通常为空, 统一转发进 $DurableObject 广播;
  // node 运行时无 DO 绑定, publishToHub 内部直接跳过 (SSE 负责实时)
  publishToHub(imEventPacket(e))
}

/** 事件 → 推送帧 (与 SSE /api/messages/stream 载荷同构, WebSocket 客户端共用)。 */
export function imEventPacket(e: ImEvent): Record<string, any> {
  const p: Record<string, any> = { type: e.type, cookie_id: e.cookieId, chat_id: e.chatId }
  if (e.type !== 'conversation') p.message = e.message
  return p
}

/** 统一 "YYYY-MM-DD HH:MM:SS" 时间戳 (UTC, 与全库 TIMESTAMP 列一致; 展示层统一转北京时间)。 */
export function imTimestamp(ms?: number): string {
  const d = ms && ms > 0 ? new Date(ms) : new Date()
  // (v2.3.0) 全库统一 UTC 存储: msg_time 不再预移位 +8 (历史 hack),
  // 展示层统一由 app/utils/datetime.ts (bjChatTime 等) 按北京时区渲染。
  return d.toISOString().slice(0, 19).replace('T', ' ')
}

function messageKey(parts: (string | number)[]): string {
  return crypto.createHash('md5').update(parts.join('|')).digest('hex')
}

/**
 * 引擎回声检测 (v2.4.0): 引擎自动发出 (关键词/AI/发货/后台手动发送, send_source 非空) 的
 * 消息会经平台同步通道以 isSelf 事件原样回传。命中 10 分钟内同会话同内容的引擎发出记录
 * → 返回其来源标记, 调用方据此跳过重复落库 / 跳过「人工回复」误判 (暂停+决策日志)。
 * 真正的 APP 人工回复没有先行落库的引擎记录 (send_source='') → 不命中, 走人工语义。
 *
 * 兜底匹配决策日志 (v2.4.0 补口子): 代理模式下回声事件可能先于 action_result (出站落库)
 * 到达, im_messages 里还没有引擎发出记录 — 此时用 auto_reply_logs 兜底 (决策即落库,
 * 先于代理执行): reply_sent (关键词/AI/指定商品/默认) 与 auto_delivered (发货消息)
 * 且已下发的行, reply_text 与回声内容一致即命中。
 */
export async function findRecentEngineSent(
  db: Awaited<ReturnType<typeof getDb>>,
  cookieId: string,
  chatId: string,
  content: string,
): Promise<string> {
  const row = await db
    .get<{ send_source: string }>(
      `SELECT send_source FROM im_messages
       WHERE cookie_id = ? AND chat_id = ? AND direction = 'out' AND send_source != ''
         AND content = ? AND msg_time >= datetime('now', '-10 minutes')
       ORDER BY id DESC LIMIT 1`,
      [cookieId, chatId, content],
    )
    .catch(() => null)
  if (row?.send_source) return row.send_source
  const logRow = await db
    .get<{ reply_strategy: string }>(
      `SELECT reply_strategy FROM auto_reply_logs
       WHERE cookie_id = ? AND chat_id = ? AND decision_reason IN ('reply_sent', 'auto_delivered')
         AND send_status IN ('sent', 'success')
         AND created_at >= datetime('now', '-10 minutes')
         AND instr(reply_text, ?) > 0
       ORDER BY id DESC LIMIT 1`,
      [cookieId, chatId, content],
    )
    .catch(() => null)
  return logRow?.reply_strategy || ''
}

export interface ImUpsertResult {
  stored: boolean
  conversationId: string
}

/** 入站聊天消息落库 + 会话聚合 (卖家自己在 APP 发出的消息按 out 方向记录)。 */
export async function persistChatMessage(cookieId: string, msg: ParsedChatMessage): Promise<ImUpsertResult> {
  const db = await getDb().catch(() => null)
  if (!db || !msg.chatId) return { stored: false, conversationId: '' }
  const direction = msg.isSelf ? 'out' : 'in'
  // 引擎回声去重: 引擎自动发出的消息 (关键词/AI/发货等, send_source 非空) 会经平台同步
  // 以 isSelf 事件回传, 与 persistOutgoingMessage 已落的行重复 — 命中近期同内容引擎发出
  // 记录时直接跳过, 不再重复落库 (后台手动发送的回声同理, send_source='manual')
  if (msg.isSelf) {
    const echoed = await findRecentEngineSent(db, cookieId, msg.chatId, msg.content)
    if (echoed) return { stored: false, conversationId: msg.chatId }
  }
  const key = messageKey([cookieId, msg.chatId, msg.senderUserId, msg.createTime, msg.content, direction])
  const timeStr = imTimestamp(msg.createTime)
  const contentType = msg.content.startsWith('[图片]') || msg.raw?.['1']?.['10']?.reminderContentType === 2 ? 'image' : 'text'

  const res = await db
    .run(
      `INSERT INTO im_messages (cookie_id, chat_id, direction, message_key, sender_user_id, sender_nick, content, content_type, item_id, msg_time)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(cookie_id, message_key) DO NOTHING`,
      [cookieId, msg.chatId, direction, key, msg.senderUserId, msg.isSelf ? '我' : msg.senderNick, msg.content, contentType, msg.itemId || '', timeStr],
    )
    .catch(() => ({ changes: 0, lastInsertId: 0 }))
  const stored = (res?.changes || 0) > 0

  await upsertConversation(cookieId, msg.chatId, {
    peer_user_id: msg.isSelf ? '' : msg.senderUserId,
    peer_nick: msg.isSelf ? '' : msg.senderNick,
    item_id: msg.itemId || '',
    last_message: msg.content,
    last_message_type: contentType,
    last_message_time: timeStr,
  })
  if (stored) {
    emitImEvent({ type: msg.isSelf ? 'sent' : 'chat', cookieId, chatId: msg.chatId, message: { direction, content: msg.content, sender_nick: msg.isSelf ? '我' : msg.senderNick, sender_user_id: msg.senderUserId, content_type: contentType, item_id: msg.itemId, msg_time: timeStr } })
  }
  return { stored, conversationId: msg.chatId }
}

/** 系统交易事件落库 (订单卡片: 状态/金额对账信息)。 */
export async function persistSystemMessage(cookieId: string, msg: ParsedSystemMessage): Promise<void> {
  if (!msg.orderId) return
  const db = await getDb().catch(() => null)
  if (!db) return
  const statusText = msg.redReminder || msg.cardTitle || ''
  const key = messageKey([cookieId, msg.chatId || 'system', 'system', msg.orderId, statusText, msg.amount])
  const res = await db
    .run(
      `INSERT INTO im_messages (cookie_id, chat_id, direction, message_key, sender_user_id, sender_nick, content, content_type, item_id, order_id, amount, status_text, msg_time)
       VALUES (?, ?, 'system', ?, '', '闲鱼交易', ?, 'system', ?, ?, ?, ?, ?)
       ON CONFLICT(cookie_id, message_key) DO NOTHING`,
      [cookieId, msg.chatId || 'system', key, statusText, msg.itemId || '', msg.orderId, msg.amount || '', statusText, imTimestamp()],
    )
    .catch(() => ({ changes: 0, lastInsertId: 0 }))
  if ((res?.changes || 0) > 0) {
    const chatId = msg.chatId || 'system'
    emitImEvent({ type: 'system', cookieId, chatId, message: { direction: 'system', content: statusText, order_id: msg.orderId, amount: msg.amount, item_id: msg.itemId, status_text: statusText, msg_time: imTimestamp() } })
    emitImEvent({ type: 'conversation', cookieId, chatId })
  }
}

/**
 * 出站消息落库 (引擎回复/手动发送共用)。isAi=true 时写入 AI 标志 (仅管理后台可见, v2.3.0)。
 * source = 消息来源标记 (v2.4.0, 写入 im_messages.send_source): ''=APP 人工回复,
 * 'manual'=后台消息页手动发送, keyword/item_replay/ai/default/delivery = 引擎自动发出 —
 * 引擎回声去重与分组知识库读取 (排除自动发货回复) 都依赖此标记。
 */
export async function persistOutgoingMessage(
  cookieId: string,
  chatId: string,
  toUserId: string,
  content: string,
  contentType: 'text' | 'image',
  isAi = false,
  source = '',
): Promise<void> {
  const db = await getDb().catch(() => null)
  if (!db || !chatId) return
  const timeStr = imTimestamp()
  const key = messageKey([cookieId, chatId, 'out', Date.now(), content, Math.random()])
  await db
    .run(
      `INSERT OR IGNORE INTO im_messages (cookie_id, chat_id, direction, message_key, sender_user_id, sender_nick, content, content_type, msg_time, is_ai, send_source)
       VALUES (?, ?, 'out', ?, ?, '我', ?, ?, ?, ?, ?)`,
      [cookieId, chatId, key, toUserId, content, contentType, timeStr, isAi ? 1 : 0, source],
    )
    .catch(() => {})
  await upsertConversation(cookieId, chatId, {
    peer_user_id: toUserId,
    last_message: content,
    last_message_type: contentType,
    last_message_time: timeStr,
  })
  emitImEvent({ type: 'sent', cookieId, chatId, message: { direction: 'out', content, content_type: contentType, sender_nick: '我', msg_time: timeStr } })
}

export interface ConversationPatch {
  peer_user_id?: string
  peer_nick?: string
  item_id?: string
  last_message?: string
  last_message_type?: string
  last_message_time?: string
}

/** 会话聚合 (最新一条消息摘要), 全部字段仅在非空时覆盖。 */
export async function upsertConversation(cookieId: string, chatId: string, patch: ConversationPatch): Promise<void> {
  const db = await getDb().catch(() => null)
  if (!db || !chatId) return
  await db
    .run(
      `INSERT INTO im_conversations (cookie_id, chat_id, peer_user_id, peer_nick, item_id, last_message, last_message_type, last_message_time, total_messages, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, CURRENT_TIMESTAMP)
       ON CONFLICT(cookie_id, chat_id) DO UPDATE SET
         peer_user_id = CASE WHEN excluded.peer_user_id != '' THEN excluded.peer_user_id ELSE im_conversations.peer_user_id END,
         peer_nick = CASE WHEN excluded.peer_nick != '' THEN excluded.peer_nick ELSE im_conversations.peer_nick END,
         item_id = CASE WHEN excluded.item_id != '' THEN excluded.item_id ELSE im_conversations.item_id END,
         last_message = CASE WHEN excluded.last_message != '' THEN excluded.last_message ELSE im_conversations.last_message END,
         last_message_type = CASE WHEN excluded.last_message_type != '' THEN excluded.last_message_type ELSE im_conversations.last_message_type END,
         last_message_time = CASE WHEN excluded.last_message_time != '' THEN excluded.last_message_time ELSE im_conversations.last_message_time END,
         total_messages = im_conversations.total_messages + 1,
         updated_at = CURRENT_TIMESTAMP`,
      [
        cookieId,
        chatId,
        patch.peer_user_id || '',
        patch.peer_nick || '',
        patch.item_id || '',
        patch.last_message || '',
        patch.last_message_type || 'text',
        patch.last_message_time || '',
      ],
    )
    .catch(() => {})
  emitImEvent({ type: 'conversation', cookieId, chatId })
}

/** 会话列表拉取结果落库 (WS 真实协议回包映射: body[0].userConvs → singleChatUserConversation, 尽力而为)。 */
export async function persistPlatformConversations(cookieId: string, payload: any): Promise<number> {
  const convs = Array.isArray(payload?.userConvs) ? payload.userConvs : Array.isArray(payload) ? payload : []
  let stored = 0
  for (const c of convs) {
    try {
      const single = c?.singleChatUserConversation
      const convInfo = single?.singleChatConversation
      const chatId = String(convInfo?.cid ?? c?.cid ?? '').split('@')[0]
      if (!chatId) continue
      const msg = single?.lastMessage?.message
      // 内容: content.custom.data (base64 JSON {contentType,text:{text}}) → content.text.text / searchableContent.summary
      let content = ''
      let contentType = 'text'
      const contentRoot = msg?.content || {}
      const customData = contentRoot?.custom?.data
      if (typeof customData === 'string' && customData) {
        try {
          const parsed = JSON.parse(Buffer.from(customData, 'base64').toString('utf-8'))
          content = String(parsed?.text?.text || '')
        } catch {}
      }
      if (!content && typeof contentRoot?.text?.text === 'string') content = contentRoot.text.text
      if (!content && typeof contentRoot?.content === 'string') content = contentRoot.content.slice(0, 200)
      if (!content) content = String(msg?.searchableContent?.summary || '')
      if (!content) continue
      const timeMs = Number(msg?.createAt ?? single?.modifyTime ?? convInfo?.createAt ?? 0)
      const pairSecond = String(convInfo?.pairSecond ?? '').split('@')[0]
      const pairFirst = String(convInfo?.pairFirst ?? '').split('@')[0]
      // 对方 = pair 中不等于本方 (pairFirst 是注册者自身)
      const peer = pairSecond || pairFirst
      // 昵称: lastMessage.message.extension.reminderTitle (对方昵称)
      const peerNick = String(msg?.extension?.reminderTitle || '')
      const itemTitle = String(convInfo?.extension?.itemTitle || '')
      await upsertConversation(cookieId, chatId, {
        peer_user_id: peer,
        peer_nick: peerNick,
        item_id: String(convInfo?.extension?.itemId || ''),
        last_message: content,
        last_message_type: contentType,
        last_message_time: timeMs > 0 ? imTimestamp(timeMs) : '',
      })
      // 商品标题补齐 (itemTitle 在会话 extension 中, item_info 缺失时也有价值)
      if (itemTitle) {
        const db = await getDb().catch(() => null)
        if (db) {
          await db
            .run(
              `UPDATE im_conversations SET item_id = COALESCE(NULLIF(item_id, ''), ?) WHERE cookie_id = ? AND chat_id = ?`,
              [String(convInfo?.extension?.itemId || ''), cookieId, chatId],
            )
            .catch(() => {})
        }
      }
      stored++
    } catch {}
  }
  return stored
}
