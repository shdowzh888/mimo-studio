// opencode-v2 内核事件 → 应用归一化事件（纯函数，可单测）
//
// v2 事件信封 = { id, created, type, location?, data, durable? }，载荷在 data 下 —— 不是 v1 SSE 的
// properties。历史版本按 properties 取载荷，取不到就静默丢弃，结果除 server.connected（不需要载荷）
// 外全部丢失：权限弹窗、错误提示、收尾信号都到不了渲染层（2026-12-05 真机抓包定位）。
//
// 这里只转发「信号类」事件，消息内容（文本 / 推理 / 工具条目）一律由渲染层轮询 message.list：
// 轮询回放的是整条消息快照，流式 delta 用的是另一套 part id，两条路同时走会重复出文 / 出卡。
// 信号类事件是轮询拿不到、或者拿得不及时的：
//   - 忙态：execution.started（界面出停止按钮）
//   - 收尾：权限被拒后内核只发 session.execution.interrupted(reason=shutdown)，不落 idle 行
//   - 失败：execution.failed 要立刻把错误摆给用户
//   - 权限问答：permission.asked / replied
//   - 会话重命名 / 删除
//
// 下方事件形状都来自 @opencode/schema 2.4.x 的定义 + 真机抓包，单测用真实样本覆盖。

function normalizeError(e) {
  if (!e || typeof e !== 'object') return { name: 'Error', message: String(e ?? 'Unknown error'), data: { message: String(e ?? 'Unknown error') } }
  const message = e.message ?? e.data?.message ?? 'Unknown error'
  return { name: e.type ?? e.name ?? 'Error', message, data: { ...(e.data ?? e), message } }
}

// v2 权限请求（{ id, sessionID, action, resources, save?, metadata?, source?, message? }）
// → 界面用的 PermissionRequest（{ id, sessionID, permission, patterns, metadata, always, tool? }）
function toPermissionRequest(data) {
  const { id, sessionID } = data
  if (typeof id !== 'string' || typeof sessionID !== 'string') return null
  const strings = (v) => (Array.isArray(v) ? v.filter((x) => typeof x === 'string') : [])
  const source = data.source?.type === 'tool' ? data.source : undefined
  const req = {
    id,
    sessionID,
    permission: typeof data.action === 'string' ? data.action : 'unknown',
    patterns: strings(data.resources),
    metadata: data.metadata && typeof data.metadata === 'object' ? data.metadata : {},
    always: strings(data.save),
  }
  if (source) req.tool = { messageID: source.messageID, callID: source.id }
  return req
}

/**
 * 一条 v2 事件 → 0..n 条应用事件（properties 形状与 sseHandlers 的契约一致）
 * 不转发的事件返回空数组
 */
function translateEvent(ev) {
  const out = []
  if (!ev || typeof ev !== 'object') return out
  const t = typeof ev.type === 'string' ? ev.type : ''
  // v2 载荷在 data；兼容 properties.data / properties 两种旧写法
  const data = ev.data ?? ev.properties?.data ?? ev.properties ?? {}
  const sessionID = typeof data.sessionID === 'string' ? data.sessionID : undefined

  switch (t) {
    case 'server.connected': {
      // v1 流程依赖此事件驱动 pollUntilReady（→ ready 状态），必须透传
      out.push({ type: t, properties: {} })
      break
    }
    case 'session.renamed': {
      // 只带内核给了的字段：time 缺省时不编造，免得覆盖列表里的真实时间
      if (sessionID && typeof data.title === 'string') {
        out.push({ type: 'session.updated', properties: { info: { id: sessionID, title: data.title } } })
      }
      break
    }
    case 'session.deleted': {
      if (sessionID) out.push({ type: t, properties: { sessionID } })
      break
    }
    case 'session.execution.started': {
      // 内核开始执行 → 界面进入忙态（出停止按钮、禁用发送）。Agent 模式下没有别的地方会置忙：
      // 这条事件丢了的话，整轮对话里界面都是空闲相，既停不了也能重复发送
      if (sessionID) out.push({ type: 'session.status', properties: { sessionID, status: { type: 'busy' } } })
      break
    }
    case 'session.execution.succeeded':
    case 'session.execution.interrupted':
    case 'session.idle': {
      // 本轮结束的信号。不直接发 session.idle 给界面：界面收到就置空闲，而最后一段内容要等轮询补齐，
      // 由引擎补齐后再发 session.idle（见 src/lib/engine/opencodev2.ts 的 pollMessages）
      if (sessionID) out.push({ type: 'session.turn.done', properties: { sessionID } })
      break
    }
    case 'session.execution.failed':
    case 'session.error': {
      if (sessionID) {
        out.push({ type: 'session.turn.done', properties: { sessionID } })
        out.push({ type: 'session.error', properties: { sessionID, error: normalizeError(data.error ?? data) } })
      }
      break
    }
    case 'permission.asked': {
      const req = toPermissionRequest(data)
      if (req) out.push({ type: t, properties: req })
      break
    }
    case 'permission.replied': {
      const requestID = typeof data.requestID === 'string' ? data.requestID : data.id
      if (sessionID && typeof requestID === 'string') out.push({ type: t, properties: { sessionID, requestID } })
      break
    }
    default:
      // 其余（文本 / 推理 / 工具 / 用量等）走轮询，静默丢弃
      break
  }
  return out
}

module.exports = { translateEvent, normalizeError }
