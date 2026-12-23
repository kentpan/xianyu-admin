/**
 * 关键词判断引擎 (移植 ai-goofish-monitor keyword_rule_engine.py):
 * 单组 OR 逻辑, 命中任意关键词即推荐; 纯英数字关键词按完整词匹配, 避免 Q1 误命中 Q1R5。
 */
const ASCII_TOKEN_KEYWORD = /^[a-z0-9 ]+$/
const ASCII_TOKEN_BOUNDARY = '[a-z0-9]'

export interface KeywordResult {
  analysis_source: 'keyword'
  is_recommended: boolean
  reason: string
  matched_keywords: string[]
  keyword_hit_count: number
}

export function normalizeText(value: unknown): string {
  return String(value ?? '')
    .toLowerCase()
    .split(/\s+/)
    .join(' ')
    .trim()
}

function collectText(value: unknown, bucket: string[]): void {
  if (value === null || value === undefined) return
  if (typeof value === 'string') {
    const text = value.trim()
    if (text) bucket.push(text)
    return
  }
  if (typeof value === 'number' || typeof value === 'boolean') {
    bucket.push(String(value))
    return
  }
  if (Array.isArray(value)) {
    for (const item of value) collectText(item, bucket)
    return
  }
  if (typeof value === 'object') {
    for (const item of Object.values(value as Record<string, unknown>)) collectText(item, bucket)
  }
}

/** 可匹配文本: 商品标题 + 全部商品字段 + 全部卖家字段, 归一化为小写单行。 */
export function buildSearchText(detail: Record<string, unknown>, seller: Record<string, unknown>): string {
  const fragments: string[] = []
  collectText(detail.title, fragments)
  collectText(detail, fragments)
  collectText(seller, fragments)
  return normalizeText(fragments.join(' '))
}

function normalizeKeywords(values: string[]): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const raw of values || []) {
    const text = normalizeText(String(raw ?? '').trim())
    if (!text || seen.has(text)) continue
    seen.add(text)
    out.push(text)
  }
  return out
}

function usesAsciiTokenMatch(keyword: string): boolean {
  return !!keyword && ASCII_TOKEN_KEYWORD.test(keyword)
}

function keywordMatches(keyword: string, normalizedText: string): boolean {
  if (!usesAsciiTokenMatch(keyword)) return normalizedText.includes(keyword)
  const pattern = new RegExp(`(?<!${ASCII_TOKEN_BOUNDARY})${keyword.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?!${ASCII_TOKEN_BOUNDARY})`)
  return pattern.test(normalizedText)
}

export function evaluateKeywordRules(keywords: string[], searchText: string): KeywordResult {
  const normalizedText = normalizeText(searchText)
  const normalizedKeywords = normalizeKeywords(keywords)
  if (!normalizedText) {
    return { analysis_source: 'keyword', is_recommended: false, reason: '可匹配文本为空，关键词规则无法执行。', matched_keywords: [], keyword_hit_count: 0 }
  }
  if (!normalizedKeywords.length) {
    return { analysis_source: 'keyword', is_recommended: false, reason: '未配置关键词规则。', matched_keywords: [], keyword_hit_count: 0 }
  }
  const matched = normalizedKeywords.filter((kw) => keywordMatches(kw, normalizedText))
  const isRecommended = matched.length > 0
  return {
    analysis_source: 'keyword',
    is_recommended: isRecommended,
    reason: isRecommended ? `命中 ${matched.length} 个关键词：${matched.join(', ')}` : '未命中任何关键词。',
    matched_keywords: matched,
    keyword_hit_count: matched.length,
  }
}
