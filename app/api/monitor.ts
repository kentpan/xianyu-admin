import { useApi } from '~/composables/useApi'

/** 市场监控任务 (monitor_tasks; JSON 列已在接口层解析为数组) */
export interface MonitorTask {
  id: number
  name: string
  enabled: boolean
  keyword: string
  description: string
  decision_mode: 'ai' | 'keyword'
  keyword_rules: string[]
  criteria: string
  analyze_images: boolean
  max_pages: number
  personal_only: boolean
  free_shipping: boolean
  publish_days: '' | '3' | '7' | '14'
  min_price: string
  max_price: string
  region: string
  cookie_id: string
  ai_config_id: number
  notify_channel_ids: number[]
  cron: string
  is_running: boolean
  next_run_at: string | null
  last_run_at: string | null
  last_error: string
  consecutive_failures: number
  paused_until: string | null
  created_at: string
  updated_at: string
  result_count?: number
  recommended_count?: number
}

export interface MonitorRun {
  id: number
  trigger_type: 'manual' | 'schedule'
  status: 'queued' | 'running' | 'done' | 'failed'
  pages_done: number
  search_done: number
  stats: { found?: number; new_items?: number; analyzed?: number; recommended?: number; failed?: number; errors?: string[] }
  error: string
  started_at: string
  finished_at: string | null
}

export interface MonitorResult {
  id: number
  task_id: number
  item_id: string
  title: string
  price: number | null
  price_display: string
  original_price: string
  want_count: number
  area: string
  seller_nick: string
  pic_url: string
  link: string
  publish_time: string
  tags: string[]
  detail: Record<string, any>
  seller: Record<string, any>
  price_ref: Record<string, any>
  is_recommended: boolean
  analysis_source: string
  score: number
  reason: string
  risk_tags: string[]
  analysis: Record<string, any>
  notified: boolean
  status: 'active' | 'hidden' | 'expired'
  page_no: number
  review_status: '' | 'recommended' | 'rejected'
  analysis_status: 'pending' | 'analyzed'
  first_seen_at: string
  last_seen_at: string
}

export interface MonitorOptions {
  accounts: { id: string; label: string; enabled: boolean }[]
  ai_configs: { id: number; name: string; model_name: string; enabled: boolean }[]
  channels: { id: number; name: string; type: string; enabled: boolean }[]
}

export interface MonitorSettings {
  monitor_base_prompt: string
  monitor_failure_threshold: number | string
  monitor_failure_pause_seconds: number | string
  monitor_max_images: number | string
}

export const getMonitorTasks = () => useApi().get<MonitorTask[]>('/api/monitor/tasks')

export const createMonitorTask = (body: Partial<MonitorTask>) => useApi().post<MonitorTask>('/api/monitor/tasks', body)

export const updateMonitorTask = (id: number, body: Partial<MonitorTask>) => useApi().put<MonitorTask>(`/api/monitor/tasks/${id}`, body)

export const deleteMonitorTask = (id: number) => useApi().del(`/api/monitor/tasks/${id}`)

export const runMonitorTask = (id: number) => useApi().post<{ queued: boolean }>(`/api/monitor/tasks/${id}/run`)

export const stopMonitorTask = (id: number) => useApi().post<{ stopped: boolean }>(`/api/monitor/tasks/${id}/stop`)

export const getMonitorRuns = (id: number) => useApi().get<MonitorRun[]>(`/api/monitor/tasks/${id}/runs`)

export interface MonitorResultQuery {
  task_id?: number | string
  recommended?: string
  source?: string
  status?: string
  q?: string
  page?: number
  limit?: number
}

export const getMonitorResults = (query: MonitorResultQuery = {}) => {
  const params = new URLSearchParams()
  for (const [k, v] of Object.entries(query)) {
    if (v !== undefined && v !== null && v !== '') params.set(k, String(v))
  }
  const qs = params.toString()
  return useApi().get<{ total: number; page: number; limit: number; items: MonitorResult[] }>(`/api/monitor/results${qs ? `?${qs}` : ''}`)
}

export const updateMonitorResultStatus = (id: number, status: string) =>
  useApi().put(`/api/monitor/results/${id}/status`, { status })

/** 人工标识监控结果: action = recommended (人工推荐) / rejected (人工不推荐) / reset (取消标识)。 */
export const reviewMonitorResult = (id: number, action: 'recommended' | 'rejected' | 'reset') =>
  useApi().post(`/api/monitor/results/${id}/review`, { action })

/** 人工单件 AI 分析 (详情 + 卖家主页 + AI 判定), 结果写回该行。 */
export const analyzeMonitorResult = (id: number) =>
  useApi().post(`/api/monitor/results/${id}/analyze`, {})

export const deleteMonitorResult = (id: number) => useApi().del(`/api/monitor/results/${id}`)

export const getMonitorOptions = () => useApi().get<MonitorOptions>('/api/monitor/options')

export const generateMonitorCriteria = (body: { description: string; ai_config_id?: number }) =>
  useApi().post<{ criteria: string; ai_config_id: number }>('/api/monitor/generate-criteria', body)

export const getMonitorSettings = () => useApi().get<MonitorSettings>('/api/monitor/settings')

export const saveMonitorSettings = (body: MonitorSettings) => useApi().put('/api/monitor/settings', body)

/** 概览价格摘要 (与引擎 summarizePrices 同构) */
export interface MonitorPriceSummary {
  sample_count: number
  avg_price: number | null
  median_price: number | null
  min_price: number | null
  max_price: number | null
}

/** 监控概览 (GET /api/monitor/overview, 参考 ai-goofish-monitor 监控概览页) */
export interface MonitorOverview {
  summary: {
    total_tasks: number
    enabled_tasks: number
    running_tasks: number
    total_items: number
    recommended_items: number
    ai_recommended_items: number
    keyword_recommended_items: number
  }
  task_summaries: {
    id: number
    name: string
    keyword: string
    enabled: boolean
    is_running: boolean
    cron: string
    decision_mode: string
    last_run_at: string | null
    total_items: number
    recommended_items: number
    latest_seen_at: string | null
    latest_recommended: { title: string; price: number | null; last_seen_at: string } | null
  }[]
  focus: {
    task_id: number
    task_name: string
    keyword: string
    market: MonitorPriceSummary
    history: MonitorPriceSummary
  } | null
  activities: {
    type: 'run' | 'recommend'
    task_name: string
    keyword: string
    timestamp: string
    status: string
    detail: string
  }[]
}

export const getMonitorOverview = () => useApi().get<MonitorOverview>('/api/monitor/overview')
