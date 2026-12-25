/**
 * GET /api/monitor/options — 市场监控表单选项: 可绑定账号 / AI 配置 / 通知渠道。
 */
export default defineEventHandler(
  withApi(async (event) => {
    requireUser(event)
    const db = await getDb()
    const accounts = await db.all<{ id: string; remark: string; username: string }>(
      `SELECT c.id, c.remark, c.username
       FROM cookies c LEFT JOIN cookie_status cs ON cs.cookie_id = c.id
       WHERE c.value IS NOT NULL AND c.value != '' AND COALESCE(cs.enabled, 1) = 1
       ORDER BY c.created_at DESC`,
    )
    const aiConfigs = await db.all<{ id: number; name: string; model_name: string; enabled: number }>(
      'SELECT id, name, model_name, enabled FROM ai_configs ORDER BY id',
    )
    const channels = await db.all<{ id: number; name: string; type: string; enabled: number }>(
      'SELECT id, name, type, enabled FROM notification_channels ORDER BY id',
    )
    return ok({
      accounts: accounts.map((a) => ({ id: a.id, label: a.remark || a.username || a.id })),
      ai_configs: aiConfigs.map((c) => ({ ...c, enabled: !!Number(c.enabled) })),
      channels: channels.map((c) => ({ ...c, enabled: !!Number(c.enabled) })),
    })
  }),
)
