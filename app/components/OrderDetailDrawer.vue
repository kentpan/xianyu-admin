<template>
  <DetailDrawer v-model="open" :eyebrow="'订单详情'" :title="order?.order_id || '—'">
    <div v-if="order" class="space-y-5">
      <!-- Status -->
      <div class="flex items-center gap-3">
        <OrderStatusBadge :status="order.order_status" />
        <select v-model="editForm.order_status" class="input !w-auto">
          <option v-for="o in editableStatusOptions" :key="o.value" :value="o.value">{{ o.label }}</option>
        </select>
      </div>

      <!-- Basic info -->
      <div class="space-y-2">
        <div class="grid grid-cols-3 gap-2 py-2 border-b border-slate-100 dark:border-slate-700">
          <span class="text-slate-400">商品</span>
          <span class="col-span-2 text-slate-800 dark:text-slate-100">{{ order.item_title || order.item_id || '—' }}</span>
        </div>
        <div class="grid grid-cols-3 gap-2 py-2 border-b border-slate-100 dark:border-slate-700">
          <span class="text-slate-400">买家</span>
          <span class="col-span-2">{{ order.buyer_id || '—' }}</span>
        </div>
        <div class="grid grid-cols-3 gap-2 py-2 border-b border-slate-100 dark:border-slate-700">
          <span class="text-slate-400">金额</span>
          <span class="col-span-2">
            <input v-model="editForm.amount" class="input !py-1 !h-8" placeholder="如 12.50" />
          </span>
        </div>
        <div v-if="order.spec_value" class="grid grid-cols-3 gap-2 py-2 border-b border-slate-100 dark:border-slate-700">
          <span class="text-slate-400">规格</span>
          <span class="col-span-2">{{ order.spec_name }}: {{ order.spec_value }}</span>
        </div>
        <div class="grid grid-cols-3 gap-2 py-2 border-b border-slate-100 dark:border-slate-700">
          <span class="text-slate-400">所属账号</span>
          <span class="col-span-2">{{ order.cookie_remark || order.cookie_id || '—' }}</span>
        </div>
        <div class="grid grid-cols-3 gap-2 py-2 border-b border-slate-100 dark:border-slate-700">
          <span class="text-slate-400">创建时间</span>
          <span class="col-span-2">{{ formatTime(order.created_at) }}</span>
        </div>
        <div v-if="order.paid_at" class="grid grid-cols-3 gap-2 py-2 border-b border-slate-100 dark:border-slate-700">
          <span class="text-slate-400">付款时间</span>
          <span class="col-span-2">{{ formatTime(order.paid_at) }}</span>
        </div>
        <div v-if="order.shipped_at" class="grid grid-cols-3 gap-2 py-2 border-b border-slate-100 dark:border-slate-700">
          <span class="text-slate-400">发货时间</span>
          <span class="col-span-2">{{ formatTime(order.shipped_at) }}</span>
        </div>
        <div v-if="order.finished_at" class="grid grid-cols-3 gap-2 py-2 border-b border-slate-100 dark:border-slate-700">
          <span class="text-slate-400">完成时间</span>
          <span class="col-span-2">{{ formatTime(order.finished_at) }}</span>
        </div>
        <div v-if="order.cancelled_at" class="grid grid-cols-3 gap-2 py-2 border-b border-slate-100 dark:border-slate-700">
          <span class="text-slate-400">取消时间</span>
          <span class="col-span-2">{{ formatTime(order.cancelled_at) }}</span>
        </div>
      </div>

      <!-- Receiver editor -->
      <div class="space-y-3">
        <h4 class="font-medium text-slate-900 dark:text-white">收货信息</h4>
        <div class="grid grid-cols-2 gap-3">
          <div>
            <label class="label">收货人</label>
            <input v-model="editForm.receiver_name" class="input" />
          </div>
          <div>
            <label class="label">手机号</label>
            <input v-model="editForm.receiver_phone" class="input" />
          </div>
        </div>
        <div>
          <label class="label">城市</label>
          <input v-model="editForm.receiver_city" class="input" />
        </div>
        <div>
          <label class="label">详细地址</label>
          <textarea v-model="editForm.receiver_address" rows="2" class="input"></textarea>
        </div>
      </div>
    </div>
    <template #footer>
      <button class="btn-secondary" @click="open = false">关闭</button>
      <button class="btn-secondary" @click="ship" :disabled="saving">
        <Icon name="truck" /> 手动发货
      </button>
      <button class="btn-primary" :disabled="saving" @click="save">
        <Icon name="save" v-if="!saving" />
        <Icon name="refresh" v-else class="animate-spin" />
        保存
      </button>
    </template>
  </DetailDrawer>
</template>

<script setup lang="ts">
/**
 * OrderDetailDrawer — 订单详情抽屉 (只读信息 + 精修编辑 + 手动发货)。
 * 订单管理「我的订单」与市场监控「闲鱼趋势 → 全量订单」共用同一实现。
 */
import { updateOrder, manualShip as manualShipApi } from '~/api/orders'
import type { Order } from '~/api/orders'
import { ORDER_STATUS_OPTIONS } from '~/utils/order-status'

const props = defineProps<{
  modelValue: boolean
  order: Order | null
}>()

const emit = defineEmits<{
  (e: 'update:modelValue', v: boolean): void
  (e: 'saved'): void
}>()

const toast = useToast()

const open = computed({
  get: () => props.modelValue,
  set: (v: boolean) => emit('update:modelValue', v),
})

const editableStatusOptions = ORDER_STATUS_OPTIONS.filter((s) => s.value !== 'all')

const saving = ref(false)
const editForm = reactive<any>({})

watch(
  () => props.order,
  (o) => {
    Object.assign(editForm, {
      order_status: o?.order_status,
      amount: o?.amount || '',
      receiver_name: o?.receiver_name || '',
      receiver_phone: o?.receiver_phone || '',
      receiver_address: o?.receiver_address || '',
      receiver_city: o?.receiver_city || '',
    })
  },
  { immediate: true },
)

async function save() {
  if (!props.order) return
  saving.value = true
  try {
    await updateOrder(props.order.order_id, { ...editForm })
    toast.success('订单已更新')
    Object.assign(props.order, editForm)
    open.value = false
    emit('saved')
  } catch (e: any) {
    toast.error(e.message || '保存失败')
  } finally {
    saving.value = false
  }
}

async function ship() {
  if (!props.order) return
  try {
    await manualShipApi({ order_id: props.order.order_id, mode: 'status_only' })
    toast.success(`订单 ${props.order.order_id} 已标记为已发货`)
    open.value = false
    emit('saved')
  } catch (e: any) {
    toast.error(e.message || '发货失败')
  }
}
</script>
