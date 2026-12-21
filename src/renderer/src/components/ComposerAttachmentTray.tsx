import React, { useState } from 'react'
import {
  X,
  FileText,
  Code2,
  FileSpreadsheet,
  File,
  Eye,
  Copy,
  Check
} from 'lucide-react'
import { ComposerAttachment, formatAttachmentSize } from '../types/composerAttachments'

interface ComposerAttachmentTrayProps {
  attachments: ComposerAttachment[]
  onRemove: (id: string) => void
}

export const ComposerAttachmentTray: React.FC<ComposerAttachmentTrayProps> = ({
  attachments,
  onRemove
}) => {
  const [activePreview, setActivePreview] = useState<ComposerAttachment | null>(null)
  const [copied, setCopied] = useState(false)

  if (attachments.length === 0) return null

  const handleCopy = (text: string) => {
    void navigator.clipboard.writeText(text)
    setCopied(true)
    setTimeout(() => setCopied(false), 1500)
  }

  const renderFileIcon = (ext: string) => {
    switch (ext) {
      case 'ts':
      case 'tsx':
      case 'js':
      case 'jsx':
      case 'py':
      case 'json':
      case 'html':
      case 'css':
      case 'sql':
      case 'rs':
      case 'go':
      case 'cpp':
      case 'c':
        return <Code2 className="w-3.5 h-3.5 text-amber-600 dark:text-amber-400 shrink-0" />
      case 'csv':
      case 'xlsx':
      case 'xls':
        return <FileSpreadsheet className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400 shrink-0" />
      case 'md':
      case 'txt':
      case 'pdf':
      case 'docx':
      case 'doc':
        return <FileText className="w-3.5 h-3.5 text-blue-600 dark:text-blue-400 shrink-0" />
      default:
        return <File className="w-3.5 h-3.5 text-neutral-500 shrink-0" />
    }
  }

  return (
    <>
      <div className="ns-attachments">
        {attachments.map((att) => {
          if (att.type === 'image') {
            return (
              <div
                key={att.id}
                className="group relative ns-image rounded-lg border border-neutral-200 dark:border-neutral-700 overflow-hidden bg-neutral-100 dark:bg-neutral-800 shadow-2xs shrink-0 cursor-pointer"
                onClick={() => setActivePreview(att)}
                title={`${att.name} (${formatAttachmentSize(att.size)}) · 点击放大预览`}
              >
                <img
                  src={att.previewUrl}
                  alt={att.name}
                  className="w-full h-full object-cover group-hover:scale-105 transition-transform duration-200"
                />
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation()
                    onRemove(att.id)
                  }}
                  className="absolute top-0.5 right-0.5 w-4 h-4 rounded-full bg-black/60 hover:bg-black/85 text-white flex items-center justify-center opacity-0 group-hover:opacity-100 transition-opacity"
                  title="移除图片"
                >
                  <X className="w-2.5 h-2.5" />
                </button>
              </div>
            )
          }

          if (att.type === 'snippet') {
            return (
              <div
                key={att.id}
                onClick={() => setActivePreview(att)}
                className="group flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-amber-500/10 hover:bg-amber-500/15 border border-amber-500/30 text-xs font-medium text-amber-900 dark:text-amber-200 shadow-2xs transition-colors cursor-pointer"
                title="已折叠长代码/长文本 · 点击查看完整内容"
              >
                <Code2 className="w-3.5 h-3.5 text-amber-600 dark:text-amber-400 shrink-0" />
                <span className="truncate max-w-[150px]">{att.name}</span>
                <span className="text-[10px] text-amber-700/70 dark:text-amber-400/70 font-normal">
                  {formatAttachmentSize(att.charCount)}
                </span>
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation()
                    onRemove(att.id)
                  }}
                  className="ml-1 p-0.5 rounded hover:bg-amber-500/20 text-amber-800/60 dark:text-amber-300/60 hover:text-amber-900 dark:hover:text-amber-100 transition-colors"
                  title="移除代码片段"
                >
                  <X className="w-3 h-3" />
                </button>
              </div>
            )
          }

          // Regular File
          return (
            <div
              key={att.id}
              onClick={() => {
                if (att.textContent) setActivePreview(att)
              }}
              className={`group flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-neutral-100/90 dark:bg-neutral-800/90 hover:bg-neutral-200/70 dark:hover:bg-neutral-750 border border-neutral-200/80 dark:border-neutral-700/80 text-xs text-neutral-800 dark:text-neutral-200 shadow-2xs transition-colors ${
                att.textContent ? 'cursor-pointer' : ''
              }`}
              title={`${att.name} (${formatAttachmentSize(att.size)})${att.textContent ? ' · 点击预览文本' : ''}`}
            >
              {renderFileIcon(att.ext)}
              <span className="truncate max-w-[140px] font-medium">{att.name}</span>
              <span className="text-[10px] text-neutral-400 font-normal">
                {formatAttachmentSize(att.size)}
              </span>
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation()
                  onRemove(att.id)
                }}
                className="ml-1 p-0.5 rounded hover:bg-neutral-300 dark:hover:bg-neutral-600 text-neutral-400 hover:text-neutral-700 dark:hover:text-neutral-200 transition-colors"
                title="移除文件"
              >
                <X className="w-3 h-3" />
              </button>
            </div>
          )
        })}
      </div>

      {/* Preview Modal for Code Snippet, Text or Image */}
      {activePreview && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/50 backdrop-blur-xs animate-in fade-in duration-100"
          onClick={() => setActivePreview(null)}
        >
          <div
            className="w-full max-w-2xl max-h-[80vh] flex flex-col rounded-2xl bg-white dark:bg-[#1c1b18] border border-neutral-200 dark:border-neutral-800 shadow-2xl overflow-hidden animate-in zoom-in-95 duration-150"
            onClick={(e) => e.stopPropagation()}
          >
            {/* Modal Header */}
            <div className="flex items-center justify-between px-4 py-3 border-b border-neutral-200 dark:border-neutral-800 bg-neutral-50 dark:bg-neutral-900/50">
              <div className="flex items-center gap-2 text-sm font-medium text-neutral-800 dark:text-neutral-200">
                {activePreview.type === 'snippet' && <Code2 className="w-4 h-4 text-amber-500" />}
                {activePreview.type === 'file' && <FileText className="w-4 h-4 text-blue-500" />}
                {activePreview.type === 'image' && <Eye className="w-4 h-4 text-emerald-500" />}
                <span>{activePreview.name}</span>
                {activePreview.type === 'snippet' && (
                  <span className="text-xs px-1.5 py-0.5 rounded bg-amber-500/10 text-amber-700 dark:text-amber-400 border border-amber-500/20 font-mono">
                    {activePreview.language || 'text'}
                  </span>
                )}
              </div>
              <div className="flex items-center gap-2">
                {(activePreview.type === 'snippet' || (activePreview.type === 'file' && activePreview.textContent)) && (
                  <button
                    type="button"
                    onClick={() => {
                      const text = activePreview.type === 'snippet' ? activePreview.content : activePreview.textContent || ''
                      handleCopy(text)
                    }}
                    className="flex items-center gap-1 px-2.5 py-1 rounded-md text-xs font-medium bg-neutral-200/70 hover:bg-neutral-200 dark:bg-neutral-800 dark:hover:bg-neutral-700 text-neutral-700 dark:text-neutral-200 transition-colors"
                  >
                    {copied ? (
                      <>
                        <Check className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400" />
                        <span>已复制</span>
                      </>
                    ) : (
                      <>
                        <Copy className="w-3.5 h-3.5" />
                        <span>复制</span>
                      </>
                    )}
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => setActivePreview(null)}
                  className="p-1 rounded-md text-neutral-400 hover:text-neutral-700 dark:hover:text-neutral-200 hover:bg-neutral-200/50 dark:hover:bg-neutral-800 transition-colors"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>
            </div>

            {/* Modal Content */}
            <div className="flex-1 overflow-auto p-4 text-xs font-mono select-text bg-[#fafafa] dark:bg-[#141412]">
              {activePreview.type === 'snippet' && (
                <pre className="whitespace-pre-wrap break-all text-neutral-800 dark:text-neutral-200 leading-relaxed">
                  {activePreview.content}
                </pre>
              )}
              {activePreview.type === 'file' && activePreview.textContent && (
                <pre className="whitespace-pre-wrap break-all text-neutral-800 dark:text-neutral-200 leading-relaxed">
                  {activePreview.textContent}
                </pre>
              )}
              {activePreview.type === 'image' && (
                <div className="flex items-center justify-center p-2">
                  <img
                    src={activePreview.previewUrl}
                    alt={activePreview.name}
                    className="max-h-[60vh] max-w-full rounded-lg object-contain shadow-md"
                  />
                </div>
              )}
            </div>
          </div>
        </div>
      )}
    </>
  )
}
