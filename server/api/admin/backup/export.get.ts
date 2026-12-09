/**
 * GET /api/admin/backup/export — 导出全库表数据为 sql / db / json 下载。
 *
 * Query: tables=cookies,orders (缺省=数据库元信息枚举出的全部表) & format=sql|db|json
 *   - sql  : 每表 DELETE + INSERT 语句 (逐行 VALUES, 单引号转义), 可用 sqlite3/mysql 直接执行;
 *   - db   : SQLite 快照文件 (VACUUM INTO 产出一致性强快照); 仅 sqlite 驱动支持,
 *            D1/MySQL 如实报错并提示改用 sql/json;
 *   - json : { exported_at, driver, tables } envelope (与导入格式同源)。
 *
 * 不走 withApi/ok 信封: 让客户端拿到原始下载流。错误响应同样不走 throw (生产模式
 * Nitro 会把内部错误吞成通用 "Server Error", 线上实证) — 统一 catch 后返回带明确
 * message 的 JSON 响应体, 前端 useApi.onResponseError 直接透出给用户。
 */
export default defineEventHandler(async (event) => {
  try {
    return await exportTables(event)
  } catch (e: any) {
    const status = typeof e?.statusCode === 'number' && e.statusCode >= 400 ? e.statusCode : 500
    const message = String(e?.message || e || '导出失败')
    console.error(`[backup-export] 导出失败 (status=${status}): ${message}`)
    setResponseStatus(event, status)
    setHeader(event, 'content-type', 'application/json; charset=utf-8')
    return { error: true, statusCode: status, message }
  }
})

async function exportTables(event: any) {
  requireAdmin(event)
  const db = await getDb()
  const q = getQuery(event)
  const format = String(q.format || 'json').toLowerCase()
  const tablesParam = String(q.tables || '').trim()

  const allTables = await db.listTables()
  const wanted = tablesParam && tablesParam !== 'all'
    ? tablesParam.split(',').map((s) => s.trim()).filter(Boolean)
    : allTables
  const missing = wanted.filter((name) => !allTables.includes(name))
  if (missing.length) throw new ApiError(400, `导出表不存在: ${missing.join(', ')}`)
  if (!wanted.length) throw new ApiError(400, '数据库中没有可导出的表')

  const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')

  if (format === 'db') {
    if (db.driver !== 'sqlite') {
      throw new ApiError(400, `.db 快照仅支持 SQLite 驱动 (当前驱动: ${db.driver}) — 请改用 sql 或 json 格式`)
    }
    const os = (await import('node:os')) as typeof import('node:os')
    const fs = (await import('node:fs')) as typeof import('node:fs')
    const path = (await import('node:path')) as typeof import('node:path')
    const tmp = path.join(os.tmpdir(), `xianyu-backup-${Date.now()}.db`)
    try {
      // VACUUM INTO: 产出一致性强快照 (含 WAL 已合并数据), 不阻塞在线库
      await db.run('VACUUM INTO ?', [tmp])
      const buf = fs.readFileSync(tmp)
      setHeader(event, 'content-type', 'application/octet-stream')
      setHeader(event, 'content-disposition', `attachment; filename="xianyu-admin-${stamp}.db"`)
      setHeader(event, 'content-length', String(buf.length))
      return buf
    } finally {
      if (fs.existsSync(tmp)) fs.unlinkSync(tmp)
    }
  }

  if (format === 'sql') {
    const lines: string[] = [
      `-- xianyu-admin data export`,
      `-- exported_at: ${new Date().toISOString()}`,
      `-- driver: ${db.driver}`,
      `-- 导入提示: 文本以单引号转义; 每表先 DELETE 再 INSERT (整表替换语义)`,
      '',
    ]
    for (const table of wanted) {
      let rows: any[] = []
      let cols: string[] = []
      try {
        rows = await db.all(`SELECT * FROM ${table}`)
        if (rows.length) cols = Object.keys(rows[0])
      } catch (e: any) {
        throw new Error(`导出表 ${table} 失败: ${e?.message || e}`)
      }
      lines.push(`-- ===== table: ${table} (${rows.length} rows) =====`)
      lines.push(`DELETE FROM ${table};`)
      for (const row of rows) {
        const vals = cols.map((c) => {
          const v = row[c]
          if (v === null || v === undefined) return 'NULL'
          if (typeof v === 'number' && Number.isFinite(v)) return String(v)
          return `'${String(v).replace(/'/g, "''")}'`
        })
        lines.push(`INSERT INTO ${table} (${cols.join(', ')}) VALUES (${vals.join(', ')});`)
      }
      lines.push('')
    }
    const sqlText = lines.join('\n')
    setHeader(event, 'content-type', 'application/sql; charset=utf-8')
    setHeader(event, 'content-disposition', `attachment; filename="xianyu-admin-${stamp}.sql"`)
    return sqlText
  }

  // json (默认): 与导入格式同源
  const tables: Record<string, any[]> = {}
  for (const name of wanted) {
    try {
      tables[name] = await db.all(`SELECT * FROM ${name}`)
    } catch (e: any) {
      throw new Error(`导出表 ${name} 失败: ${e?.message || e}`)
    }
  }
  setHeader(event, 'content-type', 'application/json; charset=utf-8')
  setHeader(event, 'content-disposition', `attachment; filename="xianyu-admin-backup-${stamp}.json"`)
  return { exported_at: new Date().toISOString(), driver: db.driver, tables }
}
