import { useEffect, useMemo, useRef, useState } from 'react'
import { Pencil, Plus } from 'lucide-react'
import {
  BUILT_IN_CAT_TEMPLATES,
  PRESET_AVATARS,
  toPresetAvatarHash,
  type CatsTemplatesListResponse,
  type PresetAvatarId,
  type UpsertCatMetaInput,
} from '../../../../shared/catsTemplates'
import type { CatsEffort, CatsModelsResponse } from '../../services/catsApi'
import { catsApi, catsMetaApi } from '../../services/catsApi'
import { useCatsText } from '../../i18n/cats'
import { useI18n } from '../../i18n'
import { CatAvatarBadge } from './CatAvatarBadge'
import { redactFailureMessage } from './redact'

export interface NewCatProjectOption {
  id: string
  name: string
  path: string
}

export interface NewCatModalProps {
  onClose: () => void
  /** Called after the new Cat has been created (and optionally bound / seeded). */
  onCreated: (cat: { cat_id: string; display_name: string }) => void
  /** Current project workspace, offered as a bind target even without a catalog. */
  workspace?: string
  /** Project options supplied by the host (workspace catalog). */
  availableProjects?: NewCatProjectOption[]
  /** Optional role/SOUL prefill (e.g. Fork into a new Cat). */
  initialRoleDescription?: string
  /** Optional first message sent to the new Cat after creation (Fork context). */
  initialPrompt?: string
  /** Optional display-name prefill. */
  initialName?: string
  /** Optional source Cat label when opened from a Fork action; enables Fork seed-context UI. */
  forkSourceLabel?: string
}

interface CustomAvatarDraft {
  base64: string
  mimeType: 'image/png' | 'image/jpeg' | 'image/webp'
  previewUrl: string
}

const ALLOWED_AVATAR_MIMES = new Set(['image/png', 'image/jpeg', 'image/webp'])
const MAX_AVATAR_BYTES = 2 * 1024 * 1024

function arrayBufferToBase64(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf)
  let binary = ''
  const chunkSize = 0x8000
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize))
  }
  return btoa(binary)
}

function makeClientMessageId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID()
  }
  return `new-cat-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`
}

interface AvailableModelOption {
  key: string
  provider: string
  providerAccountId: string | null
  model: string
  label: string
  supportedEfforts: CatsEffort[]
}

function deriveAvailableModels(catalog: CatsModelsResponse | null): AvailableModelOption[] {
  if (!catalog || !Array.isArray(catalog.models)) return []
  const providerAvailable = (provider: string, accountId: string | null): boolean => {
    const entries = (catalog.providers ?? []).filter(p => p.provider === provider)
    if (entries.length === 0) return true
    const exact = entries.find(p => (p.provider_account_id ?? null) === accountId)
    if (exact) return exact.available !== false
    return entries.some(p => p.available !== false)
  }
  return catalog.models
    .filter(m => m && m.available !== false && m.provider && m.model)
    .filter(m => providerAvailable(m.provider, m.provider_account_id ?? null))
    .map(m => ({
      key: `${m.provider}::${m.provider_account_id ?? ''}::${m.model}`,
      provider: m.provider,
      providerAccountId: m.provider_account_id ?? null,
      model: m.model,
      label: `${m.display_name || m.model} · ${m.provider}${
        m.provider_account_id ? ` (${m.provider_account_id})` : ''
      }`,
      supportedEfforts: Array.isArray(m.supported_efforts) ? m.supported_efforts : [],
    }))
}

export function NewCatModal({
  onClose,
  onCreated,
  workspace,
  availableProjects,
  initialRoleDescription,
  initialPrompt,
  initialName,
  forkSourceLabel,
}: NewCatModalProps) {
  const t = useCatsText()
  const { lang } = useI18n()
  const catsLocale: 'zh' | 'en' = lang.startsWith('zh') ? 'zh' : 'en'

  const [displayName, setDisplayName] = useState(initialName ?? '')
  // Fork seed context lives in editable state so the owner can review / trim / clear it before creation.
  const [seedPrompt, setSeedPrompt] = useState(initialPrompt ?? '')
  const isForkMode = Boolean(forkSourceLabel || initialPrompt?.trim())
  const forkSourceDisplay = typeof forkSourceLabel === 'string' ? forkSourceLabel.trim() : ''
  const [roleDescription, setRoleDescription] = useState(initialRoleDescription ?? '')
  const [presetAvatarId, setPresetAvatarId] = useState<PresetAvatarId>('cat-nova')
  const [customAvatar, setCustomAvatar] = useState<CustomAvatarDraft | null>(null)
  const [avatarPopoverOpen, setAvatarPopoverOpen] = useState(false)
  const [templateMenuOpen, setTemplateMenuOpen] = useState(false)
  const [templateId, setTemplateId] = useState('')
  const [templateVersion, setTemplateVersion] = useState('')
  const [templates, setTemplates] = useState<CatsTemplatesListResponse>({
    builtIn: BUILT_IN_CAT_TEMPLATES,
    custom: [],
  })
  const [modelCatalog, setModelCatalog] = useState<CatsModelsResponse | null>(null)
  const [modelCatalogState, setModelCatalogState] = useState<'loading' | 'ready' | 'error'>('loading')
  const [selectedModelKey, setSelectedModelKey] = useState('')
  const availableModels = useMemo(() => deriveAvailableModels(modelCatalog), [modelCatalog])
  const selectedModelOption = useMemo(
    () => availableModels.find(opt => opt.key === selectedModelKey) ?? availableModels[0] ?? null,
    [availableModels, selectedModelKey]
  )
  const [workspacePath, setWorkspacePath] = useState('')
  const [bindOpen, setBindOpen] = useState(false)
  const [projectSearch, setProjectSearch] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const submittingRef = useRef(false)
  const dialogRef = useRef<HTMLDivElement | null>(null)
  const avatarPopoverRef = useRef<HTMLDivElement | null>(null)
  const templateMenuRef = useRef<HTMLDivElement | null>(null)
  const shortcutLabel = useMemo(() => {
    const nav = typeof navigator === 'undefined' ? null : navigator
    const uaData = nav ? (nav as Navigator & { userAgentData?: { platform?: string } }).userAgentData : undefined
    const platform = `${uaData?.platform ?? ''} ${nav?.platform ?? ''} ${nav?.userAgent ?? ''}`
    return /mac|iphone|ipad|ipod/i.test(platform) ? '⌘ ↵' : 'Ctrl ↵'
  }, [])

  const projectOptions = useMemo<NewCatProjectOption[]>(() => {
    const merged: NewCatProjectOption[] = []
    const seen = new Set<string>()
    for (const p of availableProjects ?? []) {
      if (!p.path || seen.has(p.path)) continue
      seen.add(p.path)
      merged.push(p)
    }
    if (workspace && !seen.has(workspace)) {
      const name = workspace.split(/[\\/]/).filter(Boolean).pop() || workspace
      merged.push({ id: 'current-workspace', name, path: workspace })
    }
    return merged
  }, [availableProjects, workspace])

  const filteredProjects = useMemo(() => {
    const q = projectSearch.trim().toLowerCase()
    if (!q) return projectOptions
    return projectOptions.filter(
      p => p.name.toLowerCase().includes(q) || p.path.toLowerCase().includes(q)
    )
  }, [projectOptions, projectSearch])

  // Load custom templates (best-effort; built-in templates are always available).
  useEffect(() => {
    if (!catsMetaApi.isAvailable()) return
    let cancelled = false
    void catsMetaApi
      .listTemplates()
      .then(res => {
        if (!cancelled && res) setTemplates(res)
      })
      .catch(() => undefined)
    return () => {
      cancelled = true
    }
  }, [])

  // Resolve the default provider/model from the catalog (non-blocking; failure degrades).
  useEffect(() => {
    let cancelled = false
    const loadModels = async () => {
      try {
        const res = await catsApi.getModels()
        if (cancelled) return
        setModelCatalog(res ?? null)
        setModelCatalogState('ready')
      } catch {
        if (cancelled) return
        setModelCatalog(null)
        setModelCatalogState('error')
      }
    }
    void loadModels()
    return () => {
      cancelled = true
    }
  }, [])

  useEffect(() => {
    if (availableModels.length === 0) return
    setSelectedModelKey(prev =>
      prev && availableModels.some(opt => opt.key === prev) ? prev : availableModels[0].key
    )
  }, [availableModels])

  useEffect(() => {
    const getFocusableElements = (root: HTMLElement): HTMLElement[] => {
      const selector = [
        'a[href]',
        'button:not([disabled])',
        'textarea:not([disabled])',
        'input:not([disabled])',
        'select:not([disabled])',
        '[tabindex]:not([tabindex="-1"])',
      ].join(',')
      return Array.from(root.querySelectorAll<HTMLElement>(selector)).filter(el => {
        if (el.getAttribute('aria-hidden') === 'true') return false
        if (el.hasAttribute('hidden')) return false
        if (el.style.display === 'none') return false
        if (el.tabIndex < 0) return false
        return true
      })
    }

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        // O-2: close the current popover/menu first so typed draft is not lost.
        if (avatarPopoverOpen || templateMenuOpen) {
          e.preventDefault()
          e.stopPropagation()
          setAvatarPopoverOpen(false)
          setTemplateMenuOpen(false)
          return
        }
        if (!submittingRef.current) onClose()
        return
      }
      if (e.key !== 'Tab') return
      const dialog = dialogRef.current
      if (!dialog) return
      const focusables = getFocusableElements(dialog)
      if (focusables.length === 0) {
        e.preventDefault()
        return
      }
      const active = document.activeElement as HTMLElement | null
      const activeIndex = active ? focusables.indexOf(active) : -1
      const insideDialog = Boolean(active && dialog.contains(active))
      if (e.shiftKey) {
        if (!insideDialog || activeIndex <= 0) {
          e.preventDefault()
          focusables[focusables.length - 1]?.focus()
        }
      } else if (!insideDialog || activeIndex === -1 || activeIndex === focusables.length - 1) {
        e.preventDefault()
        focusables[0]?.focus()
      }
    }
    document.addEventListener('keydown', onKeyDown, true)
    return () => document.removeEventListener('keydown', onKeyDown, true)
  }, [onClose, avatarPopoverOpen, templateMenuOpen])

  // O-2: clicking anywhere outside an open avatar popover / template menu closes it.
  useEffect(() => {
    if (!avatarPopoverOpen && !templateMenuOpen) return
    const onMouseDown = (e: MouseEvent) => {
      const target = e.target as Node | null
      if (!target) return
      if (
        avatarPopoverOpen &&
        avatarPopoverRef.current &&
        !avatarPopoverRef.current.contains(target)
      ) {
        setAvatarPopoverOpen(false)
      }
      if (
        templateMenuOpen &&
        templateMenuRef.current &&
        !templateMenuRef.current.contains(target)
      ) {
        setTemplateMenuOpen(false)
      }
    }
    document.addEventListener('mousedown', onMouseDown, true)
    return () => document.removeEventListener('mousedown', onMouseDown, true)
  }, [avatarPopoverOpen, templateMenuOpen])

  const handleApplyTemplate = (nextTemplateId: string) => {
    if (!nextTemplateId) {
      setTemplateId('')
      setTemplateVersion('')
      return
    }
    const builtIn = templates.builtIn.find(tpl => tpl.id === nextTemplateId)
    if (builtIn) {
      setTemplateId(builtIn.id)
      setTemplateVersion(builtIn.version)
      setDisplayName(builtIn.name[catsLocale])
      setRoleDescription(builtIn.soulPrompt[catsLocale])
      setPresetAvatarId(builtIn.presetAvatarId)
      setCustomAvatar(null)
      return
    }
    const custom = templates.custom.find(tpl => tpl.template_id === nextTemplateId)
    if (custom) {
      setTemplateId(custom.template_id)
      setTemplateVersion(custom.version)
      setDisplayName(custom.name)
      setRoleDescription(custom.soul_prompt)
      setCustomAvatar(null)
    }
  }

  const handleAvatarFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0]
    e.target.value = ''
    if (!file) return
    if (!ALLOWED_AVATAR_MIMES.has(file.type) || file.size <= 0 || file.size > MAX_AVATAR_BYTES) {
      setError(t('Invalid avatar file: only PNG, JPEG, or WebP up to 2 MB are allowed.'))
      return
    }
    try {
      const buf = await file.arrayBuffer()
      const base64 = arrayBufferToBase64(buf)
      const mimeType = file.type as CustomAvatarDraft['mimeType']
      const previewUrl = `data:${mimeType};base64,${base64}`
      setError(null)
      setCustomAvatar({ base64, mimeType, previewUrl })
      setAvatarPopoverOpen(false)
    } catch {
      setError(t('Invalid avatar file: only PNG, JPEG, or WebP up to 2 MB are allowed.'))
    }
  }

  const handleCreate = async () => {
    if (submittingRef.current) return
    const name = displayName.trim()
    if (!name) {
      setError(t('Display name is required.'))
      return
    }
    submittingRef.current = true
    setSubmitting(true)
    setError(null)
    try {
      const resolvedTemplate = templates.builtIn.find(tpl => tpl.id === templateId)
      const resolvedCustom = templates.custom.find(tpl => tpl.template_id === templateId)
      const chosenModel = selectedModelOption ?? availableModels[0] ?? null
      const templateEffort = (resolvedTemplate?.defaultEffort ?? resolvedCustom?.default_effort ?? null) as CatsEffort | null
      let chosenEffort: CatsEffort | null =
        templateEffort ?? chosenModel?.supportedEfforts[0] ?? null
      if (
        chosenEffort &&
        chosenModel &&
        chosenModel.supportedEfforts.length > 0 &&
        !chosenModel.supportedEfforts.includes(chosenEffort)
      ) {
        chosenEffort = chosenModel.supportedEfforts[0]
      }
      const res = await catsApi.createCat({
        display_name: name,
        provider: chosenModel ? chosenModel.provider : null,
        provider_account_id: chosenModel ? chosenModel.providerAccountId : null,
        model: chosenModel ? chosenModel.model : null,
        effort: chosenEffort,
        permission_mode: 'controlled',
      })
      const created = res?.cat
      if (!created?.cat_id) throw new Error(t('Unknown error'))
      const createdId = created.cat_id
      const createdName = created.display_name || name

      const roleText = roleDescription.trim()
      let soulPending = false
      if (roleText) {
        try {
          await catsApi.writeSoul({ text: roleText, reason: 'Initial Cat SOUL' })
        } catch {
          soulPending = true
        }
      }

      const bindPath = workspacePath.trim()
      if (bindPath) {
        try {
          await catsApi.createWorkspaceBinding(createdId, { repo_path: bindPath })
        } catch {
          // Best-effort workspace binding; Cat creation itself already succeeded.
        }
      }

      try {
        if (catsMetaApi.isAvailable() && typeof catsMetaApi.upsertCatMeta === 'function') {
          let avatarHash = customAvatar ? null : toPresetAvatarHash(presetAvatarId)
          if (customAvatar && typeof catsMetaApi.uploadAvatar === 'function') {
            const uploaded = await catsMetaApi.uploadAvatar({
              catId: createdId,
              base64: customAvatar.base64,
              mimeType: customAvatar.mimeType,
            })
            avatarHash = uploaded.avatar_hash
          }
          const metaInput: UpsertCatMetaInput = {
            cat_id: createdId,
            avatar_hash: avatarHash,
            template_id: templateId || null,
            template_version: templateVersion || null,
            soul_pending: soulPending ? 1 : 0,
            metadata_pending: 0,
          }
          await catsMetaApi.upsertCatMeta(metaInput)
        }
      } catch {
        // Metadata/avatar persistence is non-blocking; inventory refresh below.
      }

      const promptText = seedPrompt.trim()
      if (promptText) {
        try {
          await catsApi.sendChatMessage(createdId, {
            content: promptText,
            client_message_id: makeClientMessageId(),
          })
        } catch {
          // The new Cat still exists; the owner can continue the branch manually.
        }
      }

      window.dispatchEvent(new CustomEvent('cats:inventory-changed'))
      onCreated({ cat_id: createdId, display_name: createdName })
    } catch (err) {
      const detail = err instanceof Error ? err.message : t('Unknown error')
      setError(redactFailureMessage(detail))
    } finally {
      submittingRef.current = false
      setSubmitting(false)
    }
  }

const labelClass =
    'block text-[11px] font-medium text-neutral-500 dark:text-neutral-400 mb-1.5'
  const fieldClass =
    'w-full rounded-xl border border-neutral-200 dark:border-neutral-700 bg-white dark:bg-neutral-950 px-3 py-2 text-xs text-neutral-900 dark:text-neutral-100 focus:outline-none focus:border-neutral-400 dark:focus:border-neutral-500'
  const quietBtn =
    'inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-md border border-neutral-200 dark:border-neutral-700 text-xs text-neutral-700 dark:text-neutral-300 hover:bg-neutral-100 dark:hover:bg-neutral-800 disabled:opacity-50'

  return (
    <div
      data-testid="new-cat-modal"
      role="dialog"
      aria-modal="true"
      aria-label={t('New Cat')}
      className="fixed inset-0 z-[10000] flex items-center justify-center bg-black/40 p-4 backdrop-blur-[1px]"
      onMouseDown={e => {
        if (e.target === e.currentTarget && !submitting) onClose()
      }}
    >
      <div
        ref={dialogRef}
        tabIndex={-1}
        className="w-[520px] max-w-[calc(100vw-32px)] max-h-[90vh] overflow-y-auto rounded-2xl border border-neutral-200/80 dark:border-neutral-800 bg-white dark:bg-neutral-900 shadow-2xl"
        onKeyDown={e => {
          if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
            e.preventDefault()
            void handleCreate()
          }
        }}
      >
        {/* 1. Title row: minimal, no divider noise */}
        <div className="flex items-center justify-between px-5 pt-4 pb-1.5">
          <h2 className="text-sm font-medium text-neutral-800 dark:text-neutral-100">
            {t('New Cat')}
          </h2>
          <button
            type="button"
            data-testid="new-cat-close"
            onClick={onClose}
            disabled={submitting}
            aria-label={t('Close')}
            className="h-6 w-6 rounded-md inline-flex items-center justify-center text-neutral-300 hover:text-neutral-500 dark:text-neutral-600 dark:hover:text-neutral-300 disabled:opacity-40 transition-colors"
          >
            <span aria-hidden="true" className="text-lg leading-none">
              ×
            </span>
          </button>
        </div>

        <div className="px-5 pb-4 space-y-4">
          {/* 2. Hero row: 64x64 rounded avatar with floating pencil + large borderless name input */}
          <div className="flex items-center gap-4 pt-1">
            <div ref={avatarPopoverRef}
              className="relative shrink-0"
              data-testid="new-cat-avatar-hero"
            >
              <button
                type="button"
                data-testid="new-cat-avatar-trigger"
                aria-label={t('Change avatar')}
                aria-expanded={avatarPopoverOpen}
                onClick={() => {
                  setAvatarPopoverOpen(open => !open)
                  setTemplateMenuOpen(false)
                }}
                className="block rounded-full focus:outline-none focus-visible:ring-2 focus-visible:ring-neutral-300"
              >
                <CatAvatarBadge
                  avatarHash={customAvatar ? null : toPresetAvatarHash(presetAvatarId)}
                  avatarDataUrl={customAvatar?.previewUrl}
                  displayName={displayName || t('New Cat')}
                  size={64}
                />
              </button>
              <button
                type="button"
                data-testid="new-cat-avatar-edit"
                aria-label={t('Change avatar')}
                title={t('Change avatar')}
                onClick={() => {
                  setAvatarPopoverOpen(open => !open)
                  setTemplateMenuOpen(false)
                }}
                className="absolute -bottom-0.5 -right-0.5 h-5 w-5 rounded-full border border-neutral-200 bg-white dark:border-neutral-700 dark:bg-neutral-800 shadow-sm inline-flex items-center justify-center text-neutral-500 dark:text-neutral-300 hover:text-neutral-900 dark:hover:text-neutral-100 transition-colors"
              >
                <Pencil className="w-3 h-3" />
              </button>

              {avatarPopoverOpen && (
                <div
                  data-testid="new-cat-avatar-popover"
                  className="absolute left-0 top-full mt-2 z-30 w-64 rounded-2xl border border-neutral-200 dark:border-neutral-700 bg-white dark:bg-neutral-900 p-3 shadow-xl"
                >
                  <div
                    data-testid="new-cat-avatar-preset-list"
                    className="flex items-center gap-2 flex-wrap"
                  >
                    {PRESET_AVATARS.map(preset => {
                      const selected = !customAvatar && presetAvatarId === preset.id
                      return (
                        <button
                          key={preset.id}
                          type="button"
                          data-testid={`new-cat-avatar-preset-${preset.id}`}
                          title={preset.label[catsLocale]}
                          aria-label={preset.label[catsLocale]}
                          aria-pressed={selected}
                          onClick={() => {
                            setPresetAvatarId(preset.id as PresetAvatarId)
                            setCustomAvatar(null)
                            setAvatarPopoverOpen(false)
                          }}
                          style={{
                            width: 30,
                            height: 30,
                            borderRadius: '50%',
                            border: selected ? '2px solid #1a1a1a' : '1px solid #e5e5e5',
                            boxShadow: selected ? '0 0 0 2px rgba(26,26,26,0.12)' : 'none',
                            backgroundColor: preset.bgColor,
                            color: preset.accentColor,
                            cursor: 'pointer',
                            fontSize: 15,
                            display: 'inline-flex',
                            alignItems: 'center',
                            justifyContent: 'center',
                          }}
                        >
                          {preset.symbol}
                        </button>
                      )
                    })}
                  </div>
                  <label className={`${quietBtn} mt-2.5 w-full justify-center`} style={{ cursor: 'pointer' }}>
                    {t('Upload custom avatar')}
                    <input
                      type="file"
                      data-testid="new-cat-avatar-upload"
                      accept="image/png,image/jpeg,image/webp"
                      onChange={e => void handleAvatarFileChange(e)}
                      style={{ display: 'none' }}
                    />
                  </label>
                  <div className="mt-1.5 text-[11px] text-neutral-400">
                    {t('PNG, JPEG, or WebP (max 2 MB)')}
                  </div>
                </div>
              )}
            </div>

            <input
              id="new-cat-name"
              data-testid="new-cat-name"
              autoFocus
              required
              aria-required="true"
              aria-label={t('Name')}
              value={displayName}
              onChange={e => setDisplayName(e.target.value)}
              placeholder={t('Name')}
              className="flex-1 min-w-0 border-transparent bg-transparent px-0 py-1 text-xl font-semibold text-neutral-900 dark:text-neutral-100 placeholder:text-neutral-300 dark:placeholder:text-neutral-600 focus:border-transparent focus:outline-none focus:ring-0"
            />
          </div>

          {/* 3. Single clean role description box */}
          <textarea
            id="new-cat-soul"
            data-testid="new-cat-soul"
            aria-label={t('Who it is and what it does')}
            rows={3}
            value={roleDescription}
            onChange={e => setRoleDescription(e.target.value)}
            placeholder={t('Who it is and what it does')}
            className="w-full resize-none rounded-xl border border-neutral-200 dark:border-neutral-700 bg-neutral-50/50 dark:bg-neutral-950/50 px-3 py-2.5 text-sm leading-relaxed text-neutral-900 dark:text-neutral-100 placeholder:text-neutral-300 dark:placeholder:text-neutral-600 focus:outline-none focus:border-neutral-400 dark:focus:border-neutral-500"
          />

          {/* Fork provenance + editable inherited seed context (only in Fork mode) */}
          {isForkMode && (
            <div className="space-y-2" data-testid="new-cat-fork-section">
              <div
                data-testid="new-cat-fork-banner"
                role="status"
                className="rounded-xl border border-sky-200 bg-sky-50 px-3 py-2 text-xs text-sky-900 dark:border-sky-800 dark:bg-sky-950/40 dark:text-sky-100"
              >
                <div className="font-medium">
                  {forkSourceDisplay
                    ? t('Fork source: Cat "{name}"', { name: forkSourceDisplay })
                    : t('Fork source: existing Cat')}
                </div>
                <div className="text-[11px] opacity-80">
                  {t(
                    'The prior conversation below will seed the new Cat as its first message. Review, trim, or clear it before creating.'
                  )}
                </div>
              </div>
              <div>
                <label htmlFor="new-cat-fork-prompt" className={labelClass}>
                  {t('Initial Seed Context')}
                </label>
                <textarea
                  id="new-cat-fork-prompt"
                  data-testid="new-cat-fork-prompt"
                  rows={5}
                  value={seedPrompt}
                  onChange={e => setSeedPrompt(e.target.value)}
                  placeholder={t('Edit or clear the inherited context…')}
                  className={`${fieldClass} resize-y font-mono text-[11px]`}
                />
              </div>
            </div>
          )}

          {/* 4. Compact two-column row: computer (read-only) + agent model selector */}
          <div className="grid grid-cols-2 gap-3">
            <div>
              <div className={labelClass}>{t('Computer')}</div>
              <div
                data-testid="new-cat-computer"
                className="w-full rounded-xl border border-neutral-200 dark:border-neutral-700 bg-neutral-50/60 dark:bg-neutral-950/60 px-3 py-2 text-xs text-neutral-700 dark:text-neutral-300 select-none"
              >
                {`🖥 ${t('Local Windows')}`}
              </div>
            </div>
            <div>
              <label htmlFor="new-cat-model" className={labelClass}>
                {t('Agent')}
              </label>
              {availableModels.length > 0 ? (
                <select
                  id="new-cat-model"
                  data-testid="new-cat-model"
                  value={selectedModelOption?.key ?? ''}
                  onChange={e => setSelectedModelKey(e.target.value)}
                  className={fieldClass}
                >
                  {availableModels.map(opt => (
                    <option key={opt.key} value={opt.key}>
                      {opt.label}
                    </option>
                  ))}
                </select>
              ) : (
                <div
                  id="new-cat-model"
                  data-testid="new-cat-model-status"
                  className="rounded-xl border border-neutral-200 dark:border-neutral-700 bg-neutral-50 dark:bg-neutral-950 px-3 py-2 text-[11px] text-neutral-500"
                >
                  {modelCatalogState === 'loading'
                    ? t('Loading available models…')
                    : modelCatalogState === 'error'
                      ? t('Model catalog unavailable. You can create the Cat now and configure a model later.')
                      : t('No available models found. You can create the Cat now and configure a model later.')}
                </div>
              )}
            </div>
          </div>

          {/* 5. Dashed capsule project bind */}
          <div>
            {!bindOpen && !workspacePath ? (
              <button
                type="button"
                data-testid="new-cat-bind-toggle"
                onClick={() => {
                  setProjectSearch('')
                  setBindOpen(true)
                }}
                className="inline-flex items-center gap-1.5 rounded-full border border-dashed border-neutral-300 dark:border-neutral-600 px-3 py-1.5 text-xs text-neutral-600 dark:text-neutral-300 hover:bg-neutral-50 dark:hover:bg-neutral-800 transition-colors"
              >
                <Plus className="w-3.5 h-3.5" />
                {t('Bind to project')}
              </button>
            ) : (
              <div
                data-testid="new-cat-project-picker"
                className="p-2.5 rounded-xl border border-neutral-200 dark:border-neutral-700 bg-neutral-50/60 dark:bg-neutral-950/50"
              >
                <div className="flex items-center justify-between gap-2 mb-2">
                  <span className="text-xs font-medium text-neutral-600 dark:text-neutral-400">
                    {t('Bind to project (optional)')}
                  </span>
                  {workspacePath && (
                    <span
                      data-testid="new-cat-project-selected"
                      className="text-[11px] text-neutral-600 dark:text-neutral-300 truncate max-w-[60%]"
                    >
                      {workspacePath}
                    </span>
                  )}
                </div>
                <input
                  type="text"
                  data-testid="new-cat-project-search"
                  value={projectSearch}
                  onChange={e => setProjectSearch(e.target.value)}
                  placeholder={t('Search projects…')}
                  className={`${fieldClass} mb-2 py-1.5 text-[11px]`}
                />
                <div className="flex flex-col gap-1 max-h-36 overflow-y-auto">
                  <button
                    type="button"
                    data-testid="new-cat-project-none"
                    onClick={() => setWorkspacePath('')}
                    className="text-left px-2 py-1.5 rounded-lg text-xs text-neutral-700 dark:text-neutral-300 hover:bg-neutral-100 dark:hover:bg-neutral-800"
                  >
                    {t('None (standalone)')}
                  </button>
                  {filteredProjects.map(proj => {
                    const selected = workspacePath === proj.path
                    return (
                      <button
                        key={`${proj.id}:${proj.path}`}
                        type="button"
                        data-testid={`new-cat-project-option-${proj.id}`}
                        aria-pressed={selected}
                        onClick={() => setWorkspacePath(proj.path)}
                        className={`text-left px-2 py-1.5 rounded-lg text-xs flex items-center justify-between gap-2 ${
                          selected
                            ? 'bg-neutral-200 dark:bg-neutral-700 text-neutral-900 dark:text-neutral-100'
                            : 'text-neutral-800 dark:text-neutral-200 hover:bg-neutral-100 dark:hover:bg-neutral-800'
                        }`}
                      >
                        <span className="font-medium">{proj.name}</span>
                        <span className="text-[11px] text-neutral-500 truncate">{proj.path}</span>
                      </button>
                    )
                  })}
                  {projectSearch.trim() !== '' && filteredProjects.length === 0 && (
                    <div className="px-2 py-1.5 text-xs text-neutral-500">{t('No matching projects.')}</div>
                  )}
                </div>
              </div>
            )}
          </div>

          {error && (
            <div
              data-testid="new-cat-error"
              className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700"
            >
              {error}
            </div>
          )}
        </div>

        {/* 6. Minimal right-aligned action bar: template popover trigger + black create with shortcut badge */}
        <div className="flex items-center justify-end gap-2 px-5 pb-5 pt-0.5">
          <div className="relative" ref={templateMenuRef}>
            {templateMenuOpen && (
              <div
                data-testid="new-cat-template-menu"
                className="absolute right-0 bottom-full mb-2 z-30 w-56 max-h-64 overflow-y-auto rounded-2xl border border-neutral-200 dark:border-neutral-700 bg-white dark:bg-neutral-900 p-1.5 shadow-xl"
              >
                <button
                  type="button"
                  data-testid="new-cat-template-none"
                  onClick={() => {
                    handleApplyTemplate('')
                    setTemplateMenuOpen(false)
                  }}
                  className="w-full text-left rounded-lg px-2.5 py-2 text-xs text-neutral-500 hover:bg-neutral-50 dark:hover:bg-neutral-800"
                >
                  {t('(no template)')}
                </button>
                {templates.builtIn.map(tpl => (
                  <button
                    key={tpl.id}
                    type="button"
                    data-testid={`new-cat-template-option-${tpl.id}`}
                    onClick={() => {
                      handleApplyTemplate(tpl.id)
                      setTemplateMenuOpen(false)
                    }}
                    className={`w-full text-left rounded-lg px-2.5 py-2 text-xs transition-colors ${
                      templateId === tpl.id
                        ? 'bg-neutral-100 dark:bg-neutral-800 text-neutral-900 dark:text-neutral-100 font-medium'
                        : 'text-neutral-700 dark:text-neutral-300 hover:bg-neutral-50 dark:hover:bg-neutral-800'
                    }`}
                  >
                    {tpl.name[catsLocale]}
                  </button>
                ))}
                {templates.custom.map(tpl => (
                  <button
                    key={tpl.template_id}
                    type="button"
                    data-testid={`new-cat-template-option-${tpl.template_id}`}
                    onClick={() => {
                      handleApplyTemplate(tpl.template_id)
                      setTemplateMenuOpen(false)
                    }}
                    className={`w-full text-left rounded-lg px-2.5 py-2 text-xs transition-colors ${
                      templateId === tpl.template_id
                        ? 'bg-neutral-100 dark:bg-neutral-800 text-neutral-900 dark:text-neutral-100 font-medium'
                        : 'text-neutral-700 dark:text-neutral-300 hover:bg-neutral-50 dark:hover:bg-neutral-800'
                    }`}
                  >
                    {tpl.name}
                  </button>
                ))}
              </div>
            )}
            <button
              type="button"
              data-testid="new-cat-template"
              aria-expanded={templateMenuOpen}
              onClick={() => {
                setTemplateMenuOpen(open => !open)
                setAvatarPopoverOpen(false)
              }}
              className="inline-flex items-center gap-1.5 rounded-lg border border-neutral-200 dark:border-neutral-700 bg-white dark:bg-neutral-900 px-3 py-2 text-xs text-neutral-600 dark:text-neutral-300 hover:bg-neutral-50 dark:hover:bg-neutral-800 transition-colors"
            >
              {`⊞ ${t('Template')}`}
            </button>
          </div>
          <button
            type="button"
            data-testid="new-cat-submit"
            disabled={submitting || !displayName.trim()}
            onClick={() => void handleCreate()}
            className="inline-flex items-center gap-2 rounded-lg bg-neutral-900 dark:bg-neutral-100 px-4 py-2 text-xs font-medium text-white dark:text-neutral-900 hover:bg-neutral-800 dark:hover:bg-neutral-200 disabled:opacity-40 disabled:cursor-not-allowed transition-colors"
          >
            <span>{submitting ? t('Creating…') : t('Create')}</span>
            <kbd
              data-testid="new-cat-submit-shortcut"
              className="rounded bg-white/15 dark:bg-neutral-900/10 px-1.5 py-0.5 text-[10px] font-normal text-white/80 dark:text-neutral-600"
            >
              {shortcutLabel}
            </kbd>
          </button>
        </div>
      </div>
    </div>
  )
}