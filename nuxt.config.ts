// https://nuxt.com/docs/api/configuration/nuxt-config
import pkg from './package.json'

// Preset 解析优先级(与 CI 部署链对齐), nitro.preset 与下方的 rollup 扩展共用
const nitroPreset = process.env.NITRO_PRESET || (process.env.CF_PAGES ? 'cloudflare-pages' : 'node-server')

export default defineNuxtConfig({
  compatibilityDate: '2026-12-01',
  devtools: { enabled: false },
  ssr: true,

  experimental: {
    // 关闭客户端 app manifest: 全 SSR 站点 (无 islands / 无 prerender 路由检测需求),
    // 关闭后浏览器不再请求 /assets/builds/meta/<buildId>.json (纯框架内部探测请求)
    appManifest: false,
    asyncContext: true,
  },

  modules: ['@nuxtjs/tailwindcss'],

  css: ['~/assets/css/main.css'],

  postcss: {
    plugins: {
      tailwindcss: {},
      autoprefixer: {},
    },
  },

  runtimeConfig: {
    // XY_-prefixed to avoid collision with host env vars.
    adminSecret: process.env.XY_ADMIN_SECRET || '',
    jwtSecret: process.env.XY_JWT_SECRET || '',
    dbDriver: process.env.XY_DB_DRIVER || 'sqlite',
    // NOTE: the single source of truth for the DB path is server/utils/db-config.ts
    // (DATABASE_URL ← .env XY_DATABASE_URL). This runtimeConfig entry is only a
    // pass-through mirror for boot-time diagnostics and must not be read by the data layer.
    dbUrl: process.env.XY_DATABASE_URL || 'file:./prisma/xianyu_admin.db',
    dbHost: process.env.XY_DB_HOST || '',
    dbPort: process.env.XY_DB_PORT || '',
    dbUser: process.env.XY_DB_USER || '',
    dbPassword: process.env.XY_DB_PASSWORD || '',
    dbName: process.env.XY_DB_NAME || '',
    installed: process.env.XY_INSTALLED === 'true',
    public: {
      appName: process.env.XY_APP_NAME || '闲鱼超级管家',
      // 全局版本号唯一真源 = package.json 的 version 字段
      appVersion: pkg.version,
      brandColor: 'amber',
      basePath: '',
    },
  },

  app: {
    // xianyu-admin is the main server on :3000 (no Next.js proxy in front),
    // so it serves at the site root '/'.
    baseURL: '/',
    buildAssetsDir: '/assets/',
    cdnURL: '',
    head: {
      title: '闲鱼超级管家',
      htmlAttrs: { lang: 'zh-CN' },
      meta: [
        { charset: 'utf-8' },
        { name: 'viewport', content: 'width=device-width, initial-scale=1' },
        { name: 'description', content: '闲鱼超级管家 - 现代化的闲鱼自动回复与管理平台' },
      ],
      link: [
        { rel: 'icon', type: 'image/svg+xml', href: '/favicon.svg' },
      ],
    },
  },

  nitro: {
    experimental: {
      // crossws WebSocket: edge (cloudflare-durable 预设) 走 $DurableObject hibernation,
      // node 走 crossws node 适配器; 实时端点见 server/api/realtime/ws.get.ts
      websocket: true,
    },
    // Honor PORT from .env (default 3000)
    port: Number(process.env.PORT) || 3000,
    host: '0.0.0.0',
    // Preset 解析优先级(与 CI 部署链对齐):
    //   1. NITRO_PRESET 环境变量(actions-scripts-base CI 显式指定)
    //   2. CF_PAGES=1 自动检测 Cloudflare Pages
    //   3. 默认 node-server
    // 注意: nuxt.config 的 preset 属于 nitro 的 configOverrides, 优先级高于
    // NITRO_PRESET 环境变量, 因此这里必须显式透传 env, 否则 CI 构建产物错误。
    preset: nitroPreset,
    esbuild: {
      options: {
        // Nitro 默认 target es2019 过旧: 代码中的 BigInt 字面量 (如 msgpack u64
        // 解析的 32n) 触发 esbuild 警告且存在运行风险。运行时 Node 18+ 与
        // Cloudflare 生产 preset (本就强制 es2022) 均支持 es2022, 此处显式对齐。
        target: 'es2022',
      },
    },
    rollupConfig: {
      plugins: [
        // Nitro 依赖的 mlly 内置模块清单未收录 node:sqlite (Node 22.5+ 新增),
        // 导致 Rollup 误报 "could not be resolved – treating it as an external
        // dependency"。按 Nitro 对 node: 内置模块的标准语义显式标记 external;
        // 仅 node 系 preset 生效, 不影响 cloudflare-pages 走 unenv alias 的路径。
        ...(nitroPreset.startsWith('node') ? [{
          name: 'node-builtin-externals',
          resolveId(id: string) {
            if (id === 'node:sqlite' || id === 'sqlite') {
              return { id, external: true as const }
            }
            return null
          },
        }] : []),
      ],
    },
  },

  devServer: {
    host: '0.0.0.0'
  },

  vite: {
    server: {
      // Allow any Host header in dev (behind proxies / preview panels)
      allowedHosts: true
    },
    optimizeDeps: {
      include: [
        'chart.js',
      ]
    },
  },

  typescript: {
    strict: true,
  },
})
