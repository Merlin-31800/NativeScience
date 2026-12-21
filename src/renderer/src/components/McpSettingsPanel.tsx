import React, { useCallback, useEffect, useState } from 'react'
import { Plus, RotateCw, Pencil, Trash2, RefreshCw, Loader2, Plug, Unplug } from 'lucide-react'
import type { McpServersOverview } from '@shared/types'
import { useI18n } from '../i18n'

/**
 * R7 MCP 服务管理面板（Settings → MCP Servers）：
 * 列表（名称/传输/作用域/状态/工具数/错误）+ 新增/编辑（stdio/http/sse）+
 * 删除 + 启用开关 + 重连/断开。数据经 IPC → agent host 的 McpManager。
 */

type ServerStatus = McpServersOverview['statuses'][number]
type TransportType = 'stdio' | 'http' | 'sse'

interface FormState {
  originalName?: string
  name: string
  scope: 'project' | 'user'
  type: TransportType
  command: string
  args: string
  env: string
  /** stdio 专用工作目录；http/sse 提交时严禁携带（后端 schema 为 .strict()） */
  cwd: string
  url: string
  headers: string
  alwaysLoad: boolean
  enabled: boolean
  timeoutMs: string
}

const emptyForm = (type: TransportType = 'stdio'): FormState => ({
  name: '',
  scope: 'project',
  type,
  command: '',
  args: '',
  env: '',
  cwd: '',
  url: '',
  headers: '',
  alwaysLoad: false,
  enabled: true,
  timeoutMs: '',
})

function statusColor(status: ServerStatus['status']): string {
  switch (status) {
    case 'connected': return 'text-emerald-600'
    case 'connecting': return 'text-amber-600'
    case 'failed': return 'text-red-600'
    case 'disabled': return 'text-neutral-400'
    default: return 'text-neutral-500'
  }
}

function buildConfig(form: FormState): Record<string, unknown> | string {
  const config: Record<string, unknown> = { type: form.type }
  if (form.type === 'stdio') {
    if (!form.command.trim()) return 'command is required'
    config.command = form.command.trim()
    const args = form.args.split(/\r?\n/).map((s) => s.trim()).filter(Boolean)
    if (args.length > 0) config.args = args
    const env: Record<string, string> = {}
    for (const line of form.env.split(/\r?\n/)) {
      const idx = line.indexOf('=')
      if (idx > 0) env[line.slice(0, idx).trim()] = line.slice(idx + 1).trim()
    }
    if (Object.keys(env).length > 0) config.env = env
    const cwd = form.cwd.trim()
    if (cwd) config.cwd = cwd
  } else {
    if (!form.url.trim()) return 'url is required'
    config.url = form.url.trim()
    if (form.headers.trim()) {
      try {
        config.headers = JSON.parse(form.headers)
      } catch {
        return 'headers must be valid JSON'
      }
    }
  }
  if (form.alwaysLoad) config.alwaysLoad = true
  if (!form.enabled) config.enabled = false
  const timeout = Number(form.timeoutMs)
  if (form.timeoutMs.trim() !== '' && Number.isFinite(timeout) && timeout > 0) config.timeoutMs = Math.floor(timeout)
  return config
}

export const McpSettingsPanel: React.FC = () => {
  const { t } = useI18n()
  const [overview, setOverview] = useState<McpServersOverview | null>(null)
  const [loading, setLoading] = useState(false)
  const [form, setForm] = useState<FormState | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busyName, setBusyName] = useState<string | null>(null)

  const refresh = useCallback(async () => {
    setLoading(true)
    try {
      const data = await window.electronAPI?.listMcpServers?.()
      setOverview(data ?? { statuses: [], diagnostics: [] })
    } catch (err: any) {
      setError(String(err?.message ?? err))
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => { void refresh() }, [refresh])

  const startEdit = (server: ServerStatus) => {
    setError(null)
    // 从主进程透传的规范化配置快照回填全部字段，避免保存时用空表单覆盖未展示字段；
    // 旧版状态源或无效配置可能缺 config，此时优雅降级为空默认值
    const cfg = server.config
    const args = Array.isArray(cfg?.args) ? cfg.args.join('\n') : ''
    const env = cfg?.env && typeof cfg.env === 'object'
      ? Object.entries(cfg.env).map(([k, v]) => `${k}=${v}`).join('\n')
      : ''
    const headers = cfg?.headers && typeof cfg.headers === 'object'
      ? JSON.stringify(cfg.headers, null, 2)
      : ''
    setForm({
      originalName: server.name,
      name: server.name,
      scope: server.scope,
      type: server.type,
      command: cfg?.command ?? '',
      args,
      env,
      cwd: cfg?.cwd ?? '',
      url: cfg?.url ?? '',
      headers,
      alwaysLoad: cfg?.alwaysLoad === true,
      enabled: cfg?.enabled ?? server.status !== 'disabled',
      timeoutMs: typeof cfg?.timeoutMs === 'number' ? String(cfg.timeoutMs) : '',
    })
  }

  // 切换传输类型时清掉"离开的那一类"专属字段：既防误带（http/sse .strict() 拒绝 stdio 字段），
  // 也避免旧值在表单状态里静默残留；url/headers 在 http 与 sse 间共用，保留
  const changeType = (next: TransportType) => {
    setForm((prev) => {
      if (!prev || prev.type === next) return prev
      const updated: FormState = { ...prev, type: next }
      if (prev.type === 'stdio' && next !== 'stdio') {
        updated.command = ''
        updated.args = ''
        updated.env = ''
        updated.cwd = ''
      }
      if (prev.type !== 'stdio' && next === 'stdio') {
        updated.url = ''
        updated.headers = ''
      }
      return updated
    })
  }

  const save = async () => {
    if (!form) return
    const config = buildConfig(form)
    if (typeof config === 'string') {
      setError(config)
      return
    }
    setError(null)
    setBusyName(form.name)
    try {
      const res = await window.electronAPI?.saveMcpServerConfig?.({
        name: form.name.trim(),
        scope: form.scope,
        config,
      })
      if (res && 'ok' in res && !res.ok) throw new Error('save failed')
      setForm(null)
      await refresh()
    } catch (err: any) {
      setError(String(err?.message ?? err))
    } finally {
      setBusyName(null)
    }
  }

  const remove = async (server: ServerStatus) => {
    setError(null)
    setBusyName(server.name)
    try {
      await window.electronAPI?.removeMcpServerConfig?.({ name: server.name, scope: server.scope })
      await refresh()
    } catch (err: any) {
      setError(String(err?.message ?? err))
    } finally {
      setBusyName(null)
    }
  }

  const reconnect = async (name: string) => {
    setError(null)
    setBusyName(name)
    try {
      await window.electronAPI?.reloadMcpServer?.(name)
      await refresh()
    } catch (err: any) {
      setError(String(err?.message ?? err))
    } finally {
      setBusyName(null)
    }
  }

  const disconnect = async (name: string) => {
    setError(null)
    setBusyName(name)
    try {
      await window.electronAPI?.disconnectMcpServer?.(name)
      await refresh()
    } catch (err: any) {
      setError(String(err?.message ?? err))
    } finally {
      setBusyName(null)
    }
  }

  const toggleEnabled = async (server: ServerStatus) => {
    setError(null)
    setBusyName(server.name)
    try {
      await window.electronAPI?.toggleMcpServer?.(server.name)
      await refresh()
    } catch (err: any) {
      setError(String(err?.message ?? err))
    } finally {
      setBusyName(null)
    }
  }

  const inputCls =
    'w-full px-3 py-2 rounded-lg border border-neutral-200 dark:border-neutral-700 bg-white dark:bg-[#1a1815] text-[13px] text-neutral-900 dark:text-neutral-100 focus:outline-none focus:ring-1 focus:ring-blue-400'

  return (
    <div className="p-8 max-w-3xl w-full mx-auto flex flex-col overflow-y-auto">
      <div className="pb-6 border-b border-neutral-200/80 dark:border-neutral-800 flex items-start justify-between gap-4">
        <div>
          <h1 className="text-xl font-bold text-neutral-900 dark:text-white tracking-tight">{t.settingsNavMcp}</h1>
          <p className="text-xs text-neutral-500 mt-1 max-w-lg">{t.mcpPanelDesc}</p>
        </div>
        <div className="flex items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={() => void refresh()}
            className="p-2 rounded-lg border border-neutral-200 dark:border-neutral-700 text-neutral-500 hover:text-neutral-900 dark:hover:text-white"
            title={t.mcpRefresh}
          >
            {loading ? <Loader2 className="w-4 h-4 animate-spin" /> : <RefreshCw className="w-4 h-4" />}
          </button>
          <button
            type="button"
            onClick={() => { setError(null); setForm(emptyForm()) }}
            className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-blue-600 hover:bg-blue-500 text-white text-xs font-semibold shadow-xs"
          >
            <Plus className="w-3.5 h-3.5" />
            {t.mcpAddServer}
          </button>
        </div>
      </div>

      {error && (
        <div className="mt-4 px-3 py-2 rounded-lg bg-red-50 dark:bg-red-950/30 border border-red-200 dark:border-red-900 text-xs text-red-700 dark:text-red-300">
          {error}
        </div>
      )}

      {form && (
        <div className="mt-6 bg-white dark:bg-[#1a1815] border border-neutral-200/90 dark:border-neutral-800 rounded-2xl shadow-xs p-5 space-y-4">
          <div className="grid grid-cols-3 gap-3">
            <div className="col-span-1">
              <label className="text-[11px] font-medium text-neutral-500">{t.mcpServerName}</label>
              <input
                className={`${inputCls} mt-1`}
                value={form.name}
                disabled={!!form.originalName}
                placeholder="github"
                onChange={(e) => setForm({ ...form, name: e.target.value })}
              />
            </div>
            <div>
              <label className="text-[11px] font-medium text-neutral-500">{t.mcpTransport}</label>
              <select
                className={`${inputCls} mt-1`}
                value={form.type}
                aria-label={t.mcpTransport}
                onChange={(e) => changeType(e.target.value as TransportType)}
              >
                <option value="stdio">stdio</option>
                <option value="http">http</option>
                <option value="sse">sse</option>
              </select>
            </div>
            <div>
              <label className="text-[11px] font-medium text-neutral-500">{t.mcpScope}</label>
              <select
                className={`${inputCls} mt-1`}
                value={form.scope}
                disabled={!!form.originalName}
                onChange={(e) => setForm({ ...form, scope: e.target.value as 'project' | 'user' })}
              >
                <option value="project">{t.mcpScopeProject}</option>
                <option value="user">{t.mcpScopeUser}</option>
              </select>
            </div>
          </div>

          {form.type === 'stdio' ? (
            <div className="space-y-3">
              <div>
                <label className="text-[11px] font-medium text-neutral-500">{t.mcpCommand}</label>
                <input
                  className={`${inputCls} mt-1`}
                  value={form.command}
                  aria-label={t.mcpCommand}
                  placeholder="npx -y @modelcontextprotocol/server-github"
                  onChange={(e) => setForm({ ...form, command: e.target.value })}
                />
              </div>
              <div>
                <label className="text-[11px] font-medium text-neutral-500">cwd</label>
                <input
                  className={`${inputCls} mt-1 font-mono text-xs`}
                  value={form.cwd}
                  aria-label="cwd"
                  placeholder="/path/to/working-dir (optional)"
                  onChange={(e) => setForm({ ...form, cwd: e.target.value })}
                />
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="text-[11px] font-medium text-neutral-500">{t.mcpArgs}</label>
                  <textarea
                    className={`${inputCls} mt-1 font-mono text-xs`}
                    rows={3}
                    value={form.args}
                    aria-label={t.mcpArgs}
                    placeholder={'-y\n@modelcontextprotocol/server-github'}
                    onChange={(e) => setForm({ ...form, args: e.target.value })}
                  />
                </div>
                <div>
                  <label className="text-[11px] font-medium text-neutral-500">{t.mcpEnv}</label>
                  <textarea
                    className={`${inputCls} mt-1 font-mono text-xs`}
                    rows={3}
                    value={form.env}
                    aria-label={t.mcpEnv}
                    placeholder={'GITHUB_TOKEN=ghp_xxx'}
                    onChange={(e) => setForm({ ...form, env: e.target.value })}
                  />
                </div>
              </div>
            </div>
          ) : (
            <div className="space-y-3">
              <div>
                <label className="text-[11px] font-medium text-neutral-500">{t.mcpUrl}</label>
                <input
                  className={`${inputCls} mt-1 font-mono text-xs`}
                  value={form.url}
                  aria-label={t.mcpUrl}
                  placeholder="https://mcp.example.com/mcp"
                  onChange={(e) => setForm({ ...form, url: e.target.value })}
                />
              </div>
              <div>
                <label className="text-[11px] font-medium text-neutral-500">{t.mcpHeaders}</label>
                <textarea
                  className={`${inputCls} mt-1 font-mono text-xs`}
                  rows={2}
                  value={form.headers}
                  aria-label={t.mcpHeaders}
                  placeholder={'{"Authorization": "Bearer ..."}'}
                  onChange={(e) => setForm({ ...form, headers: e.target.value })}
                />
              </div>
            </div>
          )}

          <div className="grid grid-cols-3 gap-3 items-end">
            <label className="flex items-center gap-2 text-xs text-neutral-600 dark:text-neutral-300">
              <input type="checkbox" checked={form.alwaysLoad} onChange={(e) => setForm({ ...form, alwaysLoad: e.target.checked })} />
              {t.mcpAlwaysLoad}
            </label>
            <label className="flex items-center gap-2 text-xs text-neutral-600 dark:text-neutral-300">
              <input type="checkbox" checked={form.enabled} onChange={(e) => setForm({ ...form, enabled: e.target.checked })} />
              {t.mcpEnabled}
            </label>
            <div>
              <label className="text-[11px] font-medium text-neutral-500">{t.mcpTimeoutMs}</label>
              <input
                className={`${inputCls} mt-1`}
                value={form.timeoutMs}
                aria-label={t.mcpTimeoutMs}
                placeholder="30000"
                onChange={(e) => setForm({ ...form, timeoutMs: e.target.value })}
              />
            </div>
          </div>
          <p className="text-[11px] text-neutral-400">{t.mcpAlwaysLoadDesc}</p>

          <div className="flex items-center gap-2 pt-2 border-t border-neutral-100 dark:border-neutral-800">
            <button
              type="button"
              onClick={() => void save()}
              disabled={busyName === form.name}
              className="px-3 py-1.5 rounded-lg bg-blue-600 hover:bg-blue-500 disabled:opacity-50 text-white text-xs font-semibold"
            >
              {t.mcpSave}
            </button>
            <button
              type="button"
              onClick={() => setForm(null)}
              className="px-3 py-1.5 rounded-lg border border-neutral-200 dark:border-neutral-700 text-neutral-600 dark:text-neutral-300 text-xs"
            >
              {t.mcpCancel}
            </button>
          </div>
        </div>
      )}

      <div className="mt-6 bg-white dark:bg-[#1a1815] border border-neutral-200/90 dark:border-neutral-800 rounded-2xl shadow-xs overflow-hidden divide-y divide-neutral-100 dark:divide-neutral-800">
        {(overview?.statuses?.length ?? 0) === 0 && !loading && (
          <div className="px-4 py-8 text-center text-xs text-neutral-400">{t.mcpNoServers}</div>
        )}
        {(overview?.statuses ?? []).map((server) => (
          <div key={`${server.scope}:${server.name}`} className="px-4 py-3 flex items-center gap-3">
            <div className="flex-1 min-w-0">
              <div className="flex items-center gap-2">
                <span className="text-[13px] font-semibold text-neutral-900 dark:text-white truncate">{server.name}</span>
                <span className="px-1.5 py-0.5 rounded text-[10px] font-mono bg-neutral-100 dark:bg-neutral-800 text-neutral-500">{server.type}</span>
                <span className="px-1.5 py-0.5 rounded text-[10px] bg-neutral-100 dark:bg-neutral-800 text-neutral-500">
                  {server.scope === 'project' ? t.mcpScopeProject : t.mcpScopeUser}
                </span>
                <span className={`text-[11px] font-medium ${statusColor(server.status)}`}>{server.status}</span>
                {server.toolCount > 0 && (
                  <span className="text-[11px] text-neutral-400">{server.toolCount} {t.mcpToolsCount}</span>
                )}
              </div>
              {server.error && <div className="mt-1 text-[11px] text-red-500 truncate" title={server.error}>{server.error}</div>}
            </div>
            <div className="flex items-center gap-1 shrink-0">
              {busyName === server.name ? (
                <Loader2 className="w-4 h-4 animate-spin text-neutral-400" />
              ) : (
                <>
                  {server.status === 'connected' ? (
                    <button type="button" onClick={() => void disconnect(server.name)} className="p-1.5 rounded-lg text-neutral-400 hover:text-neutral-700 dark:hover:text-neutral-200" title={t.mcpDisconnect}>
                      <Unplug className="w-4 h-4" />
                    </button>
                  ) : server.status !== 'disabled' ? (
                    <button type="button" onClick={() => void reconnect(server.name)} className="p-1.5 rounded-lg text-neutral-400 hover:text-neutral-700 dark:hover:text-neutral-200" title={t.mcpReconnect}>
                      <Plug className="w-4 h-4" />
                    </button>
                  ) : null}
                  <button type="button" onClick={() => void toggleEnabled(server)} className="p-1.5 rounded-lg text-neutral-400 hover:text-neutral-700 dark:hover:text-neutral-200" title={t.mcpEnabled}>
                    <RotateCw className={`w-4 h-4 ${server.status === 'disabled' ? 'opacity-40' : 'text-emerald-500'}`} />
                  </button>
                  <button type="button" onClick={() => startEdit(server)} className="p-1.5 rounded-lg text-neutral-400 hover:text-neutral-700 dark:hover:text-neutral-200" title={t.mcpEditServer}>
                    <Pencil className="w-4 h-4" />
                  </button>
                  <button type="button" onClick={() => void remove(server)} className="p-1.5 rounded-lg text-neutral-400 hover:text-red-500" title={t.mcpDeleteServer}>
                    <Trash2 className="w-4 h-4" />
                  </button>
                </>
              )}
            </div>
          </div>
        ))}
      </div>

      {(overview?.diagnostics?.length ?? 0) > 0 && (
        <div className="mt-4 px-4 py-3 rounded-xl bg-amber-50/70 dark:bg-amber-950/20 border border-amber-200/70 dark:border-amber-900/50 space-y-1">
          {overview!.diagnostics.map((d, i) => (
            <div key={i} className="text-[11px] text-amber-700 dark:text-amber-300 font-mono break-all">
              {d.error} <span className="opacity-60">({d.file})</span>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}
