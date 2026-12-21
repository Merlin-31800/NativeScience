// Slice D · Batch D.2-ui：四级工具/Skill 授权工作台 + 只读 MCP 调试器
//
// 安全约束：
// - MCP 返回结果与错误一律以 React 文本节点渲染（严禁 dangerouslySetInnerHTML / innerHTML）。
// - 错误文本统一经 redactFailureMessage 脱敏后再展示，绝不在界面回显凭证片段。
// - Host 目录不可用（503 tool_catalog_unavailable）时 Fail-Closed：明确告警并禁用保存与试跑。
// - 保存与试跑均由同步锁防同 tick 连点，避免重复 PUT / POST 产生假冲突或重复副作用。

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Lock, Play, RefreshCw, Save, ShieldAlert, Wrench } from 'lucide-react'
import {
  catsApi,
  CatsApiError,
  type CatToolPolicy,
  type CatToolPolicyEnvelope,
  type EffectiveToolPolicy,
  type InvokeReadOnlyMcpResponse,
  type ToolsCatalogMcpServer,
  type ToolsCatalogResponse,
  type ToolsCatalogSkill,
} from '../../services/catsApi'
import { redactFailureMessage } from './redact'
import { formatCatsError } from './errors'
import { useCatsText, type CatsTextFn } from '../../i18n/cats'
import { McpSettingsPanel } from '../McpSettingsPanel'

interface CatToolPolicyPanelProps {
  catId: string
}

const MONO_FONT = 'ui-monospace, SFMono-Regular, Menlo, monospace'

const cardStyle: React.CSSProperties = {
  padding: 16,
  borderRadius: 10,
  border: '1px solid #e5e5e5',
  backgroundColor: '#ffffff',
  marginBottom: 16,
}

const sectionHeaderStyle: React.CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  gap: 8,
  marginBottom: 12,
}

const sectionTitleStyle: React.CSSProperties = {
  fontSize: 13,
  fontWeight: 600,
  color: '#1a1a1a',
}

const labelStyle: React.CSSProperties = {
  display: 'block',
  fontSize: 12,
  fontWeight: 500,
  color: '#525252',
  marginBottom: 4,
}

const fieldStyle: React.CSSProperties = {
  width: '100%',
  boxSizing: 'border-box',
  padding: '7px 10px',
  border: '1px solid #e5e5e5',
  borderRadius: 6,
  backgroundColor: '#fff',
  fontSize: 13,
  color: '#1a1a1a',
  outline: 'none',
}

const primaryButtonStyle: React.CSSProperties = {
  padding: '8px 14px',
  border: 'none',
  borderRadius: 6,
  backgroundColor: '#1a1a1a',
  color: '#ffffff',
  fontSize: 13,
  fontWeight: 500,
  cursor: 'pointer',
  display: 'inline-flex',
  alignItems: 'center',
  gap: 6,
}

const quietButtonStyle: React.CSSProperties = {
  padding: '7px 12px',
  border: '1px solid #e5e5e5',
  borderRadius: 6,
  backgroundColor: '#ffffff',
  color: '#404040',
  fontSize: 12,
  cursor: 'pointer',
  display: 'inline-flex',
  alignItems: 'center',
  gap: 6,
}

const errorBannerStyle: React.CSSProperties = {
  marginTop: 10,
  padding: '9px 12px',
  border: '1px solid #fecaca',
  borderRadius: 8,
  backgroundColor: '#fef2f2',
  fontSize: 12,
  color: '#b91c1c',
  lineHeight: 1.5,
  wordBreak: 'break-word',
}

const warningBannerStyle: React.CSSProperties = {
  marginBottom: 16,
  padding: '10px 12px',
  border: '1px solid #fcd34d',
  borderRadius: 8,
  backgroundColor: '#fffbeb',
  display: 'flex',
  alignItems: 'center',
  gap: 10,
  flexWrap: 'wrap',
}

const noticeBannerStyle: React.CSSProperties = {
  marginBottom: 16,
  padding: '9px 12px',
  border: '1px solid #bbf7d0',
  borderRadius: 8,
  backgroundColor: '#f0fdf4',
  fontSize: 12,
  color: '#047857',
  lineHeight: 1.5,
}

const badgeStyle: React.CSSProperties = {
  display: 'inline-block',
  fontSize: 11,
  padding: '1px 6px',
  borderRadius: 999,
  border: '1px solid #e5e5e5',
  backgroundColor: '#fafafa',
  color: '#525252',
}

const READ_ONLY_BADGE: React.CSSProperties = { color: '#047857', backgroundColor: '#ecfdf5', borderColor: '#a7f3d0' }
const WRITE_BADGE: React.CSSProperties = { color: '#b45309', backgroundColor: '#fffbeb', borderColor: '#fde68a' }

function mcpToolKey(serverName: string, toolName: string): string {
  // 与后端 D.1 统一：全链路使用冒号规范 ID（server:tool），例如 notes:read_note。
  return `${serverName}:${toolName}`
}

function toggleInSet(prev: Set<string>, value: string): Set<string> {
  const next = new Set(prev)
  if (next.has(value)) next.delete(value)
  else next.add(value)
  return next
}

function asStringArray(raw: unknown): string[] {
  if (!Array.isArray(raw)) return []
  const out: string[] = []
  for (const item of raw) {
    if (typeof item === 'string' && item.length > 0 && !out.includes(item)) out.push(item)
  }
  return out
}

/** 防御性归一化 Host 目录：字段缺失/类型异常时不信任任何脏值，read_only 仅严格 true 才成立。 */
function normalizeCatalog(raw: unknown): ToolsCatalogResponse {
  const rec = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}
  const serversRaw = Array.isArray(rec.mcp_servers) ? rec.mcp_servers : []
  const mcpServers: ToolsCatalogMcpServer[] = []
  for (const serverItem of serversRaw) {
    if (!serverItem || typeof serverItem !== 'object') continue
    const server = serverItem as Record<string, unknown>
    const name = typeof server.name === 'string' ? server.name.trim() : ''
    if (!name) continue
    const toolsRaw = Array.isArray(server.tools) ? server.tools : []
    const tools: ToolsCatalogMcpServer['tools'] = []
    for (const toolItem of toolsRaw) {
      if (!toolItem || typeof toolItem !== 'object') continue
      const tool = toolItem as Record<string, unknown>
      const toolName = typeof tool.name === 'string' ? tool.name.trim() : ''
      if (!toolName) continue
      tools.push({
        name: toolName,
        description: typeof tool.description === 'string' ? tool.description : '',
        read_only: tool.read_only === true,
      })
    }
    mcpServers.push({ name, enabled: server.enabled === true, tools })
  }
  const skillsRaw = Array.isArray(rec.skills) ? rec.skills : []
  const skills: ToolsCatalogSkill[] = []
  for (const skillItem of skillsRaw) {
    if (!skillItem || typeof skillItem !== 'object') continue
    const skill = skillItem as Record<string, unknown>
    const name = typeof skill.name === 'string' ? skill.name.trim() : ''
    if (!name) continue
    skills.push({
      name,
      description: typeof skill.description === 'string' ? skill.description : '',
      source: typeof skill.source === 'string' ? skill.source : '',
    })
  }
  const catalogVersion =
    typeof rec.catalog_version === 'number' || typeof rec.catalog_version === 'string' ? rec.catalog_version : 'unknown'
  return { catalog_version: catalogVersion, mcp_servers: mcpServers, skills }
}

/** 防御性归一化策略响应：版本/数组字段缺失时给保守默认值（不伪造授权）。 */
function normalizePolicyEnvelope(raw: unknown, catId: string): CatToolPolicyEnvelope {
  const rec = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}
  const p = rec.policy && typeof rec.policy === 'object' ? (rec.policy as Record<string, unknown>) : {}
  const e = rec.effective && typeof rec.effective === 'object' ? (rec.effective as Record<string, unknown>) : {}
  const policy: CatToolPolicy = {
    cat_id: typeof p.cat_id === 'string' ? p.cat_id : catId,
    allowed_mcp_servers: asStringArray(p.allowed_mcp_servers),
    allowed_mcp_tools: asStringArray(p.allowed_mcp_tools),
    allowed_skills: asStringArray(p.allowed_skills),
    policy_version: typeof p.policy_version === 'number' ? p.policy_version : 0,
    updated_at: typeof p.updated_at === 'string' ? p.updated_at : '',
  }
  const effective: EffectiveToolPolicy = {
    mcp_tools: Array.isArray(e.mcp_tools) ? e.mcp_tools : [],
    skills: Array.isArray(e.skills) ? e.skills : [],
  }
  return { policy, effective }
}

function normalizeEffectiveMcpTool(entry: unknown): string | null {
  if (typeof entry === 'string') {
    const value = entry.trim()
    return value.length > 0 ? value : null
  }
  if (entry && typeof entry === 'object') {
    const rec = entry as Record<string, unknown>
    const server = typeof rec.server === 'string' ? rec.server.trim() : ''
    const tool =
      typeof rec.tool === 'string' ? rec.tool.trim() : typeof rec.name === 'string' ? rec.name.trim() : ''
    if (server && tool) return mcpToolKey(server, tool)
    if (tool) return tool
  }
  return null
}

function normalizeEffectiveSkill(entry: unknown): string | null {
  if (typeof entry === 'string') {
    const value = entry.trim()
    return value.length > 0 ? value : null
  }
  if (entry && typeof entry === 'object') {
    const rec = entry as Record<string, unknown>
    if (typeof rec.name === 'string' && rec.name.trim().length > 0) return rec.name.trim()
  }
  return null
}

function isCatalogUnavailable(err: unknown): boolean {
  return err instanceof CatsApiError && (err.code === 'tool_catalog_unavailable' || err.status === 503)
}

function describeCatalogUnavailable(err: unknown, t: CatsTextFn): string {
  const detail = err instanceof Error ? err.message : t('unknown error')
  const banner = t(
    'Fail-Closed: Host tool catalog unavailable (503 tool_catalog_unavailable). {detail} Saving and read-only tool runs are disabled until the host catalog recovers.',
    { detail }
  )
  // 503 横幅同样来自上游错误文本：统一经 redactFailureMessage 脱敏，绝不回显凭证片段。
  return redactFailureMessage(banner)
}


function formatResult(result: unknown): string {
  if (typeof result === 'string') return result
  try {
    const serialized = JSON.stringify(result, null, 2)
    return serialized === undefined ? String(result) : serialized
  } catch {
    return String(result)
  }
}

export function CatToolPolicyPanel({ catId }: CatToolPolicyPanelProps) {
  const t = useCatsText()
  const [catalog, setCatalog] = useState<ToolsCatalogResponse | null>(null)
  const [catalogUnavailable, setCatalogUnavailable] = useState<string | null>(null)
  const [envelope, setEnvelope] = useState<CatToolPolicyEnvelope | null>(null)
  const [selectedServers, setSelectedServers] = useState<Set<string>>(() => new Set())
  const [selectedTools, setSelectedTools] = useState<Set<string>>(() => new Set())
  const [selectedSkills, setSelectedSkills] = useState<Set<string>>(() => new Set())
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [reloading, setReloading] = useState(false)
  const [conflict, setConflict] = useState(false)
  const [notice, setNotice] = useState<string | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)
  const [runToolKey, setRunToolKey] = useState('')
  const [runArgs, setRunArgs] = useState('{}')
  const [running, setRunning] = useState(false)
  const [runError, setRunError] = useState<string | null>(null)
  const [runResult, setRunResult] = useState<InvokeReadOnlyMcpResponse | null>(null)

  // 同 tick 连点同步锁：避免同一渲染 tick 内重复 PUT / POST。
  const savingRef = useRef(false)
  const runningRef = useRef(false)
  const reloadingRef = useRef(false)

  const applyEnvelope = useCallback(
    (raw: unknown) => {
      const next = normalizePolicyEnvelope(raw, catId)
      setEnvelope(next)
      setSelectedServers(new Set(next.policy.allowed_mcp_servers))
      setSelectedTools(new Set(next.policy.allowed_mcp_tools))
      setSelectedSkills(new Set(next.policy.allowed_skills))
    },
    [catId]
  )

  const loadAll = useCallback(
    async (isCancelled?: () => boolean) => {
      setLoading(true)
      setLoadError(null)
      setCatalogUnavailable(null)
      setConflict(false)
      try {
        const [catalogRes, policyRes] = await Promise.allSettled([
          catsApi.getToolsCatalog(),
          catsApi.getCatToolPolicy(catId),
        ])
        if (isCancelled?.()) return

        if (catalogRes.status === 'fulfilled') {
          setCatalog(normalizeCatalog(catalogRes.value))
        } else {
          // Fail-Closed：目录不可用时清空旧目录，绝不沿用陈旧授权面板。
          setCatalog(null)
          if (isCatalogUnavailable(catalogRes.reason)) {
            setCatalogUnavailable(describeCatalogUnavailable(catalogRes.reason, t))
          } else {
            setLoadError(redactFailureMessage(formatCatsError(catalogRes.reason, t)))
          }
        }

        if (policyRes.status === 'fulfilled') {
          applyEnvelope(policyRes.value)
        } else {
          setEnvelope(null)
          setLoadError(redactFailureMessage(formatCatsError(policyRes.reason, t)))
        }
      } finally {
        if (!isCancelled?.()) setLoading(false)
      }
    },
    [catId, applyEnvelope, t]
  )

  useEffect(() => {
    let cancelled = false
    void loadAll(() => cancelled)
    return () => {
      cancelled = true
    }
  }, [loadAll])

  const handleRefresh = async () => {
    if (reloadingRef.current) return
    reloadingRef.current = true
    setReloading(true)
    setNotice(null)
    setActionError(null)
    try {
      await loadAll()
    } finally {
      reloadingRef.current = false
      setReloading(false)
    }
  }

  const handleReloadPolicy = async () => {
    if (reloadingRef.current) return
    reloadingRef.current = true
    setReloading(true)
    setActionError(null)
    try {
      const res = await catsApi.getCatToolPolicy(catId)
      const normalized = normalizePolicyEnvelope(res, catId)
      applyEnvelope(res)
      setConflict(false)
      setNotice(t('Reloaded · policy_version {version}', { version: normalized.policy.policy_version }))
    } catch (err) {
      setActionError(redactFailureMessage(formatCatsError(err, t)))
    } finally {
      reloadingRef.current = false
      setReloading(false)
    }
  }

  const handleSave = async () => {
    if (savingRef.current || conflict) return
    if (!catalog || catalogUnavailable || !envelope) return
    const expectedVersion = envelope.policy.policy_version
    savingRef.current = true
    setSaving(true)
    setActionError(null)
    setNotice(null)
    try {
      const res = await catsApi.updateCatToolPolicy(
        catId,
        {
          allowed_mcp_servers: Array.from(selectedServers).sort(),
          allowed_mcp_tools: Array.from(selectedTools).sort(),
          allowed_skills: Array.from(selectedSkills).sort(),
        },
        expectedVersion
      )
      const normalized = normalizePolicyEnvelope(res, catId)
      applyEnvelope(res)
      setNotice(t('Saved · policy_version {version}', { version: normalized.policy.policy_version }))
    } catch (err) {
      if (err instanceof CatsApiError && (err.status === 409 || err.code === 'policy_version_conflict')) {
        // 绝不静默吞错、绝不用旧版本覆盖：明确提示并引导重新加载最新策略。
        setConflict(true)
      } else {
        setActionError(redactFailureMessage(formatCatsError(err, t)))
      }
    } finally {
      savingRef.current = false
      setSaving(false)
    }
  }

  const effectiveMcpTools = useMemo(() => {
    const out: string[] = []
    if (!envelope) return out
    for (const entry of envelope.effective.mcp_tools) {
      const label = normalizeEffectiveMcpTool(entry)
      if (label && !out.includes(label)) out.push(label)
    }
    return out
  }, [envelope])

  const effectiveSkills = useMemo(() => {
    const out: string[] = []
    if (!envelope) return out
    for (const entry of envelope.effective.skills) {
      const label = normalizeEffectiveSkill(entry)
      if (label && !out.includes(label)) out.push(label)
    }
    return out
  }, [envelope])

  // 试跑候选只取「effective 交集内 + Host 目录 enabled 且严格 read_only===true」的工具。
  const readOnlyTools = useMemo(() => {
    if (!catalog || catalogUnavailable) return [] as Array<{ key: string; server: string; tool: string }>
    const effectiveSet = new Set(effectiveMcpTools)
    const out: Array<{ key: string; server: string; tool: string }> = []
    for (const server of catalog.mcp_servers) {
      if (!server.enabled) continue
      for (const tool of server.tools) {
        if (!tool.read_only) continue
        const key = mcpToolKey(server.name, tool.name)
        if (effectiveSet.has(key)) out.push({ key, server: server.name, tool: tool.name })
      }
    }
    return out
  }, [catalog, catalogUnavailable, effectiveMcpTools])

  useEffect(() => {
    setRunToolKey(prev => (prev && readOnlyTools.some(o => o.key === prev) ? prev : (readOnlyTools[0]?.key ?? '')))
  }, [readOnlyTools])

  const selectedRunTool = readOnlyTools.find(o => o.key === runToolKey) ?? readOnlyTools[0] ?? null

  const handleRunTool = async () => {
    if (runningRef.current || !selectedRunTool || catalogUnavailable) return
    setRunError(null)
    setRunResult(null)

    const raw = runArgs.trim()
    let parsedArgs: unknown = {}
    if (raw.length > 0) {
      try {
        parsedArgs = JSON.parse(raw)
      } catch {
        // 非法 JSON 在前端直接拦截并报错，绝不发出 mcp-call 请求。
        setRunError(t('Invalid JSON arguments: expected a JSON object, e.g. {"query": "hello"}.'))
        return
      }
    }
    if (parsedArgs === null || typeof parsedArgs !== 'object' || Array.isArray(parsedArgs)) {
      setRunError(t('Invalid JSON arguments: top-level value must be a JSON object (not an array or primitive).'))
      return
    }

    runningRef.current = true
    setRunning(true)
    try {
      const res = await catsApi.invokeReadOnlyMcpTool(catId, {
        server: selectedRunTool.server,
        tool: selectedRunTool.tool,
        arguments: parsedArgs as Record<string, unknown>,
      })
      setRunResult(res)
    } catch (err) {
      setRunError(redactFailureMessage(formatCatsError(err, t)))
    } finally {
      runningRef.current = false
      setRunning(false)
    }
  }

  const canSave = !saving && !reloading && !loading && !conflict && !catalogUnavailable && !!catalog && !!envelope

  return (
    <div data-testid="cat-tool-policy-panel" style={{ maxWidth: 720 }}>
      <div
        data-testid="tool-policy-header"
        style={{
          display: 'flex',
          alignItems: 'center',
          gap: 8,
          marginBottom: 12,
          flexWrap: 'wrap',
        }}
      >
        <Wrench size={14} style={{ color: '#404040' }} />
        <span style={{ fontSize: 14, fontWeight: 600, color: '#1a1a1a' }}>{t('Tools & Skills')}</span>
        {envelope && (
          <span data-testid="tool-policy-version" style={{ fontSize: 12, color: '#737373' }}>
            policy_version {envelope.policy.policy_version}
          </span>
        )}
        {catalog && (
          <span data-testid="tool-catalog-version" style={badgeStyle}>
            catalog {String(catalog.catalog_version)}
          </span>
        )}
        <button
          type="button"
          data-testid="tool-policy-refresh"
          onClick={() => void handleRefresh()}
          disabled={reloading}
          style={{ ...quietButtonStyle, marginLeft: 'auto' }}
        >
          <RefreshCw size={13} />
          {reloading ? t('Refreshing…') : t('Refresh')}
        </button>
      </div>

      {loading && (
        <div data-testid="tool-policy-loading" style={{ fontSize: 13, color: '#737373', marginBottom: 12 }}>
          {t('Loading tool catalog and policy…')}
        </div>
      )}

      {catalogUnavailable && (
        <div data-testid="tool-catalog-fail-closed" role="alert" style={warningBannerStyle}>
          <ShieldAlert size={15} style={{ color: '#b45309', flexShrink: 0 }} />
          <div style={{ flex: 1, minWidth: 220, fontSize: 12, color: '#92400e', lineHeight: 1.5 }}>
            {catalogUnavailable}
          </div>
          <button
            type="button"
            data-testid="tool-catalog-retry"
            onClick={() => void handleRefresh()}
            disabled={reloading}
            style={quietButtonStyle}
          >
            {t('Retry')}
          </button>
        </div>
      )}

      {loadError && (
        <div data-testid="tool-policy-load-error" role="alert" style={{ ...errorBannerStyle, marginTop: 0, marginBottom: 16 }}>
          {loadError}
        </div>
      )}

      {notice && (
        <div data-testid="tool-policy-notice" role="status" style={noticeBannerStyle}>
          {notice}
        </div>
      )}

      {actionError && (
        <div data-testid="tool-policy-action-error" role="alert" style={{ ...errorBannerStyle, marginTop: 0, marginBottom: 16 }}>
          {actionError}
        </div>
      )}

      {conflict && (
        <div
          data-testid="tool-policy-conflict"
          role="alert"
          style={{
            marginBottom: 16,
            padding: '12px 14px',
            borderRadius: 8,
            border: '1px solid #fcd34d',
            backgroundColor: '#fffbeb',
            display: 'flex',
            alignItems: 'center',
            gap: 12,
            flexWrap: 'wrap',
          }}
        >
          <div style={{ fontSize: 13, color: '#92400e', flex: 1, minWidth: 220 }}>
            {t("409 policy_version_conflict: this cat's tool policy was modified elsewhere. Reload the latest policy before saving again.")}
          </div>
          <button
            type="button"
            data-testid="tool-policy-reload"
            onClick={() => void handleReloadPolicy()}
            disabled={reloading}
            style={quietButtonStyle}
          >
            <RefreshCw size={13} />
            {reloading ? t('Reloading…') : t('Reload policy')}
          </button>
        </div>
      )}

      {/* Host 目录只读展示 + Cat 授权表单 */}
      <section data-testid="tool-catalog-section" style={cardStyle}>
        <div style={sectionHeaderStyle}>
          <Lock size={13} style={{ color: '#737373' }} />
          <span style={sectionTitleStyle}>{t('Host tool catalog (read-only)')}</span>
          <span style={{ fontSize: 11, color: '#a3a3a3' }}>{t('Host ∩ Cat ∩ Workspace ∩ Run · default deny')}</span>
        </div>

        {catalog && (
          <>
            <div style={{ fontSize: 12, fontWeight: 600, color: '#404040', marginBottom: 6 }}>{t('MCP servers & tools')}</div>
            {catalog.mcp_servers.length === 0 ? (
              <div data-testid="catalog-empty" style={{ fontSize: 12, color: '#737373', marginBottom: 10 }}>
                {t('No MCP servers in host catalog.')}
              </div>
            ) : (
              catalog.mcp_servers.map(server => (
                <div
                  key={server.name}
                  data-testid={`catalog-server-${server.name}`}
                  style={{
                    padding: '10px 12px',
                    border: '1px solid #e5e5e5',
                    borderRadius: 8,
                    marginBottom: 10,
                    backgroundColor: '#fafafa',
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                    <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 13, fontWeight: 600, color: '#1a1a1a' }}>
                      <input
                        type="checkbox"
                        checked={selectedServers.has(server.name)}
                        onChange={() => setSelectedServers(prev => toggleInSet(prev, server.name))}
                        aria-label={t('Allow MCP server {name}', { name: server.name })}
                        data-testid={`tool-server-checkbox-${server.name}`}
                      />
                      {server.name}
                    </label>
                    <span
                      data-testid={`catalog-server-state-${server.name}`}
                      style={server.enabled ? { ...badgeStyle, ...READ_ONLY_BADGE } : { ...badgeStyle, ...WRITE_BADGE }}
                    >
                      {server.enabled ? t('enabled') : t('disabled')}
                    </span>
                  </div>

                  {server.tools.length === 0 ? (
                    <div style={{ fontSize: 12, color: '#737373', marginTop: 6 }}>{t('No tools listed.')}</div>
                  ) : (
                    <ul style={{ listStyle: 'none', margin: '8px 0 0', padding: 0 }}>
                      {server.tools.map(tool => {
                        const key = mcpToolKey(server.name, tool.name)
                        return (
                          <li
                            key={tool.name}
                            data-testid={`catalog-tool-${key}`}
                            style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', padding: '4px 0' }}
                          >
                            <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12, color: '#1a1a1a' }}>
                              <input
                                type="checkbox"
                                checked={selectedTools.has(key)}
                                onChange={() => setSelectedTools(prev => toggleInSet(prev, key))}
                                aria-label={t('Allow MCP tool {key}', { key })}
                                data-testid={`tool-tool-checkbox-${key}`}
                              />
                              <code style={{ fontFamily: MONO_FONT, fontSize: 12 }}>{key}</code>
                            </label>
                            <span
                              data-testid={`catalog-tool-badge-${key}`}
                              style={{ ...badgeStyle, ...(tool.read_only ? READ_ONLY_BADGE : WRITE_BADGE) }}
                            >
                              {tool.read_only ? t('read-only') : t('write')}
                            </span>
                            {tool.description && (
                              <span style={{ fontSize: 12, color: '#737373' }}>{tool.description}</span>
                            )}
                          </li>
                        )
                      })}
                    </ul>
                  )}
                </div>
              ))
            )}

            <div style={{ fontSize: 12, fontWeight: 600, color: '#404040', marginBottom: 6, marginTop: 12 }}>{t('Skills')}</div>
            {catalog.skills.length === 0 ? (
              <div data-testid="catalog-skills-empty" style={{ fontSize: 12, color: '#737373' }}>
                {t('No skills in host catalog.')}
              </div>
            ) : (
              <ul style={{ listStyle: 'none', margin: 0, padding: 0 }}>
                {catalog.skills.map(skill => (
                  <li
                    key={skill.name}
                    data-testid={`catalog-skill-${skill.name}`}
                    style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', padding: '4px 0' }}
                  >
                    <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12, color: '#1a1a1a' }}>
                      <input
                        type="checkbox"
                        checked={selectedSkills.has(skill.name)}
                        onChange={() => setSelectedSkills(prev => toggleInSet(prev, skill.name))}
                        aria-label={t('Allow skill {name}', { name: skill.name })}
                        data-testid={`tool-skill-checkbox-${skill.name}`}
                      />
                      <span>{skill.name}</span>
                    </label>
                    <span data-testid={`catalog-skill-source-${skill.name}`} style={badgeStyle}>
                      {skill.source || t('unknown')}
                    </span>
                    {skill.description && <span style={{ fontSize: 12, color: '#737373' }}>{skill.description}</span>}
                  </li>
                ))}
              </ul>
            )}
          </>
        )}

        {!catalog && !loading && !catalogUnavailable && (
          <div style={{ fontSize: 12, color: '#737373' }}>{t('Host tool catalog is not available.')}</div>
        )}

        <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 16, flexWrap: 'wrap' }}>
          <button
            type="button"
            data-testid="tool-policy-save"
            onClick={() => void handleSave()}
            disabled={!canSave}
            style={{
              ...primaryButtonStyle,
              opacity: canSave ? 1 : 0.5,
              cursor: canSave ? 'pointer' : 'not-allowed',
            }}
          >
            <Save size={13} />
            {saving ? t('Saving…') : t('Save Policy')}
          </button>
          {envelope && (
            <span style={{ fontSize: 11, color: '#a3a3a3' }}>
              CAS If-Match &quot;{envelope.policy.policy_version}&quot; · expected_policy_version{' '}
              {envelope.policy.policy_version}
            </span>
          )}
          {catalogUnavailable && (
            <span style={{ fontSize: 11, color: '#b45309' }}>{t('Fail-Closed: saving disabled while catalog is unavailable.')}</span>
          )}
        </div>
      </section>

      {/* 有效交集预览 */}
      <section data-testid="tool-effective-preview" style={cardStyle}>
        <div style={sectionHeaderStyle}>
          <span style={sectionTitleStyle}>{t('Effective intersection (Host ∩ Cat ∩ Workspace)')}</span>
        </div>
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: 12 }}>
          <div data-testid="effective-mcp-tools">
            <div style={{ fontSize: 12, fontWeight: 600, color: '#404040', marginBottom: 6 }}>
              {t('Effective MCP tools ({n})', { n: effectiveMcpTools.length })}
            </div>
            {effectiveMcpTools.length === 0 ? (
              <div data-testid="effective-mcp-tools-empty" style={{ fontSize: 12, color: '#737373' }}>
                {t('None')}
              </div>
            ) : (
              <ul style={{ listStyle: 'none', margin: 0, padding: 0 }}>
                {effectiveMcpTools.map(label => (
                  <li
                    key={label}
                    data-testid={`effective-mcp-tool-${label}`}
                    style={{ fontFamily: MONO_FONT, fontSize: 12, color: '#047857', padding: '2px 0' }}
                  >
                    {label}
                  </li>
                ))}
              </ul>
            )}
          </div>
          <div data-testid="effective-skills">
            <div style={{ fontSize: 12, fontWeight: 600, color: '#404040', marginBottom: 6 }}>
              {t('Effective skills ({n})', { n: effectiveSkills.length })}
            </div>
            {effectiveSkills.length === 0 ? (
              <div data-testid="effective-skills-empty" style={{ fontSize: 12, color: '#737373' }}>
                {t('None')}
              </div>
            ) : (
              <ul style={{ listStyle: 'none', margin: 0, padding: 0 }}>
                {effectiveSkills.map(label => (
                  <li
                    key={label}
                    data-testid={`effective-skill-${label}`}
                    style={{ fontFamily: MONO_FONT, fontSize: 12, color: '#047857', padding: '2px 0' }}
                  >
                    {label}
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>
      </section>

      {/* 只读 MCP 试跑 */}
      <section data-testid="tool-runner" style={cardStyle}>
        <div style={sectionHeaderStyle}>
          <span style={sectionTitleStyle}>{t('Read-only MCP runner')}</span>
          <span style={{ fontSize: 11, color: '#a3a3a3' }}>{t('only effective read-only tools are selectable')}</span>
        </div>

        <div style={{ marginBottom: 10 }}>
          <label htmlFor="tool-runner-select" style={labelStyle}>
            {t('Read-only tool')}
          </label>
          <select
            id="tool-runner-select"
            data-testid="tool-runner-select"
            value={selectedRunTool?.key ?? ''}
            onChange={e => setRunToolKey(e.target.value)}
            disabled={readOnlyTools.length === 0 || !!catalogUnavailable || running}
            style={fieldStyle}
          >
            {readOnlyTools.length === 0 && <option value="">{t('No effective read-only MCP tools')}</option>}
            {readOnlyTools.map(opt => (
              <option key={opt.key} value={opt.key}>
                {opt.key}
              </option>
            ))}
          </select>
        </div>

        <div style={{ marginBottom: 10 }}>
          <label htmlFor="tool-runner-args" style={labelStyle}>
            {t('Arguments (JSON object)')}
          </label>
          <textarea
            id="tool-runner-args"
            data-testid="tool-runner-args"
            value={runArgs}
            onChange={e => setRunArgs(e.target.value)}
            rows={4}
            spellCheck={false}
            style={{ ...fieldStyle, fontFamily: MONO_FONT, resize: 'vertical' }}
          />
        </div>

        <button
          type="button"
          data-testid="tool-runner-run"
          onClick={() => void handleRunTool()}
          disabled={running || !selectedRunTool || !!catalogUnavailable}
          style={{
            ...primaryButtonStyle,
            opacity: running || !selectedRunTool || !!catalogUnavailable ? 0.5 : 1,
            cursor: running || !selectedRunTool || !!catalogUnavailable ? 'not-allowed' : 'pointer',
          }}
        >
          <Play size={13} />
          {running ? t('Running…') : t('Run Read-Only Tool')}
        </button>

        {runError && (
          <div data-testid="tool-run-error" role="alert" style={errorBannerStyle}>
            {runError}
          </div>
        )}

        {runResult && (
          <div
            data-testid="tool-run-result"
            style={{
              marginTop: 12,
              padding: 12,
              border: '1px solid #e5e5e5',
              borderRadius: 8,
              backgroundColor: '#fafafa',
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', fontSize: 12, color: '#404040' }}>
              <span>
                {t('status: ')}<strong data-testid="tool-run-status">{runResult.status}</strong>
              </span>
              <span>
                tool_call_id: <code data-testid="tool-run-call-id" style={{ fontFamily: MONO_FONT }}>{runResult.tool_call_id}</code>
              </span>
              {runResult.redacted && (
                <span data-testid="tool-run-redacted" style={{ ...badgeStyle, ...READ_ONLY_BADGE }}>
                  {t('redacted')}
                </span>
              )}
            </div>
            <pre
              data-testid="tool-run-result-body"
              style={{
                margin: '10px 0 0',
                padding: 10,
                borderRadius: 6,
                backgroundColor: '#ffffff',
                border: '1px solid #e5e5e5',
                fontFamily: MONO_FONT,
                fontSize: 12,
                color: '#1a1a1a',
                whiteSpace: 'pre-wrap',
                wordBreak: 'break-word',
                maxHeight: 320,
                overflow: 'auto',
              }}
            >
              {formatResult(runResult.result)}
            </pre>
          </div>
        )}
      </section>

      <section data-testid="cats-native-mcp-section" style={cardStyle}>
        <McpSettingsPanel />
      </section>
    </div>
  )
}