// OpenCode v2 内核适配器（@opencode/sdk 进程内宿主，IPC 桥接）
//
// 主进程持有 SDK 宿主（opencodeHost.cjs），本适配器把 EngineClient 接口
// 翻译成 engine:* IPC 调用；内核事件经主进程翻译成应用归一化词表后
// 通过 'engine:event' 频道回流，本类按 MimoClient 相同的分发模式派发。
//
// 已知限制：
// - 终端 PTY：v2 SDK 侧未接入，调用抛不支持（主进程本地 shell 终端 IPC 也已随单内核收敛删除）
// - 附件：prompt 的 files 参数已接通（data: / file: URL）；回读时把消息的 files[] 映射成 file part

import type { EngineClient, EngineConnectOptions, EngineSendMessageOptions } from './types'
import type {
  SessionInfo,
  MessageWithParts,
  PartInput,
  SkillInfo,
  FileDiff,
  AgentInfo,
  ProviderInfo,
  HealthResponse,
  PermissionReply,
  GlobalSSEEvent,
  SSEEventPayload,
} from '../mimoTypes'
import { getAPI, isElectron } from '../ipc'

type EventHandler = (payload: SSEEventPayload, event: GlobalSSEEvent) => void

function mapSession(s: any): SessionInfo {
  if (!s || typeof s !== 'object') return s
  return {
    id: s.id,
    slug: s.slug ?? s.id,
    projectID: s.projectID ?? '',
    workspaceID: s.workspaceID,
    directory: s.directory ?? '',
    parentID: s.parentID,
    title: s.title ?? s.name ?? '',
    version: s.version ?? '',
    time: s.time ?? { created: Date.now(), updated: Date.now() },
    share: s.share,
    summary: s.summary,
    revert: s.revert,
  }
}

export class OpencodeV2Engine implements EngineClient {
  private connected = false
  private handlers = new Map<string, Set<EventHandler>>()
  private wildcardHandlers = new Set<EventHandler>()
  private connectionChangeHandlers = new Set<(connected: boolean) => void>()
  private eventBridgeInstalled = false

  private api() {
    if (!isElectron()) throw new Error('opencode-v2 引擎仅在 Electron 环境可用')
    return getAPI().engine
  }

  // === 事件分发（与 MimoClient 相同的模式）===

  private dispatch(payload: SSEEventPayload) {
    if (!payload?.type) return
    const typeHandlers = this.handlers.get(payload.type)
    if (typeHandlers) {
      for (const h of typeHandlers) {
        try { h(payload, { payload } as GlobalSSEEvent) } catch (e) { console.error('[OpencodeV2] handler error:', e) }
      }
    }
    for (const h of this.wildcardHandlers) {
      try { h(payload, { payload } as GlobalSSEEvent) } catch (e) { console.error('[OpencodeV2] wildcard error:', e) }
    }
  }

  private installEventBridge() {
    if (this.eventBridgeInstalled || !isElectron()) return
    this.eventBridgeInstalled = true
    getAPI().engine.onEvent((payload) => {
      try { this.dispatch(payload as SSEEventPayload) } catch (e) { console.error('[OpencodeV2] event dispatch error:', e) }
    })
  }

  // === 生命周期 ===

  connect(opts: EngineConnectOptions, onConnectionChange?: (connected: boolean) => void): () => void {
    this.installEventBridge()
    let unsub: (() => void) | undefined
    if (onConnectionChange) {
      this.connectionChangeHandlers.add(onConnectionChange)
      unsub = () => this.connectionChangeHandlers.delete(onConnectionChange)
    }
    this.api().ensureHost()
      .then((r) => {
        if (!r.ok) {
          console.error('[OpencodeV2] host 启动失败:', r.error)
          this.connected = false
          this.notify(false)
          return
        }
        this.connected = true
        this.notify(true)
      })
      .catch((e) => {
        console.error('[OpencodeV2] connect error:', e)
        this.connected = false
        this.notify(false)
      })
    return unsub || (() => {})
  }

  disconnect() {
    // 宿主是应用级单例，disconnect 只断开"连接"语义，不杀宿主
    this.connected = false
    this.handlers.clear()
    this.wildcardHandlers.clear()
  }

  private notify(connected: boolean) {
    for (const h of this.connectionChangeHandlers) {
      try { h(connected) } catch (e) { console.error('[OpencodeV2] connect handler error:', e) }
    }
  }

  get isConnected() {
    return this.connected
  }

  get serverUrl() {
    return 'opencode-sdk://in-process'
  }

  onConnectionChange(cb: (connected: boolean) => void): () => void {
    this.connectionChangeHandlers.add(cb)
    return () => this.connectionChangeHandlers.delete(cb)
  }

  // === 事件订阅 ===

  on(eventType: string, handler: EventHandler): () => void {
    if (eventType === '*') {
      this.wildcardHandlers.add(handler)
      return () => this.wildcardHandlers.delete(handler)
    }
    let set = this.handlers.get(eventType)
    if (!set) {
      set = new Set()
      this.handlers.set(eventType, set)
    }
    set.add(handler)
    return () => {
      set!.delete(handler)
      if (set!.size === 0) this.handlers.delete(eventType)
    }
  }

  // === Session API ===

  async listSessions(): Promise<SessionInfo[]> {
    const list = await this.api().sessionList()
    return (Array.isArray(list) ? list : []).map(mapSession)
  }

  async createSession(opts?: { title?: string; parentID?: string }): Promise<SessionInfo> {
    return mapSession(await this.api().sessionCreate({ title: opts?.title, parentID: opts?.parentID }))
  }

  async getSession(sessionID: string): Promise<SessionInfo> {
    return mapSession(await this.api().sessionGet(sessionID))
  }

  async updateSession(sessionID: string, data: { title?: string }): Promise<SessionInfo> {
    return mapSession(await this.api().sessionUpdate(sessionID, { title: data?.title }))
  }

  async deleteSession(sessionID: string): Promise<void> {
    await this.api().sessionDelete(sessionID)
  }

  // === Message / Prompt API ===

  // v2 message 形状 = { id, type: 'user'|'assistant'|'idle'|'model-switched', time, agent,
  //   model: {id, providerID}, content: [{type:'text'|..., text}] } —— 注意是 content 不是 v1 的 parts
  private mapV2Message(m: any, sessionID: string): MessageWithParts | null {
    if (!m || (m.type !== 'user' && m.type !== 'assistant')) return null
    // v2 的 user 消息文本直接在 m.text（无 content/payload），assistant 的产出在 content[]
    const content = (m.content ?? []).length
      ? m.content
      : m.type === 'user' && m.text
        ? [{ type: 'text', text: m.text }]
        : []
    const parts = content
      .map((c: any) => {
        if (c?.type === 'text') return { type: 'text', text: c.text ?? '' }
        if (c?.type === 'reasoning' || c?.type === 'thinking') return { type: 'reasoning', text: c.text ?? c.thinking ?? '' }
        return null
      })
      .filter(Boolean)
      .map((p: any, i: number) => ({ ...p, id: `${m.id}-${i}`, messageID: m.id })) as any[]

    // 附件不在 content 里，而在消息的 files[] 上（v2 Session.Message.files）：
    //   { data, mime, source: { type:'inline' } | { type:'uri', uri }, name?, description? }
    //   experimental-media-uri 变体没有 data，只有 { mime, source, name }，靠 source.uri 引用
    const fileParts = (Array.isArray(m.files) ? m.files : [])
      .map((f: any, i: number) => {
        const mime = typeof f?.mime === 'string' ? f.mime : 'application/octet-stream'
        const data = typeof f?.data === 'string' ? f.data : ''
        const srcUri = typeof f?.source?.uri === 'string' ? f.source.uri : ''
        // data 承载 URI（data: / file: / media: ref）；裸 base64 补 data URL 前缀
        const url = data ? (/^(data|file|media):/i.test(data) ? data : `data:${mime};base64,${data}`) : srcUri
        if (!url) return null
        return {
          type: 'file',
          mime,
          url,
          filename: typeof f?.name === 'string' ? f.name : undefined,
          id: `${m.id}-file-${i}`,
          messageID: m.id,
        }
      })
      .filter(Boolean) as any[]
    return {
      info: {
        id: m.id,
        sessionID,
        role: m.type,
        time: {
          created: m.time?.created ?? Date.now(),
          ...(m.time?.completed ? { completed: m.time.completed } : {}),
        },
        agent: m.agent ?? 'build',
        model: m.model ? { providerID: m.model.providerID ?? '', modelID: m.model.id ?? '' } : { providerID: '', modelID: '' },
        tokens: m.tokens,
        cost: m.cost,
      },
      parts: [...fileParts, ...parts],
    } as unknown as MessageWithParts
  }

  async getMessages(sessionID: string, _opts?: { limit?: number; before?: string }): Promise<MessageWithParts[]> {
    const msgs = await this.api().sessionMessages(sessionID)
    // 内核列表按新→旧返回，UI 需要旧→新渲染
    const list = (Array.isArray(msgs) ? msgs : [])
      .slice()
      .sort((a: any, b: any) => (a.time?.created ?? 0) - (b.time?.created ?? 0))
    return list.map((m: any) => this.mapV2Message(m, sessionID)).filter(Boolean) as MessageWithParts[]
  }

  // 内嵌宿主的事件流不投递 message 事件（实测 2.4.2：系统事件正常、message 全缺）——
  // 发送后主动轮询 message.list，把渲染所需事件按既有契约补发（part id 稳定 → 覆盖式幂等）
  private polling = new Set<string>()

  private async pollMessages(sessionID: string): Promise<void> {
    console.log(`[OpencodeV2] poll start ${sessionID}`)
    for (let i = 0; i < 200; i++) {
      await new Promise(r => setTimeout(r, 1500))
      try {
        const msgs = await this.api().sessionMessages(sessionID)
        // 内核列表按新→旧返回，必须按时间正序派发，否则 store 顺序颠倒（聊天顺序反转）
        const list = (Array.isArray(msgs) ? msgs : [])
          .slice()
          .sort((a: any, b: any) => (a.time?.created ?? 0) - (b.time?.created ?? 0))
        const mapped = list.map((m: any) => this.mapV2Message(m, sessionID)).filter(Boolean) as MessageWithParts[]
        for (const mm of mapped) {
          // SSEEventPayload 的字面量联合没收录 session.idle，运行时 handler 已注册 —— 此处按 any 派发
          this.dispatch({ type: 'message.updated', properties: { sessionID, info: mm.info } } as any)
          for (const p of mm.parts) {
            this.dispatch({ type: 'message.part.updated', properties: { sessionID, part: p } } as any)
          }
        }
        const idleRow = list.find((m: any) => m.type === 'idle')
        if (idleRow) {
          console.log(`[OpencodeV2] poll idle @${i}, outcome:`, idleRow.outcome)
          this.dispatch({ type: 'session.idle', properties: { sessionID } } as any)
          break
        }
      } catch (e) {
        console.warn(`[OpencodeV2] poll tick ${i} error:`, (e as any)?.message)
      }
    }
    this.polling.delete(sessionID)
    console.log(`[OpencodeV2] poll end ${sessionID}`)
  }

  async sendMessage(sessionID: string, parts: PartInput[], opts?: EngineSendMessageOptions): Promise<void> {
    // v2 prompt 收 text + files：text part 拼成正文；file part（data: 内联图片 / file:// 路径）
    // 映射成 SDK 的 files 数组（uri 必填，name 可选）。此前只取 text，附件被静默丢弃。
    const text = parts
      .map((p: any) => (p.type === 'text' ? p.text : ''))
      .filter(Boolean)
      .join('\n')
    const files = parts
      .filter((p: any) => p.type === 'file' && typeof p.url === 'string' && p.url.length > 0)
      .map((p: any) => ({ uri: p.url as string, name: typeof p.filename === 'string' ? p.filename : undefined }))
    await this.api().sessionPrompt({
      sessionID,
      text,
      files: files.length > 0 ? files : undefined,
      model: opts?.model ? { providerID: opts.model.providerID, modelID: opts.model.modelID } : undefined,
    })
    console.log(`[OpencodeV2] prompt committed ${sessionID}`)
    // prompt 返回即用户消息已提交；assistant 回复靠轮询补齐
    if (!this.polling.has(sessionID)) {
      this.polling.add(sessionID)
      void this.pollMessages(sessionID)
    }
  }

  async abortSession(sessionID: string): Promise<void> {
    await this.api().sessionAbort(sessionID)
  }

  // === Permission API ===

  async replyPermission(sessionID: string, permissionID: string, reply: PermissionReply, message?: string): Promise<void> {
    await this.api().permissionReply({ sessionID, requestID: permissionID, reply, message })
  }

  // === Skill API ===

  async listSkills(): Promise<SkillInfo[]> {
    const r = await this.api().skills()
    return (Array.isArray(r) ? r : []) as SkillInfo[]
  }

  // === Diff API ===

  async getSessionDiff(_sessionID: string, _messageID?: string): Promise<FileDiff[]> {
    // v2 的 diff 在 /api/vcs/diff，接入待 P3+；暂返回空
    return []
  }

  // === Agent / Provider API ===

  async listAgents(): Promise<AgentInfo[]> {
    return []
  }

  async listProviders(): Promise<ProviderInfo[]> {
    const r = await this.api().providers()
    return (Array.isArray(r) ? r : []) as ProviderInfo[]
  }

  // === PTY（终端）API ===

  async listPtys(): Promise<any[]> {
    throw new Error('终端 PTY 在当前内核（opencode-v2）下不可用')
  }

  async createPty(_opts?: { shell?: string; cwd?: string; env?: Record<string, string> }): Promise<{ id: string }> {
    throw new Error('终端 PTY 在当前内核（opencode-v2）下不可用')
  }

  connectPty(_ptyID: string): WebSocket {
    throw new Error('终端 PTY 在当前内核（opencode-v2）下不可用')
  }

  async deletePty(_ptyID: string): Promise<void> {
    throw new Error('终端 PTY 在当前内核（opencode-v2）下不可用')
  }

  // === Auth API ===

  async setAuth(providerID: string, apiKey: string): Promise<void> {
    // host 侧按配置变化决定是否重启（无变化不重启）——这里不能再 notify(false)，
    // 否则启动期 connectToServer 的 setAuth 循环会把 store 反复打回 disconnected（离线横幅误报的根源）
    await this.api().setAuth(providerID, apiKey)
  }

  async removeAuth(providerID: string): Promise<void> {
    await this.api().setAuth(providerID, '')
  }

  // === Health ===

  async health(): Promise<HealthResponse> {
    const r = await this.api().ensureHost()
    return { healthy: r.ok === true } as HealthResponse
  }

  async isAvailable(): Promise<boolean> {
    if (!isElectron()) return false
    try {
      const r = await this.api().ensureHost()
      return r.ok === true
    } catch {
      return false
    }
  }
}
