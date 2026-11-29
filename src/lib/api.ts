// 暇客 — API 便捷方法
// 聊天流量经 EngineClient（opencode-v2 进程内宿主，不经 HTTP）；本地设置通过 IPC

import { getEngine } from '@/lib/engine'
import { isElectron, getAPI } from './ipc'
import { loadAllApiKeys } from './secret'
import { log } from './logger'

/**
 * 连接内核（opencode-v2 SDK 宿主，主进程 ensureHost）
 * 连接前先把本地加密存储的全部 Key 同步进内核配置（~/.config/opencode/opencode.jsonc）。
 * 非阻塞语义已收敛：等待宿主就绪（超时 20s），失败返回 false 露出配置引导。
 */
export async function connectToServer(): Promise<boolean> {
  if (!isElectron()) {
    log.info('[API] Not in Electron, skipping server connection')
    return false
  }

  log.info('[API] opencode-v2 engine — ensuring SDK host...')
  try {
    const keys = await loadAllApiKeys()
    for (const [providerId, apiKey] of Object.entries(keys)) {
      if (!apiKey || !apiKey.trim()) continue
      try {
        await getEngine().setAuth(providerId, apiKey)
        log.info(`[API] Synced key for ${providerId} to opencode config`)
      } catch (e) {
        log.warn(`[API] Sync key for ${providerId} failed:`, e)
      }
    }
  } catch (e) {
    log.warn('[API] key sync to opencode config failed:', e)
  }

  getEngine().connect({})
  await waitForConnection(20000)
  if (getEngine().isConnected) {
    log.info('[API] opencode-v2 host ready')
    // v2 分支没有轮询健康检查，成功即置 ready —— 否则 store 永远停在 initializing/disconnected
    try {
      const { useChatStore } = await import('@/stores/chatStore')
      useChatStore.getState().setServerState({
        status: 'ready',
        port: 0,
        password: '',
        mode: 'opencode-v2',
      })
    } catch (e) { log.warn('[API] sync serverState ready failed:', e) }
    return true
  }
  log.error('[API] opencode-v2 host failed to start within timeout')
  return false
}

function waitForConnection(timeoutMs: number): Promise<void> {
  return new Promise((resolve) => {
    const start = Date.now()
    const check = () => {
      if (getEngine().isConnected) { resolve(); return }
      if (Date.now() - start > timeoutMs) { resolve(); return }
      setTimeout(check, 100)
    }
    check()
  })
}

// === 本地设置便捷方法 ===

export const settings = {
  get: (key: string) => isElectron() ? getAPI().settings.get(key) : Promise.resolve(null),
  set: (key: string, value: string) => isElectron() ? getAPI().settings.set(key, value) : Promise.resolve(),
}

// 窗口关闭时断开连接（宿主生命周期由主进程 cleanupAll 管理）
if (typeof window !== 'undefined') {
  window.addEventListener('beforeunload', () => {
    try { getEngine().disconnect() } catch {}
  })
}
