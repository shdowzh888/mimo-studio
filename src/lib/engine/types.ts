// EngineClient — 内核抽象层
//
// 暇客 的聊天流量全部经过这个接口。当前有两个实现：
// - mimocode：MiMo Code fork 内核（v1 方言，HTTP/SSE 直连）
// - opencode-v2：上游 OpenCode v2 内核（@opencode/sdk 进程内宿主，经 IPC 桥接）
//
// 约定：
// 1. 事件词表以本应用归一化后的 { type, properties } 为准（SSEEventPayload），
//    各实现负责把内核原生事件翻译成这个词表 —— 消费方（sseHandlers/chatFlow）不感知内核差异。
// 2. 所有方法签名与 MimoClient 现有公共面一致，这是从实际调用点反推的契约。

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

export type EventHandler = (payload: SSEEventPayload, event: GlobalSSEEvent) => void

export interface EngineConnectOptions {
  port?: number
  password?: string
}

export interface EngineSendMessageOptions {
  model?: { providerID: string; modelID: string }
  agent?: string
}

export interface EngineClient {
  // === 生命周期 ===
  connect(opts: EngineConnectOptions, onConnectionChange?: (connected: boolean) => void): () => void
  disconnect(): void
  readonly isConnected: boolean
  readonly serverUrl: string
  onConnectionChange(cb: (connected: boolean) => void): () => void

  // === 事件订阅 ===
  on(eventType: string, handler: EventHandler): () => void

  // === Session API ===
  listSessions(): Promise<SessionInfo[]>
  createSession(opts?: { title?: string; parentID?: string; contextFrom?: string }): Promise<SessionInfo>
  getSession(sessionID: string): Promise<SessionInfo>
  updateSession(sessionID: string, data: { title?: string; permission?: unknown; time?: { archived?: number } }): Promise<SessionInfo>
  deleteSession(sessionID: string): Promise<void>

  // === Message / Prompt API ===
  getMessages(sessionID: string, opts?: { limit?: number; before?: string }): Promise<MessageWithParts[]>
  sendMessage(sessionID: string, parts: PartInput[], opts?: EngineSendMessageOptions): Promise<void>
  abortSession(sessionID: string): Promise<void>

  // === Permission API ===
  replyPermission(sessionID: string, permissionID: string, reply: PermissionReply, message?: string): Promise<void>

  // === Skill API ===
  listSkills(): Promise<SkillInfo[]>

  // === Diff API ===
  getSessionDiff(sessionID: string, messageID?: string): Promise<FileDiff[]>

  // === Agent / Provider API ===
  listAgents(): Promise<AgentInfo[]>
  listProviders(): Promise<ProviderInfo[]>

  // === PTY（终端）API ===
  listPtys(): Promise<any[]>
  createPty(opts?: { shell?: string; cwd?: string; env?: Record<string, string> }): Promise<{ id: string }>
  connectPty(ptyID: string): WebSocket
  deletePty(ptyID: string): Promise<void>

  // === Auth API ===
  setAuth(providerID: string, apiKey: string): Promise<void>
  removeAuth(providerID: string): Promise<void>

  // === Health ===
  health(): Promise<HealthResponse>
  isAvailable(): Promise<boolean>
}
