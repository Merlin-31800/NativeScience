import React, { useEffect, useRef, useState } from 'react'
import { Check, ChevronUp, ClipboardList, Shield, ShieldAlert, Zap } from 'lucide-react'
import type { PermissionMode } from '@shared/types'
import { useI18n } from '../i18n'

interface PermissionModeSelectorProps {
  permissionMode?: PermissionMode
  onChange?: (mode: PermissionMode) => void
  /** 弹层方向：输入框在页面底部时朝上（默认），欢迎页可朝下 */
  dropDirection?: 'up' | 'down'
  /** 紧凑样式：欢迎页使用（更小更轻），会话页保持默认样式 */
  compact?: boolean
}

interface ModeOption {
  mode: PermissionMode
  icon: React.ReactNode
  label: string
  desc: string
  accent: 'emerald' | 'amber' | 'blue' | 'violet'
}

/**
 * 权限模式胶囊（Ask / Plan / Bypass）。
 * 欢迎页与会话页共用；欢迎页传 compact，菜单更紧凑、选中态更轻，
 * 避免抢占页面注意力；会话页沿用原有样式与选中底色。
 */
export function PermissionModeSelector({
  permissionMode = 'ask',
  onChange,
  dropDirection = 'up',
  compact = false
}: PermissionModeSelectorProps): React.ReactElement {
  const { t } = useI18n()
  const containerRef = useRef<HTMLDivElement>(null)
  const buttonRef = useRef<HTMLButtonElement>(null)
  const [isOpen, setIsOpen] = useState(false)
  // 欢迎页输入卡是 overflow-hidden，绝对定位的弹层会被裁掉；
  // fixed 定位不受祖先 overflow 裁剪影响，两个输入框都能正常展开
  const [anchor, setAnchor] = useState<{ top: number; left: number } | null>(null)

  const isBypass = permissionMode === 'bypass'
  const isGuarded = permissionMode === 'guarded'
  const isPlan = permissionMode === 'plan'

  useEffect(() => {
    const handleClickOutside = (e: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) setIsOpen(false)
    }
    if (isOpen) document.addEventListener('mousedown', handleClickOutside)
    return () => document.removeEventListener('mousedown', handleClickOutside)
  }, [isOpen])

  const choose = (mode: PermissionMode) => {
    onChange?.(mode)
    setIsOpen(false)
  }

  const shortDesc: Record<PermissionMode, string> = {
    bypass: t.permissionBypassShort,
    guarded: t.permissionGuardedShort,
    ask: t.permissionDefaultShort,
    plan: t.permissionPlanShort
  }

  const options: ModeOption[] = [
    {
      mode: 'bypass',
      icon: <Zap className="w-3 h-3 text-emerald-600 dark:text-emerald-400 fill-emerald-500" />,
      label: t.permissionBypass,
      desc: t.permissionBypassDesc,
      accent: 'emerald'
    },
    {
      mode: 'guarded',
      icon: <ShieldAlert className="w-3 h-3 text-amber-600 dark:text-amber-400" />,
      label: t.permissionGuarded,
      desc: t.permissionGuardedDesc,
      accent: 'amber'
    },
    {
      mode: 'ask',
      icon: <Shield className="w-3 h-3 text-neutral-500 dark:text-neutral-400" />,
      label: t.permissionDefault,
      desc: t.permissionDefaultDesc,
      accent: 'blue'
    },
    {
      mode: 'plan',
      icon: <ClipboardList className="w-3 h-3 text-violet-600 dark:text-violet-400" />,
      label: t.permissionPlan,
      desc: t.permissionPlanDesc,
      accent: 'violet'
    }
  ]

  const accentText: Record<ModeOption['accent'], string> = {
    emerald: 'text-emerald-700 dark:text-emerald-400',
    amber: 'text-amber-700 dark:text-amber-400',
    blue: 'text-blue-700 dark:text-blue-400',
    violet: 'text-violet-700 dark:text-violet-400'
  }
  const accentBg: Record<ModeOption['accent'], string> = {
    emerald: 'bg-emerald-50/50 dark:bg-emerald-500/10',
    amber: 'bg-amber-50/50 dark:bg-amber-500/10',
    blue: 'bg-blue-50/50 dark:bg-blue-500/10',
    violet: 'bg-violet-50/50 dark:bg-violet-500/10'
  }
  const accentCheck: Record<ModeOption['accent'], string> = {
    emerald: 'text-emerald-600 dark:text-emerald-400',
    amber: 'text-amber-600 dark:text-amber-400',
    blue: 'text-blue-600 dark:text-blue-400',
    violet: 'text-violet-600 dark:text-violet-400'
  }

  return (
    <div className="relative" ref={containerRef}>
      <button
        type="button"
        ref={buttonRef}
        data-testid="permission-mode-selector"
        onClick={() => {
          const rect = buttonRef.current?.getBoundingClientRect()
          if (rect) {
            setAnchor({ top: dropDirection === 'up' ? rect.top - 6 : rect.bottom + 6, left: rect.left })
          }
          setIsOpen((v) => !v)
        }}
        className={`flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-medium transition-colors border shadow-xs ${
          isBypass
            ? 'bg-emerald-50 dark:bg-emerald-500/10 text-emerald-700 dark:text-emerald-400 border-emerald-200/90 dark:border-emerald-500/30 hover:bg-emerald-100 dark:hover:bg-emerald-500/20'
            : isGuarded
              ? 'bg-amber-50 dark:bg-amber-500/10 text-amber-700 dark:text-amber-400 border-amber-200/90 dark:border-amber-500/30 hover:bg-amber-100 dark:hover:bg-amber-500/20'
              : isPlan
                ? 'bg-purple-50 dark:bg-purple-500/10 text-purple-700 dark:text-purple-400 border-purple-200/90 dark:border-purple-500/30 hover:bg-purple-100 dark:hover:bg-purple-500/20'
                : 'bg-neutral-50 dark:bg-neutral-800 text-neutral-600 dark:text-neutral-300 border-neutral-200/90 dark:border-neutral-700 hover:bg-neutral-100 dark:hover:bg-neutral-750'
        }`}
        title={
          isBypass
            ? `Bypass: ${t.permissionBypassDesc}`
            : isGuarded
              ? `Guarded: ${t.permissionGuardedDesc}`
              : isPlan
                ? `Plan: ${t.permissionPlanDesc}`
                : `Ask: ${t.permissionDefaultDesc}`
        }
      >
        {isBypass ? (
          <Zap className="w-3 h-3 text-emerald-600 dark:text-emerald-400 fill-emerald-500" />
        ) : isGuarded ? (
          <ShieldAlert className="w-3 h-3 text-amber-600 dark:text-amber-400" />
        ) : isPlan ? (
          <ClipboardList className="w-3 h-3 text-violet-600 dark:text-violet-400" />
        ) : (
          <Shield className="w-3 h-3 text-neutral-500 dark:text-neutral-400" />
        )}
        <span>{isBypass ? t.permissionBypass : isGuarded ? t.permissionGuarded : isPlan ? t.permissionPlan : t.permissionDefault}</span>
        <ChevronUp
          className={`w-2.5 h-2.5 transition-transform ${isOpen ? 'rotate-180' : ''} ${
            dropDirection === 'down' ? 'rotate-180' : ''
          }`}
        />
      </button>

      {isOpen && anchor && (
        <div
          style={{
            top: anchor.top,
            left: anchor.left,
            transform: dropDirection === 'up' ? 'translateY(-100%)' : undefined
          }}
          className={`fixed z-50 animate-in fade-in zoom-in-95 duration-100 ${
            compact
              ? 'w-44 rounded-lg bg-white/98 dark:bg-neutral-900/98 backdrop-blur-sm border border-neutral-200/60 dark:border-neutral-800/60 shadow-sm py-1'
              : 'w-52 rounded-xl bg-white/95 dark:bg-neutral-900/95 backdrop-blur-md border border-neutral-200/90 dark:border-neutral-800 shadow-ambient-lg py-1.5'
          } text-xs`}
        >
          {!compact && (
            <div className="px-3 py-1 text-[10px] font-semibold uppercase tracking-wider text-neutral-400 dark:text-neutral-500">
              {t.permissionModeTitle}
            </div>
          )}

          {options.map((option) => {
            const selected = permissionMode === option.mode
            return (
              <button
                key={option.mode}
                type="button"
                onClick={() => choose(option.mode)}
                className={`w-full flex items-start text-left transition-colors ${
                  compact
                    ? 'px-2 py-1 gap-1.5 rounded-md hover:bg-neutral-100/70 dark:hover:bg-neutral-800/60'
                    : 'px-3 py-1.5 gap-2 hover:bg-neutral-50 dark:hover:bg-neutral-800'
                } ${
                  selected
                    ? `${accentText[option.accent]} ${compact ? '' : accentBg[option.accent]}`
                    : 'text-neutral-700 dark:text-neutral-300'
                }`}
              >
                <span className="mt-0.5 shrink-0">{option.icon}</span>
                <span className="flex-1 min-w-0">
                  <span
                    className={`flex items-center justify-between font-medium ${
                      compact ? 'text-[11.5px]' : ''
                    }`}
                  >
                    <span className="truncate">{option.label}</span>
                    {selected && (
                      <Check className={`w-3 h-3 shrink-0 ml-1 ${accentCheck[option.accent]}`} />
                    )}
                  </span>
                  <span
                    className={`block text-neutral-400 font-normal ${
                      compact
                        ? 'text-[10.5px] leading-tight truncate'
                        : 'text-[11px] leading-tight mt-0.5'
                    }`}
                  >
                    {compact ? shortDesc[option.mode] : option.desc}
                  </span>
                </span>
              </button>
            )
          })}
        </div>
      )}
    </div>
  )
}
