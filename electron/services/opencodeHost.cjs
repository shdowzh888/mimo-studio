// OpenCode v2 内核宿主（主进程）
// @opencode/sdk 进程内嵌入：无端口、无子进程，事件经 IPC 桥接到渲染层。
//
// 架构要点：
// 1. SDK 是 ESM-only，主进程是 CJS —— 通过动态 import() 加载
// 2. 事件泵：v2 事件 → 翻译成应用归一化词表（SSEHandlerMap 的契约）→ webContents.send
// 3. 凭据：v2 运行时从 ~/.config/opencode/opencode.jsonc 读 provider 配置
//    （实测 PUT /auth 写 auth.json 的方式在 v2 无效），因此 setAuth 走配置文件合并
// 4. 退出清理挂在 cleanupAll（停宿主 + 关 DB）

const { ipcMain, BrowserWindow, app } = require('electron')
const fs = require('fs')
const path = require('path')
const mcpConfig = require('./mcpConfig.cjs')
const opencodeConfig = require('./opencodeConfig.cjs')
const opencodeEvents = require('./opencodeEvents.cjs')

// === 状态 ===
let host = null              // OpenCode SDK 实例
let hostStarting = null      // 防并发创建的 promise
let eventUnsub = null      // 事件订阅退订句柄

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

// === 凭据 / 模型参数 → opencode v2 配置文件 ===
// 合并与写盘逻辑在 opencodeConfig.cjs（纯逻辑、可单测）：jsonc-parser 只改变化的节点，用户手写注释原样保留；
// 无实际变化不写盘。返回 { ok, changed, error } —— changed=false 同时意味着「不用重启宿主」
function syncOpenCodeConfig(keys, params, modelsByProvider) {
  const r = opencodeConfig.syncProviderConfig(keys, params, modelsByProvider)
  if (!r.ok) debugError('[engine] opencode config sync failed:', r.error)
  else if (r.changed) debugLog(`[engine] opencode config synced (${Object.keys(keys || {}).length} provider key(s))`)
  else debugLog('[engine] opencode config 无变化，跳过写盘（保留用户注释）')
  return r
}

// === v2 事件 → 应用归一化词表 ===
// 翻译逻辑在 opencodeEvents.cjs（纯逻辑、可单测）：只转发信号类事件（收尾 / 失败 / 权限 / 重命名 / 删除），
// 消息内容由渲染层轮询 message.list 取得 —— 两条路不走同一种内容，避免重复出文出卡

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
        // 单条事件翻译出错不能拖垮事件泵（否则整个宿主会被自愈逻辑重建）
        let payloads = []
        try {
          payloads = opencodeEvents.translateEvent(ev)
        } catch (e) {
          debugError('[engine] event translate error:', e.message)
        }
        for (const payload of payloads) emit(payload)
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
    // v2 的 session.update 没有返回值（契约是 void）：对 undefined 取 .data 会让重命名必报 TypeError
    // （历史缺陷），所以写完回读一次，把最新信息交给渲染层
    await host.session.update({ sessionID, ...data })
    const r = await host.session.get({ sessionID })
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
    // v2 的答复字段名是 decision（不是 reply）—— 名字对不上会被 SDK 的入参校验拒掉
    await host.permission.reply({ sessionID, requestID, decision: reply, message })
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
    const r = syncOpenCodeConfig(keys)
    if (!r.ok) return { ok: false, error: r.error }
    if (r.changed && host) { await stopHost(); await ensureHost() }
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
    const r = syncOpenCodeConfig(keys, params, modelsByProvider)
    if (!r.ok) return { ok: false, error: r.error }
    if (r.changed && host) { await stopHost(); await ensureHost() }
    return { ok: true }
  })
}

module.exports = { register, ensureHost, stopHost, syncOpenCodeConfig }
