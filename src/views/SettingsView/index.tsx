// 设置视图 — Phase 4 T4.1 改造
// 左侧 tab 列 + 右侧内容区；Provider 折叠卡片；主题预览放大；字号实时预览

import { useState, useEffect } from 'react'
import { isElectron, getAPI } from '@/lib/ipc'
import { safeJsonParse } from '@/lib/safeJson'
import { loadAllApiKeys, setApiKey, deleteApiKey } from '@/lib/secret'
import { Settings as SettingsIcon, Palette, Info, Shield, CheckCircle, ChevronDown, ExternalLink, Monitor, Sun, Moon } from 'lucide-react'
import { useThemeStore, type ThemeId } from '@/stores/themeStore'
import { useUIStore } from '@/stores/uiStore'
import { useChatStore, selectors } from '@/stores/chatStore'
import { PROVIDER_TEMPLATES } from '@/config/providerTemplates'
import { loadModelParams, saveModelParams, type ModelParamsMap, type ProviderParams } from '@/lib/modelParams'
import Button from '@/components/ui/Button'
import StatusDot from '@/components/ui/StatusDot'
import Spinner from '@/components/ui/Spinner'

type SettingsTab = 'appearance' | 'providers' | 'about'

export default function SettingsView() {
  const settingsTab = useUIStore((s) => s.settingsTab)
  const setSettingsTab = useUIStore((s) => s.setSettingsTab)
  const [tab, setTab] = useState<SettingsTab>(settingsTab)

  useEffect(() => { setTab(settingsTab) }, [settingsTab])

  const tabs: { id: SettingsTab; icon: typeof SettingsIcon; label: string }[] = [
    { id: 'appearance', icon: Palette, label: '外观' },
    { id: 'providers', icon: Shield, label: 'Provider' },
    { id: 'about', icon: Info, label: '关于' },
  ]

  return (
    <div className="flex flex-col h-full">
      {/* 工具栏 */}
      <div className="shrink-0 flex items-center gap-2 px-3 h-11 border-b border-mc-border-subtle no-drag">
        <SettingsIcon size={14} className="text-mc-text-muted" />
        <span className="text-xs font-medium text-mc-text">设置</span>
      </div>
      <div className="flex flex-1 min-h-0">
        {/* 左侧 tab 列 */}
        <aside className="w-40 shrink-0 border-r border-mc-border-subtle p-2 space-y-0.5">
          {tabs.map(({ id, icon: Icon, label }) => (
            <button
              key={id}
              onClick={() => { setTab(id); setSettingsTab(id) }}
              className={`w-full flex items-center gap-2 px-2.5 py-2 text-xs rounded-md transition-colors ${
                tab === id
                  ? 'bg-mc-bg-active text-mc-brand-text font-medium'
                  : 'text-mc-text-secondary hover:bg-mc-hover hover:text-mc-text'
              }`}
            >
              <Icon size={13} strokeWidth={1.5} />
              {label}
            </button>
          ))}
        </aside>
        {/* 右侧内容区 */}
        <div className="flex-1 overflow-y-auto p-6">
          {tab === 'appearance' && <AppearanceTab />}
          {tab === 'providers' && <ProvidersTab />}
          {tab === 'about' && <AboutTab />}
        </div>
      </div>
    </div>
  )
}

// === Appearance ===
function AppearanceTab() {
  const { theme, resolvedTheme, setTheme } = useThemeStore()
  const [fontSize, setFontSize] = useState(14)

  useEffect(() => {
    if (!isElectron()) return
    getAPI().settings.get('fontSize').then((val) => {
      if (val) setFontSize(parseInt(val, 10) || 14)
    })
  }, [])

  const handleFontSizeChange = async (size: number) => {
    setFontSize(size)
    if (isElectron()) await getAPI().settings.set('fontSize', String(size))
    document.documentElement.style.fontSize = `${size}px`
  }

  const themeOptions: { id: ThemeId; label: string; icon: typeof Monitor }[] = [
    { id: 'system', label: '跟随系统', icon: Monitor },
    { id: 'light', label: '浅色', icon: Sun },
    { id: 'dark', label: '深色', icon: Moon },
  ]

  return (
    <div className="max-w-xl space-y-8">
      {/* 主题 */}
      <div>
        <h3 className="text-sm font-medium text-mc-text mb-1">主题</h3>
        <p className="text-2xs text-mc-text-muted mb-4">
          当前应用：{resolvedTheme === 'dark' ? '深色' : '浅色'}
          {theme === 'system' && '（跟随系统）'}
        </p>
        <div className="inline-flex items-center gap-1 p-1 rounded-lg bg-mc-elevated border border-mc-border-subtle">
          {themeOptions.map(({ id, label, icon: Icon }) => (
            <button
              key={id}
              onClick={() => setTheme(id)}
              className={`flex items-center gap-1.5 px-3 py-1.5 text-xs rounded-md transition-all ${
                theme === id
                  ? 'bg-mc-surface text-mc-brand-text shadow-sm font-medium'
                  : 'text-mc-text-secondary hover:text-mc-text'
              }`}
              aria-pressed={theme === id}
              aria-label={label}
            >
              <Icon size={13} strokeWidth={1.5} />
              {label}
            </button>
          ))}
        </div>
      </div>

      {/* 字体大小 */}
      <div>
        <h3 className="text-sm font-medium text-mc-text mb-4">字体大小</h3>
        <div className="mc-card p-5 space-y-4">
          <div className="flex items-center justify-between">
            <span className="text-xs text-mc-text-secondary">界面字号</span>
            <span className="text-xs text-mc-brand-text bg-mc-brand-soft px-2 py-0.5 rounded font-medium">{fontSize}px</span>
          </div>
          <input
            type="range"
            min={12}
            max={18}
            step={1}
            value={fontSize}
            onChange={(e) => handleFontSizeChange(parseInt(e.target.value, 10))}
            className="w-full accent-mc-brand"
          />
          <div className="flex justify-between text-2xs text-mc-text-muted">
            <span>12px</span><span>14px</span><span>16px</span><span>18px</span>
          </div>
          {/* 实时预览 */}
          <div className="p-3 rounded-lg bg-mc-bg border border-mc-border-subtle">
            <p className="text-mc-text-secondary" style={{ fontSize: `${fontSize}px` }}>
              这是当前字号 {fontSize}px 的预览文字。The quick brown fox jumps over the lazy dog.
            </p>
          </div>
        </div>
      </div>
    </div>
  )
}

// === Providers ===
function ProvidersTab() {
  const [apiKeys, setApiKeys] = useState<Record<string, string>>({})
  const [saving, setSaving] = useState<string | null>(null)
  const [dynamicModels, setDynamicModels] = useState<Record<string, { id: string; name: string }[]>>({})
  const [fetchingModels, setFetchingModels] = useState<Record<string, boolean>>({})

  const serverConnected = useChatStore(selectors.serverConnected)
  const serverReady = useChatStore(selectors.serverReady)
  const serverOk = serverConnected || serverReady

  useEffect(() => { loadKeys() }, [])

  // 参数面板：per-provider 参数 + 内核侧已知模型（写入配置时按模型条目落点）
  const [paramsMap, setParamsMap] = useState<ModelParamsMap>({})
  const [kernelModels, setKernelModels] = useState<Record<string, string[]>>({})
  useEffect(() => { loadModelParams().then(setParamsMap).catch(() => {}) }, [])
  useEffect(() => {
    if (!serverOk) return
    import('@/lib/engine').then(({ getEngine }) =>
      getEngine().listProviders()
        .then(ps => setKernelModels(Object.fromEntries((ps || []).map((p: any) => [p.id, (p.models || []).map((m: any) => m.id)]))))
        .catch(() => {}))
  }, [serverOk])

  const loadKeys = async () => {
    if (!isElectron()) return
    const keys = await loadAllApiKeys()
    setApiKeys(keys)
    refreshAllModels(keys)
  }

  const refreshAllModels = async (keys: Record<string, string>) => {
    const { fetchModelsForProvider } = await import('@/lib/providerModels')
    const newModels: Record<string, { id: string; name: string }[]> = {}
    for (const pid of Object.keys(keys)) {
      if (!keys[pid]) continue
      setFetchingModels(prev => ({ ...prev, [pid]: true }))
      try {
        const result = await fetchModelsForProvider(pid, keys[pid])
        if (result && result.fetched) {
          newModels[pid] = result.models.map(m => ({ id: m.id, name: m.name || m.id }))
        }
      } catch (e) { console.warn('[SettingsView] refresh dyn models failed:', e) }
      setFetchingModels(prev => ({ ...prev, [pid]: false }))
    }
    setDynamicModels(prev => ({ ...prev, ...newModels }))
  }

  const saveKey = async (id: string, key: string) => {
    if (!isElectron()) return
    setSaving(id)
    const trimmed = key.trim()
    if (trimmed) { await setApiKey(id, trimmed) } else { await deleteApiKey(id) }
    setApiKeys(prev => {
      const next = { ...prev }
      if (trimmed) next[id] = trimmed; else delete next[id]
      return next
    })
    if (serverOk) {
      try {
        const { getEngine } = await import('@/lib/engine')
        if (trimmed) { await getEngine().setAuth(id, trimmed) } else { await getEngine().removeAuth(id).catch(() => {}) }
      } catch (e) {
        console.warn('[SettingsView] sync key to server failed:', e)
        useUIStore.getState().addToast(`API Key 未能同步到内核配置：${e instanceof Error ? e.message : String(e)}`, 'error')
      }
    }
    setSaving(null)
    if (trimmed) {
      const { fetchModelsForProvider } = await import('@/lib/providerModels')
      setFetchingModels(prev => ({ ...prev, [id]: true }))
      try {
        const result = await fetchModelsForProvider(id, trimmed)
        if (result && result.fetched) {
          setDynamicModels(prev => ({ ...prev, [id]: result.models.map(m => ({ id: m.id, name: m.name || m.id })) }))
        }
      } catch (e) { console.warn('[SettingsView] fetch models failed:', e) }
      setFetchingModels(prev => ({ ...prev, [id]: false }))
    } else {
      setDynamicModels(prev => { const next = { ...prev }; delete next[id]; return next })
    }
  }

  // 汇总所有已知模型 ID（内核目录 + 模板 + 动态拉取 + 自定义）—— 参数按模型条目写入内核配置
  const collectModelsByProvider = (): Record<string, string[]> => {
    const map: Record<string, string[]> = {}
    const add = (id: string, ids: string[]) => {
      if (!ids?.length) return
      map[id] = [...new Set([...(map[id] || []), ...ids])]
    }
    for (const tpl of PROVIDER_TEMPLATES) add(tpl.id, tpl.models.map(m => m.id))
    for (const [pid, models] of Object.entries(dynamicModels)) add(pid, models.map(m => m.id))
    for (const [pid, ids] of Object.entries(kernelModels)) add(pid, ids)
    for (const [pid, pp] of Object.entries(paramsMap)) add(pid, (pp.customModels ?? []).map(m => m.id))
    return map
  }

  const saveParams = async (id: string, patch: Partial<ProviderParams>) => {
    const next = { ...paramsMap, [id]: { ...paramsMap[id], ...patch } }
    setParamsMap(next)
    try {
      await saveModelParams(next, collectModelsByProvider())
    } catch (e) {
      console.warn('[SettingsView] save params failed:', e)
      useUIStore.getState().addToast(`模型参数未能同步到内核配置：${e instanceof Error ? e.message : String(e)}`, 'error')
    }
  }

  return (
    <div className="max-w-2xl space-y-6">
      {/* 外部 Provider */}
      <div>
        <h3 className="text-sm font-medium text-mc-text mb-1">外部 Provider</h3>
        <p className="text-2xs text-mc-text-muted mb-3">填入 API Key 后自动获取可用模型列表。Key 安全存储于本地。</p>
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
          {PROVIDER_TEMPLATES.map((tpl) => (
            <ProviderCard
              key={tpl.id}
              template={tpl}
              apiKey={apiKeys[tpl.id] || ''}
              isConfigured={!!apiKeys[tpl.id]}
              dynModels={dynamicModels[tpl.id]}
              isFetching={fetchingModels[tpl.id]}
              isSaving={saving === tpl.id}
              params={paramsMap[tpl.id] || {}}
              onParams={(patch) => saveParams(tpl.id, patch)}
              onSave={(key) => saveKey(tpl.id, key)}
            />
          ))}
          <CustomProviderCard apiKeys={apiKeys} serverOk={serverOk} onKeysUpdate={setApiKeys} />
        </div>
      </div>
    </div>
  )
}

// === Provider 折叠卡片 ===
function ProviderCard({ template, apiKey, isConfigured, dynModels, isFetching, isSaving, params, onParams, onSave }: {
  template: typeof PROVIDER_TEMPLATES[number]
  apiKey: string
  isConfigured: boolean
  dynModels?: { id: string; name: string }[]
  isFetching?: boolean
  isSaving?: boolean
  params: ProviderParams
  onParams: (patch: Partial<ProviderParams>) => void
  onSave: (key: string) => void
}) {
  const [expanded, setExpanded] = useState(!isConfigured)
  const displayModels = dynModels || template.models

  return (
    <div className={`mc-card overflow-hidden ${isConfigured ? 'border-mc-success/20' : ''}`}>
      {/* 折叠 header */}
      <button
        onClick={() => setExpanded(!expanded)}
        className="w-full flex items-center gap-3 px-4 py-3 hover:bg-mc-hover/50 transition-colors text-left"
      >
        <div className={`w-8 h-8 rounded-md flex items-center justify-center shrink-0 ${isConfigured ? 'bg-mc-success/10' : 'bg-mc-elevated'}`}>
          <Shield size={14} className={isConfigured ? 'text-mc-success' : 'text-mc-text-muted'} />
        </div>
        <div className="flex-1 min-w-0">
          <div className="flex items-center gap-2">
            <span className="text-xs font-medium text-mc-text">{template.name}</span>
            {isConfigured && <StatusDot tone="success" />}
            {isFetching && <Spinner size={10} tone="muted" />}
          </div>
          <p className="text-2xs text-mc-text-muted truncate">{template.endpoint}</p>
        </div>
        <ChevronDown size={12} className={`text-mc-text-muted transition-transform ${expanded ? 'rotate-180' : ''}`} />
      </button>

      {/* 展开内容 */}
      {expanded && (
        <div className="px-4 pb-4 pt-1 border-t border-mc-border-subtle space-y-2">
          {/* 模型 chips */}
          <div className="flex flex-wrap gap-1">
            {displayModels.map(m => (
              <span key={m.id} className={`text-2xs px-1.5 py-0.5 rounded ${dynModels ? 'text-mc-success bg-mc-success/5' : 'text-mc-text-muted bg-mc-elevated'}`}>{m.name}</span>
            ))}
          </div>
          {/* API Key 输入 */}
          <div className="flex items-center gap-2">
            <input
              type="password"
              value={apiKey}
              onChange={(e) => onSave(e.target.value)}
              placeholder={apiKey ? '••••••••（已配置）' : `输入 ${template.envKey || template.name} API Key...`}
              className="flex-1 bg-mc-bg border border-mc-border rounded-md px-3 py-1.5 text-xs text-mc-text focus:outline-none focus:border-mc-brand"
            />
            {isSaving && <Spinner size={12} tone="muted" />}
          </div>
          {template.website && (
            <a href={template.website} target="_blank" rel="noopener" className="inline-flex items-center gap-1 text-2xs text-mc-brand hover:underline">
              获取 Key <ExternalLink size={9} />
            </a>
          )}
          {/* per-provider 参数（baseURL / 温度 / 最大输出） */}
          <ParamsEditor params={params} onParams={onParams} />
        </div>
      )}
    </div>
  )
}

// === 参数编辑器（per-provider，写入内核配置） ===
function ParamsEditor({ params, onParams }: {
  params: ProviderParams
  onParams: (patch: Partial<ProviderParams>) => void
}) {
  const [open, setOpen] = useState(false)
  const [baseURL, setBaseURL] = useState(params.baseURL || '')
  const [maxTokens, setMaxTokens] = useState(params.maxTokens ? String(params.maxTokens) : '')
  const [temp, setTemp] = useState<number | undefined>(params.temperature)
  const [topP, setTopP] = useState<number | undefined>(params.topP)
  const [limitContext, setLimitContext] = useState(params.limit?.context ? String(params.limit.context) : '')
  const [limitOutput, setLimitOutput] = useState(params.limit?.output ? String(params.limit.output) : '')
  const [models, setModels] = useState<{ id: string; name?: string }[]>(params.customModels ?? [])

  const saveLimit = (ctx: string, out: string) => {
    const lc = parseInt(ctx, 10), lo = parseInt(out, 10)
    const ok = Number.isFinite(lc) && Number.isFinite(lo) && lc > 0 && lo > 0
    onParams({ limit: ok ? { context: lc, output: lo } : undefined })
  }

  return (
    <div className="pt-1">
      <button
        onClick={() => setOpen(!open)}
        className="flex items-center gap-1 text-2xs text-mc-text-muted hover:text-mc-text transition-colors"
      >
        <ChevronDown size={10} className={`transition-transform ${open ? 'rotate-180' : ''}`} />
        高级配置（Endpoint / 模型 / 参数）
      </button>
      {open && (
        <div className="mt-2 space-y-2">
          <div className="flex items-center gap-2">
            <span className="text-2xs text-mc-text-muted w-14 shrink-0">Endpoint</span>
            <input
              type="text"
              value={baseURL}
              onChange={(e) => setBaseURL(e.target.value)}
              onBlur={() => onParams({ baseURL: baseURL.trim() || undefined })}
              placeholder="自定义 API 端点（留空用默认）"
              className="flex-1 bg-mc-bg border border-mc-border rounded-md px-2.5 py-1 text-2xs text-mc-text focus:outline-none focus:border-mc-brand font-mono"
            />
          </div>
          <div className="flex items-center gap-2">
            <span className="text-2xs text-mc-text-muted w-14 shrink-0">温度</span>
            <input
              type="range" min={0} max={2} step={0.1}
              value={temp ?? 0.7}
              onChange={(e) => setTemp(parseFloat(e.target.value))}
              onPointerUp={() => onParams({ temperature: temp })}
              onKeyUp={() => onParams({ temperature: temp })}
              className="flex-1 accent-mc-brand"
            />
            <span className="text-2xs text-mc-text w-9 text-right font-mono">{temp ?? '默认'}</span>
            {temp !== undefined && (
              <button
                onClick={() => { setTemp(undefined); onParams({ temperature: undefined }) }}
                className="text-2xs text-mc-text-muted hover:text-mc-text shrink-0"
              >
                重置
              </button>
            )}
          </div>
          <div className="flex items-center gap-2">
            <span className="text-2xs text-mc-text-muted w-14 shrink-0">topP</span>
            <input
              type="range" min={0} max={1} step={0.05}
              value={topP ?? 0.95}
              onChange={(e) => setTopP(parseFloat(e.target.value))}
              onPointerUp={() => onParams({ topP: topP })}
              onKeyUp={() => onParams({ topP: topP })}
              className="flex-1 accent-mc-brand"
            />
            <span className="text-2xs text-mc-text w-9 text-right font-mono">{topP ?? '默认'}</span>
            {topP !== undefined && (
              <button
                onClick={() => { setTopP(undefined); onParams({ topP: undefined }) }}
                className="text-2xs text-mc-text-muted hover:text-mc-text shrink-0"
              >
                重置
              </button>
            )}
          </div>
          <div className="flex items-center gap-2">
            <span className="text-2xs text-mc-text-muted w-14 shrink-0">最大输出</span>
            <input
              type="number" min={128} step={128}
              value={maxTokens}
              onChange={(e) => setMaxTokens(e.target.value)}
              onBlur={() => {
                const n = parseInt(maxTokens, 10)
                onParams({ maxTokens: Number.isFinite(n) && n > 0 ? n : undefined })
              }}
              placeholder="模型默认"
              className="w-28 bg-mc-bg border border-mc-border rounded-md px-2.5 py-1 text-2xs text-mc-text focus:outline-none focus:border-mc-brand"
            />
            <span className="text-2xs text-mc-text-muted">tokens</span>
          </div>
          <div className="flex items-center gap-2">
            <span className="text-2xs text-mc-text-muted w-14 shrink-0">上下文</span>
            <input
              type="number" min={1024} step={1024}
              value={limitContext}
              onChange={(e) => setLimitContext(e.target.value)}
              onBlur={(e) => { saveLimit(e.target.value, limitOutput); }}
              placeholder="模型默认"
              className="w-28 bg-mc-bg border border-mc-border rounded-md px-2.5 py-1 text-2xs text-mc-text focus:outline-none focus:border-mc-brand"
            />
            <span className="text-2xs text-mc-text-muted">tokens（与输出成对生效）</span>
          </div>
          <input
            type="number" min={128} step={128}
            value={limitOutput}
            onChange={(e) => setLimitOutput(e.target.value)}
            onBlur={(e) => { saveLimit(limitContext, e.target.value); }}
            placeholder="输出上限（留空用模型默认）"
            className="w-full bg-mc-bg border border-mc-border rounded-md px-2.5 py-1 text-2xs text-mc-text focus:outline-none focus:border-mc-brand"
          />

          {/* 自定义模型：内核目录里没有的新模型，手工添加 id + 显示名 */}
          <div className="pt-1 border-t border-mc-border-subtle">
            <div className="flex items-center justify-between pt-1">
              <span className="text-2xs text-mc-text-secondary font-medium">自定义模型</span>
              <button
                onClick={() => { const next = [...models, { id: '', name: '' }]; setModels(next); onParams({ customModels: next.filter(m => m.id.trim()) }) }}
                className="text-2xs text-mc-brand hover:underline"
              >
                + 添加模型
              </button>
            </div>
            {(params.customModels ?? []).length === 0 && models.length === 0 && (
              <p className="text-2xs text-mc-text-muted mt-1">内核目录里没有的模型（如刚发布的版本）可在此手工登记</p>
            )}
            {models.map((m, idx) => (
              <div key={idx} className="flex items-center gap-1.5 mt-1.5">
                <input
                  type="text"
                  value={m.id}
                  onChange={(e) => {
                    const next = models.map((x, i) => i === idx ? { ...x, id: e.target.value } : x)
                    setModels(next)
                  }}
                  onKeyDown={(e) => { if (e.key === 'Enter') (e.target as HTMLInputElement).blur() }}
                  onBlur={() => {
                    const trimmed = models.map(x => ({ ...x, id: x.id.trim() })).filter(x => x.id)
                    setModels(trimmed)
                    onParams({ customModels: trimmed })
                  }}
                  placeholder="模型 ID（如 deepseek-v4.2）"
                  className="flex-1 min-w-0 bg-mc-bg border border-mc-border rounded-md px-2 py-1 text-2xs text-mc-text focus:outline-none focus:border-mc-brand font-mono"
                />
                <input
                  type="text"
                  value={m.name || ''}
                  onChange={(e) => {
                    const next = models.map((x, i) => i === idx ? { ...x, name: e.target.value } : x)
                    setModels(next)
                  }}
                  onKeyDown={(e) => { if (e.key === 'Enter') (e.target as HTMLInputElement).blur() }}
                  onBlur={() => onParams({ customModels: models.filter(x => x.id.trim()) })}
                  placeholder="显示名（可选）"
                  className="flex-1 min-w-0 bg-mc-bg border border-mc-border rounded-md px-2 py-1 text-2xs text-mc-text focus:outline-none focus:border-mc-brand"
                />
                <button
                  onClick={() => {
                    const next = models.filter((_, i) => i !== idx).filter(x => x.id.trim())
                    setModels(next)
                    onParams({ customModels: next })
                  }}
                  className="text-2xs text-mc-error hover:underline shrink-0 px-1"
                >
                  删
                </button>
              </div>
            ))}
          </div>

          <p className="text-2xs text-mc-text-muted">写入内核配置并对该 Provider 全部模型生效，保存后内核自动重连</p>
        </div>
      )}
    </div>
  )
}

// === 自定义 Provider 卡片 ===
function CustomProviderCard({ apiKeys, serverOk, onKeysUpdate }: {
  apiKeys: Record<string, string>
  serverOk: boolean
  onKeysUpdate: (keys: Record<string, string>) => void
}) {
  const [name, setName] = useState('')
  const [endpoint, setEndpoint] = useState('')
  const [apiKey, setApiKeyInput] = useState('')
  const [saved, setSaved] = useState(false)

  if (saved) {
    return (
      <div className="mc-card p-4 border-dashed">
        <div className="flex items-center gap-2 text-xs text-mc-success">
          <CheckCircle size={13} />自定义 Provider 已添加
        </div>
      </div>
    )
  }

  return (
    <div className="mc-card p-4 border-dashed">
      <div className="space-y-2">
        <div className="flex items-center gap-2">
          <Shield size={13} strokeWidth={1.5} className="text-mc-text-muted" />
          <h4 className="text-xs font-medium text-mc-text">自定义 Provider</h4>
          <span className="text-2xs text-mc-text-muted bg-mc-elevated px-1.5 py-0.5 rounded">OpenAI 兼容</span>
        </div>
        <p className="text-2xs text-mc-text-muted">支持 Ollama、vLLM、LocalAI 等</p>
        <input type="text" value={name} onChange={(e) => setName(e.target.value)} placeholder="显示名称" className="w-full bg-mc-bg border border-mc-border rounded-md px-3 py-1.5 text-xs text-mc-text focus:outline-none focus:border-mc-brand" />
        <input type="text" value={endpoint} onChange={(e) => setEndpoint(e.target.value)} placeholder="Endpoint URL" className="w-full bg-mc-bg border border-mc-border rounded-md px-3 py-1.5 text-xs text-mc-text focus:outline-none focus:border-mc-brand" />
        <div className="flex items-center gap-2">
          <input type="password" value={apiKey} onChange={(e) => setApiKeyInput(e.target.value)} placeholder="API Key（可选）" className="flex-1 bg-mc-bg border border-mc-border rounded-md px-3 py-1.5 text-xs text-mc-text focus:outline-none focus:border-mc-brand" />
          <Button variant="brand" size="sm" disabled={!name.trim() || !endpoint.trim()} onClick={async () => {
            const customId = 'custom_' + name.trim().toLowerCase().replace(/[^a-z0-9]/g, '_')
            const keyValue = apiKey.trim() || 'none'
            await setApiKey(customId, keyValue)
            const keys = { ...apiKeys, [customId]: keyValue }
            const existingRaw = await getAPI().settings.get('customProviders')
            const existing = safeJsonParse<any[]>(existingRaw, [])
            const updated = [...existing.filter((p: any) => p.id !== customId), { id: customId, name: name.trim(), endpoint: endpoint.trim(), type: 'openai-compatible' as const, models: [] }]
            await getAPI().settings.set('customProviders', JSON.stringify(updated))
            if (serverOk && apiKey.trim()) {
              const { getEngine } = await import('@/lib/engine')
              getEngine().setAuth(customId, apiKey.trim()).catch(() => {})
            }
            onKeysUpdate(keys)
            setSaved(true)
          }}>添加</Button>
        </div>
      </div>
    </div>
  )
}

// === About ===
function AboutTab() {
  const [updateStatus, setUpdateStatus] = useState<'idle' | 'checking' | 'available' | 'downloading' | 'downloaded' | 'up-to-date' | 'error'>('idle')
  const [updateVersion, setUpdateVersion] = useState<string | null>(null)
  const [updateProgress, setUpdateProgress] = useState(0)

  useEffect(() => {
    if (!isElectron()) return
    const api = getAPI()
    const unsub1 = api.updater.onAvailable((data) => { setUpdateStatus('available'); setUpdateVersion(data.version) })
    const unsub2 = api.updater.onProgress((data) => { setUpdateStatus('downloading'); setUpdateProgress(Math.round(data.percent)) })
    const unsub3 = api.updater.onDownloaded((data) => { setUpdateStatus('downloaded'); setUpdateVersion(data.version) })
    return () => { unsub1(); unsub2(); unsub3() }
  }, [])

  const handleCheckUpdate = async () => {
    if (!isElectron()) return
    setUpdateStatus('checking')
    try {
      const result = await getAPI().updater.check()
      if (result.error) setUpdateStatus('error')
      else if (result.available) { setUpdateStatus('available'); setUpdateVersion(result.version || null) }
      else setUpdateStatus('up-to-date')
    } catch { setUpdateStatus('error') }
  }

  return (
    <div className="max-w-lg space-y-4">
      <div className="text-center py-4 space-y-2">
        <h2 className="text-lg font-light text-mc-text">暇客</h2>
        <p className="text-xs text-mc-text-muted">v{__APP_VERSION__}</p>
        <p className="text-2xs text-mc-text-muted">基于 OpenCode 开源内核 · AI Agent 编码工作站</p>
      </div>
      <div className="mc-card p-4 space-y-2 text-xs text-mc-text-secondary">
        <div className="flex justify-between"><span className="text-mc-text-muted">Electron</span><span>45.x</span></div>
        <div className="flex justify-between"><span className="text-mc-text-muted">React</span><span>19.x</span></div>
        <div className="flex justify-between"><span className="text-mc-text-muted">数据目录</span><span className="text-mc-text-muted font-mono text-2xs">~/.mimocode/</span></div>
      </div>
      <div className="mc-card p-4 space-y-2">
        <div className="flex items-center justify-between">
          <span className="text-xs text-mc-text-secondary">版本更新</span>
          {updateStatus === 'idle' && <Button variant="secondary" size="sm" onClick={handleCheckUpdate}>检查更新</Button>}
          {updateStatus === 'checking' && <Spinner size={12} tone="muted" />}
          {updateStatus === 'up-to-date' && <span className="text-2xs text-mc-success">已是最新版本</span>}
          {updateStatus === 'available' && <span className="text-2xs text-mc-brand">发现新版本 v{updateVersion}</span>}
          {updateStatus === 'downloading' && <span className="text-2xs text-mc-brand">下载中 {updateProgress}%</span>}
          {updateStatus === 'downloaded' && <Button variant="brand" size="sm" onClick={() => getAPI().updater.install()}>重启安装 v{updateVersion}</Button>}
          {updateStatus === 'error' && <Button variant="ghost" size="sm" onClick={handleCheckUpdate}>重试</Button>}
        </div>
      </div>
    </div>
  )
}
