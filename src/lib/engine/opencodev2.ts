// OpenCode v2 内核适配器（@opencode/sdk 进程内宿主，IPC 桥接）
//
// 主进程持有 SDK 宿主（opencodeHost.cjs），本适配器把 EngineClient 接口
// 翻译成 engine:* IPC 调用；内核事件经主进程翻译成应用归一化词表后
// 通过 'engine:event' 频道回流，本类按 MimoClient 相同的分发模式派发。
//
// 已知限制（P2 阶段）：
// - 终端 PTY：v2 SDK 侧接口形态未定，暂时抛不支持
// - 图片/文件附件的 prompt：v2 files 参数形状待定，暂只传文本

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

  async getMessages(sessionID: string, _opts?: { limit?: number; before?: string }): Promise<MessageWithParts[]> {
    const msgs = await this.api().sessionMessages(sessionID)
    return (Array.isArray(msgs) ? msgs : []).map((m: any) => ({
      info: {
        id: m.id,
        sessionID: m.sessionID ?? sessionID,
        role: m.type === 'user' ? 'user' : m.type === 'assistant' ? 'assistant' : (m.role ?? 'assistant'),
        time: m.time ?? { created: Date.now() },
        agent: m.agent ?? 'build',
        model: m.model ?? { providerID: '', modelID: '' },
        tokens: m.tokens,
        cost: m.cost,
      },
      parts: Array.isArray(m.parts) ? m.parts : [],
    }))
  }

  async sendMessage(sessionID: string, parts: PartInput[], opts?: EngineSendMessageOptions): Promise<void> {
    // v2 prompt 直接收 text —— v1 的 parts 数组取文本拼接（图片/文件附件暂不支持）
    const text = parts
      .map((p: any) => (p.type === 'text' ? p.text : ''))
      .filter(Boolean)
      .join('\n')
    await this.api().sessionPrompt({
      sessionID,
      text,
      model: opts?.model ? { providerID: opts.model.providerID, modelID: opts.model.modelID } : undefined,
    })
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
    throw new Error('终端 PTY 在 opencode-v2 引擎下暂不可用（请切换 mimocode 内核）')
  }

  async createPty(_opts?: { shell?: string; cwd?: string; env?: Record<string, string> }): Promise<{ id: string }> {
    throw new Error('终端 PTY 在 opencode-v2 引擎下暂不可用（请切换 mimocode 内核）')
  }

  connectPty(_ptyID: string): WebSocket {
    throw new Error('终端 PTY 在 opencode-v2 引擎下暂不可用（请切换 mimocode 内核）')
  }

  async deletePty(_ptyID: string): Promise<void> {
    throw new Error('终端 PTY 在 opencode-v2 引擎下暂不可用（请切换 mimocode 内核）')
  }

  // === Auth API ===

  async setAuth(providerID: string, apiKey: string): Promise<void> {
    await this.api().setAuth(providerID, apiKey)
    // 配置文件变更需要重建宿主才能让 provider 生效（host 侧已处理），重标连接状态
    this.connected = false
    this.notify(false)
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
