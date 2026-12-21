import React from 'react'
import {
  Code,
  Globe,
  FileText,
  Palette,
  Loader2,
  Atom
} from 'lucide-react'
import { useArtifactStore } from '../stores/artifactStore'
import { useI18n } from '../i18n'

interface ArtifactCardProps {
  identifier: string
  title: string
  artifactType: string
  language?: string
  isComplete: boolean
}

export const ArtifactCard: React.FC<ArtifactCardProps> = ({
  identifier,
  title,
  artifactType,
  language,
  isComplete
}) => {
  const { t } = useI18n()
  const { openArtifact, closeArtifact, activeArtifactId, isOpen } = useArtifactStore()
  const storedArtifact = useArtifactStore((s) => s.artifacts[identifier])

  const isCurrentlyActive = isOpen && activeArtifactId === identifier
  const versionCount = storedArtifact?.versions?.length || 1
  const activeVersion = (storedArtifact?.activeVersionIndex ?? 0) + 1

  // 1:1 对齐 Claude 原生产物卡片图标、类型标识与副标题
  const getTypeMeta = () => {
    switch (artifactType) {
      case 'application/vnd.ant.react':
        return {
          icon: <Atom className="w-4 h-4 text-cyan-600 dark:text-cyan-400 shrink-0" />,
          iconBg: 'bg-cyan-50/80 dark:bg-cyan-950/40 border-cyan-200/60 dark:border-cyan-800/60',
          subtitle: `React Component · ${t.onlyYou}`
        }
      case 'text/html':
        return {
          icon: <Globe className="w-4 h-4 text-amber-600 dark:text-amber-400 shrink-0" />,
          iconBg: 'bg-amber-50/80 dark:bg-amber-950/40 border-amber-200/60 dark:border-amber-800/60',
          subtitle: `HTML5 App · ${t.onlyYou}`
        }
      case 'image/svg+xml':
        return {
          icon: <Palette className="w-4 h-4 text-purple-600 dark:text-purple-400 shrink-0" />,
          iconBg: 'bg-purple-50/80 dark:bg-purple-950/40 border-purple-200/60 dark:border-purple-800/60',
          subtitle: `SVG Graphic · ${t.onlyYou}`
        }
      case 'text/markdown':
        return {
          icon: <FileText className="w-4 h-4 text-[#2563eb] dark:text-[#60a5fa] shrink-0" />,
          iconBg: 'bg-[#f0f4f8] dark:bg-[#172234] border-[#dbeafe] dark:border-blue-900/50',
          subtitle: `Claude Docs · ${t.onlyYou}`
        }
      default:
        return {
          icon: <Code className="w-4 h-4 text-neutral-600 dark:text-neutral-400 shrink-0" />,
          iconBg: 'bg-neutral-100 dark:bg-neutral-800 border-neutral-200 dark:border-neutral-700',
          subtitle: `${language ? language.toUpperCase() : 'Code'} · ${t.onlyYou}`
        }
    }
  }

  const meta = getTypeMeta()

  const handleToggle = (e: React.MouseEvent) => {
    e.stopPropagation()
    if (isCurrentlyActive) {
      closeArtifact()
    } else {
      openArtifact(identifier)
    }
  }

  return (
    <div
      onClick={() => {
        if (!isCurrentlyActive) {
          openArtifact(identifier)
        }
      }}
      className="group my-3 flex items-center justify-between w-full max-w-[520px] p-3.5 rounded-2xl bg-[#fbf9f6] dark:bg-[#1a1815] border border-[#e8e2d8] dark:border-[#2b2721] hover:border-[#c8c0b2] dark:hover:border-neutral-700 shadow-2xs hover:shadow-xs cursor-pointer transition-all select-none"
      title={isCurrentlyActive ? t.hide : t.clickToOpenInCanvas}
    >
      {/* 左侧：方形轻圆角图标 + 标题 + 副标题 */}
      <div className="flex items-center gap-3 min-w-0 pr-3">
        <div
          className={`w-9 h-9 rounded-xl border flex items-center justify-center shrink-0 shadow-2xs ${meta.iconBg}`}
        >
          {meta.icon}
        </div>
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <span className="font-semibold text-[14px] text-[#141413] dark:text-[#f4f2ee] truncate tracking-tight">
              {title}
            </span>
            {versionCount > 1 && (
              <span className="text-[10px] px-1.5 py-0.2 rounded bg-neutral-200/60 dark:bg-neutral-800 text-neutral-500 font-mono">
                v{activeVersion}
              </span>
            )}
          </div>
          <div className="text-[12px] text-[#73716b] dark:text-neutral-400 flex items-center gap-1.5 mt-0.5">
            {!isComplete ? (
              <span className="flex items-center gap-1 text-[#c96442] dark:text-[#d97757]">
                <Loader2 className="w-3 h-3 animate-spin shrink-0" />
                <span>{t.generatingStreaming}</span>
              </span>
            ) : (
              <span>{meta.subtitle}</span>
            )}
          </div>
        </div>
      </div>

      {/* 右侧：1:1 对齐 Claude 的 [隐藏] / [查看] 联动胶囊按钮 */}
      <div className="shrink-0 flex items-center">
        <button
          type="button"
          onClick={handleToggle}
          className={`px-3 py-1.5 rounded-xl text-xs font-medium transition-all cursor-pointer ${
            isCurrentlyActive
              ? 'bg-[#ede7dc] dark:bg-neutral-800 text-[#2b2926] dark:text-[#f0ede6] hover:bg-[#e4ddd0] shadow-2xs'
              : 'bg-white dark:bg-[#25221c] border border-[#e5dfd4] dark:border-[#383328] text-[#44423f] dark:text-neutral-300 hover:bg-[#f5f0e6] dark:hover:bg-[#2e2a22]'
          }`}
        >
          {isCurrentlyActive ? t.hide : t.view}
        </button>
      </div>
    </div>
  )
}
export default ArtifactCard
