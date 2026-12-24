/**
 * POST /api/monitor/generate-criteria — 用 AI 按购买需求生成「分析标准」文本 (原项目任务生成流程)。
 * Body: { description: string, ai_config_id?: number }
 */
import { generateCriteria } from '../../utils/monitor/ai'

export default defineEventHandler(
  withApi(async (event) => {
    requireUser(event)
    const body = (await readBody(event).catch(() => ({})) || {}) as { description?: string; ai_config_id?: number }
    const description = String(body.description || '').trim()
    if (!description) throw new ApiError(400, '请先填写购买需求描述')
    const db = await getDb()
    const aiConfigId = Math.round(Number(body.ai_config_id) || 0)
    const cfg = aiConfigId > 0
      ? await db.get<{ id: number; name: string; model_name: string; api_key: string; base_url: string; enabled: number; stream: number }>(
          'SELECT id, name, model_name, api_key, base_url, enabled, stream FROM ai_configs WHERE id = ?',
          [aiConfigId],
        )
      : await db.get<{ id: number; name: string; model_name: string; api_key: string; base_url: string; enabled: number; stream: number }>(
          "SELECT id, name, model_name, api_key, base_url, enabled, stream FROM ai_configs WHERE enabled = 1 AND api_key != '' ORDER BY id LIMIT 1",
        )
    if (!cfg) throw new ApiError(400, aiConfigId > 0 ? '所选 AI 配置不存在' : '未配置可用的 AI 配置 — 请先在「AI配置」页添加')
    if (!Number(cfg.enabled)) throw new ApiError(400, `AI 配置「${cfg.name}」已停用`)
    if (!cfg.api_key) throw new ApiError(400, `AI 配置「${cfg.name}」缺少 API Key`)
    if (String(cfg.base_url || '').includes('/apps/')) {
      throw new ApiError(400, `AI 配置「${cfg.name}」为 DashScope 应用地址, 需要 OpenAI 兼容接口 (chat/completions)`)
    }
    const criteria = await generateCriteria(
      { id: cfg.id, name: cfg.name, model_name: cfg.model_name, api_key: cfg.api_key, base_url: cfg.base_url, stream: !!Number(cfg.stream) },
      description,
    )
    return ok({ criteria, ai_config_id: cfg.id }, '分析标准已生成')
  }),
)
