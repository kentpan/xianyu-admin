<template>
  <div class="space-y-5 animate-fade-in">
    <PageHeader title="监控结果" description="市场监控发现的商品与判定结论；推荐商品会同时推送到站内通知中心与任务绑定的通知渠道">
      <template #actions>
        <NuxtLink to="/monitor" class="btn-secondary"><Icon name="panelLeft" /> 监控任务</NuxtLink>
        <button class="btn-secondary" :disabled="exporting || !items.length" @click="exportCsv">
          <Icon name="download" /> {{ exporting ? '导出中...' : '导出 CSV' }}
        </button>
        <button class="btn-secondary" @click="load">
          <Icon name="refresh" :class="loading ? 'animate-spin' : ''" /> 刷新
        </button>
      </template>
    </PageHeader>

    <!-- 筛选 -->
    <div class="card p-4">
      <div class="flex items-center gap-3 flex-wrap">
        <div class="flex items-center gap-2">
          <label class="text-sm text-slate-500 dark:text-slate-400">任务</label>
          <select v-model="filters.task_id" class="input !w-auto min-w-[200px]" @change="reload">
            <option value="">全部任务</option>
            <option v-for="t in tasks" :key="t.id" :value="String(t.id)">{{ t.name }}</option>
          </select>
        </div>
        <select v-model="filters.recommended" class="input !w-auto" @change="reload">
          <option value="">全部结论</option>
          <option value="1">仅推荐</option>
          <option value="0">仅不推荐</option>
        </select>
        <select v-model="filters.source" class="input !w-auto" @change="reload">
          <option value="">全部来源</option>
          <option value="ai">AI 判定</option>
          <option value="keyword">关键词判定</option>
        </select>
        <select v-model="filters.status" class="input !w-auto" @change="reload">
          <option value="all">全部状态</option>
          <option value="active">正常</option>
          <option value="hidden">已隐藏</option>
          <option value="expired">已下架</option>
        </select>
        <input v-model="filters.q" class="input !w-auto min-w-[180px]" placeholder="标题 / 卖家" @keyup.enter="reload" />
        <p class="text-xs text-slate-400">共 {{ total }} 条</p>
      </div>
    </div>

    <!-- 列表 -->
    <div v-if="loading" class="card p-10 flex items-center justify-center text-slate-400">
      <Icon name="refresh" class="animate-spin mr-2" /> 加载中...
    </div>
    <div v-else-if="!items.length" class="card p-10 text-center text-slate-400">
      没有符合条件的监控结果 — 请确认任务已运行且账号 Cookie 有效。
    </div>
    <div v-else class="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4">
      <div v-for="r in items" :key="r.id" class="card p-4 flex flex-col gap-3" :class="r.status === 'hidden' ? 'opacity-60' : ''">
        <div class="flex gap-3">
          <img v-if="r.pic_url" :src="r.pic_url" alt="" class="w-20 h-20 rounded-lg object-cover shrink-0 bg-slate-100 dark:bg-slate-700" referrerpolicy="no-referrer" />
          <div v-else class="w-20 h-20 rounded-lg bg-slate-100 dark:bg-slate-700 shrink-0 flex items-center justify-center text-slate-400"><Icon name="package" /></div>
          <div class="min-w-0 flex-1">
            <a :href="r.link" target="_blank" rel="noopener" class="text-sm font-medium text-slate-900 dark:text-white line-clamp-2 hover:text-brand-600">{{ r.title || '无标题' }}</a>
            <div class="flex items-baseline gap-2 mt-1">
              <span class="text-lg font-semibold text-rose-600">¥{{ r.price_display || r.price }}</span>
              <span v-if="r.original_price" class="text-xs text-slate-400 line-through">{{ r.original_price }}</span>
            </div>
            <p class="text-xs text-slate-500 mt-1">
              {{ r.seller_nick || '未知卖家' }}<span v-if="r.area"> · {{ r.area }}</span><span v-if="r.want_count"> · {{ r.want_count }} 人想要</span>
            </p>
          </div>
        </div>

        <div class="flex items-center gap-1.5 flex-wrap">
          <span v-if="r.review_status === 'recommended'" class="badge bg-emerald-600 text-white">人工推荐</span>
          <span v-else-if="r.review_status === 'rejected'" class="badge bg-amber-500 text-white">人工不推荐</span>
          <span v-else-if="r.analysis_status === 'pending'" class="badge border border-dashed border-slate-300 text-slate-400 dark:border-slate-600">未分析</span>
          <span class="badge" :class="r.is_recommended ? 'bg-emerald-50 text-emerald-600 dark:bg-emerald-900/30 dark:text-emerald-400' : 'bg-slate-100 text-slate-500 dark:bg-slate-800 dark:text-slate-400'">
            {{ r.is_recommended ? '推荐' : '不推荐' }}
          </span>
          <span v-if="r.analysis_source" class="badge bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-300">{{ r.analysis_source === 'keyword' ? '关键词' : 'AI' }}<template v-if="r.analysis_source === 'ai' && r.score"> · {{ r.score }} 分</template></span>
          <span v-for="tag in r.tags" :key="tag" class="badge bg-amber-50 text-amber-600 dark:bg-amber-900/30 dark:text-amber-400">{{ tag }}</span>
          <span v-if="r.status === 'hidden'" class="badge bg-rose-600 text-white">已隐藏</span>
          <span v-else-if="r.status !== 'active'" class="badge bg-slate-200 text-slate-600 dark:bg-slate-700 dark:text-slate-300">已下架</span>
        </div>

        <p class="text-sm text-slate-700 dark:text-slate-300 line-clamp-3" :title="r.reason">{{ r.reason || '—' }}</p>
        <p v-if="r.risk_tags.length" class="text-xs text-rose-500">风险提示: {{ r.risk_tags.join(' / ') }}</p>

        <div class="mt-auto pt-2 border-t border-slate-100 dark:border-slate-700 flex items-center justify-between gap-2 text-xs text-slate-500">
          <span>发现于 {{ formatTime(r.first_seen_at) }} · 最近 {{ formatTime(r.last_seen_at) }}</span>
          <div class="flex items-center gap-1">
            <button
              class="p-1.5 rounded-lg hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-50"
              :class="analyzing === r.id ? 'text-brand-600 animate-pulse' : 'text-slate-500 hover:text-brand-600'"
              :title="r.analysis_status === 'pending' ? '立即 AI 分析' : '重新 AI 分析'"
              :disabled="analyzing === r.id"
              @click="analyzeOne(r)"
            >
              <Icon name="sparkles" />
            </button>
            <button
              class="p-1.5 rounded-lg hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-50"
              :class="r.review_status === 'recommended' ? 'text-emerald-600' : 'text-slate-500 hover:text-emerald-600'"
              :title="r.review_status === 'recommended' ? '取消人工推荐' : '人工标识为推荐'"
              :disabled="reviewing === r.id"
              @click="reviewOne(r, 'recommended')"
            >
              <Icon name="check" />
            </button>
            <button
              class="p-1.5 rounded-lg hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-50"
              :class="r.review_status === 'rejected' ? 'text-amber-500' : 'text-slate-500 hover:text-amber-500'"
              :title="r.review_status === 'rejected' ? '取消人工不推荐' : '人工标识为不推荐'"
              :disabled="reviewing === r.id"
              @click="reviewOne(r, 'rejected')"
            >
              <Icon name="x" />
            </button>
            <button class="p-1.5 rounded-lg hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-500 hover:text-brand-600" :title="expanded === r.id ? '收起' : '查看详情'" @click="expanded = expanded === r.id ? 0 : r.id">
              <Icon :name="expanded === r.id ? 'chevronUp' : 'chevronDown'" />
            </button>
            <button class="p-1.5 rounded-lg hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-500 hover:text-brand-600" :title="r.status === 'hidden' ? '恢复显示' : '隐藏'" @click="toggleHide(r)">
              <Icon :name="r.status === 'hidden' ? 'eye' : 'eyeOff'" />
            </button>
            <button class="p-1.5 rounded-lg hover:bg-rose-50 dark:hover:bg-rose-900/20 text-slate-500 hover:text-rose-600" title="删除" @click="remove(r)">
              <Icon name="trash" />
            </button>
          </div>
        </div>

        <div v-if="expanded === r.id" class="text-xs text-slate-600 dark:text-slate-300 space-y-2 rounded-lg bg-slate-50 dark:bg-slate-900/40 p-3">
          <div>
            <p class="font-medium text-slate-700 dark:text-slate-200 mb-1">卖家画像</p>
            <p>{{ sellerSummary(r) }}</p>
          </div>
          <div v-if="itemSummary(r)">
            <p class="font-medium text-slate-700 dark:text-slate-200 mb-1">商品信息</p>
            <p class="whitespace-pre-wrap break-all">{{ itemSummary(r) }}</p>
          </div>
          <div v-if="priceSummary(r)">
            <p class="font-medium text-slate-700 dark:text-slate-200 mb-1">价格参考</p>
            <p>{{ priceSummary(r) }}</p>
          </div>
          <div v-if="criteriaList(r).length">
            <p class="font-medium text-slate-700 dark:text-slate-200 mb-1">评估项</p>
            <ul class="space-y-1">
              <li v-for="(c, i) in criteriaList(r)" :key="i" class="break-all">
                <span class="font-mono" :class="criteriaClass(c.status)">{{ c.status }}</span> {{ c.criterion }}: {{ c.comment }}
              </li>
            </ul>
          </div>
          <div v-if="matchedKeywords(r).length">
            <p class="font-medium text-slate-700 dark:text-slate-200 mb-1">命中关键词</p>
            <p>{{ matchedKeywords(r).join('、') }}</p>
          </div>
        </div>
      </div>
    </div>

    <!-- 分页 -->
    <div v-if="total > limit" class="flex items-center justify-center gap-2 text-sm">
      <button class="btn-secondary !py-1.5" :disabled="page <= 1" @click="goPage(page - 1)">上一页</button>
      <span class="text-slate-500">第 {{ page }} / {{ Math.ceil(total / limit) }} 页</span>
      <button class="btn-secondary !py-1.5" :disabled="page >= Math.ceil(total / limit)" @click="goPage(page + 1)">下一页</button>
    </div>
  </div>
</template>

<script setup lang="ts">
definePageMeta({ title: '监控结果' })
import { analyzeMonitorResult, deleteMonitorResult, getMonitorResults, getMonitorTasks, reviewMonitorResult, updateMonitorResultStatus, type MonitorResult, type MonitorTask } from '~/api/monitor'
import { useToast } from '~/composables/useToast'

const toast = useToast()
const route = useRoute()
const tasks = ref<MonitorTask[]>([])
const items = ref<MonitorResult[]>([])
const total = ref(0)
const limit = 24
const page = ref(1)
const loading = ref(true)
const exporting = ref(false)
const expanded = ref(0)
const filters = reactive({ task_id: '', recommended: '', source: '', status: 'all', q: '' })
const analyzing = ref(0)
const reviewing = ref(0)

async function analyzeOne(r: MonitorResult) {
  analyzing.value = r.id
  try {
    await analyzeMonitorResult(r.id)
    toast.success('分析完成')
    const res = await getMonitorResults({ ...filters, page: page.value, limit })
    const fresh = res.items.find((x) => x.id === r.id)
    if (fresh) Object.assign(r, fresh)
    else await load()
  } catch (e: any) {
    toast.error(e?.message || '分析失败')
  } finally {
    analyzing.value = 0
  }
}

async function reviewOne(r: MonitorResult, action: 'recommended' | 'rejected') {
  reviewing.value = r.id
  try {
    const next = r.review_status === action ? 'reset' : action
    await reviewMonitorResult(r.id, next as 'recommended' | 'rejected' | 'reset')
    r.review_status = next === 'reset' ? '' : (action as 'recommended' | 'rejected')
    toast.success(next === 'reset' ? '已取消人工标识' : next === 'recommended' ? '已人工标识为推荐 (跳过 AI 队列)' : '已人工标识为不推荐 (跳过 AI 队列)')
  } catch (e: any) {
    toast.error(e?.message || '操作失败')
  } finally {
    reviewing.value = 0
  }
}

async function load() {
  loading.value = true
  try {
    const res = await getMonitorResults({ ...filters, page: page.value, limit })
    items.value = res.items
    total.value = res.total
  } catch (e: any) {
    toast.error(e?.message || '获取监控结果失败')
  } finally {
    loading.value = false
  }
}

function reload() {
  page.value = 1
  void load()
}

function goPage(p: number) {
  page.value = p
  void load()
}

function sellerSummary(r: MonitorResult) {
  const s = r.seller || {}
  const parts = [
    s.seller_credit_level ? `卖家信用 ${s.seller_credit_level}` : '',
    s.buyer_credit_level ? `买家信用 ${s.buyer_credit_level}` : '',
    s.item_count != null ? `在售/已售 ${s.item_count} 件` : '',
    s.rate_count != null ? `收到评价 ${s.rate_count} 条` : '',
    s.seller_rate ? `卖家好评率 ${s.seller_rate}` : '',
    r.detail?.seller_credit ? `芝麻信用 ${r.detail.seller_credit}` : '',
    r.detail?.seller_reg_days ? r.detail.seller_reg_days : '',
  ]
  const text = parts.filter(Boolean).join(' · ')
  const items = Array.isArray(s.items) ? s.items : []
  const ratings = Array.isArray(s.ratings) ? s.ratings : []
  return [text || '暂无卖家主页信息', items.length ? `在售商品: ${items.slice(0, 5).map((it: any) => `${it.title}(${it.price})`).join('；')}` : '', ratings.length ? `最近评价: ${ratings.slice(0, 3).map((rt: any) => `${rt.rater}: ${rt.content}`).join('；')}` : ''].filter(Boolean).join('\n')
}

function itemSummary(r: MonitorResult) {
  const d = r.detail || {}
  return [d.desc ? `描述: ${String(d.desc).slice(0, 300)}` : '', d.browse_count != null ? `浏览量: ${d.browse_count}` : '', d.item_status ? `状态: ${d.item_status}` : '', r.publish_time ? `发布: ${formatTime(r.publish_time)}` : ''].filter(Boolean).join('\n')
}

function priceSummary(r: MonitorResult) {
  const ref = r.price_ref || {}
  const market = ref['当前搜索样本'] || {}
  const item = ref['本商品价格位置'] || {}
  if (!market.sample_count && !item.observation_count) return ''
  const parts = []
  if (market.sample_count) parts.push(`本次搜索 ${market.sample_count} 件: 均价 ¥${market.avg_price} / 中位 ¥${market.median_price} / ¥${market.min_price}-¥${market.max_price}`)
  if (item.observation_count) parts.push(`该商品历史 ${item.observation_count} 次记录, 最低 ¥${item.min_price}${item.deal_label ? ` · ${item.deal_label}` : ''}`)
  return parts.join('；')
}

function criteriaList(r: MonitorResult): any[] {
  const list = r.analysis?.criteria_analysis
  return Array.isArray(list) ? list : []
}
function criteriaClass(status: unknown) {
  const s = String(status || '').toUpperCase()
  return s === 'FAIL' ? 'text-rose-500' : s === 'WARN' || s === 'NEEDS_MANUAL_CHECK' ? 'text-amber-500' : 'text-emerald-600'
}
function matchedKeywords(r: MonitorResult): string[] {
  const m = r.analysis?.matched_keywords
  return Array.isArray(m) ? m.map(String) : []
}

async function toggleHide(r: MonitorResult) {
  try {
    await updateMonitorResultStatus(r.id, r.status === 'hidden' ? 'active' : 'hidden')
    r.status = r.status === 'hidden' ? 'active' : 'hidden'
    toast.success(r.status === 'hidden' ? '已隐藏' : '已恢复显示')
  } catch (e: any) {
    toast.error(e?.message || '操作失败')
  }
}

async function remove(r: MonitorResult) {
  if (!confirm('确定删除这条监控结果？再次搜到该商品时会按新商品重新分析。')) return
  try {
    await deleteMonitorResult(r.id)
    toast.success('已删除')
    await load()
  } catch (e: any) {
    toast.error(e?.message || '删除失败')
  }
}

async function exportCsv() {
  exporting.value = true
  try {
    // 导出当前筛选条件下的全部结果 (服务端单页上限 100, 逐页取齐后经通用 CSV 导出接口下载)
    const all: MonitorResult[] = []
    for (let p = 1; p <= Math.ceil(total.value / 100); p++) {
      const res = await getMonitorResults({ ...filters, page: p, limit: 100 })
      all.push(...res.items)
      if (!res.items.length) break
    }
    const rows = all.map((r) => [
      r.task_id,
      r.item_id,
      r.title,
      r.price_display,
      r.original_price,
      r.want_count,
      r.area,
      r.seller_nick,
      r.publish_time,
      r.tags.join('|'),
      r.review_status === 'recommended' ? '人工推荐' : r.review_status === 'rejected' ? '人工不推荐' : r.is_recommended ? '是' : '否',
      r.analysis_status === 'pending' ? '未分析' : r.analysis_source,
      r.score,
      r.reason,
      r.risk_tags.join('|'),
      matchedKeywords(r).join('|'),
      r.status,
      formatTime(r.first_seen_at),
      r.link,
    ])
    const res = await $fetch<Blob>('/api/export/csv', {
      method: 'POST',
      body: {
        filename: `monitor-results-${new Date().toISOString().slice(0, 10)}.csv`,
        headers: ['任务ID', '商品ID', '标题', '价格', '原价', '想要人数', '地区', '卖家', '发布时间', '标签', '结论', '分析状态/来源', '评分', '判定理由', '风险标签', '命中关键词', '状态', '发现时间', '链接'],
        rows,
      },
      responseType: 'blob',
    })
    const url = URL.createObjectURL(res)
    const a = document.createElement('a')
    a.href = url
    a.download = `monitor-results-${new Date().toISOString().slice(0, 10)}.csv`
    a.click()
    URL.revokeObjectURL(url)
    toast.success(`已导出 ${all.length} 条结果`)
  } catch (e: any) {
    toast.error(e?.message || '导出失败')
  } finally {
    exporting.value = false
  }
}

onMounted(async () => {
  if (route.query.task_id) filters.task_id = String(route.query.task_id)
  try {
    tasks.value = await getMonitorTasks()
  } catch (e: any) {
    toast.error(e?.message || '获取监控任务失败')
  }
  await load()
})
</script>
