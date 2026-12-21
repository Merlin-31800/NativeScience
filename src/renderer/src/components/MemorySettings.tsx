import { useEffect, useMemo, useState } from 'react'
import { FileText, Folder, RefreshCw, Save, Pencil, Search } from 'lucide-react'
import type { MemoryPolicy } from '@shared/memory'
import { useMemoryStore } from '../stores/memoryStore'
import { MarkdownRenderer } from './MarkdownRenderer'

export function resolveMemoryLink(href: string, currentPath: string, available: string[], memoryDir?: string): string | null {
  let decoded: string
  try { decoded = decodeURIComponent(href.split('#')[0]) } catch { return null }
  if (!decoded || /^(?:https?|mailto|data|javascript):/i.test(decoded)) return null
  decoded = decoded.replace(/\\/g, '/')
  if (memoryDir) {
    const base = memoryDir.replace(/\\/g, '/').replace(/\/$/, '')
    if (decoded.toLowerCase().startsWith(`${base.toLowerCase()}/`)) decoded = decoded.slice(base.length + 1)
  }
  if (/^[a-z]:|^\//i.test(decoded)) return null
  const parts = currentPath.split('/').slice(0, -1)
  for (const part of decoded.split('/')) {
    if (!part || part === '.') continue
    if (part === '..') { if (!parts.length) return null; parts.pop() } else parts.push(part)
  }
  const result = parts.join('/')
  return available.includes(result) ? result : null
}

export function MemorySettings({ policy, onPolicyChange }: { policy?: MemoryPolicy; onPolicyChange?: (policy: MemoryPolicy) => void }) {
  const state = useMemoryStore()
  const [query, setQuery] = useState('')
  const [editing, setEditing] = useState(false)
  const dirty = !!state.selectedFile && state.draftContent !== state.selectedFile.content
  const project = state.projects.find(p => p.id === state.selectedProjectId)
  const filtered = useMemo(() => state.files.filter(f => `${f.path} ${f.title} ${f.description || ''} ${f.type || ''}`.toLowerCase().includes(query.toLowerCase())), [query, state.files])
  const canLeave = () => !dirty || window.confirm('有未保存的记忆修改，是否放弃？')
  useEffect(() => {
    let cancelled = false
    void window.electronAPI.getCurrentWorkspace().then(cwd => { if (!cancelled) void state.fetchProjects(cwd) })
    return () => { cancelled = true }
  }, [state.fetchProjects])
  useEffect(() => { if (state.selectedProjectId) void state.fetchFiles(state.selectedProjectId) }, [state.selectedProjectId, state.fetchFiles])
  useEffect(() => {
    if (state.selectedProjectId && !state.selectedFile && !state.isLoadingFiles && !state.isLoadingFile && !state.error && state.files[0]) {
      void state.openFile(state.selectedProjectId, state.files[0].path)
    }
  }, [state.selectedProjectId, state.selectedFile, state.isLoadingFiles, state.isLoadingFile, state.files, state.openFile, state.error])
  useEffect(() => { setEditing(false) }, [state.selectedProjectId, state.selectedFile?.path])
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's' && editing) { event.preventDefault(); void state.saveFile() }
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [editing, state.saveFile])
  useEffect(() => {
    const beforeUnload = (event: BeforeUnloadEvent) => { if (dirty) { event.preventDefault(); event.returnValue = '' } }
    window.addEventListener('beforeunload', beforeUnload)
    return () => window.removeEventListener('beforeunload', beforeUnload)
  }, [dirty])
  const open = (filePath: string) => {
    if (!state.selectedProjectId || filePath === state.selectedFile?.path || !canLeave()) return
    void state.openFile(state.selectedProjectId, filePath)
  }
  return <div className="flex flex-col h-full min-h-0 w-full p-6 gap-4" data-testid="memory-settings">
    <div className="flex items-center justify-between"><div><h1 className="text-xl font-bold">记忆</h1><p className="text-xs text-neutral-500 mt-1">查看与编辑项目记忆。MEMORY.md 是索引，主题文件保存详细内容。</p></div>
      <button type="button" aria-label="刷新记忆" onClick={() => { if (canLeave()) void state.fetchProjects() }}><RefreshCw className={`w-4 h-4 ${state.isLoadingProjects ? 'animate-spin' : ''}`} /></button></div>
    <label className="flex items-center gap-2 text-xs"><input type="checkbox" checked={policy?.autoDreamEnabled === true} onChange={event => onPolicyChange?.({ ...policy, autoDreamEnabled: event.target.checked })} />自动整理记忆 <span className="text-neutral-400">在回合结束后检查整理条件</span></label>
    <label className="flex items-center gap-2 text-xs"><input type="checkbox" checked={policy?.disableOnExternalContext === true} onChange={event => onPolicyChange?.({ ...policy, disableOnExternalContext: event.target.checked })} />启用 MCP 时暂停记忆写入 <span className="text-neutral-400">外部上下文可能污染抽取结果，仅跳过抽取/整理，不影响记忆注入</span></label>
    <div className="flex border border-neutral-200 rounded-xl flex-1 min-h-0 overflow-hidden">
      <aside className="w-64 shrink-0 border-r border-neutral-200 flex flex-col min-h-0 bg-neutral-50/50">
        <label className="flex gap-2 items-center p-3 border-b border-neutral-200"><Search className="w-4 h-4 text-neutral-400" /><input aria-label="筛选记忆" value={query} onChange={event => setQuery(event.target.value)} placeholder="筛选项目、文件、类型" className="bg-transparent outline-none text-xs w-full" /></label>
        <div className="overflow-y-auto p-2 space-y-1">
          {state.projects.filter(p => (p.exists || p.fileCount > 0) && (!query || `${p.label} ${p.memoryDir}`.toLowerCase().includes(query.toLowerCase()) || (p.id === state.selectedProjectId && filtered.length > 0))).map(p => <div key={p.id}>
            <button type="button" className={`flex gap-2 w-full text-left p-2 rounded-lg text-xs ${p.id === state.selectedProjectId ? 'bg-blue-50 text-blue-700' : 'hover:bg-neutral-100'}`} onClick={() => { if (p.id !== state.selectedProjectId && canLeave()) state.selectProject(p.id) }} title={p.memoryDir}><Folder className="w-4 h-4 shrink-0" /><span className="truncate">{p.label}{p.isCurrent ? ' · 当前' : ''}</span></button>
            {p.id === state.selectedProjectId && filtered.map(file => <button type="button" key={file.path} title={file.description || file.path} className={`flex gap-2 items-start w-full text-left py-2 pl-7 pr-2 rounded-lg text-xs ${file.path === state.selectedFile?.path ? 'bg-white shadow-xs text-blue-700' : 'hover:bg-neutral-100'}`} onClick={() => open(file.path)}><FileText className="w-3.5 h-3.5 shrink-0 mt-0.5" /><span className="min-w-0"><span className="block truncate">{file.path}</span>{file.type && <span className="text-[10px] text-neutral-400">{file.type}</span>}</span></button>)}
          </div>)}
          {!state.isLoadingProjects && !state.projects.some(p => p.exists || p.fileCount > 0) && <p className="p-3 text-xs text-neutral-400">暂无项目记忆</p>}
        </div>
      </aside>
      <main className="flex-1 min-w-0 min-h-0 flex flex-col bg-white">
        {state.selectedFile ? <>
          <div className="p-3 border-b border-neutral-200 flex items-center justify-between gap-2"><div className="min-w-0"><p className="text-sm font-medium truncate">{state.selectedFile.path}{dirty ? ' · 未保存' : ''}</p><p className="text-[10px] text-neutral-400">{state.selectedFile.bytes} bytes · {state.lastSavedAt ? '已保存' : state.selectedFile.updatedAt}</p></div>
            <div className="flex items-center gap-2 text-xs"><button type="button" className="flex gap-1 items-center" onClick={() => setEditing(!editing)}><Pencil className="w-3.5 h-3.5" />{editing ? '预览' : '编辑原文'}</button>{dirty && <button type="button" onClick={() => { if (canLeave()) state.updateDraft(state.selectedFile!.content) }}>撤销修改</button>}<button type="button" disabled={!dirty || state.isSaving || state.isLoadingFile} className="flex gap-1 items-center disabled:opacity-40" onClick={() => void state.saveFile()}><Save className="w-3.5 h-3.5" />{state.isSaving ? '保存中' : '保存'}</button></div>
          </div>
          {state.error && <div role="alert" className="p-3 text-xs text-red-600 bg-red-50">{state.conflict ? '文件已被其他操作修改。草稿已保留，请重新读取后合并。' : state.error}{state.conflict && <button type="button" className="ml-2 underline" onClick={() => { if (canLeave() && state.selectedProjectId) void state.openFile(state.selectedProjectId, state.selectedFile!.path) }}>重新读取</button>}</div>}
          {state.isLoadingFile ? <p className="p-4 text-xs">正在读取…</p> : editing ? <textarea aria-label="记忆文件原文" spellCheck={false} className="flex-1 min-h-0 p-4 font-mono text-xs resize-none outline-none" value={state.draftContent} onChange={event => state.updateDraft(event.target.value)} /> : <div className="flex-1 overflow-auto p-5" onClickCapture={event => {
            const link = (event.target as HTMLElement).closest('a')
            if (!link || !state.selectedFile) return
            const target = resolveMemoryLink(link.getAttribute('href') || '', state.selectedFile.path, state.files.map(f => f.path), project?.memoryDir)
            if (target) { event.preventDefault(); event.stopPropagation(); open(target) }
          }}><MarkdownRenderer content={state.draftContent.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, '')} /></div>}
        </> : <div className="p-8 text-sm text-neutral-400">{state.error || (state.isLoadingFiles || state.isLoadingFile ? '正在读取记忆…' : '选择一个记忆文件')}</div>}
      </main>
    </div>
  </div>
}
