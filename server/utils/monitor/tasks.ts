/**
 * 市场监控任务读写模型 (v3.0.1): 表单入参校验/归一化 (移植原项目 TaskCreate/TaskUpdate 校验规则)、
 * 行 → 接口输出 (JSON 列解析)。任务行唯一真源 = monitor_tasks 表。
 */
import { getDb } from '../db'
import { validateCronExpression } from './cron'

type Db = Awaited<ReturnType<typeof getDb>>

export interface MonitorTaskInput {
  name?: string
  enabled?: boolean | number
  keyword?: string
  description?: string
  decision_mode?: string
  keyword_rules?: string | string[]
  criteria?: string
  analyze_images?: boolean | number
  max_pages?: number | string
  personal_only?: boolean | number
  free_shipping?: boolean | number
  publish_days?: string
  min_price?: string | number | null
  max_price?: string | number | null
  region?: string | null
  cookie_id?: string | null
  ai_config_id?: number | string | null
  notify_channel_ids?: (number | string)[] | string
  cron?: string | null
}

export interface NormalizedTask {
  name: string
  enabled: number
  keyword: string
  description: string
  decision_mode: 'ai' | 'keyword'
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
}

export const PUBLISH_DAYS_OPTIONS = ['', '3', '7', '14'] as const

function bad(message: string): never {
  throw new ApiError(400, message)
}

function bool01(v: unknown, fallback: number): number {
  if (v === undefined || v === null || v === '') return fallback
  if (typeof v === 'boolean') return v ? 1 : 0
  return [1, '1', true, 'true', 'yes', 'on'].includes(v as any) ? 1 : 0
}

/** 关键词规则归一化 (原项目 _normalize_keyword_values): 逗号/换号分隔的字符串或数组 → 去重去空。 */
export function normalizeKeywordRules(value: string | string[] | undefined): string[] {
  const raw = Array.isArray(value) ? value : String(value ?? '').split(/[\n,]+/)
  const seen = new Set<string>()
  const out: string[] = []
  for (const item of raw) {
    const text = String(item ?? '').trim()
    if (!text || seen.has(text.toLowerCase())) continue
    seen.add(text.toLowerCase())
    out.push(text)
  }
  return out
}

export function normalizeChannelIds(value: unknown): number[] {
  let list: unknown[] = []
  if (Array.isArray(value)) list = value
  else if (typeof value === 'string' && value.trim()) {
    try {
      const parsed = JSON.parse(value)
      if (Array.isArray(parsed)) list = parsed
    } catch {
      list = value.split(',').map((s) => s.trim()).filter(Boolean)
    }
  }
  const ids = list.map((v) => Number(v)).filter((n) => Number.isInteger(n) && n > 0)
  return [...new Set(ids)]
}

function priceText(v: unknown): string {
  if (v === undefined || v === null || v === '') return ''
  const s = String(v).trim().replace(/[¥￥,]/g, '')
  if (!/^\d+(\.\d{1,2})?$/.test(s)) bad('价格必须是数字 (最多两位小数)')
  return s
}

/**
 * 校验并归一化任务入参; existing 传入时按「部分更新」语义合并后再整体校验。
 * 规则与原项目一致: AI 判定必须有分析标准; 关键词判定至少一个关键词; cron 必须合法。
 */
export async function validateTaskInput(db: Db, input: MonitorTaskInput, existing?: NormalizedTask): Promise<NormalizedTask> {
  const pick = <K extends keyof MonitorTaskInput>(key: K) => (input[key] !== undefined ? input[key] : (existing as any)?.[key])
  const name = String(pick('name') ?? '').trim()
  if (!name) bad('请输入任务名称')
  if (name.length > 128) bad('任务名称过长 (最多 128 字)')
  const keyword = String(pick('keyword') ?? '').trim()
  if (!keyword) bad('请输入搜索关键词')
  const mode = String(pick('decision_mode') ?? 'ai')
  if (mode !== 'ai' && mode !== 'keyword') bad('判定方式无效 (ai / keyword)')
  const rules = normalizeKeywordRules(pick('keyword_rules') as string | string[] | undefined)
  const criteria = String(pick('criteria') ?? '').trim()
  if (mode === 'keyword' && !rules.length) bad('关键词判定模式下，至少需要一个关键词')
  if (mode === 'ai' && !criteria) bad('AI 判定模式下，请填写或用 AI 生成「分析标准」')
  const maxPages = Math.round(Number(pick('max_pages') ?? 3))
  if (!Number.isInteger(maxPages) || maxPages < 1 || maxPages > 10) bad('抓取页数必须是 1-10 的整数')
  const days = String(pick('publish_days') ?? '')
  if (!(PUBLISH_DAYS_OPTIONS as readonly string[]).includes(days)) bad('新发布范围无效')
  const minPrice = priceText(pick('min_price'))
  const maxPrice = priceText(pick('max_price'))
  if (minPrice && maxPrice && Number(minPrice) > Number(maxPrice)) bad('最低价格不能高于最高价格')
  const region = String(pick('region') ?? '').trim()
  if (region && region.split('/').some((p) => !p.trim())) bad('区域格式应为 省/市/区')
  const cookieId = String(pick('cookie_id') ?? '').trim()
  if (cookieId) {
    const acct = await db.get<{ id: string }>('SELECT id FROM cookies WHERE id = ?', [cookieId])
    if (!acct) bad('绑定的账号不存在')
  }
  const aiConfigId = Math.round(Number(pick('ai_config_id') ?? 0))
  if (!Number.isInteger(aiConfigId) || aiConfigId < 0) bad('AI 配置无效')
  if (aiConfigId > 0) {
    const cfg = await db.get<{ id: number }>('SELECT id FROM ai_configs WHERE id = ?', [aiConfigId])
    if (!cfg) bad('AI 配置不存在')
  }
  const channelIds = normalizeChannelIds(pick('notify_channel_ids'))
  if (channelIds.length) {
    const rows = await db.all<{ id: number }>(
      `SELECT id FROM notification_channels WHERE id IN (${channelIds.map(() => '?').join(',')})`,
      channelIds,
    )
    if (rows.length !== channelIds.length) bad('通知渠道不存在')
  }
  const cronRaw = pick('cron')
  let cron = ''
  if (cronRaw !== undefined && cronRaw !== null && String(cronRaw).trim()) {
    try {
      cron = validateCronExpression(String(cronRaw))
    } catch (e: any) {
      bad(e?.message || 'Cron 表达式无效')
    }
  }
  return {
    name,
    enabled: bool01(pick('enabled'), 1),
    keyword,
    description: String(pick('description') ?? '').trim(),
    decision_mode: mode,
    keyword_rules: JSON.stringify(rules),
    criteria,
    analyze_images: bool01(pick('analyze_images'), 1),
    max_pages: maxPages,
    personal_only: bool01(pick('personal_only'), 1),
    free_shipping: bool01(pick('free_shipping'), 1),
    publish_days: days,
    min_price: minPrice,
    max_price: maxPrice,
    region,
    cookie_id: cookieId,
    ai_config_id: aiConfigId,
    notify_channel_ids: JSON.stringify(channelIds),
    cron,
  }
}

export const TASK_COLUMNS = [
  'name',
  'enabled',
  'keyword',
  'description',
  'decision_mode',
  'keyword_rules',
  'criteria',
  'analyze_images',
  'max_pages',
  'personal_only',
  'free_shipping',
  'publish_days',
  'min_price',
  'max_price',
  'region',
  'cookie_id',
  'ai_config_id',
  'notify_channel_ids',
  'cron',
] as const

/** 任务行 → 接口输出: JSON 列解析为数组, 数值列转布尔。 */
export function taskToApi(row: Record<string, any>): Record<string, any> {
  const parse = (text: unknown, fallback: unknown) => {
    try {
      const v = JSON.parse(String(text ?? ''))
      return v ?? fallback
    } catch {
      return fallback
    }
  }
  return {
    ...row,
    enabled: !!Number(row.enabled),
    analyze_images: !!Number(row.analyze_images),
    personal_only: !!Number(row.personal_only),
    free_shipping: !!Number(row.free_shipping),
    is_running: !!Number(row.is_running),
    keyword_rules: Array.isArray(parse(row.keyword_rules, [])) ? parse(row.keyword_rules, []) : [],
    notify_channel_ids: Array.isArray(parse(row.notify_channel_ids, [])) ? parse(row.notify_channel_ids, []) : [],
  }
}

export async function findTask(db: Db, id: number): Promise<Record<string, any> | null> {
  return db.get<Record<string, any>>('SELECT * FROM monitor_tasks WHERE id = ?', [id])
}
