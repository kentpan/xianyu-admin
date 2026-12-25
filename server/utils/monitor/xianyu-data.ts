/**
 * 市场监控闲鱼数据层 (v3.0.1, 移植 ai-goofish-monitor 的抓取部分, Playwright → mtop 签名接口)。
 *
 * 三个数据源与 goofish.com 页面同源 (请求参数逆向自 xy-site 0.0.177 前端包):
 *   - 搜索: fetchIdleSearch (mtop.ts, 支持筛选)
 *   - 商品详情: mtop.taobao.idle.pc.detail → data.itemDO / data.sellerDO
 *   - 卖家主页: mtop.idle.web.user.page.head (self=false,userId) → data.module.base / data.kcUserId;
 *               mtop.idle.web.trade.rate.list (ratedUid=kcUserId) / mtop.idle.web.xyh.item.list (userId=kcUserId)
 * 商品详情/卖家主页走代理 browser_fetch 浏览器通道 (Playwright 拦截页面发出的原始 mtop 响应,
 * 后台只做解析); 搜索仍走 mtopCall。本文件不含传输决策。
 */
import { browserFetchTask } from '../xianyu/order-task'
import { parseLosslessJson } from '../xianyu/lossless-json'

export type Json = Record<string, any>

function retOf(raw: any): string {
  return Array.isArray(raw?.ret) ? raw.ret.join(' ') : ''
}

function safeGet(obj: any, ...keys: (string | number)[]): any {
  let cur = obj
  for (const k of keys) {
    if (cur === null || cur === undefined) return undefined
    cur = cur[k]
  }
  return cur
}

/** 价格文本 → 数值 (原项目 parse_price_value): 支持 ¥/千分位/万; 无法解析返回 null。 */
export function parsePriceValue(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null
  if (typeof value === 'number') return Number.isFinite(value) ? Math.round(value * 100) / 100 : null
  let text = String(value)
    .trim()
    .replace(/[¥￥,]/g, '')
  if (!text || ['价格异常', '暂无', '-', 'N/A', '面议'].includes(text)) return null
  if (text.endsWith('万')) text = String((parseFloat(text.slice(0, -1)) || 0) * 10000)
  const n = Number(text)
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : null
}

export function itemWebLink(itemId: string): string {
  return `https://www.goofish.com/item?id=${encodeURIComponent(itemId)}`
}

/** 手机端分享链接 (原项目 convert_goofish_link): 通知渠道里点开直达商品。 */
export function itemShareLink(itemId: string): string {
  const bfp = encodeURIComponent(JSON.stringify({ id: itemId }))
  return `https://pages.goofish.com/sharexy?loadingVisible=false&bft=item&bfs=idlepc.item&spm=a21ybx.item.0.0&bfp=${bfp}`
}

/** 卖家注册天数 → 「来闲鱼X年Y个月」(原项目 format_registration_days)。 */
export function formatRegistrationDays(totalDays: unknown): string {
  const days = Number(totalDays)
  if (!Number.isInteger(days) || days <= 0) return '未知'
  const DAYS_IN_YEAR = 365.25
  const DAYS_IN_MONTH = DAYS_IN_YEAR / 12
  let years = Math.floor(days / DAYS_IN_YEAR)
  let months = Math.round((days - years * DAYS_IN_YEAR) / DAYS_IN_MONTH)
  if (months === 12) {
    years += 1
    months = 0
  }
  if (years > 0 && months > 0) return `来闲鱼${years}年${months}个月`
  if (years > 0) return `来闲鱼${years}年整`
  if (months > 0) return `来闲鱼${months}个月`
  return '来闲鱼不足一个月'
}

function stripHtml(s: unknown): string {
  return String(s ?? '')
    .replace(/<[^>]+>/g, '')
    .replace(/&amp;/g, '&')
    .trim()
}

export interface MonitorDetailResult {
  ok: boolean
  error: string
  cookieStr: string
  detail: Json
}

function browserCookie(setCookie: string[], fallback: string): string {
  const joined = setCookie.filter(Boolean).join('; ').trim()
  return joined || fallback
}

function parseBrowserResponse(text: string): any {
  try {
    return parseLosslessJson(text)
  } catch (e: any) {
    console.error(`[monitor] 浏览器抓取响应 JSON 解析失败: ${e?.stack || e} | 原文前 200: ${String(text || '').slice(0, 200)}`)
    return {}
  }
}

function parseMonitorDetail(raw: any): Json {
  const itemDO = raw?.data?.itemDO || {}
  const sellerDO = raw?.data?.sellerDO || {}
  const imageUrls: string[] = []
  for (const img of Array.isArray(itemDO.imageInfos) ? itemDO.imageInfos : []) {
    const url = String(safeGet(img, 'url') || '').trim()
    if (url && !imageUrls.includes(url)) imageUrls.push(url)
  }
  const addr = itemDO.itemAddrDTO || {}
  return {
    title: stripHtml(itemDO.title || ''),
    desc: String(itemDO.desc || '').trim(),
    want_count: safeGet(itemDO, 'wantCnt'),
    browse_count: safeGet(itemDO, 'browseCnt'),
    item_status: String(itemDO.itemStatusStr || ''),
    image_urls: imageUrls,
    location: [addr.prov, addr.city, addr.area].filter(Boolean).join(' '),
    seller_id: String(safeGet(sellerDO, 'sellerId') || ''),
    seller_credit: String(safeGet(sellerDO, 'zhimaLevelInfo', 'levelName') || ''),
    seller_reg_days: formatRegistrationDays(safeGet(sellerDO, 'userRegDay')),
  }
}

/** 商品详情: 经代理 browser_fetch 浏览器通道捕获页面原始 mtop 响应, 由后台标准化。 */
export async function fetchMonitorDetail(
  db: Awaited<ReturnType<typeof import('../db').getDb>>,
  cookieStr: string,
  itemId: string,
): Promise<MonitorDetailResult> {
  const r = await browserFetchTask(db, {
    cookie: cookieStr,
    url: itemWebLink(itemId),
    capture_apis: ['mtop.taobao.idle.pc.detail'],
  })
  const nextCookie = browserCookie(r.setCookie, cookieStr)
  if (!r.ok) return { ok: false, error: `商品详情浏览器抓取失败: ${r.errors.join('; ') || '无响应'}`, cookieStr: nextCookie, detail: {} }
  const resp = r.responses.find((x) => x.api === 'mtop.taobao.idle.pc.detail')
  if (!resp) return { ok: false, error: '商品详情浏览器抓取失败: 未捕获 mtop.taobao.idle.pc.detail 响应', cookieStr: nextCookie, detail: {} }
  const raw = parseBrowserResponse(resp.text)
  const ret = retOf(raw)
  if (!ret.includes('SUCCESS')) {
    return { ok: false, error: `商品详情获取失败: ${ret || '无响应'}`, cookieStr: nextCookie, detail: {} }
  }
  return { ok: true, error: '', cookieStr: nextCookie, detail: parseMonitorDetail(raw) }
}

export interface MonitorSellerResult {
  ok: boolean
  error: string
  cookieStr: string
  seller: Json
}

function parseSellerHead(head: any): Json {
  const base = safeGet(head, 'module', 'base') || {}
  const tabs = safeGet(head, 'module', 'tabs') || {}
  let sellerCredit = '暂无'
  let buyerCredit = '暂无'
  for (const tag of Array.isArray(base.ylzTags) ? base.ylzTags : []) {
    const role = safeGet(tag, 'attributes', 'role')
    if (role === 'seller') sellerCredit = String(tag.text ?? '暂无')
    else if (role === 'buyer') buyerCredit = String(tag.text ?? '暂无')
  }
  return {
    nick: String(base.displayName || ''),
    avatar: String(safeGet(base, 'avatar', 'avatar') || ''),
    introduction: String(base.introduction || ''),
    item_count: safeGet(tabs, 'item', 'number'),
    rate_count: safeGet(tabs, 'rate', 'number'),
    seller_credit_level: sellerCredit,
    buyer_credit_level: buyerCredit,
  }
}

function parseRatings(cards: any[]): { list: Json[]; reputation: Json } {
  const list: Json[] = []
  let sellerTotal = 0
  let sellerPositive = 0
  let buyerTotal = 0
  let buyerPositive = 0
  for (const card of cards) {
    const data = safeGet(card, 'cardData') || {}
    const roleTag = String(safeGet(data, 'rateTagList', 0, 'text') || '')
    const rate = safeGet(data, 'rate')
    if (roleTag.includes('卖家')) {
      sellerTotal += 1
      if (rate === 1) sellerPositive += 1
    } else if (roleTag.includes('买家')) {
      buyerTotal += 1
      if (rate === 1) buyerPositive += 1
    }
    list.push({
      id: String(data.rateId ?? ''),
      content: String(data.feedback || ''),
      type: rate === 1 ? '好评' : rate === 0 ? '中评' : rate === -1 ? '差评' : '未知',
      role: roleTag || '未知角色',
      rater: String(data.raterUserNick || ''),
      time: String(data.gmtCreate ?? ''),
      images: Array.isArray(data.pictCdnUrlList) ? data.pictCdnUrlList.map(String) : [],
    })
  }
  return {
    list,
    reputation: {
      seller_positive: sellerPositive,
      seller_total: sellerTotal,
      seller_rate: sellerTotal > 0 ? `${((sellerPositive / sellerTotal) * 100).toFixed(2)}%` : 'N/A',
      buyer_positive: buyerPositive,
      buyer_total: buyerTotal,
      buyer_rate: buyerTotal > 0 ? `${((buyerPositive / buyerTotal) * 100).toFixed(2)}%` : 'N/A',
    },
  }
}

function parseSellerItems(cards: any[]): Json[] {
  return cards
    .map((card) => {
      const data = safeGet(card, 'cardData') || {}
      const status = data.itemStatus
      return {
        id: String(data.id ?? ''),
        title: String(data.title || ''),
        price: String(safeGet(data, 'priceInfo', 'price') ?? ''),
        pic: String(safeGet(data, 'picInfo', 'picUrl') || ''),
        status: status === 0 ? '在售' : status === 1 ? '已售' : `未知状态 (${status})`,
      }
    })
    .filter((it) => it.id)
}

/** 卖家主页: 经代理 browser_fetch 浏览器通道捕获个人主页原始 mtop 响应, 由后台标准化。 */
export async function fetchSellerProfile(
  db: Awaited<ReturnType<typeof import('../db').getDb>>,
  cookieStr: string,
  userId: string,
): Promise<MonitorSellerResult> {
  const empty: MonitorSellerResult = { ok: false, error: '', cookieStr, seller: {} }
  if (!userId) return { ...empty, error: '卖家 ID 为空, 无法采集卖家主页' }
  const r = await browserFetchTask(db, {
    cookie: cookieStr,
    url: `https://www.goofish.com/personal?userId=${encodeURIComponent(String(userId))}`,
    capture_apis: ['mtop.idle.web.user.page.head', 'mtop.idle.web.trade.rate.list', 'mtop.idle.web.xyh.item.list'],
  })
  const nextCookie = browserCookie(r.setCookie, cookieStr)
  if (!r.ok) return { ...empty, cookieStr: nextCookie, error: `卖家主页浏览器抓取失败: ${r.errors.join('; ') || '无响应'}` }
  const headResp = r.responses.find((x) => x.api === 'mtop.idle.web.user.page.head')
  if (!headResp) return { ...empty, cookieStr: nextCookie, error: '卖家主页浏览器抓取失败: 未捕获 mtop.idle.web.user.page.head 响应' }
  const headRaw = parseBrowserResponse(headResp.text)
  const ret = retOf(headRaw)
  if (!ret.includes('SUCCESS')) return { ...empty, cookieStr: nextCookie, error: `卖家主页获取失败: ${ret || '无响应'}` }
  const head = headRaw.data || {}
  const seller: Json = parseSellerHead(head)
  const kcUserId = String(head.kcUserId || userId)
  // 评价与在售列表属于增强信息: 单项失败不影响已取得的头部摘要, 失败原因如实记录
  const ratesResp = r.responses.find((x) => x.api === 'mtop.idle.web.trade.rate.list')
  if (ratesResp) {
    const ratesRaw = parseBrowserResponse(ratesResp.text)
    const ratesRet = retOf(ratesRaw)
    if (ratesRet.includes('SUCCESS')) {
      const parsed = parseRatings(Array.isArray(ratesRaw.data?.cardList) ? ratesRaw.data.cardList : [])
      seller.ratings = parsed.list
      Object.assign(seller, parsed.reputation)
    } else {
      seller.ratings_error = `mtop.idle.web.trade.rate.list 返回失败: ${ratesRet || '无响应'}`
    }
  } else {
    seller.ratings_error = '未捕获 mtop.idle.web.trade.rate.list 响应'
  }
  const itemsResp = r.responses.find((x) => x.api === 'mtop.idle.web.xyh.item.list')
  if (itemsResp) {
    const itemsRaw = parseBrowserResponse(itemsResp.text)
    const itemsRet = retOf(itemsRaw)
    if (itemsRet.includes('SUCCESS')) {
      seller.items = parseSellerItems(Array.isArray(itemsRaw.data?.cardList) ? itemsRaw.data.cardList : [])
    } else {
      seller.items_error = `mtop.idle.web.xyh.item.list 返回失败: ${itemsRet || '无响应'}`
    }
  } else {
    seller.items_error = '未捕获 mtop.idle.web.xyh.item.list 响应'
  }
  return { ok: true, error: '', cookieStr: nextCookie, seller }
}

/* ------------------------------ 价格参考 (原项目 price_history_service) ------------------------------ */

export interface PriceSummary {
  sample_count: number
  avg_price: number | null
  median_price: number | null
  min_price: number | null
  max_price: number | null
}

function round2(n: number): number {
  return Math.round(n * 100) / 100
}

export function summarizePrices(prices: number[]): PriceSummary {
  const list = prices.filter((p) => Number.isFinite(p))
  if (!list.length) return { sample_count: 0, avg_price: null, median_price: null, min_price: null, max_price: null }
  const sorted = [...list].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  const median = sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2
  return {
    sample_count: list.length,
    avg_price: round2(list.reduce((s, p) => s + p, 0) / list.length),
    median_price: round2(median),
    min_price: round2(sorted[0]),
    max_price: round2(sorted[sorted.length - 1]),
  }
}

function resolveDealLabel(score: number): string {
  if (score >= 65) return '高性价比'
  if (score >= 50) return '值得关注'
  if (score >= 40) return '价格正常'
  return '价格偏高'
}

/** 本商品价格位置: 相对当前市场均价/自身历史价格的性价比评分 (原项目 build_item_price_context)。 */
export function buildItemPriceContext(
  itemPrices: number[],
  currentPrice: number | null,
  marketAvg: number | null,
  firstSeenAt: string,
  lastSeenAt: string,
): Json {
  if (!itemPrices.length) return { observation_count: 0, deal_score: null, deal_label: '暂无数据' }
  const priceNow = currentPrice ?? itemPrices[itemPrices.length - 1]
  let score = 50
  if (priceNow != null && marketAvg) score += Math.floor(((marketAvg - priceNow) / marketAvg) * 60)
  if (priceNow != null) {
    const historicalMax = Math.max(...itemPrices)
    if (historicalMax > 0) score += Math.floor(((historicalMax - priceNow) / historicalMax) * 20)
    if (Math.abs(priceNow - Math.min(...itemPrices)) < 0.001 * Math.max(1, Math.abs(priceNow))) score += 8
  }
  score = Math.max(0, Math.min(100, score))
  const previous = itemPrices.length >= 2 ? itemPrices[itemPrices.length - 2] : null
  const changeAmount = previous === null || priceNow === null ? null : round2(priceNow - previous)
  return {
    observation_count: itemPrices.length,
    current_price: priceNow,
    avg_price: round2(itemPrices.reduce((s, p) => s + p, 0) / itemPrices.length),
    min_price: round2(Math.min(...itemPrices)),
    max_price: round2(Math.max(...itemPrices)),
    first_seen_at: firstSeenAt,
    last_seen_at: lastSeenAt,
    market_avg_price: marketAvg,
    price_change_amount: changeAmount,
    price_change_percent: changeAmount !== null && previous ? round2((changeAmount / previous) * 100) : null,
    deal_score: score,
    deal_label: resolveDealLabel(score),
  }
}
