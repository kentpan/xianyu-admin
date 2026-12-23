/**
 * monitor — 市场监控定时推进钩子 (内置引擎 / Node 运行时)。
 *
 * 仅 Node 运行时启动: 每 30s 调用一次 monitorTick 把到期的监控任务跑完;
 * 远程代理持有监听所有权时让位 (代理轮询 /api/engine/monitor/tick 驱动, 抓取请求需经代理透传)。
 */
import { isRemoteProxyServing, monitorTick } from '../utils/monitor/engine'

const TICK_INTERVAL_MS = 30_000

export default defineNitroPlugin((nitro) => {
  if (detectRuntime() === 'cloudflare') {
    console.log('[xianyu-monitor] Cloudflare 运行时无常驻进程, 市场监控由独立代理驱动定时推进 (请部署远程代理)')
    return
  }
  let timer: ReturnType<typeof setInterval> | null = null
  let busy = false
  const loop = async () => {
    if (busy) return
    busy = true
    try {
      const db = await getDb()
      if (await isRemoteProxyServing(db)) return
      await monitorTick(Infinity)
    } catch (e: any) {
      console.error(`[xianyu-monitor] 定时推进异常: ${e?.stack || e}`)
    } finally {
      busy = false
    }
  }
  setTimeout(() => {
    void loop()
    timer = setInterval(() => void loop(), TICK_INTERVAL_MS)
  }, 5000)
  nitro.hooks.hook('close', () => {
    if (timer) clearInterval(timer)
  })
})
