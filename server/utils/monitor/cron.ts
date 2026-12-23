/**
 * 市场 monitor cron 解析 (移植 ai-goofish-monitor 的 CronTrigger 语义)。
 *
 * 支持 5 段 (分 时 日 月 周) 与 6 段 (秒 分 时 日 月 周) 表达式及常见别名
 * (@hourly/@daily/@midnight/@weekly/@monthly/@yearly/@annually); 每段支持 * 、数字、
 * 区间 a-b、步长 (星号或区间后接 /n)、逗号列表。周日 = 0 或 7 (crontab 语义)。
 * 日与周两段都受限时按「任一命中」匹配 (标准 cron 语义), 只有一段受限时按该段匹配。
 * 调度时区固定为北京时间 (UTC+8, 与通知/日志展示口径一致)。
 */

const ALIASES: Record<string, string> = {
  '@yearly': '0 0 1 1 *',
  '@annually': '0 0 1 1 *',
  '@monthly': '0 0 1 * *',
  '@weekly': '0 0 * * 0',
  '@daily': '0 0 * * *',
  '@midnight': '0 0 * * *',
  '@hourly': '0 * * * *',
}

export const CRON_FORMAT_HINT =
  'Cron 表达式无效。支持 5 段（分 时 日 月 周）、6 段（秒 分 时 日 月 周）和常见别名（@hourly/@daily/@weekly/@monthly/@yearly）。示例：*/15 * * * *、0 8 * * *、0 0 8 * * *、@daily'

interface CronSpec {
  seconds: number[]
  minutes: number[]
  hours: number[]
  days: number[]
  months: number[]
  weekdays: number[]
  dayRestricted: boolean
  weekdayRestricted: boolean
}

const SHANGHAI_OFFSET_MS = 8 * 3600_000

function parseField(expr: string, min: number, max: number): number[] {
  const out = new Set<number>()
  for (const part of expr.split(',')) {
    const m = part.match(/^(\*|\d+(?:-\d+)?)(?:\/(\d+))?$/)
    if (!m) throw new Error(CRON_FORMAT_HINT)
    let lo = min
    let hi = max
    if (m[1] !== '*') {
      const bounds = m[1].split('-').map(Number)
      lo = bounds[0]
      hi = bounds.length === 2 ? bounds[1] : bounds[0]
    }
    const step = m[2] ? Number(m[2]) : 1
    if (lo < min || hi > max || lo > hi || step < 1) throw new Error(CRON_FORMAT_HINT)
    for (let v = lo; v <= hi; v += step) out.add(v)
  }
  return [...out].sort((a, b) => a - b)
}

export function normalizeCronExpression(value: string | null | undefined): string {
  return ALIASES[String(value || '').trim().toLowerCase()] || String(value || '').trim().split(/\s+/).join(' ')
}

function parseCron(expr: string): CronSpec {
  const normalized = normalizeCronExpression(expr)
  if (!normalized) throw new Error(CRON_FORMAT_HINT)
  const parts = normalized.split(' ')
  if (parts.length !== 5 && parts.length !== 6) throw new Error(CRON_FORMAT_HINT)
  const offset = parts.length === 6 ? 1 : 0
  const dayExpr = parts[2 + offset]
  const weekdayExpr = parts[4 + offset]
  const weekdays = parseField(weekdayExpr, 0, 7).map((v) => (v === 7 ? 0 : v))
  return {
    seconds: offset ? parseField(parts[0], 0, 59) : [0],
    minutes: parseField(parts[offset], 0, 59),
    hours: parseField(parts[1 + offset], 0, 23),
    days: parseField(dayExpr, 1, 31),
    months: parseField(parts[3 + offset], 1, 12),
    weekdays,
    dayRestricted: dayExpr !== '*',
    weekdayRestricted: weekdayExpr !== '*',
  }
}

/** 校验 cron 表达式, 返回规范化后的表达式; 空值原样返回空串。 */
export function validateCronExpression(value: string | null | undefined): string {
  const normalized = normalizeCronExpression(value)
  if (!normalized) return ''
  parseCron(normalized)
  return normalized
}

function dayMatches(spec: CronSpec, year: number, month: number, day: number): boolean {
  const weekday = new Date(Date.UTC(year, month - 1, day)).getUTCDay()
  const byDay = spec.days.includes(day)
  const byWeekday = spec.weekdays.includes(weekday)
  if (spec.dayRestricted && spec.weekdayRestricted) return byDay || byWeekday
  if (spec.weekdayRestricted) return byWeekday
  return byDay
}

function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate()
}

/** 下一次触发时间 (from 之后, 不含 from 本身); 5 年内无解返回 null。 */
export function nextCronTime(expr: string, from: Date): Date | null {
  const spec = parseCron(expr)
  // 北京时间 = UTC+8 固定偏移, 用平移后的 UTC 算术避免依赖运行时时区
  const local = new Date(from.getTime() + SHANGHAI_OFFSET_MS)
  const start = {
    y: local.getUTCFullYear(),
    mo: local.getUTCMonth() + 1,
    d: local.getUTCDate(),
    h: local.getUTCHours(),
    mi: local.getUTCMinutes(),
    s: local.getUTCSeconds(),
  }
  const limit = start.y + 5
  for (let year = start.y; year <= limit; year++) {
    for (let month = 1; month <= 12; month++) {
      if (!spec.months.includes(month)) continue
      if (year === start.y && month < start.mo) continue
      const lastDay = daysInMonth(year, month)
      for (let day = 1; day <= lastDay; day++) {
        if (year === start.y && month === start.mo && day < start.d) continue
        if (!dayMatches(spec, year, month, day)) continue
        for (const hour of spec.hours) {
          if (year === start.y && month === start.mo && day === start.d && hour < start.h) continue
          for (const minute of spec.minutes) {
            if (year === start.y && month === start.mo && day === start.d && hour === start.h && minute < start.mi) continue
            for (const second of spec.seconds) {
              if (year === start.y && month === start.mo && day === start.d && hour === start.h && minute === start.mi && second <= start.s) continue
              return new Date(Date.UTC(year, month - 1, day, hour, minute, second) - SHANGHAI_OFFSET_MS)
            }
          }
        }
      }
    }
  }
  return null
}
