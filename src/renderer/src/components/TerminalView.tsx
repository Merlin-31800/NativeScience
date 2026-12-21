import { useEffect, useRef, useState } from 'react'
import { Terminal as XTerm } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import { Plus, RotateCw, Square, Trash2, X } from 'lucide-react'
import type { TerminalEvent, TerminalRef, TerminalSummary } from '@shared/types'
import { useI18n } from '../i18n'

const zh = {
  'Terminal': '终端',
  'New terminal': '新建终端',
  'Switch terminal': '切换终端',
  'Clear terminal': '清空终端',
  'Hide terminal': '隐藏终端',
  'End terminal process': '结束终端进程',
  'Connecting': '正在连接',
  'Exited': '已退出',
  'Terminal unavailable': '终端不可用',
  'Reconnect': '重新连接'
}

interface TerminalViewProps {
  isOpen: boolean
  workspace: string
  workspaceId?: string
  onClose?: () => void
  variant?: 'drawer' | 'pane'
  slot?: string
}

export function TerminalView(props: TerminalViewProps) {
  if (!props.isOpen || !props.workspace) return null
  return <TerminalSurface key={JSON.stringify([props.workspace, props.workspaceId, props.slot])} {...props} />
}

function TerminalSurface({ workspace, workspaceId, onClose, variant, slot = 'drawer' }: TerminalViewProps) {
  const { lang } = useI18n()
  const t = (key: keyof typeof zh) => lang === 'zh' || lang === 'zh-TW' ? zh[key] : key
  const container = useRef<HTMLDivElement>(null)
  const [selection, select] = useState<{ target?: string }>({})
  const [sessions, setSessions] = useState<TerminalSummary[]>([])
  const [current, setCurrent] = useState<(TerminalRef & TerminalSummary) | null>(null)
  const [error, setError] = useState(false)
  const [ending, setEnding] = useState(false)
  const xterm = useRef<XTerm | null>(null)
  const api = window.electronAPI

  function refresh() {
    void api.listTerminals(workspace, workspaceId).then(setSessions).catch(() => setError(true))
  }

  useEffect(() => {
    const node = container.current
    if (!node) return
    setCurrent(null)
    setError(false)
    setEnding(false)
    const term = new XTerm({
      theme: {
        background: '#141310', foreground: '#ede8df', cursor: '#d97706',
        black: '#1f1b13', red: '#e06c75', green: '#98c379', yellow: '#e5c07b',
        blue: '#d97706', magenta: '#c678dd', cyan: '#56b6c2', white: '#f8f6f0'
      },
      fontFamily: 'GeistMono, "SFMono-Regular", Consolas, monospace',
      fontSize: 12, lineHeight: 1.2, cursorBlink: true, scrollback: 10000
    })
    const fit = new FitAddon()
    term.loadAddon(fit)
    term.open(node)
    xterm.current = term

    const viewId = crypto.randomUUID()
    let ref: TerminalRef | undefined
    let disposed = false
    let live = false
    let seq = 0
    let ready = false
    const pending: TerminalEvent[] = []
    const fail = () => { if (!disposed) setError(true) }
    const detach = (id: string) => { void api.detachTerminal({ id, viewId }).catch(() => {}) }

    function dimensions() {
      const size = fit.proposeDimensions()
      if (size && Number.isFinite(size.cols) && Number.isFinite(size.rows)) {
        return { cols: Math.min(size.cols, 512), rows: Math.min(size.rows, 256) }
      }
      return { cols: term.cols, rows: term.rows }
    }

    function resize() {
      if (disposed || !ready || !ref || !node?.clientWidth || !node.clientHeight) return
      const size = dimensions()
      if (term.cols === size.cols && term.rows === size.rows) return
      term.resize(size.cols, size.rows)
      if (live) void api.resizeTerminal(ref, size).catch(fail)
    }

    function receive(event: TerminalEvent) {
      if (disposed || event.viewId !== viewId) return
      if (!ready) {
        pending.push(event)
        return
      }
      if (event.id !== ref?.id || event.seq <= seq) return
      seq = event.seq
      if (event.kind === 'output') {
        term.write(event.data)
      } else {
        live = false
        term.options.disableStdin = true
        setCurrent(value => value && { ...value, exitCode: event.exitCode })
        setEnding(false)
        setError(false)
      }
    }

    const unsubscribe = api.onTerminalData(receive)
    const observer = new ResizeObserver(resize)
    const input = term.onData(data => {
      if (ref && live) void api.sendTerminalInput(ref, data).catch(fail)
    })
    // StrictMode can replace an initial effect immediately. Don't launch a shell for a discarded view.
    queueMicrotask(() => {
      if (disposed) return
      void api.openTerminal({ workspace, workspaceId, slot, viewId, ...dimensions(), target: selection.target }).then(snapshot => {
        if (disposed) return detach(snapshot.id)
        ref = { id: snapshot.id, viewId }
        seq = snapshot.seq
        // Replay at the original dimensions first. Reflow once the snapshot is parsed.
        term.resize(snapshot.cols, snapshot.rows)
        term.write(snapshot.data, () => {
          if (disposed) return
          setCurrent({ id: snapshot.id, viewId, pid: snapshot.pid, exitCode: snapshot.exitCode, attached: true })
          live = snapshot.exitCode === null
          term.options.disableStdin = !live
          ready = true
          for (const event of pending) receive(event)
          pending.length = 0
          resize()
          observer.observe(node)
          if (live) term.focus()
          void api.listTerminals(workspace, workspaceId).then(list => {
            if (!disposed) setSessions(list)
          }).catch(fail)
        })
      }).catch(fail)
    })

    return () => {
      disposed = true
      observer.disconnect()
      unsubscribe()
      input.dispose()
      if (ref) detach(ref.id)
      xterm.current = null
      term.dispose()
    }
  }, [api, workspace, workspaceId, slot, selection])

  const live = current?.exitCode === null
  const button = 'p-1 hover:bg-[#25221b] rounded text-neutral-400 hover:text-white transition-colors disabled:opacity-40'
  const ref = current && { id: current.id, viewId: current.viewId }
  const pane = variant === 'pane'
  return (
    <div data-testid="terminal-drawer" data-terminal-id={current?.id} data-exit-code={current?.exitCode}
      className={(pane ? 'h-full w-full' : 'h-64 border-t border-[#2a261e]') + ' bg-[#141310] flex flex-col shrink-0 animate-in slide-in-from-bottom-2'}>
      <div className="h-8 bg-[#1a1814] px-3 flex items-center justify-between border-b border-[#2a261e] text-xs text-neutral-400">
        <div className="flex items-center min-w-0 gap-2 font-mono text-[11px]">
          <span className={'w-2 h-2 shrink-0 rounded-full ' + (live && !error ? 'bg-emerald-400' : 'bg-neutral-500')} />
          {error ? <span role="alert">{t('Terminal unavailable')}</span> : current ? (
            <>
              <select className="min-w-0 bg-[#1a1814] text-neutral-300" value={current.id}
                onFocus={refresh} onPointerDown={refresh} aria-label={t('Switch terminal')}
                onChange={e => select({ target: e.target.value })}>
                {[current, ...sessions.filter(s => s.id !== current.id && !s.attached && s.exitCode === null)].map(s => (
                  <option key={s.id} value={s.id}>{t('Terminal')} · {s.pid}</option>
                ))}
              </select>
              {!live && <span role="status">{t('Exited')} ({current.exitCode})</span>}
            </>
          ) : <span>{t('Connecting')}</span>}
        </div>
        <div className="flex items-center gap-1.5">
          {error && <button title={t('Reconnect')} className={button} onClick={() => select({})}><RotateCw size={14} /></button>}
          <button title={t('New terminal')} data-testid="terminal-new" className={button} disabled={!ref && !error}
            onClick={() => select({ target: 'new' })}><Plus size={14} /></button>
          <button title={t('Clear terminal')} className={button} disabled={!ref} onClick={() => {
            const term = xterm.current
            if (ref) void api.clearTerminal(ref).then(() => term?.clear()).catch(() => setError(true))
          }}><Trash2 size={14} /></button>
          <button title={t('End terminal process')} data-testid="terminal-end" className={button} disabled={!live || ending}
            onClick={() => {
              if (!ref) return
              setEnding(true)
              void api.terminateTerminal(ref).catch(() => { setError(true); setEnding(false) })
            }}><Square size={13} /></button>
          {onClose && <button title={t('Hide terminal')} data-testid="terminal-close" className={button}
            onClick={onClose}><X size={14} /></button>}
        </div>
      </div>
      <div className="flex-1 min-h-0 p-2 overflow-hidden">
        <div className="h-full w-full" ref={container} />
      </div>
    </div>
  )
}
