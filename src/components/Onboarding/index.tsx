import { useState } from 'react'
import { isElectron, getAPI } from '@/lib/ipc'
import { MessageSquare, CheckCircle, AlertCircle, ChevronRight, KeyRound } from 'lucide-react'
import Button from '@/components/ui/Button'
import { useUIStore } from '@/stores/uiStore'

interface OnboardingProps {
  onComplete: () => void
}

type Step = 1 | 2

export default function Onboarding({ onComplete }: OnboardingProps) {
  const [step, setStep] = useState<Step>(1)

  const finish = async () => {
    if (isElectron()) {
      await getAPI().settings.set('first-launch', 'false')
    }
    onComplete()
  }

  const goToKeyConfig = async () => {
    useUIStore.getState().setCurrentView('settings')
    useUIStore.getState().setSettingsTab('providers')
    await finish()
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-mc-bg">
      <div className="w-full max-w-md mx-4">
        {/* Step indicator */}
        <div className="flex items-center justify-center gap-2 mb-8">
          {[1, 2].map((s) => (
            <div
              key={s}
              className={`h-1 rounded-full transition-all duration-300 ${
                s <= step ? 'w-8 bg-mc-brand' : 'w-4 bg-mc-border'
              }`}
            />
          ))}
        </div>

        {/* Step 1: Welcome */}
        {step === 1 && (
          <div className="text-center space-y-6 animate-fade-in">
            <div className="flex justify-center">
              <div className="w-16 h-16 rounded-2xl bg-mc-brand-soft flex items-center justify-center">
                <MessageSquare size={28} strokeWidth={1.5} className="text-mc-brand" />
              </div>
            </div>
            <div className="space-y-2">
              <h1 className="text-xl font-light text-mc-text">暇客</h1>
              <p className="text-sm text-mc-text-muted">AI Agent 编码工作站</p>
            </div>
            <div className="space-y-2 text-left max-w-xs mx-auto">
              {[
                'OpenCode v2 内核 · 免 CLI 开箱即用',
                'Agent 工作流集成',
                '技能 & MCP 扩展',
              ].map((feature) => (
                <div key={feature} className="flex items-center gap-2 text-xs text-mc-text-secondary">
                  <CheckCircle size={12} className="text-mc-success flex-shrink-0" />
                  {feature}
                </div>
              ))}
            </div>
            <Button variant="brand" size="lg" onClick={() => setStep(2)} className="w-full">
              开始使用
              <ChevronRight size={14} />
            </Button>
          </div>
        )}

        {/* Step 2: Key 配置引导 */}
        {step === 2 && (
          <div className="text-center space-y-6 animate-fade-in">
            <div className="flex justify-center">
              <div className="w-16 h-16 rounded-2xl bg-mc-elevated flex items-center justify-center">
                <KeyRound size={28} strokeWidth={1.5} className="text-mc-text-muted" />
              </div>
            </div>
            <div className="space-y-2">
              <h2 className="text-lg font-light text-mc-text">最后一步</h2>
              <p className="text-sm text-mc-text-muted max-w-xs mx-auto">
                配置任一模型 Provider 的 API Key 即可开始（OpenAI / DeepSeek / 智谱等）
              </p>
            </div>

            <div className="mc-card rounded-2xl p-4 space-y-2.5 text-left">
              <CheckItem label="内核就绪（opencode-v2 · 免安装）" done />
              <CheckItem label="模型 API Key" warn />
            </div>

            <div className="flex gap-2">
              <Button variant="ghost" size="sm" onClick={finish} className="flex-1">
                稍后配置
              </Button>
              <Button variant="brand" size="sm" onClick={goToKeyConfig} className="flex-1">
                去配置
                <ChevronRight size={12} />
              </Button>
            </div>
          </div>
        )}
      </div>
    </div>
  )
}

function CheckItem({ label, done, warn }: { label: string; done?: boolean; warn?: boolean }) {
  return (
    <div className="flex items-center gap-2">
      {done ? (
        <CheckCircle size={12} className="text-mc-success flex-shrink-0" />
      ) : warn ? (
        <AlertCircle size={12} className="text-mc-warning flex-shrink-0" />
      ) : (
        <span className="w-3 h-3 rounded-full border border-mc-border flex-shrink-0" />
      )}
      <span className={`text-xs ${done ? 'text-mc-text-secondary' : warn ? 'text-mc-warning' : 'text-mc-text-muted'}`}>
        {label}
      </span>
    </div>
  )
}
