/**
 * GET /api/monitor/settings — 市场监控设置 (管理员): AI 基础提示词 / 失败熔断阈值 / 暂停时长 / 图片分析上限。
 */
import { loadMonitorSettings } from '../../utils/monitor/engine'

export default defineEventHandler(
  withApi(async (event) => {
    requireAdmin(event)
    const db = await getDb()
    const s = await loadMonitorSettings(db)
    return ok({
      monitor_base_prompt: s.basePrompt,
      monitor_failure_threshold: s.failureThreshold,
      monitor_failure_pause_seconds: s.failurePauseSeconds,
      monitor_max_images: s.maxImages,
    })
  }),
)
