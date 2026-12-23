/** 订单状态选项 (订单管理筛选 / 订单详情抽屉共用唯一真源) */
export interface OrderStatusOption {
  value: string
  label: string
}

export const ORDER_STATUS_OPTIONS: OrderStatusOption[] = [
  { value: 'all', label: '全部' },
  { value: 'pending_ship', label: '待发货' },
  { value: 'shipped', label: '已发货' },
  { value: 'completed', label: '已完成' },
  { value: 'cancelled', label: '已取消' },
  { value: 'refunding', label: '退款中' },
  { value: 'processing', label: '处理中' },
  { value: 'unknown', label: '其他' },
]
