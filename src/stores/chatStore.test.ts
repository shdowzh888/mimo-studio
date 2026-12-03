// chatStore.sendMessage fallback 决策测试
// 不跑真正的 API，只验证路由逻辑 + 状态变更

import { describe, it, expect, vi, beforeEach } from 'vitest'

// mock 掉所有外部依赖
// 内核：chatStore/chatFlow 走 getEngine()。此前这里 mock 的是已删除的 mimoClient，
// 断言恒真、agent 路径零覆盖 —— 现在 mock 真内核，agent 分支才测得到
const engineMock = vi.hoisted(() => ({
  isConnected: false,
  createSession: vi.fn(() => Promise.resolve({ id: 'sess-1', title: 't', time: { updated: 0 } })),
  sendMessage: vi.fn(() => Promise.resolve()),
  setAuth: vi.fn(() => Promise.resolve()),
  on: vi.fn(() => () => {}),
  onConnectionChange: vi.fn(() => () => {}),
}))

vi.mock('@/lib/engine', () => ({
  getEngine: () => engineMock,
}))

vi.mock('@/lib/directChat', () => ({
  directChat: vi.fn(() => Promise.resolve()),
  getDefaultProvider: vi.fn(() => Promise.resolve({ providerId: 'openai', modelId: 'gpt-4o' })),
}))

vi.mock('@/lib/ipc', () => ({
  isElectron: vi.fn(() => true),
  getAPI: vi.fn(() => ({
    settings: { get: vi.fn(() => Promise.resolve(null)), set: vi.fn(() => Promise.resolve()) },
    secret: { getApiKey: vi.fn(() => Promise.resolve('test-key')), setApiKey: vi.fn(() => Promise.resolve()), deleteApiKey: vi.fn(() => Promise.resolve()), listApiKeyProviders: vi.fn(() => Promise.resolve(['openai'])), isEncryptionAvailable: vi.fn(() => Promise.resolve(true)) },
    files: { readMemory: vi.fn(() => Promise.resolve(null)), writeMemory: vi.fn(), readSkills: vi.fn(() => Promise.resolve([])), readSkill: vi.fn(), writeSkill: vi.fn(), deleteSkill: vi.fn() },
    native: { openDirectory: vi.fn(), openFile: vi.fn(), showItemInFolder: vi.fn() },
  })),
}))

vi.mock('@/lib/secret', () => ({
  getApiKey: vi.fn(() => Promise.resolve('test-key')),
  setApiKey: vi.fn(() => Promise.resolve()),
  deleteApiKey: vi.fn(() => Promise.resolve()),
  listApiKeyProviders: vi.fn(() => Promise.resolve(['openai'])),
  loadAllApiKeys: vi.fn(() => Promise.resolve({ openai: 'test-key' })),
  isEncryptionAvailable: vi.fn(() => Promise.resolve(true)),
}))

import { useChatStore } from '@/stores/chatStore'
import { directChat, getDefaultProvider } from '@/lib/directChat'

describe('chatStore fallback 决策', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    // 重置 store 到初始状态
    useChatStore.setState({
      serverState: { status: 'disconnected' },
      currentSessionID: null,
      currentProvider: 'openai',
      currentModel: 'gpt-4o',
      messages: {},
      sessionStatus: {},
      permissionRequests: {},
      sessionDiffs: {},
      lastError: null,
    })
  })

  it('server 未连接时走 directChat fallback', async () => {
    const state = useChatStore.getState()
    expect(state.serverState.status).toBe('disconnected')

    // sendMessage 应该走 fallback 路径
    await useChatStore.getState().sendMessage('test message')

    // directChat 应该被调用
    expect(directChat).toHaveBeenCalled()
  })

  it('空消息不触发任何调用', async () => {
    await useChatStore.getState().sendMessage('   ')
    expect(directChat).not.toHaveBeenCalled()
  })

  it('无可用 provider 时设置 lastError', async () => {
    vi.mocked(getDefaultProvider).mockResolvedValueOnce(null)
    useChatStore.setState({ currentModel: '' })

    await useChatStore.getState().sendMessage('test')

    // 应该设置了错误状态
    const state = useChatStore.getState()
    expect(state.lastError).toBeTruthy()
  })
})

describe('内核在线时的发送路径', () => {
  beforeEach(() => {
    useChatStore.setState({
      serverState: { status: 'ready', port: 0, password: '', mode: 'opencode-v2' },
      currentSessionID: 'sess-1',
      currentProvider: 'openai',
      currentModel: 'gpt-4o',
      lastError: null,
    })
    engineMock.isConnected = true
    engineMock.sendMessage.mockResolvedValue(undefined)
  })

  it('内核在线且发送成功 → 不走 directChat', async () => {
    await useChatStore.getState().sendMessage('hi')
    expect(engineMock.sendMessage).toHaveBeenCalled()
    expect(directChat).not.toHaveBeenCalled()
  })

  it('内核在线但发送失败 → 消费错误，不自动降级', async () => {
    engineMock.sendMessage.mockRejectedValueOnce(new Error('401 unauthorized'))
    await useChatStore.getState().sendMessage('hi')
    expect(directChat).not.toHaveBeenCalled()
    expect(useChatStore.getState().lastError).toContain('发送失败')
  })
})
