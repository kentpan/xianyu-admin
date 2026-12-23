/**
 * PUT /api/monitor/settings — 保存市场监控设置 (管理员), 写入 system_settings 同名键。
 */
import { setSystemSetting } from '../../utils/config'

export default defineEventHandler(
  withApi(async (event) => {
    requireAdmin(event)
    const body = (await readBody(event).catch(() => ({})) || {}) as Record<string, unknown>
    const prompt = String(body.monitor_base_prompt ?? '').trim()
    if (!prompt) throw new ApiError(400, '基础提示词不能为空')
    if (!prompt.includes('{{CRITERIA_SECTION}}')) throw new ApiError(400, '基础提示词必须包含 {{CRITERIA_SECTION}} 占位符 (由任务的分析标准填充)')
    const num = (key: string, min: number, max: number, label: string) => {
      const n = Math.round(Number(body[key]))
      if (!Number.isInteger(n) || n < min || n > max) throw new ApiError(400, `${label}必须是 ${min}-${max} 的整数`)
      return String(n)
    }
    const values: [string, string, string][] = [
      ['monitor_base_prompt', prompt, '市场监控 AI 分析基础提示词'],
      ['monitor_failure_threshold', num('monitor_failure_threshold', 1, 100, '连续失败暂停阈值'), '市场监控连续失败暂停阈值(次)'],
      ['monitor_failure_pause_seconds', num('monitor_failure_pause_seconds', 60, 2592000, '失败暂停时长'), '市场监控失败暂停时长(秒)'],
      ['monitor_max_images', num('monitor_max_images', 0, 20, '最多图片数'), '市场监控 AI 图片分析单商品最多图片数(0=不分析图片)'],
    ]
    for (const [key, value, description] of values) await setSystemSetting(key, value, description)
    return ok(Object.fromEntries(values.map(([k, v]) => [k, v])), '市场监控设置已保存')
  }),
)
