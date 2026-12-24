/** GET /api/orders/:id — get one order detail. */
import { fetchOrderDetail } from '../../../utils/xianyu/mtop'
import { persistCookieRotation } from '../../../utils/xianyu/cookie-store'
import { isProxySyncChannelReady, taskChannelTransport } from '../../../utils/xianyu/order-task'

export default defineEventHandler(
  withApi(async (event) => {
    requireUser(event)
    const id = getRouterParam(event, 'id') || ''
    const db = await getDb()

    const order = await db.get<any>(
      `SELECT o.*, ii.item_title, ii.item_price, c.remark AS cookie_remark
       FROM orders o
       LEFT JOIN item_info ii ON ii.cookie_id = o.cookie_id AND ii.item_id = o.item_id
       LEFT JOIN cookies c ON c.id = o.cookie_id
       WHERE o.order_id = ?`,
      [id],
    )
    if (!order) throw new ApiError(404, '订单不存在')

    // 列表同步不逐单精修, 部分订单收货信息缺失; 仅在完全没有收货信息时查详情接口补齐入库
    if (!order.receiver_name && !order.receiver_phone && !order.receiver_address && order.cookie_id) {
      const acct = await db.get<any>('SELECT value FROM cookies WHERE id = ?', [order.cookie_id])
      if (acct?.value) {
        const proxyMode = await isProxySyncChannelReady(db)
        const { detail, retMsg, finalCookieStr } = await fetchOrderDetail(acct.value, id, {
          transport: proxyMode ? taskChannelTransport(db, 20_000) : undefined,
        })
        await persistCookieRotation(db, String(order.cookie_id), String(acct.value), finalCookieStr)
        if (!detail) {
          console.error(`[orders] 订单 ${id} 收货信息补拉失败: ${retMsg || '未知错误'}`)
          return ok({ ...order, receiver_fetch_error: retMsg || '订单详情查询失败' })
        }
        const sets: string[] = []
        const params: unknown[] = []
        for (const [col, val] of [
          ['receiver_name', detail.receiver_name],
          ['receiver_phone', detail.receiver_phone],
          ['receiver_city', detail.receiver_city],
          ['receiver_address', detail.receiver_address],
        ] as const) {
          if (val) {
            sets.push(`${col} = ?`)
            params.push(val)
            order[col] = val
          }
        }
        if (sets.length) {
          sets.push('updated_at = CURRENT_TIMESTAMP')
          await db.run(`UPDATE orders SET ${sets.join(', ')} WHERE order_id = ?`, [...params, id])
        }
      }
    }

    return ok(order)
  }),
)
