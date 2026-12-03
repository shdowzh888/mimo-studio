// OpenCode v2 内核宿主（主进程）
// @opencode/sdk 进程内嵌入：无端口、无子进程，事件经 IPC 桥接到渲染层。
//
// 架构要点：
// 1. SDK 是 ESM-only，主进程是 CJS —— 通过动态 import() 加载
// 2. 事件泵：v2 事件 → 翻译成应用归一化词表（SSEHandlerMap 的契约）→ webContents.send
// 3. 凭据：v2 运行时从 ~/.config/opencode/opencode.jsonc 读 provider 配置
//    （实测 PUT /auth 写 auth.json 的方式在 v2 无效），因此 setAuth 走配置文件合并
// 4. 退出清理挂在 cleanupAll —— 与终端/mimo serve 同等待遇

const { ipcMain, BrowserWindow, app } = require('electron')
const fs = require('fs')
const path = require('path')
const mcpConfig = require('./mcpConfig.cjs')

// === 状态 ===
let host = null              // OpenCode SDK 实例
let hostStarting = null      // 防并发创建的 promise
let eventUnsub = null        // 事件订阅退订句柄
const msgInfo = new Map()    // assistantMessageID -> 部分消息 info（first-token 建，usage 补全）

function logPath() {
  try { return path.join(path.dirname(app.getPath('exe')), 'mimo-debug.log') } catch { return null }
}
function debugLog(...args) {
  const msg = args.map(a => typeof a === 'string' ? a : JSON.stringify(a)).join(' ')
  console.log(msg)
  const p = logPath()
  if (p) { try { fs.appendFileSync(p, `[${new Date().toISOString()}] ${msg}\n`) } catch {} }
}
function debugError(...args) {
  const msg = args.map(a => a instanceof Error ? (a.stack || a.message) : String(a)).join(' ')
  console.error(msg)
  const p = logPath()
  if (p) { try { fs.appendFileSync(p, `[${new Date().toISOString()}] ERROR ${msg}\n`) } catch {} }
}

function emit(payload) {
  for (const w of BrowserWindow.getAllWindows()) {
    if (!w.isDestroyed()) {
      try { w.webContents.send('engine:event', payload) } catch (e) { debugError('engine:event emit:', e.message) }
    }
  }
}

// === 凭据 → opencode v2 配置文件 ===
// 结构自持式：provider.{id} = { npm, name, options:{ apiKey, baseURL }, models }
// baseURL 按内置目录推断缺失时的兜底；目录内已有定义则只合并 apiKey 不覆盖用户内容
const OPENCODE_BASE_URLS = {
  deepseek: 'https://api.deepseek.com/v1',
  openai: 'https://api.openai.com/v1',
  anthropic: 'https://api.anthropic.com/v1',
}

function opencodeConfigPath() {
  return mcpConfig.opencodeConfigPath()
}

// 记录本应用写入过 apiKey 的 provider 名单（settings 表）。
// opencode.jsonc 用户可能同时拿 opencode CLI 手工维护 —— 只能精确清理自己写过的，
// 一刀切删未知 provider 的 apiKey 会毁掉用户手写凭据（历史踩过的坑）。
function getManagedProviders() {
  try {
    const { getDb } = require('./database.cjs')
    const row = getDb().prepare('SELECT value FROM settings WHERE key = ?').get('appManagedProviders')
    const list = row ? JSON.parse(row.value) : []
    return Array.isArray(list) ? list : []
  } catch { return [] }
}

function setManagedProviders(list) {
  try {
    const { getDb } = require('./database.cjs')
    getDb().prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)').run('appManagedProviders', JSON.stringify(list))
  } catch {}
}

// 记录本应用写入的自定义模型条目（per-provider id 集合），用于摘除已删除的旧条目
function getCustomModels() {
  try {
    const { getDb } = require('./database.cjs')
    const row = getDb().prepare('SELECT value FROM settings WHERE key = ?').get('appCustomModels')
    const map = row ? JSON.parse(row.value) : {}
    return (map && typeof map === 'object') ? map : {}
  } catch { return {} }
}

function markCustomModels(pid, ids) {
  try {
    const map = getCustomModels()
    map[pid] = ids
    const { getDb } = require('./database.cjs')
    getDb().prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)').run('appCustomModels', JSON.stringify(map))
  } catch {}
}

function syncOpenCodeConfig(keys, params, modelsByProvider) {
  try {
    const configPath = opencodeConfigPath()
    let cfg = {}
    if (fs.existsSync(configPath)) {
      const raw = fs.readFileSync(configPath, 'utf-8')
      try {
        cfg = JSON.parse(raw)
      } catch {
        const stripped = raw.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')
        cfg = JSON.parse(stripped)
      }
    }
    if (typeof cfg !== 'object' || cfg === null) cfg = {}
    if (typeof cfg.provider !== 'object' || cfg.provider === null) cfg.provider = {}
    const beforeJson = JSON.stringify(cfg)

    const known = new Set(Object.keys(keys))
    const managed = new Set(getManagedProviders())
    for (const id of managed) {
      if (known.has(id)) continue
      const def = cfg.provider[id]
      if (typeof def !== 'object' || def === null) continue
      delete def.apiKey
      if (def.options && typeof def.options === 'object') delete def.options.apiKey
    }
    setManagedProviders([...new Set([...managed, ...known])])
    for (const [id, key] of Object.entries(keys)) {
      if (!key || !key.trim()) continue
      if (typeof cfg.provider[id] !== 'object' || cfg.provider[id] === null) {
        cfg.provider[id] = { npm: '@ai-sdk/openai-compatible', name: id, options: {}, models: {} }
        if (OPENCODE_BASE_URLS[id]) cfg.provider[id].options.baseURL = OPENCODE_BASE_URLS[id]
      }
      if (typeof cfg.provider[id].options !== 'object' || cfg.provider[id].options === null) {
        cfg.provider[id].options = {}
      }
      cfg.provider[id].options.apiKey = key
    }

    // 参数面板：per-provider baseURL 覆盖 + 全部已知模型的 options/limit 默认值 + 自定义模型条目
    // （温度/最大输出/topP 为空时从配置摘除，面板是该字段的唯一写入方）
    if (params && typeof params === 'object') {
      for (const [pid, p] of Object.entries(params)) {
        if (!p || typeof p !== 'object') continue
        if (typeof cfg.provider[pid] !== 'object' || cfg.provider[pid] === null) {
          cfg.provider[pid] = { npm: '@ai-sdk/openai-compatible', name: pid, options: {}, models: {} }
        }
        const def = cfg.provider[pid]
        if (typeof def.options !== 'object' || def.options === null) def.options = {}
        if (typeof p.baseURL === 'string' && p.baseURL.trim()) def.options.baseURL = p.baseURL.trim()
        else if (p.baseURL !== undefined) delete def.options.baseURL
        if (typeof def.models !== 'object' || def.models === null) def.models = {}

        // 自定义模型条目（内核目录里没有的新模型）：写入 { name }，并摘除已删除的旧条目
        const customList = Array.isArray(p.customModels) ? p.customModels.filter(c => c && typeof c.id === 'string' && c.id.trim()) : []
        const prevCustom = getCustomModels()[pid] ?? []
        for (const mid of prevCustom) {
          if (customList.some(c => c.id === mid)) continue
          if (typeof def.models[mid] === 'object' && def.models[mid] !== null) delete def.models[mid]
        }
        for (const cm of customList) {
          const mid = cm.id.trim()
          const entry = typeof def.models[mid] === 'object' && def.models[mid] !== null ? def.models[mid] : {}
          if (cm.name && cm.name.trim() && cm.name.trim() !== mid) entry.name = cm.name.trim()
          else delete entry.name
          def.models[mid] = entry
        }
        markCustomModels(pid, customList.map(c => c.id.trim()))

        const ids = Array.isArray(modelsByProvider && modelsByProvider[pid]) ? modelsByProvider[pid] : []
        for (const mid of ids) {
          if (typeof mid !== 'string' || !mid) continue
          const entry = typeof def.models[mid] === 'object' && def.models[mid] !== null ? def.models[mid] : {}
          const opts = typeof entry.options === 'object' && entry.options !== null ? entry.options : {}
          if (typeof p.temperature === 'number') opts.temperature = p.temperature
          else delete opts.temperature
          if (typeof p.maxTokens === 'number') opts.maxTokens = p.maxTokens
          else delete opts.maxTokens
          if (typeof p.topP === 'number') opts.topP = p.topP
          else delete opts.topP
          entry.options = opts
          // limit 模型元数据：context/output 必须成对（schema 要求），缺一不写
          const lc = Number(p.limit?.context), lo = Number(p.limit?.output)
          if (Number.isFinite(lc) && Number.isFinite(lo) && lc > 0 && lo > 0) {
            entry.limit = { context: lc, output: lo }
          } else if (p.limit !== undefined) {
            delete entry.limit
          }
          def.models[mid] = entry
        }
      }
    }

    // 无实际变化就不落盘：JSON 化会抹掉用户手写的 jsonc 注释，能不写就不写。
    // 返回 false（未写入）同时告诉调用方「不用重启宿主」
    if (JSON.stringify(cfg) === beforeJson) {
      debugLog('[engine] opencode config 无变化，跳过写盘（保留用户注释）')
      return false
    }
    fs.mkdirSync(path.dirname(configPath), { recursive: true })
    fs.writeFileSync(configPath, JSON.stringify(cfg, null, 2))
    debugLog(`[engine] opencode config synced (${Object.keys(keys).length} provider key(s))`)
    return true
  } catch (e) {
    debugError('[engine] syncOpenCodeConfig failed:', e.message)
    return false
  }
}

// === v2 事件 → 应用归一化词表 ===

function mapSessionInfo(s) {
  if (!s || typeof s !== 'object') return s
  return {
    id: s.id,
    title: s.title ?? s.name,
    time: s.time ?? { created: s.created ?? Date.now(), updated: s.updated ?? Date.now() },
    parentID: s.parentID,
  }
}

function normalizeError(e) {
  if (!e || typeof e !== 'object') return { name: 'Error', message: String(e ?? 'Unknown error'), data: { message: String(e ?? 'Unknown error') } }
  const message = e.message ?? e.data?.message ?? 'Unknown error'
  return { name: e.type ?? e.name ?? 'Error', message, data: { ...(e.data ?? e), message } }
}

/**
 * v2 事件 → 应用事件数组（一个 v2 事件可能展开为多个应用事件）
 * 未识别的类型静默丢弃（应用 handler 表只消费已知类型）
 */
function translateEvent(ev) {
  const out = []
  const t = ev.type
  const data = ev.properties?.data ?? ev.properties ?? {}
  const sessionID = data.sessionID ?? data.info?.sessionID
  const mid = data.assistantMessageID ?? data.messageID

  switch (t) {
    case 'server.connected': {
      // v1 流程依赖此事件驱动 pollUntilReady（→ ready 状态），必须透传
      out.push({ type: 'server.connected', properties: {} })
      break
    }
    case 'session.created':
    case 'session.updated': {
      const info = mapSessionInfo(data.info ?? data.session ?? data)
      if (info?.id) out.push({ type: t, properties: { info: { ...info, sessionID: info.id } } })
      break
    }
    case 'session.deleted': {
      const sid = data.sessionID ?? data.info?.id
      if (sid) out.push({ type: 'session.deleted', properties: { sessionID: sid } })
      break
    }
    case 'session.execution.started':
    case 'session.step.started': {
      if (sessionID) out.push({ type: 'session.status', properties: { sessionID, status: { type: 'busy' } } })
      break
    }
    case 'session.step.first-token': {
      // 建立助手消息 info 占位（token 统计在 usage.updated 补全）
      if (mid) {
        const info = {
          id: mid, sessionID, role: 'assistant',
          time: { created: Date.now() }, agent: data.agent ?? 'build',
          model: { providerID: data.providerID ?? '', modelID: data.modelID ?? '' },
        }
        msgInfo.set(mid, info)
        out.push({ type: 'message.updated', properties: { sessionID, info } })
      }
      break
    }
    case 'session.reasoning.started': {
      if (mid) out.push({ type: 'message.part.updated', properties: { sessionID, part: { id: `rsn-${mid}`, messageID: mid, sessionID, type: 'reasoning', text: '' } } })
      break
    }
    case 'session.reasoning.delta': {
      if (mid && typeof data.delta === 'string') out.push({ type: 'message.part.delta', properties: { sessionID, messageID: mid, partID: `rsn-${mid}`, field: 'text', delta: data.delta } })
      break
    }
    case 'session.text.started': {
      if (mid) out.push({ type: 'message.part.updated', properties: { sessionID, part: { id: `txt-${mid}`, messageID: mid, sessionID, type: 'text', text: '' } } })
      break
    }
    case 'session.text.delta': {
      if (mid && typeof data.delta === 'string') out.push({ type: 'message.part.delta', properties: { sessionID, messageID: mid, partID: `txt-${mid}`, field: 'text', delta: data.delta } })
      break
    }
    case 'session.tool.input.started': {
      const callKey = data.toolCallID ?? data.callID ?? `tool-${mid}-${data.ordinal ?? 0}`
      if (mid) out.push({ type: 'message.part.updated', properties: { sessionID, part: { id: `tool-${callKey}`, messageID: mid, sessionID, type: 'tool', tool: data.tool, state: { type: 'pending' } } } })
      break
    }
    case 'session.tool.called':
    case 'session.tool.input.ended': {
      const callKey = data.toolCallID ?? data.callID ?? `tool-${mid}-${data.ordinal ?? 0}`
      if (mid) out.push({ type: 'message.part.updated', properties: { sessionID, part: { id: `tool-${callKey}`, messageID: mid, sessionID, type: 'tool', tool: data.tool, state: { type: 'running', input: data.input ?? data.arguments, metadata: data.metadata } } } })
      break
    }
    case 'session.tool.success': {
      const callKey = data.toolCallID ?? data.callID ?? `tool-${mid}-${data.ordinal ?? 0}`
      if (mid) out.push({ type: 'message.part.updated', properties: { sessionID, part: { id: `tool-${callKey}`, messageID: mid, sessionID, type: 'tool', tool: data.tool, state: { type: 'completed', output: data.output, title: data.title, metadata: data.metadata, time: data.time } } } })
      break
    }
    case 'session.tool.failed': {
      const callKey = data.toolCallID ?? data.callID ?? `tool-${mid}-${data.ordinal ?? 0}`
      if (mid) out.push({ type: 'message.part.updated', properties: { sessionID, part: { id: `tool-${callKey}`, messageID: mid, sessionID, type: 'tool', tool: data.tool, state: { type: 'error', error: data.error, metadata: data.metadata } } } })
      break
    }
    case 'session.usage.updated': {
      const info = msgInfo.get(mid ?? data.assistantMessageID ?? data.messageID)
      if (info) {
        info.tokens = data.tokens ?? info.tokens
        info.cost = data.cost ?? info.cost
        out.push({ type: 'message.updated', properties: { sessionID, info } })
      }
      break
    }
    case 'session.error': {
      if (sessionID) out.push({ type: 'session.error', properties: { sessionID, error: normalizeError(data.error ?? data) } })
      break
    }
    case 'session.execution.failed': {
      const err = normalizeError(data.error ?? data)
      if (sessionID) out.push({ type: 'session.error', properties: { sessionID, error: err } })
      msgInfo.delete(mid)
      break
    }
    case 'session.execution.succeeded': {
      if (mid) msgInfo.delete(mid)
      if (sessionID) out.push({ type: 'session.idle', properties: { sessionID } })
      break
    }
    case 'permission.asked': {
      if (data.sessionID) out.push({ type: 'permission.asked', properties: data })
      break
    }
    case 'permission.replied': {
      const sid = data.sessionID
      if (sid) out.push({ type: 'permission.replied', properties: { sessionID: sid, requestID: data.requestID ?? data.id } })
      break
    }
    default:
      // 未识别类型：静默丢弃（应用 handler 表只消费已知词表）
      break
  }
  return out
}

// === 宿主生命周期 ===

async function createHost() {
  debugLog('[engine] creating OpenCode SDK host...')
  const t0 = Date.now()
  // 加载 esbuild 打包产物（opencode-dist 已 asarUnpack，从真实文件系统加载）。
  // 不直接动态 import('@opencode/sdk')：asar 内 ESM 动态加载有已知缺陷 + 新 V8 语法
  // 兼容问题，esbuild 打包（语法降级 + 单文件）一次性绕开两者。
  const { pathToFileURL } = require('url')
  let bundlePath = path.join(__dirname, '..', '..', 'opencode-dist', 'sdk.mjs')
  if (bundlePath.includes('app.asar') && !bundlePath.includes('app.asar.unpacked')) {
    bundlePath = bundlePath.replace(/app\.asar(?!\.unpacked)/, 'app.asar.unpacked')
  }
  // 给 SDK bundle 的垫片提供真实 require（esbuild 无法静态解析 globalThis 属性，
  // 从而绕开它把 node:module 引用再次拦截回垫片自身的自引用问题）
  globalThis.__mimoRealRequire = require
  // photon wasm 资产走环境变量（加载器 env 优先，绕开打包后的相对解析）
  process.env.OPENCODE_PHOTON_WASM_PATH = path.join(path.dirname(bundlePath), 'photon_rs_bg.wasm')
  const mod = await import(pathToFileURL(bundlePath).href)
  const oc = await mod.OpenCode.create()
  debugLog(`[engine] OpenCode host created in ${Date.now() - t0}ms`)

  // 事件泵
  ;(async () => {
    let ended = false
    try {
      for await (const ev of oc.events.subscribe()) {
        for (const payload of translateEvent(ev)) emit(payload)
      }
      debugLog('[engine] event stream ended')
      ended = true
    } catch (e) {
      debugError('[engine] event stream error:', e.message)
    }
    // 流断掉说明本实例已死（重启/崩溃）：自愈重建，避免 UI 从此收不到任何事件
    if (host === oc || ended) {
      await stopHost()
      ensureHost().catch((e) => debugError('[engine] 自愈重建失败:', e.message))
    }
  })()

  return oc
}

async function ensureHost() {
  if (host) return { ok: true, reused: true }
  if (!hostStarting) {
    hostStarting = createHost()
      .then((h) => { host = h; hostStarting = null; return { ok: true, reused: false } })
      .catch((e) => { hostStarting = null; debugError('[engine] host create failed:', e.message, '\n', e.stack); throw e })
  }
  return hostStarting
}

async function stopHost() {
  eventUnsub?.()
  eventUnsub = null
  msgInfo.clear()
  if (!host) return
  const h = host
  host = null
  try {
    if (typeof h[Symbol.asyncDispose] === 'function') await h[Symbol.asyncDispose]()
    else if (typeof h.dispose === 'function') await h.dispose()
    debugLog('[engine] OpenCode host stopped')
  } catch (e) {
    debugError('[engine] host stop error:', e.message)
  }
}

// === IPC 注册 ===

function register() {
  ipcMain.handle('engine:ensureHost', async () => {
    try {
      const r = await ensureHost()
      return { ...r, running: !!host }
    } catch (e) {
      return { ok: false, error: e.message }
    }
  })

  ipcMain.handle('engine:stopHost', async () => { await stopHost(); return { ok: true } })

  ipcMain.handle('engine:session:list', async () => {
    if (!host) return []
    const r = await host.session.list()
    return r.data ?? r ?? []
  })

  ipcMain.handle('engine:session:create', async (_e, opts) => {
    if (!host) throw new Error('host not running')
    const r = await host.session.create({ title: opts?.title, parentID: opts?.parentID })
    const s = r.data ?? r
    return s
  })

  ipcMain.handle('engine:session:get', async (_e, sessionID) => {
    if (!host) throw new Error('host not running')
    const r = await host.session.get({ sessionID })
    return r.data ?? r
  })

  ipcMain.handle('engine:session:update', async (_e, sessionID, data) => {
    if (!host) throw new Error('host not running')
    const r = await host.session.update({ sessionID, ...data })
    return r.data ?? r
  })

  ipcMain.handle('engine:session:delete', async (_e, sessionID) => {
    if (!host) throw new Error('host not running')
    await host.session.remove({ sessionID })
    return { ok: true }
  })

  ipcMain.handle('engine:session:prompt', async (_e, args) => {
    if (!host) throw new Error('host not running')
    const { sessionID, text, files, model } = args ?? {}
    // v2 的模型选择在会话上（prompt 不带 model 参数）——模型变化时先 switchModel。
    // switchModel 的 model 形状 = { providerID, id }（实测探针确认，modelID 键名会报 Missing key）
    if (model?.providerID && model?.modelID) {
      try {
        await host.session.switchModel({ sessionID, model: { providerID: model.providerID, id: model.modelID } })
      } catch (e) {
        debugLog(`[engine] switchModel fallback (${e.message})`)
      }
    }
    // files 直传 SDK（PromptInput.files：{ uri, name? }，uri 支持 file: / data: URL，单个上限 20MB）
    const r = await host.session.prompt(files?.length ? { sessionID, text, files } : { sessionID, text })
    return r.data ?? r
  })

  ipcMain.handle('engine:session:abort', async (_e, sessionID) => {
    if (!host) throw new Error('host not running')
    await host.session.interrupt({ sessionID })
    return { ok: true }
  })

  ipcMain.handle('engine:session:messages', async (_e, sessionID) => {
    if (!host) return []
    const r = await host.message.list({ sessionID })
    return r.data ?? r ?? []
  })

  ipcMain.handle('engine:skills', async () => {
    if (!host) return []
    const r = await host.skill.list()
    return r.data ?? r ?? []
  })

  ipcMain.handle('engine:providers', async () => {
    if (!host) return []
    // 实测 v2 的 provider.list / model.list 不含已配置目录（恒为空数组），
    // 已配置 Provider 目录从 config 文档流汇总（config.get 返回 [{ path, info }]，
    // provider 信息分散在 info.provider / info.providers 两处写法里）
    try {
      const r = await host.config.get()
      const docs = Array.isArray(r) ? r : (r?.data ?? [])
      const seen = new Map()
      for (const doc of docs) {
        const sources = [doc?.info?.provider, doc?.info?.providers]
        for (const src of sources) {
          if (!src || typeof src !== 'object') continue
          for (const [id, def] of Object.entries(src)) {
            if (!def || typeof def !== 'object') continue
            const entry = seen.get(id) ?? { id, name: def.name ?? id, models: {} }
            if (def.name && entry.name === id) entry.name = def.name
            for (const [mid, mdef] of Object.entries(def.models ?? {})) {
              entry.models[mid] = { id: mid, name: (mdef && mdef.name) || mid, providerID: id }
            }
            seen.set(id, entry)
          }
        }
      }
      return [...seen.values()].map(p => ({ id: p.id, name: p.name, type: 'openai-compatible', models: Object.values(p.models) }))
    } catch (e) {
      debugError('[engine] providers from config failed:', e.message)
      return []
    }
  })

  ipcMain.handle('engine:permission:reply', async (_e, args) => {
    if (!host) throw new Error('host not running')
    const { sessionID, requestID, reply, message } = args ?? {}
    await host.permission.reply({ sessionID, requestID, reply, message })
    return { ok: true }
  })

  // === MCP 服务器（opencode.jsonc 的 mcp 字段）===
  // 读写走 mcpConfig（保留用户手写注释）；配置真变了才重启宿主，让内核重新加载 MCP
  ipcMain.handle('engine:mcp:list', async () => {
    try {
      return Object.assign({ ok: true }, mcpConfig.readSnapshot())
    } catch (e) {
      debugError('[engine] mcp list failed:', e.message)
      return { ok: false, error: e.message }
    }
  })

  ipcMain.handle('engine:mcp:save', async (_e, input) => {
    try {
      const hadHost = !!host
      const r = mcpConfig.saveServer(input || {})
      if (!r.ok) return r
      let restarted = false
      if (r.changed && hadHost) {
        await stopHost()
        await ensureHost()
        restarted = true
      }
      return { ok: true, changed: !!r.changed, restarted }
    } catch (e) {
      debugError('[engine] mcp save failed:', e.message)
      return { ok: false, error: e.message }
    }
  })

  ipcMain.handle('engine:mcp:remove', async (_e, name) => {
    try {
      const hadHost = !!host
      const r = mcpConfig.removeServer(name)
      if (!r.ok) return r
      let restarted = false
      if (r.changed && hadHost) {
        await stopHost()
        await ensureHost()
        restarted = true
      }
      return { ok: true, changed: !!r.changed, restarted }
    } catch (e) {
      debugError('[engine] mcp remove failed:', e.message)
      return { ok: false, error: e.message }
    }
  })
  ipcMain.handle('engine:setAuth', async (_e, providerID, apiKey) => {
    // 借 secret 的解密存量合并（含本次传入的），写入 opencode v2 配置并重建宿主
    let keys = {}
    try {
      const secret = require('./secret.cjs')
      keys = secret.getAllApiKeys()
    } catch {}
    if (providerID && apiKey) keys = { ...keys, [providerID]: apiKey }
    // 配置真有变化才重启宿主——重复 setAuth（双连接触发）不再制造重启竞态
    const changed = syncOpenCodeConfig(keys)
    if (changed && host) { await stopHost(); await ensureHost() }
    return { ok: true }
  })

  ipcMain.handle('engine:sync-config', async (_e, payload) => {
    // 参数面板 → 内核配置：keys + params 一起合并进 opencode.jsonc，重启宿主生效
    const { params, modelsByProvider } = payload ?? {}
    let keys = {}
    try {
      const secret = require('./secret.cjs')
      keys = secret.getAllApiKeys()
    } catch {}
    const changed = syncOpenCodeConfig(keys, params, modelsByProvider)
    if (changed && host) { await stopHost(); await ensureHost() }
    return { ok: true }
  })
}

module.exports = { register, ensureHost, stopHost, syncOpenCodeConfig }
