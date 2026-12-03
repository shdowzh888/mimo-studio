// MCP 服务器视图 — 读写 opencode.jsonc 的 mcp 字段（内核真正加载的那份配置）
// 数据源：主进程 engine:mcp:* IPC；headers / environment 的值留在主进程，渲染层只拿到布尔位

import { useState, useEffect, useCallback } from 'react'
import { isElectron, getAPI } from '@/lib/ipc'
import { Plug, Plus, Trash2, RefreshCw } from 'lucide-react'
import Button from '@/components/ui/Button'
import Modal from '@/components/ui/Modal'
import Input from '@/components/ui/Input'
import StatusDot from '@/components/ui/StatusDot'
import EmptyHint from '@/components/ui/EmptyHint'
import { useUIStore } from '@/stores/uiStore'
import type { McpServerConfig } from '@/lib/mimoTypes'

export default function McpView() {
  const addToast = useUIStore((s) => s.addToast)
  const [servers, setServers] = useState<McpServerConfig[]>([])
  const [configPath, setConfigPath] = useState('')
  const [loading, setLoading] = useState(true)
  const [busyName, setBusyName] = useState<string | null>(null)
  const [confirmName, setConfirmName] = useState<string | null>(null)
  const [addModalOpen, setAddModalOpen] = useState(false)

  // Form state
  const [formName, setFormName] = useState('')
  const [formType, setFormType] = useState<'local' | 'remote'>('local')
  const [formCommand, setFormCommand] = useState('')
  const [formUrl, setFormUrl] = useState('')

  // silent：保存后的回读不闪「加载中」，避免列表看起来像没刷新
  const loadServers = useCallback(async (silent = false) => {
    if (!isElectron()) {
      setLoading(false)
      return
    }
    if (!silent) setLoading(true)
    try {
      const r = await getAPI().engine.mcpList()
      if (r.ok) {
        setServers(r.servers ?? [])
        setConfigPath(r.path ?? '')
      } else {
        addToast(r.error ?? '读取 MCP 配置失败', 'error')
      }
    } catch (e) {
      addToast(e instanceof Error ? e.message : '读取 MCP 配置失败', 'error')
    }
    if (!silent) setLoading(false)
  }, [addToast])

  useEffect(() => {
    loadServers()
  }, [loadServers])

  const handleAdd = async () => {
    if (!isElectron()) return
    const name = formName.trim()
    if (!name) return
    setBusyName(name)
    try {
      const r = await getAPI().engine.mcpSave({
        name,
        type: formType,
        command: formType === 'local' ? formCommand : undefined,
        url: formType === 'remote' ? formUrl : undefined,
        enabled: true,
      })
      if (!r.ok) {
        addToast(r.error ?? '添加失败', 'error')
        return
      }
      setAddModalOpen(false)
      setFormName('')
      setFormCommand('')
      setFormUrl('')
      addToast(r.restarted ? '已写入 ' + name + '，内核已重启生效' : '已写入 ' + name, 'success')
    } catch (e) {
      addToast(e instanceof Error ? e.message : '添加失败', 'error')
    } finally {
      setBusyName(null)
      // 无论成败都回读配置文件：保存会重启内核，IPC 回复可能丢失，列表不能停在旧状态
      await loadServers(true)
    }
  }

  const handleToggle = async (server: McpServerConfig) => {
    if (!isElectron()) return
    setBusyName(server.name)
    try {
      const r = await getAPI().engine.mcpSave({ name: server.name, enabled: !server.enabled })
      if (!r.ok) {
        addToast(r.error ?? '切换失败', 'error')
        return
      }
      const verb = server.enabled ? ' 已停用' : ' 已启用'
      addToast(server.name + verb + (r.restarted ? '，内核已重启生效' : ''), 'success')
    } catch (e) {
      addToast(e instanceof Error ? e.message : '切换失败', 'error')
    } finally {
      setBusyName(null)
      await loadServers(true)
    }
  }

  const handleDelete = async (server: McpServerConfig) => {
    if (!isElectron()) return
    setBusyName(server.name)
    try {
      const r = await getAPI().engine.mcpRemove(server.name)
      if (!r.ok) {
        addToast(r.error ?? '删除失败', 'error')
        return
      }
      setConfirmName(null)
      addToast('已删除 ' + server.name + (r.restarted ? '，内核已重启生效' : ''), 'success')
    } catch (e) {
      addToast(e instanceof Error ? e.message : '删除失败', 'error')
    } finally {
      setBusyName(null)
      await loadServers(true)
    }
  }

  const target = (s: McpServerConfig) => (s.type === 'local' ? (s.command ?? []).join(' ') : s.url ?? '')

  return (
    <div className='flex flex-col h-full'>
      {/* 工具栏 */}
      <div className='shrink-0 flex items-center justify-between px-3 h-11 border-b border-mc-border-subtle no-drag'>
        <div className='flex items-center gap-2'>
          <Plug size={14} className='text-mc-text-muted' />
          <span className='text-xs font-medium text-mc-text'>MCP 服务器</span>
        </div>
        <div className='flex items-center gap-2'>
          <span className='text-2xs text-mc-text-muted bg-mc-elevated px-1.5 py-0.5 rounded'>opencode.jsonc</span>
          <Button variant='ghost' size='sm' icon={<RefreshCw size={12} />} onClick={() => loadServers()}>
            刷新
          </Button>
          <Button variant='ghost' size='sm' icon={<Plus size={12} />} onClick={() => setAddModalOpen(true)}>
            添加
          </Button>
        </div>
      </div>

      {/* 配置来源说明 */}
      <div className='px-4 py-2 border-b border-mc-border-subtle/50 bg-mc-elevated/40'>
        <p className='text-2xs text-mc-text-muted'>
          配置写入 <span className='font-mono'>{configPath || '~/.config/opencode/opencode.jsonc'}</span>
          ，由 OpenCode 内核加载；保存或删除后会自动重启内核生效。环境变量与请求头等密钥字段请直接编辑该文件，本页不显示其内容。
        </p>
      </div>

      {/* Server list */}
      <div className='flex-1 overflow-y-auto p-4'>
        {loading ? (
          <div className='flex items-center justify-center h-full'>
            <p className='text-xs text-mc-text-muted'>加载中...</p>
          </div>
        ) : servers.length === 0 ? (
          <EmptyHint
            icon={Plug}
            title='暂无 MCP 服务器'
            description='点击「添加」把服务器写进 opencode.jsonc 的 mcp 字段'
            action={
              <Button variant='brand' size='sm' icon={<Plus size={12} />} onClick={() => setAddModalOpen(true)}>
                添加服务器
              </Button>
            }
          />
        ) : (
          <div className='space-y-2'>
            {servers.map((server) => (
              <div key={server.name} className='mc-card p-3 flex items-center gap-3'>
                <StatusDot tone={server.enabled ? 'success' : 'muted'} />
                <div className='flex-1 min-w-0'>
                  <div className='flex items-center gap-2'>
                    <h4 className='text-xs font-medium text-mc-text truncate'>{server.name}</h4>
                    <span className='text-2xs text-mc-text-muted bg-mc-elevated px-1.5 py-0.5 rounded'>
                      {server.type === 'local' ? '本地' : '远程'}
                    </span>
                    {server.hasEnvironment && (
                      <span className='text-2xs text-mc-text-muted bg-mc-elevated px-1.5 py-0.5 rounded'>含环境变量</span>
                    )}
                    {server.hasHeaders && (
                      <span className='text-2xs text-mc-text-muted bg-mc-elevated px-1.5 py-0.5 rounded'>含请求头</span>
                    )}
                  </div>
                  <p className='text-2xs text-mc-text-muted truncate font-mono'>{target(server)}</p>
                </div>
                <button
                  onClick={() => handleToggle(server)}
                  disabled={busyName === server.name}
                  className={
                    'text-2xs px-2 py-0.5 rounded transition-colors disabled:opacity-50 ' +
                    (server.enabled
                      ? 'text-mc-text-muted bg-mc-elevated hover:bg-mc-hover'
                      : 'text-mc-success bg-mc-success/10 hover:bg-mc-success/20')
                  }
                >
                  {server.enabled ? '停用' : '启用'}
                </button>
                {confirmName === server.name ? (
                  <button
                    onClick={() => handleDelete(server)}
                    disabled={busyName === server.name}
                    className='text-2xs px-2 py-0.5 rounded text-mc-error bg-mc-error/10 hover:bg-mc-error/20 transition-colors disabled:opacity-50'
                  >
                    确认删除
                  </button>
                ) : (
                  <button
                    onClick={() => setConfirmName(server.name)}
                    className='p-1 text-mc-text-muted hover:text-mc-error transition-colors'
                    title='删除'
                  >
                    <Trash2 size={11} />
                  </button>
                )}
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Add server modal */}
      <Modal open={addModalOpen} onClose={() => setAddModalOpen(false)} title='添加 MCP 服务器'>
        <div className='space-y-4'>
          <Input
            label='名称'
            value={formName}
            onChange={(e) => setFormName(e.target.value)}
            placeholder='my-server'
          />
          <div className='space-y-1'>
            <label className='block text-xs font-medium text-mc-text-secondary'>类型</label>
            <div className='flex gap-2'>
              <button
                onClick={() => setFormType('local')}
                className={
                  'px-3 py-1.5 text-xs rounded-md transition-colors ' +
                  (formType === 'local'
                    ? 'bg-mc-bg-active text-mc-brand-text font-medium'
                    : 'text-mc-text-muted hover:bg-mc-hover')
                }
              >
                本地（命令）
              </button>
              <button
                onClick={() => setFormType('remote')}
                className={
                  'px-3 py-1.5 text-xs rounded-md transition-colors ' +
                  (formType === 'remote'
                    ? 'bg-mc-bg-active text-mc-brand-text font-medium'
                    : 'text-mc-text-muted hover:bg-mc-hover')
                }
              >
                远程（URL）
              </button>
            </div>
          </div>
          {formType === 'local' ? (
            <Input
              label='命令'
              value={formCommand}
              onChange={(e) => setFormCommand(e.target.value)}
              placeholder='npx -y @some/mcp-server'
            />
          ) : (
            <Input
              label='URL'
              value={formUrl}
              onChange={(e) => setFormUrl(e.target.value)}
              placeholder='http://localhost:3000/mcp'
            />
          )}
          <p className='text-2xs text-mc-text-muted'>
            需要环境变量或请求头时，添加后直接编辑 opencode.jsonc 补全 —— 本页不展示也不改动这些字段。
          </p>
          <div className='flex justify-end gap-2'>
            <Button variant='ghost' size='sm' onClick={() => setAddModalOpen(false)}>
              取消
            </Button>
            <Button variant='brand' size='sm' onClick={handleAdd} disabled={!formName.trim()}>
              添加
            </Button>
          </div>
        </div>
      </Modal>
    </div>
  )
}
