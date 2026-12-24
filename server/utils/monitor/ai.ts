/**
 * 市场监控 AI 分析 (v3.0.1, 移植 ai-goofish-monitor ai_handler.py / ai_request_compat.py)。
 *
 * 走 ai_configs 里配置的 OpenAI 兼容 chat/completions 接口 (DashScope 兼容模式 / ModelScope /
 * OpenAI / Gemini OpenAI 兼容地址等均适用), 支持多模态图片输入 (base64 data URL)。
 * 结构化输出: 优先 response_format=json_object, 服务端不支持时自动去掉该参数重试 (原项目
 * ENABLE_RESPONSE_FORMAT 自适应语义); 解析/校验失败按原项目重试策略最多 4 次尝试。
 */
import type { Json } from './xianyu-data'
import { CRITERIA_GENERATION_PROMPT, CRITERIA_REFERENCE_EXAMPLE, buildAnalysisTextPrompt } from './prompt'

export interface MonitorAiConfig {
  id: number
  name: string
  model_name: string
  api_key: string
  base_url: string
  /** 流式响应开关 (ai_configs.stream), 默认开启 = SSE 流式响应 */
  stream?: boolean
}

const ANALYSIS_TIMEOUT_MS = 180_000
const CRITERIA_TIMEOUT_MS = 180_000
const ANALYSIS_MAX_TOKENS = 4000
const CRITERIA_MAX_TOKENS = 8192
const ANALYSIS_MAX_ATTEMPTS = 4
const IMAGE_MAX_BYTES = 5 * 1024 * 1024
const IMAGE_FETCH_TIMEOUT_MS = 15_000

const THINK_BLOCK_RE = /<(?:think|thinking)>[\s\S]*?<\/(?:think|thinking)>/gi
const UNCLOSED_THINK_RE = /<(?:think|thinking)>/i

interface ChatResult {
  ok: boolean
  text: string
  status: number
  error: string
  retryable: boolean
}

function chatUrl(cfg: MonitorAiConfig): string {
  return `${String(cfg.base_url || '').replace(/\/+$/, '')}/chat/completions`
}

async function chatCompletions(
  cfg: MonitorAiConfig,
  messages: Array<Record<string, any>>,
  opts: { temperature: number; maxTokens: number; timeoutMs: number; jsonMode: boolean },
): Promise<ChatResult> {
  const url = chatUrl(cfg)
  const body: Record<string, any> = { model: cfg.model_name, messages, temperature: opts.temperature, max_tokens: opts.maxTokens }
  if (opts.jsonMode) body.response_format = { type: 'json_object' }
  let res: Response
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${cfg.api_key}` },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(opts.timeoutMs),
    })
  } catch (e: any) {
    const cause = [e?.cause?.code, e?.cause?.message].filter(Boolean).join(': ')
    const msg = `AI 接口请求失败: ${e?.message || e}${cause ? ` (${cause})` : ''}`
    console.error(`[monitor] ${msg} — ${url}`)
    return { ok: false, text: '', status: 0, error: msg, retryable: true }
  }
  const raw = await res.text().catch((e: any) => {
    console.error(`[monitor] AI 接口响应读取失败: ${e?.message || e}`)
    return ''
  })
  let json: any = null
  try {
    json = JSON.parse(raw)
  } catch {
    json = null
  }
  if (!res.ok) {
    const msg = String(json?.error?.message || json?.message || raw || `HTTP ${res.status}`).slice(0, 300)
    return { ok: false, text: '', status: res.status, error: `AI 接口报错 (HTTP ${res.status}): ${msg}`, retryable: res.status === 429 || res.status >= 500 }
  }
  const choice = Array.isArray(json?.choices) ? json.choices[0] : null
  const content = choice?.message?.content
  const text = typeof content === 'string' ? content : Array.isArray(content) ? content.map((c: any) => String(c?.text ?? '')).join('') : ''
  if (!text.trim()) return { ok: false, text: '', status: res.status, error: 'AI 接口返回空内容', retryable: true }
  return { ok: true, text, status: res.status, error: '', retryable: false }
}

/**
 * 流式 chat/completions: 供长输出场景 (生成分析标准) 使用。
 * 慢速推理模型在非流式下一次吐完正文可能超过网关空闲超时 (Cloudflare 520),
 * 流式持续输出可让网关保持连接, 并实时累加 delta.content (忽略 reasoning_content)。
 */
async function chatCompletionsStream(
  cfg: MonitorAiConfig,
  messages: Array<Record<string, any>>,
  opts: { temperature: number; maxTokens: number; timeoutMs: number },
): Promise<ChatResult> {
  const url = chatUrl(cfg)
  const body = { model: cfg.model_name, messages, temperature: opts.temperature, max_tokens: opts.maxTokens, stream: true }
  let res: Response
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${cfg.api_key}` },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(opts.timeoutMs),
    })
  } catch (e: any) {
    const cause = [e?.cause?.code, e?.cause?.message].filter(Boolean).join(': ')
    const msg = `AI 接口请求失败: ${e?.message || e}${cause ? ` (${cause})` : ''}`
    console.error(`[monitor] ${msg} — ${url}`)
    return { ok: false, text: '', status: 0, error: msg, retryable: true }
  }
  if (!res.ok) {
    const raw = await res.text().catch((e: any) => {
      console.error(`[monitor] AI 接口响应读取失败: ${e?.message || e}`)
      return ''
    })
    let json: any = null
    try { json = JSON.parse(raw) } catch { json = null }
    const msg = String(json?.error?.message || json?.message || raw || `HTTP ${res.status}`).slice(0, 300)
    return { ok: false, text: '', status: res.status, error: `AI 接口报错 (HTTP ${res.status}): ${msg}`, retryable: res.status === 429 || res.status >= 500 }
  }
  if (!res.body) return { ok: false, text: '', status: res.status, error: 'AI 接口未返回流式响应', retryable: true }

  const reader = res.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  let content = ''
  let done = false
  try {
    while (!done) {
      const { value, done: streamDone } = await reader.read()
      if (streamDone) break
      buffer += decoder.decode(value, { stream: true })
      let idx: number
      while ((idx = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, idx).trim()
        buffer = buffer.slice(idx + 1)
        if (!line.startsWith('data:')) continue
        const payload = line.slice(5).trim()
        if (payload === '[DONE]') { done = true; break }
        if (!payload) continue
        try {
          const chunk = JSON.parse(payload)
          if (chunk?.error) {
            return { ok: false, text: '', status: res.status, error: `AI 接口报错: ${String(chunk.error?.message || JSON.stringify(chunk.error)).slice(0, 300)}`, retryable: false }
          }
          const delta = chunk?.choices?.[0]?.delta
          if (typeof delta?.content === 'string') content += delta.content
          else if (Array.isArray(delta?.content)) content += delta.content.map((p: any) => String(p?.text ?? '')).join('')
        } catch (e: any) {
          console.error(`[monitor] AI 流式响应解析失败: ${e?.message || e}`)
        }
      }
    }
  } catch (e: any) {
    return { ok: false, text: '', status: res.status, error: `AI 流式读取失败: ${e?.message || e}`, retryable: true }
  } finally {
    reader.releaseLock()
  }
  if (!content.trim()) return { ok: false, text: '', status: res.status, error: 'AI 接口返回空内容', retryable: true }
  return { ok: true, text: content, status: res.status, error: '', retryable: false }
}

function isJsonModeUnsupported(message: string): boolean {
  return /response_format|json_object|json mode/i.test(message)
}

/** 从模型输出中提取 JSON 对象: 剥离思考块与代码围栏, 取首个 { 到最后一个 }。 */
export function extractJsonObject(text: string): Json | null {
  const stripped = String(text || '')
    .replace(THINK_BLOCK_RE, '')
    .trim()
  const start = stripped.indexOf('{')
  const end = stripped.lastIndexOf('}')
  if (start < 0 || end <= start) return null
  try {
    const parsed = JSON.parse(stripped.slice(start, end + 1))
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null
  } catch {
    return null
  }
}

function normalizeAnalysis(parsed: Json): Json | null {
  if (typeof parsed.is_recommended !== 'boolean') return null
  const scoreRaw = Number(parsed.score)
  const tags = Array.isArray(parsed.risk_tags) ? parsed.risk_tags.map((t: unknown) => String(t)) : []
  const criteria = Array.isArray(parsed.criteria_analysis) ? parsed.criteria_analysis : []
  const sellerType = parsed.seller_type && typeof parsed.seller_type === 'object' ? parsed.seller_type : null
  return {
    ...parsed,
    analysis_source: 'ai',
    is_recommended: parsed.is_recommended,
    reason: String(parsed.reason ?? ''),
    score: Number.isFinite(scoreRaw) ? Math.max(0, Math.min(100, Math.round(scoreRaw))) : 0,
    risk_tags: tags,
    criteria_analysis: criteria,
    seller_type: sellerType,
    keyword_hit_count: 0,
  }
}

export interface MonitorImage {
  mime: string
  base64: string
}

/** 下载商品图片并转 base64 (仅用于随请求发给多模态模型, 不落盘); 单张失败记录日志后跳过。 */
export async function downloadImages(urls: string[], maxImages: number): Promise<MonitorImage[]> {
  const out: MonitorImage[] = []
  for (const url of urls.slice(0, Math.max(0, maxImages))) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(IMAGE_FETCH_TIMEOUT_MS) })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      const mime = (res.headers.get('content-type') || 'image/jpeg').split(';')[0].trim()
      if (!mime.startsWith('image/')) throw new Error(`非图片类型 ${mime}`)
      const buf = Buffer.from(await res.arrayBuffer())
      if (buf.length > IMAGE_MAX_BYTES) throw new Error(`图片过大 ${(buf.length / 1048576).toFixed(1)}MB`)
      out.push({ mime, base64: buf.toString('base64') })
    } catch (e: any) {
      console.log(`[monitor] 商品图片下载失败, 跳过该图: ${String(url).slice(0, 120)} — ${e?.message || e}`)
    }
  }
  return out
}

export interface AiAnalysisOutcome {
  analysis: Json
  /** 全部重试失败时的原因 (analysis 为「AI 分析异常」占位结果)。 */
  error: string
}

/** 商品 AI 分析: system = 基础提示词+分析标准, user = 商品 JSON (+ 图片)。 */
export async function analyzeWithAi(
  cfg: MonitorAiConfig,
  opts: { systemPrompt: string; record: Json; images: MonitorImage[] },
): Promise<AiAnalysisOutcome> {
  const productJson = JSON.stringify(opts.record, null, 2)
  const textPrompt = buildAnalysisTextPrompt(productJson, opts.images.length > 0)
  const userContent: Array<Record<string, any>> = opts.images.map((img) => ({
    type: 'image_url',
    image_url: { url: `data:${img.mime};base64,${img.base64}` },
  }))
  userContent.push({ type: 'text', text: textPrompt })
  const messages = [
    { role: 'system', content: opts.systemPrompt },
    { role: 'user', content: opts.images.length ? userContent : textPrompt },
  ]
  const errors: string[] = []
  let jsonMode = true
  for (let attempt = 1; attempt <= ANALYSIS_MAX_ATTEMPTS; attempt++) {
    const r = await chatCompletions(cfg, messages, {
      temperature: attempt === 1 ? 0.1 : 0.05,
      maxTokens: ANALYSIS_MAX_TOKENS,
      timeoutMs: ANALYSIS_TIMEOUT_MS,
      jsonMode,
    })
    if (!r.ok) {
      errors.push(`第 ${attempt} 次: ${r.error}`)
      if (jsonMode && isJsonModeUnsupported(r.error)) jsonMode = false
      if (r.retryable || !jsonMode) continue
      break
    }
    const parsed = extractJsonObject(r.text)
    const normalized = parsed ? normalizeAnalysis(parsed) : null
    if (normalized) return { analysis: normalized, error: '' }
    errors.push(`第 ${attempt} 次: ${parsed ? '响应缺少布尔型 is_recommended 字段' : '响应不是合法 JSON 对象'}`)
  }
  const error = `AI 分析失败 — ${errors.join('; ')}`
  return {
    analysis: { analysis_source: 'ai', is_recommended: false, reason: `AI分析异常: ${error}`, risk_tags: [], score: 0, keyword_hit_count: 0, error },
    error,
  }
}

/** AI 生成分析标准 (原项目 prompt_utils.generate_criteria): 仿参考范例按购买需求定制。 */
export async function generateCriteria(cfg: MonitorAiConfig, description: string): Promise<string> {
  const prompt = CRITERIA_GENERATION_PROMPT.replace('{reference_text}', CRITERIA_REFERENCE_EXAMPLE).replace('{user_description}', description)
  const r = cfg.stream === false
    ? await chatCompletions(cfg, [{ role: 'user', content: prompt }], {
        temperature: 0.5,
        maxTokens: CRITERIA_MAX_TOKENS,
        timeoutMs: CRITERIA_TIMEOUT_MS,
        jsonMode: false,
      })
    : await chatCompletionsStream(cfg, [{ role: 'user', content: prompt }], {
        temperature: 0.5,
        maxTokens: CRITERIA_MAX_TOKENS,
        timeoutMs: CRITERIA_TIMEOUT_MS,
      })
  if (!r.ok) throw new Error(`生成分析标准失败: ${r.error}`)
  const stripped = r.text.replace(THINK_BLOCK_RE, '').trim()
  if (UNCLOSED_THINK_RE.test(stripped)) {
    throw new Error('生成分析标准时，模型的思考过程占满了输出长度，正文被截断。请换一个不输出长思考过程的模型，或提高模型服务允许的输出长度。')
  }
  if (!stripped) throw new Error('AI 没有生成分析标准正文。')
  return stripped
}
