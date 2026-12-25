<template>
  <div class="space-y-5 animate-fade-in">
    <PageHeader title="市场监控" description="按关键词定时搜索闲鱼全平台在售商品，AI 或关键词判定后推送推荐商品（移植自 ai-goofish-monitor，无需浏览器）">
      <template #actions>
        <button v-if="isAdmin" class="btn-secondary" @click="openSettings">
          <Icon name="settings" /> 分析提示词与设置
        </button>
        <button class="btn-secondary" @click="reloadActive">
          <Icon name="refresh" :class="activeLoading ? 'animate-spin' : ''" /> 刷新
        </button>
        <button class="btn-primary" @click="openCreate">
          <Icon name="plus" /> 新建监控任务
        </button>
      </template>
    </PageHeader>

    <!-- Tab 切换: 概览 (参考 ai-goofish-monitor 监控概览) / 监控任务 / 闲鱼趋势 (自订单管理迁入) -->
    <div class="flex items-center gap-1 border-b border-slate-200 dark:border-slate-700" role="tablist" aria-label="市场监控视图切换">
      <button
        v-for="tab in TABS"
        :key="tab.value"
        role="tab"
        :aria-selected="activeTab === tab.value"
        class="px-4 py-2.5 -mb-px border-b-2 font-medium transition-colors flex items-center gap-1.5"
        :class="activeTab === tab.value ? 'border-brand-600 text-brand-600 dark:text-brand-400' : 'border-transparent text-slate-500 hover:text-slate-700 dark:hover:text-slate-300'"
        @click="switchTab(tab.value)"
      >
        <Icon :name="tab.icon" /> {{ tab.label }}
        <span v-if="tab.value === 'trend' && trendOtherTotal > 0" class="badge bg-slate-100 text-slate-500 dark:bg-slate-700/40 dark:text-slate-300">{{ trendOtherTotal }}</span>
      </button>
    </div>

    <!-- ==================== 概览 tab ==================== -->
    <template v-if="activeTab === 'overview'">
      <div v-if="overviewLoading" class="card p-10 flex items-center justify-center text-slate-400">
        <Icon name="refresh" class="animate-spin mr-2" /> 加载概览数据...
      </div>
      <template v-else-if="overview">
        <!-- 统计卡片 (对齐 ai-goofish-monitor: 启用任务 / 已收录商品 / 推荐商品 / 任务总数) -->
        <div class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
          <StatCard label="启用任务" :value="overview.summary.enabled_tasks" icon="search" color="sky" :hint="`运行中 ${overview.summary.running_tasks} 个`" />
          <StatCard label="已收录商品" :value="overview.summary.total_items" icon="orders" color="emerald" hint="去重后的监控商品总数" />
          <StatCard
            label="推荐商品"
            :value="overview.summary.recommended_items"
            icon="sparkles"
            color="amber"
            :hint="`AI ${overview.summary.ai_recommended_items} · 关键词 ${overview.summary.keyword_recommended_items}`"
          />
          <StatCard label="任务总数" :value="overview.summary.total_tasks" icon="clock" color="slate" hint="含已停用任务" />
        </div>

        <div class="grid grid-cols-1 lg:grid-cols-3 gap-4">
          <!-- 重点任务价格洞察 (最近运行过的任务; 口径与 AI 分析的价格参考一致) -->
          <div class="card p-5 lg:col-span-2">
            <div class="flex items-start justify-between gap-3 flex-wrap mb-4">
              <div>
                <h3 class="font-semibold text-slate-900 dark:text-white">{{ overview.focus ? `重点任务 · ${overview.focus.task_name}` : '重点任务' }}</h3>
                <p class="text-slate-400 mt-0.5">{{ overview.focus ? `关键词「${overview.focus.keyword}」的价格快照洞察` : '暂无运行记录 — 创建并运行监控任务后这里展示价格洞察' }}</p>
              </div>
              <NuxtLink v-if="overview.focus" class="btn-secondary !py-1.5 !px-3" :to="`/monitor/results?task_id=${overview.focus.task_id}`">
                <Icon name="eye" /> 查看结果
              </NuxtLink>
            </div>
            <template v-if="overview.focus">
              <div class="grid grid-cols-2 md:grid-cols-4 gap-4 mb-4">
                <div>
                  <p class="text-slate-400">当前搜索均价</p>
                  <p class="text-lg font-semibold text-slate-900 dark:text-white tabular-nums">{{ overview.focus.market.avg_price != null ? `¥${overview.focus.market.avg_price}` : '—' }}</p>
                  <p class="text-slate-400 mt-0.5">样本 {{ overview.focus.market.sample_count }} 件</p>
                </div>
                <div>
                  <p class="text-slate-400">历史均价 (30 天)</p>
                  <p class="text-lg font-semibold text-slate-900 dark:text-white tabular-nums">{{ overview.focus.history.avg_price != null ? `¥${overview.focus.history.avg_price}` : '—' }}</p>
                  <p class="text-slate-400 mt-0.5">商品 {{ overview.focus.history.sample_count }} 款</p>
                </div>
                <div>
                  <p class="text-slate-400">历史最低</p>
                  <p class="text-lg font-semibold text-emerald-600 tabular-nums">{{ overview.focus.history.min_price != null ? `¥${overview.focus.history.min_price}` : '—' }}</p>
                </div>
                <div>
                  <p class="text-slate-400">历史最高</p>
                  <p class="text-lg font-semibold text-slate-900 dark:text-white tabular-nums">{{ overview.focus.history.max_price != null ? `¥${overview.focus.history.max_price}` : '—' }}</p>
                </div>
              </div>
              <p class="text-slate-400">价格区间: {{ overview.focus.history.min_price != null ? `¥${overview.focus.history.min_price} ~ ¥${overview.focus.history.max_price}` : '—' }}</p>
            </template>
            <EmptyState v-else message="还没有可展示的重点任务" icon="activity" />
          </div>

          <!-- 最近动态 (运行事件 + 推荐发现) -->
          <div class="card p-5">
            <h3 class="font-semibold text-slate-900 dark:text-white mb-4">最近动态</h3>
            <div v-if="!overview.activities.length" class="text-slate-400 py-6 text-center">暂无动态</div>
            <ul v-else class="space-y-3 max-h-[280px] overflow-y-auto" style="scrollbar-width: thin">
              <li v-for="(a, i) in overview.activities" :key="i" class="flex items-start gap-2.5">
                <span
                  class="w-2 h-2 rounded-full mt-2 shrink-0"
                  :class="a.type === 'recommend' ? 'bg-emerald-500' : a.status === 'failed' ? 'bg-rose-500' : a.status === 'running' ? 'bg-amber-500' : 'bg-sky-500'"
                />
                <div class="min-w-0">
                  <p class="text-slate-800 dark:text-slate-100 truncate" :title="a.detail">
                    <template v-if="a.type === 'recommend'">🎯 推荐: {{ a.detail }}</template>
                    <template v-else>{{ runStatusLabel(a.status) }} · {{ a.detail }}</template>
                  </p>
                  <p class="text-slate-400 mt-0.5">{{ a.task_name }} · {{ formatTime(a.timestamp) }}</p>
                </div>
              </li>
            </ul>
          </div>
        </div>

        <!-- 任务摘要表 (每任务收录/推荐概览) -->
        <div class="card overflow-hidden">
          <div class="px-5 py-4 border-b border-slate-100 dark:border-slate-700">
            <h3 class="font-semibold text-slate-900 dark:text-white">任务概览</h3>
            <p class="text-slate-400 mt-0.5">每个监控任务的收录与推荐情况</p>
          </div>
          <EmptyState v-if="!overview.task_summaries.length" message="还没有监控任务 — 点击右上角「新建监控任务」开始" icon="search" />
          <div v-else class="table-wrap">
            <table class="table">
              <thead>
                <tr>
                  <th>任务</th>
                  <th>判定方式</th>
                  <th>收录商品</th>
                  <th>推荐商品</th>
                  <th class="hidden md:table-cell">最近推荐</th>
                  <th>最近运行</th>
                  <th class="text-right">操作</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="t in overview.task_summaries" :key="t.id">
                  <td>
                    <div class="flex items-center gap-2">
                      <span
                        class="badge cursor-pointer shrink-0"
                        :class="t.enabled ? 'bg-emerald-50 text-emerald-600 dark:bg-emerald-900/30 dark:text-emerald-400' : 'bg-slate-100 text-slate-500 dark:bg-slate-800 dark:text-slate-400'"
                      >{{ t.enabled ? '启用' : '停用' }}</span>
                      <div class="min-w-0">
                        <p class="font-medium text-slate-900 dark:text-white truncate">{{ t.name }}</p>
                        <p class="text-slate-500 mt-0.5 truncate">{{ t.keyword }}</p>
                      </div>
                    </div>
                  </td>
                  <td>
                    <span class="badge" :class="t.decision_mode === 'ai' ? 'bg-violet-50 text-violet-600 dark:bg-violet-900/30 dark:text-violet-400' : 'bg-sky-50 text-sky-600 dark:bg-sky-900/30 dark:text-sky-400'">
                      {{ t.decision_mode === 'ai' ? 'AI 判定' : '关键词判定' }}
                    </span>
                  </td>
                  <td class="tabular-nums">{{ t.total_items }}</td>
                  <td class="tabular-nums text-emerald-600 dark:text-emerald-400">{{ t.recommended_items }}</td>
                  <td class="hidden md:table-cell max-w-[200px]">
                    <p v-if="t.latest_recommended" class="truncate" :title="t.latest_recommended.title">{{ t.latest_recommended.title }}{{ t.latest_recommended.price != null ? ` · ¥${t.latest_recommended.price}` : '' }}</p>
                    <span v-else class="text-slate-400">—</span>
                  </td>
                  <td class="text-slate-500 dark:text-slate-400">{{ t.last_run_at ? formatTime(t.last_run_at) : '—' }}</td>
                  <td class="text-right">
                    <NuxtLink class="btn-ghost !px-2 !py-1" :to="`/monitor/results?task_id=${t.id}`">查看结果</NuxtLink>
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
        </div>
      </template>
    </template>

    <!-- ==================== 监控任务 tab ==================== -->
    <template v-else-if="activeTab === 'tasks'">
    <!-- 任务表 -->
    <div class="card overflow-hidden">
      <div v-if="loading" class="p-10 flex items-center justify-center text-slate-400">
        <Icon name="refresh" class="animate-spin mr-2" /> 加载中...
      </div>
      <div v-else-if="!tasks.length" class="p-10 text-center text-slate-400">
        还没有监控任务 — 新建任务后，系统会按定时规则搜索商品并把推荐结果推送到通知渠道。
      </div>
      <template v-else>
        <div class="table-wrap">
          <table class="table">
            <thead>
              <tr>
                <th>任务</th>
                <th>判定方式</th>
                <th>搜索条件</th>
                <th>定时</th>
                <th>运行状态</th>
                <th>结果</th>
                <th>最近运行</th>
                <th class="text-right">操作</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="t in tasks" :key="t.id" :class="String(route.query.task_id) === String(t.id) ? 'bg-amber-50 dark:bg-amber-900/20' : ''">
                <td>
                  <div class="flex items-center gap-2">
                    <button
                      class="badge cursor-pointer shrink-0"
                      :class="t.enabled ? 'bg-emerald-50 text-emerald-600 dark:bg-emerald-900/30 dark:text-emerald-400' : 'bg-slate-100 text-slate-500 dark:bg-slate-800 dark:text-slate-400'"
                      :title="t.enabled ? '点击停用' : '点击启用'"
                      @click="toggleEnabled(t)"
                    >
                      {{ t.enabled ? '启用' : '停用' }}
                    </button>
                    <div class="min-w-0">
                      <p class="font-medium text-slate-900 dark:text-white truncate">{{ t.name }}</p>
                      <p class="text-slate-500 mt-0.5 truncate">{{ t.keyword }}</p>
                    </div>
                  </div>
                </td>
                <td>
                  <span class="badge" :class="t.decision_mode === 'ai' ? 'bg-violet-50 text-violet-600 dark:bg-violet-900/30 dark:text-violet-400' : 'bg-sky-50 text-sky-600 dark:bg-sky-900/30 dark:text-sky-400'">
                    {{ t.decision_mode === 'ai' ? 'AI 判定' : '关键词判定' }}
                  </span>
                </td>
                <td class="text-slate-600 dark:text-slate-300">
                  <p class="max-w-[240px] whitespace-normal" :title="searchSummary(t)">{{ searchSummary(t) }}</p>
                </td>
                <td class="text-slate-600 dark:text-slate-300">{{ t.cron || '单次运行' }}</td>
                <td>
                  <template v-if="t.is_running">
                    <span class="text-emerald-600 dark:text-emerald-400">● 运行中</span>
                  </template>
                  <template v-else-if="isPaused(t)">
                    <p class="text-rose-600 dark:text-rose-400">已暂停至 {{ formatTime(t.paused_until) }}</p>
                    <p class="text-slate-400 mt-0.5" :title="t.last_error">连续失败 {{ t.consecutive_failures }} 次</p>
                  </template>
                  <template v-else-if="t.enabled && t.next_run_at">
                    <p class="text-slate-600 dark:text-slate-300">下次 {{ formatTime(t.next_run_at) }}</p>
                  </template>
                  <template v-else>
                    <span class="text-slate-400">{{ t.enabled ? '等待调度' : '已停用' }}</span>
                  </template>
                  <p v-if="t.last_error && !t.is_running && !isPaused(t)" class="text-rose-500 mt-0.5 max-w-[220px] truncate" :title="t.last_error">{{ t.last_error }}</p>
                </td>
                <td>
                  <span class="font-medium text-slate-900 dark:text-white">{{ t.result_count ?? 0 }}</span>
                  <span class="text-slate-400"> / </span>
                  <span class="text-emerald-600 dark:text-emerald-400" title="推荐数">{{ t.recommended_count ?? 0 }}</span>
                </td>
                <td class="text-slate-500 dark:text-slate-400">{{ t.last_run_at ? formatTime(t.last_run_at) : '—' }}</td>
                <td class="text-right">
                  <div class="flex items-center justify-end gap-1">
                    <button v-if="t.is_running" class="btn-ghost !px-2 !py-1 text-rose-600 dark:text-rose-400" @click="stopRun(t)">停止</button>
                    <button v-else class="btn-ghost !px-2 !py-1" @click="runNow(t)">立即运行</button>
                    <button class="p-2 rounded-lg hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-500 hover:text-brand-600" title="运行记录" @click="openRuns(t)">
                      <Icon name="clock" />
                    </button>
                    <NuxtLink class="p-2 rounded-lg hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-500 hover:text-brand-600" title="查看结果" :to="`/monitor/results?task_id=${t.id}`">
                      <Icon name="eye" />
                    </NuxtLink>
                    <button class="p-2 rounded-lg hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-500 hover:text-brand-600" title="编辑" @click="openEdit(t)">
                      <Icon name="edit" />
                    </button>
                    <button class="p-2 rounded-lg hover:bg-rose-50 dark:hover:bg-rose-900/20 text-slate-500 hover:text-rose-600" title="删除" @click="remove(t)">
                      <Icon name="trash" />
                    </button>
                  </div>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </template>
    </div>
    </template>

    <!-- ==================== 闲鱼趋势 tab (自订单管理迁入) ==================== -->
    <template v-else>
      <!-- 全平台热门商品趋势: 闲鱼站内搜索快照聚合 — 热门榜/同款竞争度/价格带 -->
      <div class="card p-5 mb-4">
        <div class="flex flex-col sm:flex-row sm:items-center justify-between gap-3 mb-4">
          <div>
            <h3 class="font-semibold text-slate-900 dark:text-white">全平台热门商品趋势</h3>
            <p class="text-slate-400 mt-0.5">按关键词搜索闲鱼站内全平台在售商品, 聚合想要人数/同款卖家数/价格带做热门榜 (搜索为全平台口径, 与账号无关)</p>
          </div>
          <div class="flex items-center gap-2">
            <!-- 商品类型筛选: 默认虚拟商品, 与卖虚拟服务的运营口径一致 -->
            <div class="flex rounded-lg border border-slate-200 dark:border-slate-700 overflow-hidden bg-white dark:bg-slate-800" role="group" aria-label="商品类型筛选">
              <button
                v-for="t in HOT_TYPE_OPTIONS"
                :key="t.value || 'all'"
                type="button"
                class="px-2.5 py-1.5 transition-colors"
                :class="hotItemType === t.value ? 'bg-brand-500 text-white' : 'text-slate-500 dark:text-slate-400 hover:bg-slate-50 dark:hover:bg-slate-700'"
                :aria-pressed="hotItemType === t.value"
                @click="hotItemType = t.value; loadHotTrends()"
              >{{ t.label }}</button>
            </div>
            <input
              v-model="hotKeyword"
              class="input !py-1.5 w-44"
              placeholder="搜索关键词, 如: TG API"
              aria-label="热门商品搜索关键词"
              @keyup.enter="runHotSync"
            />
            <button class="btn-primary !py-1.5 !px-3 whitespace-nowrap" :disabled="hotSyncing || !hotKeyword.trim()" @click="runHotSync">
              <Icon name="refresh" :class="hotSyncing ? 'animate-spin' : ''" /> {{ hotSyncing ? '搜索中...' : '搜索全平台' }}
            </button>
          </div>
        </div>
        <!-- 聚合统计 chips -->
        <div class="flex flex-wrap items-center gap-2 mb-3">
          <span class="badge bg-slate-100 text-slate-600 dark:bg-slate-700/40 dark:text-slate-300">在售商品 {{ hotStats.total }}</span>
          <span class="badge bg-slate-100 text-slate-600 dark:bg-slate-700/40 dark:text-slate-300">不同卖家 {{ hotStats.sellers }}</span>
          <span v-if="hotStats.min_price != null" class="badge bg-emerald-50 text-emerald-600 dark:bg-emerald-900/20 dark:text-emerald-400">价格带 ¥{{ hotStats.min_price }} ~ ¥{{ hotStats.max_price }}</span>
          <button
            v-for="k in hotKeywords.slice(0, 5)"
            :key="k.keyword"
            class="badge bg-brand-50 text-brand-600 hover:bg-brand-100 dark:bg-brand-900/20 dark:text-brand-400 cursor-pointer"
            @click="hotKeyword = k.keyword; loadHotTrends()"
          >{{ k.keyword || '(未记词)' }} · {{ k.c }}</button>
        </div>
        <div v-if="hotLoading" class="p-8 flex items-center justify-center text-slate-400">
          <Icon name="refresh" class="animate-spin mr-2" /> 加载热门榜...
        </div>
        <template v-else>
          <div v-if="hotItems.length" class="max-h-96 overflow-y-auto table-wrap" style="scrollbar-width: thin">
            <table class="table">
              <thead class="sticky top-0 bg-white dark:bg-slate-800 z-10">
                <tr>
                  <th>#</th>
                  <th>商品标题</th>
                  <th>价格</th>
                  <th>想要人数</th>
                  <th class="hidden md:table-cell">卖家</th>
                  <th class="hidden lg:table-cell">地区</th>
                  <th class="hidden md:table-cell">命中次数</th>
                  <th>最近发现</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="(h, i) in hotItems" :key="h.item_id">
                  <td class="text-slate-400 tabular-nums">{{ i + 1 }}</td>
                  <td class="max-w-[280px]">
                    <p class="truncate text-slate-800 dark:text-slate-100" :title="h.title">{{ h.title || '—' }}</p>
                    <p class="text-slate-400 truncate">ID {{ h.item_id }}</p>
                  </td>
                  <td><span class="font-medium text-slate-700 dark:text-slate-200 tabular-nums">{{ h.price ? `¥${h.price}` : '—' }}</span></td>
                  <td class="tabular-nums">{{ h.want_count || '—' }}</td>
                  <td class="hidden md:table-cell max-w-[120px]"><p class="truncate">{{ h.seller_nick || h.seller_id || '—' }}</p></td>
                  <td class="hidden lg:table-cell text-slate-500 dark:text-slate-400">{{ h.area || '—' }}</td>
                  <td class="hidden md:table-cell tabular-nums text-slate-500">{{ h.seen_count }}</td>
                  <td class="text-slate-500 dark:text-slate-400">{{ formatTime(h.last_seen_at) }}</td>
                </tr>
              </tbody>
            </table>
          </div>
          <EmptyState v-else message="暂无热门商品数据 — 输入关键词点击「搜索全平台」抓取闲鱼站在售商品" icon="activity" />
        </template>
      </div>

      <!-- 7天全账号订单趋势 (chart.js 柱线混合图, 点击查看核心指标) -->
      <div class="card p-5">
        <div class="flex items-center justify-between mb-4">
          <div>
            <h3 class="font-semibold text-slate-900 dark:text-white">闲鱼趋势 · 近 7 天全部账号订单</h3>
            <p class="text-slate-400 mt-0.5">含已添加与非已添加账号的全部订单 (真实交易时间口径) · 点击图表查看核心指标</p>
          </div>
          <div class="flex items-center gap-4 text-right">
            <div>
              <p class="text-slate-400">7天订单</p>
              <p class="text-lg font-semibold text-slate-900 dark:text-white tabular-nums">{{ trendWeek.all }}</p>
            </div>
            <div>
              <p class="text-slate-400">7天收入</p>
              <p class="text-lg font-semibold text-emerald-600 tabular-nums">¥{{ trendWeek.revenue.toFixed(2) }}</p>
            </div>
            <button class="btn-primary !py-1.5 !px-3" @click="metricsOpen = true">
              <Icon name="activity" /> 核心指标
            </button>
          </div>
        </div>
        <div v-if="trendLoading" class="p-10 flex items-center justify-center text-slate-400">
          <Icon name="refresh" class="animate-spin mr-2" /> 加载趋势数据...
        </div>
        <template v-else>
          <BarLineChart
            v-if="trends.days.length"
            :labels="trends.days.map(d => d.label)"
            :bar-data="trends.days.map(d => d.count)"
            :line-data="trends.days.map(d => d.revenue)"
            bar-label="订单量(单)"
            line-label="收入(¥)"
            :height="240"
            click-hint="点击查看已付款/已收货/已退款核心指标"
            @activate="metricsOpen = true"
          />
          <EmptyState v-else message="暂无订单趋势数据" icon="activity" />
        </template>
      </div>

      <!-- 全量订单分页列表: 全量同步拉取的所有状态订单 + 非已添加账号历史订单 -->
      <div class="card overflow-hidden">
        <div class="px-5 py-4 border-b border-slate-100 dark:border-slate-700 flex items-center justify-between flex-wrap gap-2">
          <div>
            <h3 class="font-semibold text-slate-900 dark:text-white">全量订单</h3>
            <p class="text-slate-400 mt-0.5">同步拉取的所有状态订单 (待付款/待发货/已发货/已完成/已取消/退款) 及非已添加账号的历史订单, 共 {{ trendOtherTotal }} 条</p>
          </div>
          <div class="flex items-center gap-2">
            <button class="btn-ghost !py-1.5 !px-3" :disabled="repairing" title="逐单调闲鱼订单详情对账: 回填真实下单时间/卖家身份, 清理订单号精度丢失的截断脏单" @click="runRepair">
              <Icon name="refresh" :class="repairing ? 'animate-spin' : ''" /> {{ repairing ? '核验中...' : '订单核验修复' }}
            </button>
            <button class="btn-secondary !py-1.5 !px-3" :disabled="otherSyncing" @click="syncTrendOrders">
              <Icon name="refresh" :class="otherSyncing ? 'animate-spin' : ''" /> 同步订单
            </button>
          </div>
        </div>
        <div v-if="otherLoading" class="p-10 flex items-center justify-center text-slate-400">
          <Icon name="refresh" class="animate-spin mr-2" /> 加载中...
        </div>
        <template v-else>
          <div class="table-wrap">
            <table class="table">
              <thead>
                <tr>
                  <th>订单号</th>
                  <th>商品</th>
                  <th>买家</th>
                  <th>卖家账号</th>
                  <th>金额</th>
                  <th>状态</th>
                  <th>交易时间</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="o in otherOrders" :key="o.order_id" class="cursor-pointer" @click="openTrendOrder(o)">
                  <td class="font-mono">{{ o.order_id }}</td>
                  <td class="max-w-[200px]">
                    <p class="truncate text-slate-800 dark:text-slate-100">{{ o.item_title || o.item_id || '—' }}</p>
                    <p v-if="o.spec_value" class="text-slate-400">{{ o.spec_name }}: {{ o.spec_value }}</p>
                  </td>
                  <td class="max-w-[140px]">
                    <p class="truncate">{{ o.buyer_nick || o.buyer_id || '—' }}</p>
                    <p v-if="o.buyer_nick && o.buyer_id" class="text-slate-400 font-mono truncate">{{ o.buyer_id }}</p>
                  </td>
                  <td class="text-slate-500 dark:text-slate-400 max-w-[140px]"><p class="truncate font-mono">{{ o.cookie_id || '—' }}</p></td>
                  <td>
                    <span class="font-medium text-slate-700 dark:text-slate-200">¥{{ o.amount || '0' }}</span>
                    <p v-if="o.item_price && o.item_price !== o.amount" class="text-slate-400">单价 ¥{{ o.item_price }}</p>
                  </td>
                  <td><OrderStatusBadge :status="o.order_status" /></td>
                  <td class="text-slate-500 dark:text-slate-400">
                    <p>{{ formatTime(o.created_at) }}</p>
                    <!-- 状态时间: 付款/发货/收货/取消 (接口真实携带才展示, 绝不伪造) -->
                    <p v-if="o.paid_at" class="text-slate-400">付款 {{ formatTime(o.paid_at) }}</p>
                    <p v-if="o.shipped_at" class="text-slate-400">发货 {{ formatTime(o.shipped_at) }}</p>
                    <p v-if="o.finished_at" class="text-slate-400">收货 {{ formatTime(o.finished_at) }}</p>
                    <p v-if="o.cancelled_at" class="text-slate-400">取消 {{ formatTime(o.cancelled_at) }}</p>
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
          <EmptyState v-if="!otherOrders.length" message="暂无全量订单 — 点击右上角「同步订单」拉取闲鱼真实订单列表 (所有状态)" icon="orders" />
        </template>
        <div v-if="trendOtherTotal > otherPageSize" class="flex items-center justify-between px-4 py-3 border-t border-slate-100 dark:border-slate-700">
          <p class="text-slate-500">共 {{ trendOtherTotal }} 条，第 {{ otherPage }} / {{ otherTotalPages }} 页</p>
          <div class="flex items-center gap-1 flex-wrap">
            <button class="btn-secondary !px-2.5 !py-1.5" :disabled="otherPage <= 1" @click="goOtherPage(otherPage - 1)">
              <Icon name="chevronRight" class="rotate-180" />
            </button>
            <template v-for="(p, i) in otherPageItems" :key="`${p}-${i}`">
              <span v-if="typeof p === 'string'" class="px-1.5 text-slate-400 select-none">{{ p }}</span>
              <button
                v-else
                class="btn-secondary !px-2.5 !py-1.5 min-w-8"
                :class="p === otherPage ? '!bg-brand-600 !text-white !border-brand-600 hover:!bg-brand-700' : ''"
                :disabled="p === otherPage"
                @click="goOtherPage(p)"
              >
                {{ p }}
              </button>
            </template>
            <button class="btn-secondary !px-2.5 !py-1.5" :disabled="otherPage >= otherTotalPages" @click="goOtherPage(otherPage + 1)">
              <Icon name="chevronRight" />
            </button>
          </div>
        </div>
      </div>
    </template>

    <!-- ==================== 核心指标弹窗 (chart.js, 闲鱼趋势) ==================== -->
    <ModalBase v-model="metricsOpen" title="闲鱼趋势 · 核心订单指标" size="lg">
      <div class="space-y-6">
        <!-- 指标数据面板 (全库累计 + 近7天) -->
        <div class="grid grid-cols-2 md:grid-cols-4 gap-4">
          <StatCard label="订单总数" :value="metricsTotals.all" icon="orders" color="slate" :hint="`近7天 ${trendWeek.all} 单`" />
          <StatCard label="已付款" :value="metricsTotals.paid" icon="cards" color="amber" :hint="`近7天 ${trendWeek.paid} 单`" />
          <StatCard label="已收货" :value="metricsTotals.received" icon="delivery" color="emerald" :hint="`近7天 ${trendWeek.received} 单`" />
          <StatCard label="已退款" :value="metricsTotals.refunded" icon="alert" color="rose" :hint="`近7天 ${trendWeek.refunded} 单`" />
        </div>

        <!-- 7天各指标趋势图表 (chart.js) -->
        <div v-if="metricsTrendLoading" class="p-10 flex items-center justify-center text-slate-400">
          <Icon name="refresh" class="animate-spin mr-2" /> 加载指标趋势...
        </div>
        <div v-else-if="trends.days.length" class="grid grid-cols-1 md:grid-cols-3 gap-6">
          <div>
            <p class="text-slate-400 mb-1 flex items-center gap-1"><span class="w-2 h-2 rounded-full bg-amber-500" /> 已付款 (单/天)</p>
            <LineChart :data="trends.days.map(d => d.paid)" :labels="trends.days.map(d => d.label)" color="#f59e0b" unit="单" :height="160" />
          </div>
          <div>
            <p class="text-slate-400 mb-1 flex items-center gap-1"><span class="w-2 h-2 rounded-full bg-emerald-500" /> 已收货 (单/天)</p>
            <LineChart :data="trends.days.map(d => d.received)" :labels="trends.days.map(d => d.label)" color="#10b981" unit="单" :height="160" />
          </div>
          <div>
            <p class="text-slate-400 mb-1 flex items-center gap-1"><span class="w-2 h-2 rounded-full bg-rose-500" /> 已退款 (单/天)</p>
            <LineChart :data="trends.days.map(d => d.refunded)" :labels="trends.days.map(d => d.label)" color="#f43f5e" unit="单" :height="160" />
          </div>
        </div>
        <EmptyState v-else message="暂无趋势数据" icon="activity" />
        <p class="text-slate-400">口径: 已付款 = 待发货/已发货/已完成/退款中/已退款/处理中 (均已完成付款); 已收货 = 交易成功; 已退款 = 退款中/已退款。统计基于库内真实订单状态与交易时间。</p>
      </div>
      <template #footer>
        <button class="btn-secondary" @click="metricsOpen = false">关闭</button>
      </template>
    </ModalBase>

    <!-- 全量订单详情抽屉 (与订单管理共用同一实现) -->
    <OrderDetailDrawer v-model="trendDetailOpen" :order="trendDetail" @saved="loadOtherOrders" />

    <!-- 新建/编辑弹窗 -->
    <ModalBase v-model="modalOpen" :title="editing ? '编辑监控任务' : '新建监控任务'" size="xl">
      <div class="space-y-5">
        <div class="grid grid-cols-1 md:grid-cols-2 gap-4">
          <div>
            <label class="block font-medium text-slate-700 dark:text-slate-300 mb-1.5">任务名称</label>
            <input v-model="form.name" class="input w-full" placeholder="如：MacBook Air M1 监控" maxlength="128" />
          </div>
          <div>
            <label class="block font-medium text-slate-700 dark:text-slate-300 mb-1.5">搜索关键词</label>
            <input v-model="form.keyword" class="input w-full" placeholder="如：macbook air m1" />
          </div>
        </div>

        <div>
          <label class="block font-medium text-slate-700 dark:text-slate-300 mb-1.5">判定方式</label>
          <div class="grid grid-cols-2 gap-2">
            <button class="p-3 rounded-lg border text-left transition-colors" :class="form.decision_mode === 'ai' ? 'border-brand-500 bg-brand-50 dark:bg-brand-900/20' : 'border-slate-200 dark:border-slate-700 hover:border-slate-300'" @click="form.decision_mode = 'ai'">
              <p class="font-medium text-slate-900 dark:text-white">AI 判定</p>
              <p class="text-slate-400 mt-0.5">多模态模型按「分析标准」深度分析商品与卖家</p>
            </button>
            <button class="p-3 rounded-lg border text-left transition-colors" :class="form.decision_mode === 'keyword' ? 'border-brand-500 bg-brand-50 dark:bg-brand-900/20' : 'border-slate-200 dark:border-slate-700 hover:border-slate-300'" @click="form.decision_mode = 'keyword'">
              <p class="font-medium text-slate-900 dark:text-white">关键词判定</p>
              <p class="text-slate-400 mt-0.5">标题/商品/卖家文本命中任一关键词即推荐</p>
            </button>
          </div>
        </div>

        <template v-if="form.decision_mode === 'ai'">
          <div>
            <label class="block font-medium text-slate-700 dark:text-slate-300 mb-1.5">购买需求描述</label>
            <textarea v-model="form.description" rows="2" class="input w-full" placeholder="描述你想买的商品、预算、成色要求与硬性条件，用于让 AI 生成分析标准" />
            <button class="btn-secondary mt-2 !py-1.5" :disabled="generating || !form.description.trim()" @click="generateCriteria">
              <Icon name="sparkles" :class="generating ? 'animate-spin' : ''" /> {{ generating ? 'AI 正在生成分析标准...' : 'AI 生成分析标准' }}
            </button>
          </div>
          <div>
            <label class="block font-medium text-slate-700 dark:text-slate-300 mb-1.5">分析标准 <span class="text-rose-500">*</span></label>
            <textarea v-model="form.criteria" rows="8" class="input w-full font-mono" placeholder="一票否决硬性原则、评估项与危险信号清单；可由上方按钮按购买需求自动生成，也可手工编写" />
            <p class="text-slate-400 mt-1">会插入基础提示词的 {{ CRITERIA_TOKEN }} 位置，作为 AI 的评估准则。</p>
          </div>
        </template>
        <div v-else>
          <label class="block font-medium text-slate-700 dark:text-slate-300 mb-1.5">关键词规则 <span class="text-rose-500">*</span></label>
          <textarea v-model="keywordRulesText" rows="4" class="input w-full" placeholder="每行一个或用逗号分隔，命中任意一个即推荐，例如：&#10;99新&#10;国行&#10;发票" />
        </div>

        <div class="border-t border-slate-100 dark:border-slate-700 pt-4">
          <p class="font-medium text-slate-700 dark:text-slate-300 mb-3">搜索筛选</p>
          <div class="grid grid-cols-2 md:grid-cols-4 gap-3">
            <div>
              <label class="block text-slate-500 dark:text-slate-400 mb-1">抓取页数 (每页 30 件)</label>
              <input v-model.number="form.max_pages" type="number" min="1" max="10" class="input w-full" />
            </div>
            <div>
              <label class="block text-slate-500 dark:text-slate-400 mb-1">新发布范围</label>
              <select v-model="form.publish_days" class="input w-full">
                <option value="">不限</option>
                <option value="3">3 天内</option>
                <option value="7">7 天内</option>
                <option value="14">14 天内</option>
              </select>
            </div>
            <div>
              <label class="block text-slate-500 dark:text-slate-400 mb-1">最低价 (元)</label>
              <input v-model="form.min_price" class="input w-full" placeholder="不限" />
            </div>
            <div>
              <label class="block text-slate-500 dark:text-slate-400 mb-1">最高价 (元)</label>
              <input v-model="form.max_price" class="input w-full" placeholder="不限" />
            </div>
            <div>
              <label class="block text-slate-500 dark:text-slate-400 mb-1">省份</label>
              <select class="input w-full" :value="regionParts[0] || ''" @change="onProvinceChange(($event.target as HTMLSelectElement).value)">
                <option value="">不限</option>
                <option v-for="p in provinceOptions" :key="p" :value="p">{{ p }}</option>
              </select>
            </div>
            <div>
              <label class="block text-slate-500 dark:text-slate-400 mb-1">城市</label>
              <select class="input w-full" :value="regionParts[1] || ''" :disabled="!regionParts[0]" @change="onCityChange(($event.target as HTMLSelectElement).value)">
                <option v-for="c in cityOptions" :key="c" :value="c">{{ c }}</option>
              </select>
            </div>
            <div>
              <label class="block text-slate-500 dark:text-slate-400 mb-1">区县</label>
              <select class="input w-full" :value="regionParts[2] || ''" :disabled="!districtOptions.length" @change="onDistrictChange(($event.target as HTMLSelectElement).value)">
                <option v-for="d in districtOptions" :key="d" :value="d">{{ d }}</option>
              </select>
            </div>
            <div class="flex items-end gap-4 pb-2">
              <label class="flex items-center gap-2 text-slate-700 dark:text-slate-300 cursor-pointer">
                <input v-model="form.personal_only" type="checkbox" class="w-4 h-4 rounded text-brand-600 focus:ring-brand-500" /> 个人闲置
              </label>
              <label class="flex items-center gap-2 text-slate-700 dark:text-slate-300 cursor-pointer">
                <input v-model="form.free_shipping" type="checkbox" class="w-4 h-4 rounded text-brand-600 focus:ring-brand-500" /> 包邮
              </label>
            </div>
          </div>
          <p class="text-slate-400 mt-2">区域筛选会显著缩小结果集，建议仅在只看某个地区时填写。</p>
        </div>

        <div class="border-t border-slate-100 dark:border-slate-700 pt-4 grid grid-cols-1 md:grid-cols-2 gap-4">
          <div>
            <label class="block font-medium text-slate-700 dark:text-slate-300 mb-1.5">抓取账号</label>
            <select v-model="form.cookie_id" class="input w-full">
              <option value="">自动轮转</option>
              <option v-for="a in options.accounts" :key="a.id" :value="a.id">{{ a.label }}</option>
            </select>
            <p class="text-slate-400 mt-1">搜索全平台商品需要登录态，自动轮转时在启用账号池中按请求切换 Cookie；也可指定单个启用账号。</p>
          </div>
          <div>
            <label class="block font-medium text-slate-700 dark:text-slate-300 mb-1.5">定时运行 (Cron, 留空仅手动)</label>
            <input v-model="form.cron" class="input w-full font-mono" placeholder="*/30 * * * *" />
            <div class="flex flex-wrap gap-1.5 mt-2">
              <button v-for="p in CRON_PRESETS" :key="p.value" class="badge cursor-pointer bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-300" @click="form.cron = p.value">{{ p.label }}</button>
            </div>
          </div>
          <div v-if="form.decision_mode === 'ai'">
            <label class="block font-medium text-slate-700 dark:text-slate-300 mb-1.5">AI 配置</label>
            <select v-model.number="form.ai_config_id" class="input w-full">
              <option :value="0">默认 (第一个启用的配置)</option>
              <option v-for="c in options.ai_configs" :key="c.id" :value="c.id">{{ c.name }} · {{ c.model_name }}{{ c.enabled ? '' : ' (已停用)' }}</option>
            </select>
            <label class="flex items-center gap-2 text-slate-700 dark:text-slate-300 mt-2 cursor-pointer">
              <input v-model="form.analyze_images" type="checkbox" class="w-4 h-4 rounded text-brand-600 focus:ring-brand-500" /> 分析商品图片 (需多模态模型)
            </label>
          </div>
          <div>
            <label class="block font-medium text-slate-700 dark:text-slate-300 mb-1.5">推荐商品通知渠道</label>
            <p v-if="!options.channels.length" class="text-slate-400">尚未配置通知渠道 — 请先在「通知渠道」页添加；推荐商品仍会写入站内通知中心。</p>
            <div v-else class="flex flex-wrap gap-3">
              <label v-for="c in options.channels" :key="c.id" class="flex items-center gap-2 text-slate-700 dark:text-slate-300 cursor-pointer">
                <input :checked="form.notify_channel_ids.includes(c.id)" type="checkbox" class="w-4 h-4 rounded text-brand-600 focus:ring-brand-500" @change="toggleChannel(c.id)" />
                {{ c.name }} <span class="text-slate-400">({{ c.type }})</span>
              </label>
            </div>
          </div>
        </div>
      </div>
      <template #footer>
        <button class="btn-secondary" @click="modalOpen = false">取消</button>
        <button class="btn-primary" :disabled="saving" @click="save">{{ saving ? '保存中...' : '保存' }}</button>
      </template>
    </ModalBase>

    <!-- 运行记录弹窗 -->
    <ModalBase v-model="runsOpen" :title="`运行记录 · ${runsTask?.name || ''}`" size="lg">
      <div v-if="runsLoading" class="p-6 text-center text-slate-400">加载中...</div>
      <div v-else-if="!runs.length" class="p-6 text-center text-slate-400">还没有运行记录</div>
      <div v-else class="space-y-2">
        <div v-for="r in runs" :key="r.id" class="rounded-lg border border-slate-200 dark:border-slate-700 p-3">
          <div class="flex items-center justify-between gap-2 flex-wrap">
            <div class="flex items-center gap-2">
              <span class="badge" :class="runStatusClass(r.status)">{{ runStatusLabel(r.status) }}</span>
              <span class="text-slate-500">{{ r.trigger_type === 'schedule' ? '定时触发' : '手动运行' }} · {{ formatTime(r.started_at) }}</span>
            </div>
            <span class="text-slate-500">搜索 {{ r.stats.found ?? 0 }} 件 · 入库 {{ r.stats.new_items ?? 0 }} · 在库 {{ r.stats.total_results ?? 0 }} 条 · 分析 {{ r.stats.analyzed ?? 0 }} · 推荐 <span class="text-emerald-600">{{ r.stats.recommended ?? 0 }}</span> · 失败 {{ r.stats.failed ?? 0 }}</span>
          </div>
          <p v-if="r.error" class="text-rose-500 mt-2 whitespace-pre-wrap break-all">{{ r.error }}</p>
          <ul v-if="extraRunErrors(r).length" class="text-slate-500 mt-2 space-y-0.5">
            <li v-for="(e, i) in extraRunErrors(r)" :key="i" class="break-all">· {{ e }}</li>
          </ul>
        </div>
      </div>
    </ModalBase>

    <!-- 设置弹窗 (管理员) -->
    <ModalBase v-model="settingsOpen" title="市场监控 · 分析提示词与设置" size="xl">
      <div class="space-y-4">
        <div>
          <label class="block font-medium text-slate-700 dark:text-slate-300 mb-1.5">AI 分析基础提示词</label>
          <textarea v-model="settings.monitor_base_prompt" rows="14" class="input w-full font-mono" />
          <p class="text-slate-400 mt-1">必须保留 {{ CRITERIA_TOKEN }} 占位符；任务级的「分析标准」会填充到该位置。</p>
        </div>
        <div class="grid grid-cols-3 gap-3">
          <div>
            <label class="block text-slate-500 dark:text-slate-400 mb-1">连续失败暂停阈值 (次)</label>
            <input v-model.number="settings.monitor_failure_threshold" type="number" min="1" class="input w-full" />
          </div>
          <div>
            <label class="block text-slate-500 dark:text-slate-400 mb-1">失败暂停时长 (秒)</label>
            <input v-model.number="settings.monitor_failure_pause_seconds" type="number" min="60" class="input w-full" />
          </div>
          <div>
            <label class="block text-slate-500 dark:text-slate-400 mb-1">单商品最多分析图片数</label>
            <input v-model.number="settings.monitor_max_images" type="number" min="0" max="20" class="input w-full" />
          </div>
        </div>
        <p class="text-slate-400">定时推进：内置监听引擎由后台进程每 30 秒推进；独立代理模式下由代理轮询后台推进（抓取请求经代理透传）。</p>
      </div>
      <template #footer>
        <button class="btn-secondary" @click="settingsOpen = false">取消</button>
        <button class="btn-primary" :disabled="savingSettings" @click="saveSettings">{{ savingSettings ? '保存中...' : '保存设置' }}</button>
      </template>
    </ModalBase>
  </div>
</template>

<script setup lang="ts">
import {
  createMonitorTask, deleteMonitorTask, generateMonitorCriteria, getMonitorOptions, getMonitorOverview,
  getMonitorRuns, getMonitorSettings, getMonitorTasks, runMonitorTask, saveMonitorSettings, stopMonitorTask, updateMonitorTask,
  type MonitorOptions, type MonitorOverview, type MonitorRun, type MonitorSettings, type MonitorTask,
} from '~/api/monitor'
import { getOrder, getOrderTrends, getHotTrends, syncHotTrends, getOrders, syncAllOrders, repairOrders } from '~/api/orders'
import type { Order, OrderTrends, HotTrendItem } from '~/api/orders'
import { useToast } from '~/composables/useToast'
import regionTree from '../../../shared/goofish-regions.json'

type RegionTree = Record<string, Record<string, string[]>>
const tree = regionTree as RegionTree

/** 基础提示词占位符 (模板里不能直接写 {{ }} 字面量, 经常量输出) */
const CRITERIA_TOKEN = '{{CRITERIA_SECTION}}'

type MonitorTab = 'overview' | 'tasks' | 'trend'
const TABS: { value: MonitorTab; label: string; icon: string }[] = [
  { value: 'overview', label: '概览', icon: 'dashboard' },
  { value: 'tasks', label: '监控任务', icon: 'search' },
  { value: 'trend', label: '闲鱼趋势', icon: 'activity' },
]

const toast = useToast()
const route = useRoute()
const { isAdmin } = useAuth()
const activeTab = ref<MonitorTab>('overview')
const tasks = ref<MonitorTask[]>([])
const options = ref<MonitorOptions>({ accounts: [], ai_configs: [], channels: [] })
const loading = ref(false)
const overviewLoading = ref(false)
const overview = ref<MonitorOverview | null>(null)
const saving = ref(false)
const generating = ref(false)
const modalOpen = ref(false)
const editing = ref<MonitorTask | null>(null)
const keywordRulesText = ref('')
const form = reactive({
  name: '',
  keyword: '',
  description: '',
  decision_mode: 'ai' as 'ai' | 'keyword',
  criteria: '',
  analyze_images: true,
  max_pages: 3,
  personal_only: true,
  free_shipping: true,
  publish_days: '',
  min_price: '',
  max_price: '',
  region: '',
  cookie_id: '',
  ai_config_id: 0,
  notify_channel_ids: [] as number[],
  cron: '',
})

function switchTab(tab: MonitorTab) {
  if (activeTab.value === tab) return
  activeTab.value = tab
  loadActive(false)
}

/** 加载当前 tab 数据; force=true 为手动刷新 (每次都重新拉取) */
function loadActive(force: boolean) {
  if (activeTab.value === 'overview') loadOverview()
  else if (activeTab.value === 'tasks') {
    if (force || !tasks.value.length) {
      load()
      if (!options.value.accounts.length) loadOptions()
    }
  } else {
    // 切入趋势 tab 时拉取趋势数据 + 全量订单分页列表 (每次切入都刷新, 保证徽标/列表/图表是最新的)
    trendsLoaded = true
    loadTrends()
    loadOtherOrders()
    loadHotTrends()
  }
}

function reloadActive() {
  loadActive(true)
}

/* ==================== 概览 (参考 ai-goofish-monitor 监控概览) ==================== */

async function loadOverview() {
  overviewLoading.value = true
  try {
    overview.value = await getMonitorOverview()
  } catch (e: any) {
    toast.error(e?.message || '获取监控概览失败')
  } finally {
    overviewLoading.value = false
  }
}

function runStatusLabel(s: string) {
  return s === 'done' ? '完成' : s === 'failed' ? '失败' : s === 'running' ? '运行中' : s === 'queued' ? '排队中' : s === 'ai' || s === 'keyword' ? '推荐' : s
}

/* ==================== 监控任务 ==================== */

const CRON_PRESETS = [
  { label: '每 15 分钟', value: '*/15 * * * *' },
  { label: '每 30 分钟', value: '*/30 * * * *' },
  { label: '每小时', value: '0 * * * *' },
  { label: '每天 8 点', value: '0 8 * * *' },
]

const provinceOptions = computed(() => Object.keys(tree).filter((p) => p !== '全国'))
const regionParts = computed(() => String(form.region || '').split('/').filter(Boolean))
const cityOptions = computed(() => (regionParts.value[0] ? Object.keys(tree[regionParts.value[0]] || {}) : []))
const districtOptions = computed(() => {
  const [p, c] = regionParts.value
  return p && c && !c.startsWith('全') ? tree[p]?.[c] || [] : []
})
function onProvinceChange(value: string) {
  const firstCity = value ? Object.keys(tree[value] || {})[0] || '' : ''
  form.region = value ? [value, firstCity].filter(Boolean).join('/') : ''
}
function onCityChange(value: string) {
  const p = regionParts.value[0]
  const firstDistrict = value && !value.startsWith('全') ? tree[p]?.[value]?.[0] || '' : ''
  form.region = [p, value, firstDistrict].filter(Boolean).join('/')
}
function onDistrictChange(value: string) {
  const [p, c] = regionParts.value
  form.region = [p, c, value].filter(Boolean).join('/')
}

async function load() {
  loading.value = true
  try {
    tasks.value = await getMonitorTasks()
  } catch (e: any) {
    toast.error(e?.message || '获取监控任务失败')
  } finally {
    loading.value = false
  }
}

async function loadOptions() {
  try {
    options.value = await getMonitorOptions()
  } catch (e: any) {
    toast.error(e?.message || '获取表单选项失败')
  }
}

function searchSummary(t: MonitorTask) {
  const parts = [`前 ${t.max_pages} 页`]
  if (t.personal_only) parts.push('个人闲置')
  if (t.free_shipping) parts.push('包邮')
  if (t.publish_days) parts.push(`${t.publish_days} 天内发布`)
  if (t.min_price || t.max_price) parts.push(`价格 ${t.min_price || '不限'}-${t.max_price || '不限'}`)
  if (t.region) parts.push(t.region)
  return parts.join(' · ')
}

function isPaused(t: MonitorTask) {
  return !!t.paused_until && Date.parse(String(t.paused_until)) > Date.now()
}

function extraRunErrors(r: MonitorRun): string[] {
  return (r.stats?.errors || []).filter((e) => e !== r.error).slice(0, 5)
}

function runStatusClass(s: string) {
  return s === 'done'
    ? 'bg-emerald-50 text-emerald-600 dark:bg-emerald-900/30 dark:text-emerald-400'
    : s === 'failed'
      ? 'bg-rose-50 text-rose-600 dark:bg-rose-900/30 dark:text-rose-400'
      : 'bg-sky-50 text-sky-600 dark:bg-sky-900/30 dark:text-sky-400'
}

function resetForm() {
  Object.assign(form, { name: '', keyword: '', description: '', decision_mode: 'ai', criteria: '', analyze_images: true, max_pages: 3, personal_only: true, free_shipping: true, publish_days: '', min_price: '', max_price: '', region: '', cookie_id: '', ai_config_id: 0, notify_channel_ids: [], cron: '' })
  keywordRulesText.value = ''
}

function openCreate() {
  editing.value = null
  resetForm()
  modalOpen.value = true
}

function openEdit(t: MonitorTask) {
  editing.value = t
  Object.assign(form, {
    name: t.name,
    keyword: t.keyword,
    description: t.description || '',
    decision_mode: t.decision_mode,
    criteria: t.criteria || '',
    analyze_images: !!t.analyze_images,
    max_pages: Number(t.max_pages) || 3,
    personal_only: !!t.personal_only,
    free_shipping: !!t.free_shipping,
    publish_days: t.publish_days || '',
    min_price: t.min_price || '',
    max_price: t.max_price || '',
    region: t.region || '',
    cookie_id: options.value.accounts.length && t.cookie_id && !options.value.accounts.some((a) => a.id === t.cookie_id) ? '' : (t.cookie_id || ''),
    ai_config_id: Number(t.ai_config_id) || 0,
    notify_channel_ids: [...(t.notify_channel_ids || [])],
    cron: t.cron || '',
  })
  keywordRulesText.value = (t.keyword_rules || []).join('\n')
  modalOpen.value = true
}

function toggleChannel(id: number) {
  const list = form.notify_channel_ids
  form.notify_channel_ids = list.includes(id) ? list.filter((x) => x !== id) : [...list, id]
}

async function generateCriteria() {
  generating.value = true
  try {
    const r = await generateMonitorCriteria({ description: form.description.trim(), ai_config_id: form.ai_config_id || undefined })
    form.criteria = r.criteria
    if (r.ai_config_id && !form.ai_config_id) form.ai_config_id = r.ai_config_id
    toast.success('分析标准已生成，请检查后保存')
  } catch (e: any) {
    toast.error(e?.message || '生成分析标准失败')
  } finally {
    generating.value = false
  }
}

async function save() {
  saving.value = true
  try {
    const body: Partial<MonitorTask> = {
      ...form,
      keyword_rules: form.decision_mode === 'keyword' ? keywordRulesText.value.split(/[\n,]+/).map((s) => s.trim()).filter(Boolean) : [],
    }
    if (editing.value) {
      await updateMonitorTask(editing.value.id, body)
      toast.success('监控任务已更新')
    } else {
      await createMonitorTask(body)
      toast.success('监控任务已创建')
    }
    modalOpen.value = false
    await load()
  } catch (e: any) {
    toast.error(e?.message || '保存失败')
  } finally {
    saving.value = false
  }
}

async function toggleEnabled(t: MonitorTask) {
  try {
    await updateMonitorTask(t.id, { enabled: !t.enabled })
    await load()
    toast.success(t.enabled ? '已停用' : '已启用')
  } catch (e: any) {
    toast.error(e?.message || '操作失败')
  }
}

async function runNow(t: MonitorTask) {
  try {
    const r = await runMonitorTask(t.id)
    if (r.queued) toast.success('已加入执行队列，稍后刷新查看结果')
    else toast.warning('任务正在运行中')
    await load()
  } catch (e: any) {
    toast.error(e?.message || '启动运行失败')
  }
}

async function stopRun(t: MonitorTask) {
  try {
    const r = await stopMonitorTask(t.id)
    if (r.stopped) toast.success('已停止当前运行')
    else toast.warning('任务当前未在运行')
    await load()
  } catch (e: any) {
    toast.error(e?.message || '停止运行失败')
  }
}

async function remove(t: MonitorTask) {
  if (!confirm(`确定删除监控任务「${t.name}」？其运行记录、监控结果与价格快照将一并删除。`)) return
  try {
    await deleteMonitorTask(t.id)
    toast.success('监控任务已删除')
    await load()
  } catch (e: any) {
    toast.error(e?.message || '删除失败')
  }
}

const runsOpen = ref(false)
const runsLoading = ref(false)
const runsTask = ref<MonitorTask | null>(null)
const runs = ref<MonitorRun[]>([])
async function openRuns(t: MonitorTask) {
  runsTask.value = t
  runsOpen.value = true
  runsLoading.value = true
  try {
    runs.value = await getMonitorRuns(t.id)
  } catch (e: any) {
    toast.error(e?.message || '获取运行记录失败')
  } finally {
    runsLoading.value = false
  }
}

const settingsOpen = ref(false)
const savingSettings = ref(false)
const settings = reactive<MonitorSettings>({ monitor_base_prompt: '', monitor_failure_threshold: 3, monitor_failure_pause_seconds: 86400, monitor_max_images: 6 })
async function openSettings() {
  try {
    Object.assign(settings, await getMonitorSettings())
    settingsOpen.value = true
  } catch (e: any) {
    toast.error(e?.message || '获取设置失败')
  }
}
async function saveSettings() {
  savingSettings.value = true
  try {
    await saveMonitorSettings({ ...settings })
    toast.success('市场监控设置已保存')
    settingsOpen.value = false
  } catch (e: any) {
    toast.error(e?.message || '保存设置失败')
  } finally {
    savingSettings.value = false
  }
}

/* ==================== 闲鱼趋势 (自订单管理迁入) ==================== */

const trends = ref<OrderTrends>({ days: [], metrics: { totals: { all: 0, paid: 0, received: 0, refunded: 0 }, week: { all: 0, paid: 0, received: 0, refunded: 0, revenue: 0 } }, other_total: 0 })
const trendLoading = ref(false)
const activeLoading = computed(() => (activeTab.value === 'tasks' ? loading.value : activeTab.value === 'overview' ? overviewLoading.value : trendLoading.value))
const trendOtherTotal = ref(0)
let trendsLoaded = false

const metricsOpen = ref(false)
const metricsTrendLoading = ref(false)

const trendWeek = computed(() => trends.value.metrics?.week || { all: 0, paid: 0, received: 0, refunded: 0, revenue: 0 })
const metricsTotals = computed(() => trends.value.metrics?.totals || { all: 0, paid: 0, received: 0, refunded: 0 })

/** 闲鱼趋势: 近7天全账号订单趋势 + 核心指标 (真实库内数据) */
async function loadTrends() {
  trendLoading.value = true
  metricsTrendLoading.value = true
  try {
    const r = await getOrderTrends()
    trends.value = r
    trendOtherTotal.value = Number(r.other_total) || 0
  } catch (e: any) {
    toast.error(e.message || '趋势数据加载失败')
  } finally {
    trendLoading.value = false
    metricsTrendLoading.value = false
  }
}

/* ---- 全量订单分页列表 (scope=full): 全量同步拉取的所有状态订单 ∪ 非已添加账号历史订单 ---- */
const otherOrders = ref<Order[]>([])
const otherLoading = ref(false)
const otherPage = ref(1)
const otherPageSize = ref(20)
const otherTotalPages = computed(() => Math.max(1, Math.ceil(trendOtherTotal.value / otherPageSize.value)))

/** 页码列表 (与我的订单分页同款省略号折叠) */
const otherPageItems = computed<(number | string)[]>(() => {
  const tp = otherTotalPages.value
  const cur = otherPage.value
  if (tp <= 7) return Array.from({ length: tp }, (_, i) => i + 1)
  const picks = new Set<number>([1, tp, cur - 1, cur, cur + 1])
  const arr = [...picks].filter((p) => p >= 1 && p <= tp).sort((a, b) => a - b)
  const out: (number | string)[] = []
  let prev = 0
  for (const p of arr) {
    if (p - prev > 1) out.push('…')
    out.push(p)
    prev = p
  }
  return out
})

async function loadOtherOrders() {
  otherLoading.value = true
  try {
    // scope=full: 全量订单口径 (同步拉取的所有状态订单 + 非已添加账号历史订单)
    const r = await getOrders({ scope: 'full', page: otherPage.value, pageSize: otherPageSize.value })
    otherOrders.value = r.data
    trendOtherTotal.value = r.total
  } catch (e: any) {
    toast.error(e.message || '全量订单加载失败')
  } finally {
    otherLoading.value = false
  }
}

function goOtherPage(p: number) {
  if (p < 1 || p > otherTotalPages.value) return
  otherPage.value = p
  loadOtherOrders()
}

/* ---- 全量订单详情抽屉 (与订单管理共用 OrderDetailDrawer) ---- */
const trendDetailOpen = ref(false)
const trendDetail = ref<Order | null>(null)
async function openTrendOrder(o: Order) {
  trendDetail.value = o
  trendDetailOpen.value = true
  try {
    const full = (await getOrder(o.order_id)) as Order & { receiver_fetch_error?: string }
    Object.assign(o, full)
    trendDetail.value = full
    if (full.receiver_fetch_error) toast.error(`收货信息获取失败: ${full.receiver_fetch_error}`)
  } catch (e: any) {
    console.error(`[orders] 订单 ${o.order_id} 详情加载失败:`, e)
    toast.error(e?.message || '订单详情获取失败')
  }
}

/* ---- 全量订单同步 (闲鱼趋势「同步订单」按钮) ---- */
const otherSyncing = ref(false)

/**
 * 全量订单同步: 调 /api/orders/sync-all —
 * 真实调用闲鱼卖家已售订单列表接口 (mtop.taobao.idle.trade.merchant.sold.get, queryCode=ALL)
 * 拉取所有状态订单列表入库 (纯列表同步, 无逐单详情精修; 详情精修在订单列表上单独请求),
 * 商品名称/买家/卖家/商品单价/下单·付款·发货·收货·取消时间随单真实落库。
 * 计数与错误全部如实上报 (绝不虚报), 完成后刷新全量订单列表与趋势数据。
 */
async function syncTrendOrders() {
  otherSyncing.value = true
  try {
    const r = await syncAllOrders()
    const parts: string[] = []
    if (r.inserted) parts.push(`新拉取 ${r.inserted} 单`)
    if (r.updated) parts.push(`更新 ${r.updated} 单`)
    if (r.skipped_deleted) parts.push(`已删除屏蔽 ${r.skipped_deleted} 单`)
    const hardError = r.errors?.find((e) => !e.startsWith('已删除屏蔽'))
    if (hardError) {
      toast.error(`同步异常: ${hardError}`)
    } else if (!parts.length) {
      toast.info(r.errors?.length ? r.errors[0] : '暂无新订单')
    } else {
      toast.success(parts.join(', '))
    }
  } catch (e: any) {
    toast.error(e.message || '全量订单同步失败')
  } finally {
    otherSyncing.value = false
    loadOtherOrders()
    loadTrends()
  }
}

/* ---- 存量订单核验修复: 时间堆积回填 / 截断脏单清理 / 卖家身份回填 ---- */
const repairing = ref(false)

async function runRepair() {
  repairing.value = true
  try {
    const r = await repairOrders({ limit: 60 })
    const parts: string[] = []
    if (r.checked) parts.push(`核验 ${r.checked} 单`)
    if (r.time_fixed) parts.push(`回填下单时间 ${r.time_fixed}`)
    if (r.seller_fixed) parts.push(`回填卖家 ${r.seller_fixed}`)
    if (r.removed) parts.push(`清理截断脏单 ${r.removed}`)
    if (r.skipped_risk) parts.push(`风控跳过 ${r.skipped_risk}`)
    if (!r.checked) toast.info(r.errors?.[0] || '没有需要修复的存量订单')
    else toast.success(parts.join(', ') || '修复完成')
    if (r.errors?.length) console.log('[orders/repair] 明细:', r.errors)
  } catch (e: any) {
    toast.error(e.message || '存量订单修复失败')
  } finally {
    repairing.value = false
    loadOtherOrders()
    loadTrends()
  }
}

/* ---- 全平台热门商品趋势: 闲鱼站内搜索快照聚合 ---- */
/** 商品类型筛选选项: 默认虚拟商品 (标题特征词分类) */
const HOT_TYPE_OPTIONS: { value: string; label: string }[] = [
  { value: 'virtual', label: '虚拟商品' },
  { value: 'physical', label: '实体商品' },
  { value: '', label: '全部' },
]
const hotItemType = ref<string>('virtual')
const hotKeyword = ref('')
const hotSyncing = ref(false)
const hotLoading = ref(false)
const hotItems = ref<HotTrendItem[]>([])
const hotStats = ref<{ total: number; sellers: number; min_price: number | null; max_price: number | null }>({
  total: 0,
  sellers: 0,
  min_price: null,
  max_price: null,
})
const hotKeywords = ref<{ keyword: string; c: number }[]>([])

async function loadHotTrends() {
  hotLoading.value = true
  try {
    const r = await getHotTrends({ keyword: hotKeyword.value.trim() || undefined, item_type: hotItemType.value || undefined, limit: 100, sort: 'want' })
    hotItems.value = r.items || []
    hotStats.value = r.stats || { total: 0, sellers: 0, min_price: null, max_price: null }
    hotKeywords.value = r.keywords || []
  } catch (e: any) {
    toast.error(e.message || '热门商品趋势加载失败')
  } finally {
    hotLoading.value = false
  }
}

async function runHotSync() {
  const kw = hotKeyword.value.trim()
  if (!kw) return
  hotSyncing.value = true
  try {
    const r = await syncHotTrends({ keyword: kw, pages: 3 })
    const parts: string[] = []
    if (r.synced) parts.push(`抓取 ${r.synced} 件在售商品`)
    if (r.new_items) parts.push(`新增 ${r.new_items}`)
    if (r.updated_items) parts.push(`更新 ${r.updated_items}`)
    const hardError = r.errors?.[0]
    if (hardError && !r.synced) toast.error(`搜索异常: ${hardError}`)
    else if (!parts.length) toast.info(r.errors?.[0] || '本次未抓到商品')
    else toast.success(parts.join(', '))
  } catch (e: any) {
    toast.error(e.message || '全平台搜索失败')
  } finally {
    hotSyncing.value = false
    loadHotTrends()
  }
}

onMounted(() => {
  // 表单选项与当前 tab 数据在挂载时一并加载: 全局「新建监控任务」按钮在任意 tab 可用
  loadOptions()
  // 通知/跳转携带 task_id 时直接落在监控任务 tab 并高亮该任务
  if (route.query.task_id) {
    activeTab.value = 'tasks'
    load()
  } else {
    loadOverview()
  }
})
</script>
