// @vitest-environment happy-dom
import React from 'react'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, cleanup, waitFor, act } from '@testing-library/react'

const mockCatsApi = vi.hoisted(() => ({
  getCat: vi.fn(),
  getChatMessages: vi.fn(),
  getCatActivity: vi.fn(),
  getModels: vi.fn(),
  listWorkspaceBindings: vi.fn(),
  createWorkspaceBinding: vi.fn(),
  deleteWorkspaceBinding: vi.fn(),
  pauseCat: vi.fn(),
  resumeCat: vi.fn(),
  deleteCat: vi.fn(),
  updateCatConfig: vi.fn(),
  forgetCat: vi.fn(),
  getToolsCatalog: vi.fn(),
  getCatToolPolicy: vi.fn(),
  getCatsMemory: vi.fn(),
  writeSoul: vi.fn(),
  getCatAutomations: vi.fn(),
  listCatConnectors: vi.fn(),
  upsertCatConnector: vi.fn(),
  deleteCatConnector: vi.fn(),
  testCatConnector: vi.fn(),
  patchCatConnector: vi.fn(),
  getCatConnectorMembers: vi.fn(),
  startCatFeishuQr: vi.fn(),
  pollCatFeishuQr: vi.fn(),
  cancelCatFeishuQr: vi.fn(),
  listCatAutomations: vi.fn(),
  createCatAutomation: vi.fn(),
  updateCatAutomation: vi.fn(),
  deleteCatAutomation: vi.fn(),
  runCatAutomation: vi.fn(),
  listCatMemoryHistory: vi.fn(),
  undoCatMemory: vi.fn(),
  listHandoffItems: vi.fn(),
  listGroups: vi.fn(),
  getGroupDetail: vi.fn(),
  listCatFiles: vi.fn(),
  readCatFile: vi.fn(),
}))

const mockMetaApi = vi.hoisted(() => ({
  getCatMeta: vi.fn(),
  getAvatarDataUrl: vi.fn(),
  uploadAvatar: vi.fn(),
  upsertCatMeta: vi.fn(),
  deleteCatMeta: vi.fn(),
  getCatPreferences: vi.fn(),
  updateCatPreferences: vi.fn(),
  listGroupUserMessages: vi.fn(),
}))

vi.mock('../../src/renderer/src/services/catsApi', async () => {
  const actual = await vi.importActual<typeof import('../../src/renderer/src/services/catsApi')>(
    '../../src/renderer/src/services/catsApi'
  )
  return {
    ...actual,
    catsApi: { ...actual.catsApi, ...mockCatsApi },
    catsMetaApi: { ...actual.catsMetaApi, ...mockMetaApi },
  }
})

vi.mock('../../src/renderer/src/components/Sidebar', () => ({ Sidebar: () => null }))
vi.mock('../../src/renderer/src/components/BrowserDock', () => ({ BrowserDock: () => null }))
vi.mock('../../src/renderer/src/components/TerminalView', () => ({ TerminalView: () => null }))
vi.mock('../../src/renderer/src/components/SettingsModal', () => ({ SettingsModal: () => null }))
vi.mock('../../src/renderer/src/components/ArtifactsModal', () => ({ ArtifactsModal: () => null }))
vi.mock('../../src/renderer/src/components/ArtifactsGalleryView', () => ({ ArtifactsGalleryView: () => null }))
vi.mock('../../src/renderer/src/components/ScheduledTasksView', () => ({ ScheduledTasksView: () => null }))
vi.mock('../../src/renderer/src/components/SubagentsView', () => ({ SubagentsView: () => null }))
vi.mock('../../src/renderer/src/components/WordWorkbenchView', () => ({ WordWorkbenchView: () => null }))
vi.mock('../../src/renderer/src/components/LibraryView', () => ({ LibraryView: () => null }))
vi.mock('../../src/renderer/src/components/cats', () => ({ CatsWorkbench: () => null }))
vi.mock('../../src/renderer/src/components/RightAuxiliaryBar', () => ({ RightAuxiliaryBar: () => null }))
vi.mock('../../src/renderer/src/components/ArtifactCanvas', () => ({ ArtifactCanvas: () => null }))
const mockToast = vi.hoisted(() => ({ showToast: vi.fn() }))

vi.mock('../../src/renderer/src/components/word/components/toast-bus', () => ({
  showToast: mockToast.showToast,
  setToastEmitter: vi.fn(),
}))

vi.mock('../../src/renderer/src/components/word/components/toast', () => ({ ToastHost: () => null }))
vi.mock('../../src/renderer/src/workspace/SplitRenderer', () => ({ SplitRenderer: () => null }))
vi.mock('../../src/renderer/src/workspace/pane-content', () => ({ registerBuiltinTabs: vi.fn() }))
vi.mock('../../src/renderer/src/workspace/WorkspaceDnd', () => ({
  WorkspaceDnd: ({ children }: { children?: React.ReactNode }) => children ?? null,
  SidebarDropZone: ({ children }: { children?: React.ReactNode }) => children ?? null,
}))
vi.mock('../../src/renderer/src/utils/perfProbe', () => ({
  installFrameProbe: vi.fn(() => ({})),
  uninstallFrameProbe: vi.fn(),
}))

import { CatRightSidebar } from '../../src/renderer/src/components/cats/CatRightSidebar'
import { ToggleSwitch } from '../../src/renderer/src/components/cats/ToggleSwitch'
import App from '../../src/renderer/src/App'
import { useLayoutStore } from '../../src/renderer/src/workspace/layout-store'
import { useWorkspaceCatalog } from '../../src/renderer/src/stores/workspaceCatalog'
import { CatsApiError } from '../../src/renderer/src/services/catsApi'
import { I18nProvider } from '../../src/renderer/src/i18n'

const CAT = {
  cat_id: 'cat-o1',
  display_name: 'O1 Tester',
  state: 'active' as 'active' | 'paused' | 'retired',
  soul_sha256: null,
  provider: 'anthropic',
  provider_account_id: 'default',
  model: 'sonnet',
  effort: 'medium' as const,
  permission_mode: 'controlled' as const,
  config_version: 3,
  created_at: '2026-12-18T00:00:00Z',
  updated_at: '2026-12-18T01:00:00Z',
  version: 2,
}

const PREFS = {
  cat_id: 'cat-o1',
  memory_maintenance_enabled: true,
  stale_after_days: 7 as const,
  who_can_ask: 'owner_only' as const,
  notifications: {
    muted: false,
    needs_permission: true,
    task_completed: true,
    task_failed: true,
  },
  updated_at: '',
}

const MEMORY_AUTOMATION = {
  automation_id: 'auto-memory',
  cat_id: 'cat-o1',
  key: 'memory_maintenance',
  name: '整理记忆',
  schedule_type: 'daily' as const,
  schedule_expr: 'daily',
  prompt: '整理记忆',
  enabled: true,
  builtin: true,
  last_run_at: null,
  last_status: null,
  last_summary: null,
}

const CUSTOM_AUTOMATION = {
  automation_id: 'auto-custom',
  cat_id: 'cat-o1',
  key: 'daily_report',
  name: '每日日报',
  schedule_type: 'cron' as const,
  schedule_expr: '0 9 * * *',
  prompt: '生成今日日报',
  enabled: true,
  builtin: false,
  last_run_at: null,
  last_status: null,
  last_summary: null,
}

const MESSAGES = [
  {
    message_id: 'm1',
    cat_id: 'cat-o1',
    generation: 1,
    role: 'user',
    content: 'First session question',
    created_at: '2026-12-18T00:01:00Z',
  },
  {
    message_id: 'm2',
    cat_id: 'cat-o1',
    generation: 1,
    role: 'assistant',
    content: 'First session answer',
    created_at: '2026-12-18T00:02:00Z',
  },
  {
    message_id: 'm3',
    cat_id: 'cat-o1',
    generation: 2,
    role: 'user',
    content: 'Latest question',
    created_at: '2026-12-18T00:03:00Z',
  },
  {
    message_id: 'm4',
    cat_id: 'cat-o1',
    generation: 2,
    role: 'assistant',
    content: 'Latest answer summary',
    created_at: '2026-12-18T00:04:00Z',
  },
]

function renderSidebar(props?: Partial<React.ComponentProps<typeof CatRightSidebar>>) {
  return render(
    <I18nProvider>
      <CatRightSidebar catId="cat-o1" onClose={vi.fn()} onDeleted={props?.onDeleted ?? vi.fn()} {...props} />
    </I18nProvider>
  )
}

describe('CatRightSidebar (Batch O1)', () => {
  let currentCat = { ...CAT }
  let currentPrefs = { ...PREFS, notifications: { ...PREFS.notifications } }
  let bindings: Array<{ binding_id: string; cat_id: string; repo_path: string; base_ref: string | null }> = []

  beforeEach(() => {
    vi.resetAllMocks()
    cleanup()
    localStorage.clear()
    currentCat = { ...CAT }
    currentPrefs = { ...PREFS, notifications: { ...PREFS.notifications } }
    bindings = []

    mockCatsApi.getCat.mockImplementation(async () => ({ cat: { ...currentCat }, trace: {} }))
    mockCatsApi.getChatMessages.mockResolvedValue({ generation: 2, messages: MESSAGES, active_run: null })
    mockCatsApi.getCatActivity.mockResolvedValue({
      cat_id: 'cat-o1',
      audit_events: [{ event_id: 'ev-1', event_type: 'cat.created', summary: 'Created O1 Tester', created_at: '2026-12-18T00:00:00Z' }],
      runs: [],
    })
    mockCatsApi.getModels.mockResolvedValue({
      providers: [
        { provider: 'anthropic', provider_account_id: 'default', available: true },
        { provider: 'openai', provider_account_id: 'default', available: true },
      ],
      models: [
        {
          model: 'sonnet',
          display_name: 'Sonnet',
          provider: 'anthropic',
          provider_account_id: 'default',
          supported_efforts: ['low', 'medium', 'high'],
          supports_streaming: true,
          supports_tools: true,
          context_window: 200000,
          available: true,
        },
        {
          model: 'gpt-5',
          display_name: 'GPT-5',
          provider: 'openai',
          provider_account_id: 'default',
          supported_efforts: ['low', 'high'],
          supports_streaming: true,
          supports_tools: true,
          context_window: 128000,
          available: true,
        },
      ],
      efforts: ['low', 'medium', 'high', 'max'],
      permission_modes: ['read_only', 'controlled', 'workspace_write'],
      trace: { correlation_id: 'corr-test' },
    })
    mockCatsApi.listWorkspaceBindings.mockImplementation(async () => ({ bindings: [...bindings] }))
    mockCatsApi.createWorkspaceBinding.mockImplementation(async (_catId: string, input: { repo_path: string; base_ref?: string }) => {
      const binding = {
        binding_id: `binding-${bindings.length + 1}`,
        cat_id: 'cat-o1',
        repo_path: input.repo_path,
        base_ref: input.base_ref ?? null,
      }
      bindings.push(binding)
      return { binding }
    })
    mockCatsApi.deleteWorkspaceBinding.mockImplementation(async (_catId: string, bindingId: string) => {
      bindings = bindings.filter(item => item.binding_id !== bindingId)
      return { deleted: true, binding_id: bindingId }
    })
    mockCatsApi.pauseCat.mockImplementation(async () => {
      currentCat = { ...currentCat, state: 'paused', version: currentCat.version + 1 }
      return { cat: { ...currentCat }, trace: {} }
    })
    mockCatsApi.resumeCat.mockImplementation(async () => {
      currentCat = { ...currentCat, state: 'active', version: currentCat.version + 1 }
      return { cat: { ...currentCat }, trace: {} }
    })
    mockCatsApi.deleteCat.mockResolvedValue({ deleted: true, cat_id: 'cat-o1', state: 'retired' })
    mockCatsApi.updateCatConfig.mockImplementation(async (_catId: string, patch: Record<string, unknown>) => {
      currentCat = {
        ...currentCat,
        ...(patch as Partial<typeof CAT>),
        config_version: currentCat.config_version + 1,
      }
      return { cat: { ...currentCat }, trace: {} }
    })
    mockCatsApi.forgetCat.mockResolvedValue({ cat_id: 'cat-o1', previous_generation: 2, generation: 3 })
    mockCatsApi.getToolsCatalog.mockResolvedValue({ catalog_version: 1, mcp_servers: [], skills: [] })
    mockCatsApi.getCatToolPolicy.mockResolvedValue({
      policy: {
        cat_id: 'cat-o1',
        allowed_mcp_servers: [],
        allowed_mcp_tools: [],
        allowed_skills: [],
        policy_version: 1,
        updated_at: '2026-12-18T00:00:00Z',
      },
      effective: { mcp_tools: [], skills: [] },
    })
    mockCatsApi.getCatsMemory.mockResolvedValue({
      soul: 'You are O1 Tester.',
      memory: '# Memory\n- remembers batch O1',
      files: {
        'SOUL.md': { text: 'You are O1 Tester.', version: 2 },
        'MEMORY.md': { text: '# Memory\n- remembers batch O1', version: 1 },
      },
      facts: [],
    })
    mockCatsApi.writeSoul.mockResolvedValue({ soul: { version: 3 }, version: 3 })
    mockCatsApi.listCatFiles.mockImplementation(async (_catId: string, relPath?: string) => {
      const path = relPath ?? ''
      if (path === 'memory') {
        return {
          cat_id: 'cat-o1',
          path: 'memory',
          root: 'C:\\Cats\\memory',
          entries: [
            { name: 'notes.md', path: 'memory/notes.md', kind: 'file', size: 20, mtime: 1766100000000 },
          ],
        }
      }
      if (path === 'skills') {
        return {
          cat_id: 'cat-o1',
          path: 'skills',
          root: 'C:\\Cats\\memory',
          entries: [
            { name: 'demo', path: 'skills/demo', kind: 'dir', size: 0, mtime: 1766100000000 },
          ],
        }
      }
      return {
        cat_id: 'cat-o1',
        path,
        root: 'C:\\Cats\\memory',
        entries: [
          { name: 'memory', path: 'memory', kind: 'dir', size: 0, mtime: 1766100000000 },
          { name: 'skills', path: 'skills', kind: 'dir', size: 0, mtime: 1766100000000 },
          { name: 'AGENTS.md', path: 'AGENTS.md', kind: 'file', size: 12, mtime: 1766100000000 },
          { name: 'SOUL.md', path: 'SOUL.md', kind: 'file', size: 19, mtime: 1766100000000 },
        ],
      }
    })
    mockCatsApi.readCatFile.mockImplementation(async (_catId: string, relPath: string) => {
      if (relPath === 'SOUL.md') {
        return {
          cat_id: 'cat-o1',
          path: 'SOUL.md',
          name: 'SOUL.md',
          content: 'You are O1 Tester.',
          size: 19,
          truncated: false,
          mtime: 1766100000000,
        }
      }
      if (relPath === 'memory/notes.md') {
        return {
          cat_id: 'cat-o1',
          path: 'memory/notes.md',
          name: 'notes.md',
          content: '# Notes\nhello memory',
          size: 20,
          truncated: false,
          mtime: 1766100000000,
        }
      }
      return {
        cat_id: 'cat-o1',
        path: relPath,
        name: relPath.split('/').pop() ?? relPath,
        content: 'file content',
        size: 12,
        truncated: false,
        mtime: 1766100000000,
      }
    })
    mockCatsApi.getCatAutomations.mockResolvedValue({ cat_id: 'cat-o1', scheduled_jobs: [], pr_watches: [] })
    mockCatsApi.listCatAutomations.mockResolvedValue({
      automations: [{ ...MEMORY_AUTOMATION }],
      count: 1,
    })
    mockCatsApi.runCatAutomation.mockResolvedValue({
      ok: true,
      mode: 'memory_files',
      detail: '检查了 2 个记忆文件',
      automation: {
        ...MEMORY_AUTOMATION,
        last_run_at: '2026-12-19T05:00:00Z',
        last_status: 'ok',
        last_summary: '检查了 2 个记忆文件',
      },
    })
    mockCatsApi.updateCatAutomation.mockImplementation(async (_catId: string, automationId: string, patch: Record<string, unknown>) => ({
      automation: {
        ...(automationId === MEMORY_AUTOMATION.automation_id ? MEMORY_AUTOMATION : CUSTOM_AUTOMATION),
        ...patch,
      },
    }))
    mockCatsApi.deleteCatAutomation.mockImplementation(async (_catId: string, automationId: string) => ({
      deleted: true,
      automation_id: automationId,
    }))
    mockCatsApi.listCatMemoryHistory.mockResolvedValue({ cat_id: 'cat-o1', items: [], count: 0 })
    mockCatsApi.undoCatMemory.mockResolvedValue({ ok: true, row_id: 'MEMORY.md@2' })
    mockCatsApi.listCatConnectors.mockResolvedValue({ connectors: [], count: 0 })
    mockCatsApi.testCatConnector.mockResolvedValue({ ok: true, detail: 'ok' })
    mockCatsApi.patchCatConnector.mockResolvedValue({
      connector: {
        connector_id: 'conn-feishu',
        cat_id: 'cat-o1',
        connector_type: 'feishu',
        label: '飞书',
        enabled: true,
        config: { owner_open_id: 'ou_owner', owner_name: 'Tester', allow_members: [] },
      },
    })
    mockCatsApi.getCatConnectorMembers.mockResolvedValue({
      connector_id: 'conn-feishu',
      owner_open_id: 'ou_owner',
      owner_name: 'Tester',
      allow_members: [],
    })
    mockCatsApi.startCatFeishuQr.mockResolvedValue({
      session_id: 'qr-session-1',
      verification_uri_complete: 'https://accounts.feishu.cn/oauth/v1/device/verify?user_code=TEST',
      interval_sec: 1,
      expires_at: '2026-12-19T05:00:00Z',
      expires_in_sec: 600,
      region: 'feishu',
    })
    mockCatsApi.pollCatFeishuQr.mockResolvedValue({ status: 'pending', interval_sec: 0 })
    mockCatsApi.cancelCatFeishuQr.mockResolvedValue({ status: 'cancelled', cancelled: true })
    mockCatsApi.deleteCatConnector.mockImplementation(async (_catId: string, connectorId: string) => ({
      deleted: true,
      connector_id: connectorId,
    }))
    mockCatsApi.upsertCatConnector.mockImplementation(async (_catId: string, input: {
      connector_id?: string
      connector_type: 'feishu' | 'qq_mail'
      label?: string
      config: Record<string, unknown>
    }) => {
      const connectorId = input.connector_id ?? `conn-${input.connector_type}`
      const config =
        input.connector_type === 'feishu'
          ? {
              webhook_url: 'https://open.feishu.cn/open-apis/bot/v2/hook/***7890',
              app_id: input.config.app_id,
              app_secret: '***9876',
            }
          : {
              email: input.config.email,
              auth_code: '***4321',
            }
      return {
        connector: {
          connector_id: connectorId,
          cat_id: 'cat-o1',
          connector_type: input.connector_type,
          label: input.label ?? '',
          enabled: input.enabled ?? true,
          config,
          created_at: '2026-12-19T04:00:00Z',
          updated_at: '2026-12-19T04:00:00Z',
        },
      }
    })
    mockCatsApi.listHandoffItems.mockResolvedValue({ cat_id: 'cat-o1', items: [] })
    // Wave 6A B-PRELOAD-UI: CatItemsPanel reads through the typed window.catsItems
    // bridge only (legacy handoff fallback removed); provide an empty canonical list.
    ;(window as unknown as { catsItems?: unknown }).catsItems = {
      list: vi.fn(async () => ({
        ok: true,
        data: {
          ok: true,
          items: [],
          counts: { open: 0, needs_you: 0, stale: 0, snoozed: 0 },
          count: 0,
          read_only: false,
          read_only_reason: null,
        },
      })),
    }
    mockCatsApi.listGroups.mockResolvedValue({ groups: [] })
    mockCatsApi.getGroupDetail.mockResolvedValue(null)
    mockMetaApi.listGroupUserMessages.mockResolvedValue([])

    mockMetaApi.getCatMeta.mockResolvedValue({
      cat_id: 'cat-o1',
      avatar_hash: 'preset:cat-nova',
      template_id: null,
      template_version: null,
      soul_pending: 0,
      metadata_pending: 0,
      updated_at: '2026-12-18T00:00:00Z',
    })
    mockMetaApi.getAvatarDataUrl.mockResolvedValue(null)
    mockMetaApi.uploadAvatar.mockResolvedValue({
      avatar_hash: 'a'.repeat(64),
      dataUrl: 'data:image/png;base64,AAAA',
      mimeType: 'image/png',
      bytes: 4,
    })
    mockMetaApi.upsertCatMeta.mockImplementation(async (input: Record<string, unknown>) => ({
      cat_id: 'cat-o1',
      avatar_hash: input.avatar_hash ?? null,
      template_id: null,
      template_version: null,
      soul_pending: 0,
      metadata_pending: 0,
      updated_at: '2026-12-18T02:00:00Z',
    }))
    mockMetaApi.deleteCatMeta.mockResolvedValue(true)
    mockMetaApi.getCatPreferences.mockImplementation(async () => ({
      ...currentPrefs,
      notifications: { ...currentPrefs.notifications },
    }))
    mockMetaApi.updateCatPreferences.mockImplementation(async (input: Record<string, unknown>) => {
      const notifications = {
        ...currentPrefs.notifications,
        ...((input.notifications as Record<string, boolean> | undefined) ?? {}),
      }
      currentPrefs = {
        ...currentPrefs,
        ...(input as Partial<typeof PREFS>),
        notifications,
        updated_at: '2026-12-18T03:00:00Z',
      }
      return { ...currentPrefs, notifications: { ...notifications } }
    })
  })

  afterEach(() => {
    cleanup()
    delete (window as unknown as { catsItems?: unknown }).catsItems
  })

  it('switches across 4 tabs with real tools/files mounts, chat sessions and new session', async () => {
    localStorage.setItem('nexus_language', 'zh')
    const events: string[] = []
    const onChanged = (event: Event) => events.push(String((event as CustomEvent).detail?.generation ?? ''))
    window.addEventListener('nexus:cat-session-changed', onChanged)
    renderSidebar()

    await waitFor(() => expect(screen.getByTestId('cat-sidebar-name').textContent).toContain('O1 Tester'))
    expect(screen.getByTestId('cat-sidebar-tab-home')).toBeTruthy()
    expect(screen.getByTestId('cat-sidebar-tab-tools')).toBeTruthy()
    expect(screen.getByTestId('cat-sidebar-tab-chat')).toBeTruthy()
    expect(screen.getByTestId('cat-sidebar-tab-files')).toBeTruthy()
    // Batch O3-I: light Orca pill tab, no duplicate top-bar gear, no internal Cat ID pill.
    expect(screen.getByTestId('cat-sidebar-tab-home').className).toContain('bg-neutral-200/70')
    expect(screen.getByTestId('cat-sidebar-tab-home').className).not.toContain('bg-neutral-900')
    expect(screen.queryByTestId('cat-sidebar-settings')).toBeNull()
    expect(screen.getByTestId('cat-sidebar-home-settings')).toBeTruthy()
    expect(screen.queryByTestId('cat-sidebar-id')).toBeNull()
    const stateDot = screen.getByTestId('cat-sidebar-state')
    expect(stateDot.getAttribute('data-state')).toBe('active')
    expect(stateDot.getAttribute('aria-label')).toBe('运行中')
    expect(stateDot.querySelector('span.sr-only')?.textContent).toBe('运行中')
    expect(screen.getByTestId('cat-sidebar-recent-line').textContent).toContain('Latest answer summary')
    expect(screen.getByTestId('cat-sidebar-recent-line').textContent).not.toMatch(/^Cat[：:]/)
    // Redundant legacy home cards are gone: no summary / recent / basic-info duplicates.
    expect(screen.queryByTestId('cat-sidebar-summary')).toBeNull()
    expect(screen.queryByTestId('cat-sidebar-recent-message')).toBeNull()
    expect(screen.queryByText('基本信息')).toBeNull()
    expect(screen.queryByText('最近消息')).toBeNull()
    expect(screen.getByTestId('cat-home-items-section')).toBeTruthy()
    await waitFor(() => expect(screen.getByTestId('cat-items-panel')).toBeTruthy())
    await waitFor(() => {
      const empty = screen.getByTestId('cat-items-empty')
      expect(empty.textContent).toContain('还没有事项')
      expect(empty.textContent).toContain('当 O1 Tester 为你接手任务时，会在这里显示它正在做什么，以及需要你做什么')
    })
    expect(screen.queryByTestId('cat-items-refresh')).toBeNull()
    expect(screen.queryByText('工作台账（显式 Handoff）')).toBeNull()
    const automationsText = screen.getByTestId('cat-sidebar-automations').textContent ?? ''
    expect(automationsText).toContain('整理记忆')
    expect(automationsText).toContain('按计划运行任务')
    expect(automationsText).not.toContain('内置')
    expect(automationsText).not.toContain('0 3 * * *')
    const memoryMenuButton = screen.getByTestId('cat-home-automation-memory-menu')
    expect(memoryMenuButton.className).toContain('text-neutral-400')
    expect(memoryMenuButton.className).toContain('hover:text-neutral-700')
    expect(memoryMenuButton.className).not.toContain('text-neutral-300')
    expect(screen.queryByTestId('cat-home-automation-memory-run')).toBeNull()
    expect(screen.queryByTestId('cat-home-automation-memory-toggle')).toBeNull()
    expect(mockCatsApi.listCatAutomations).toHaveBeenCalledWith('cat-o1')

    fireEvent.click(screen.getByTestId('cat-sidebar-tab-tools'))
    await waitFor(() => expect(screen.getByTestId('cat-sidebar-tools')).toBeTruthy())
    expect(screen.getByTestId('cat-sidebar-connectors')).toBeTruthy()
    expect(screen.queryByTestId('cat-tool-policy-panel')).toBeNull()
    expect(screen.queryByTestId('cat-sidebar-workspace-permissions')).toBeNull()
    fireEvent.click(screen.getByTestId('cat-sidebar-tab-home'))
    await waitFor(() => expect(screen.getByTestId('cat-sidebar-home-settings')).toBeTruthy())
    fireEvent.click(screen.getByTestId('cat-sidebar-home-settings'))
    await waitFor(() => expect(screen.getByTestId('cat-settings-advanced-tools')).toBeTruthy())
    expect(screen.queryByTestId('cat-tool-policy-panel')).toBeNull()
    fireEvent.click(screen.getByTestId('cat-settings-advanced-tools-toggle'))
    await waitFor(() => expect(screen.getByTestId('cat-tool-policy-panel')).toBeTruthy())
    expect(screen.getByTestId('cat-sidebar-workspace-permissions')).toBeTruthy()
    expect(mockCatsApi.getCatToolPolicy).toHaveBeenCalledWith('cat-o1')
    expect(mockCatsApi.getToolsCatalog).toHaveBeenCalled()
    fireEvent.click(screen.getByTestId('cat-settings-breadcrumb-home'))
    await waitFor(() => expect(screen.getByTestId('cat-sidebar-home')).toBeTruthy())

    fireEvent.click(screen.getByTestId('cat-sidebar-tab-files'))
    await waitFor(() => expect(screen.getByTestId('cat-sidebar-files-tree')).toBeTruthy())
    expect(screen.queryByTestId('cat-home-activity-panel')).toBeNull()
    fireEvent.click(screen.getByTestId('cat-sidebar-files-activity-toggle'))
    await waitFor(() => expect(screen.getByTestId('cat-home-activity-panel')).toBeTruthy())
    await waitFor(() => expect(screen.getByTestId('memory-view').textContent).toContain('remembers batch O1'))
    expect(screen.getByTestId('soul-editor-textarea')).toBeTruthy()

    fireEvent.click(screen.getByTestId('cat-sidebar-tab-chat'))
    expect(screen.getByTestId('cat-sidebar-session-2')).toBeTruthy()
    expect(screen.getByTestId('cat-sidebar-session-1')).toBeTruthy()
    expect(screen.getByTestId('cat-sidebar-session-2').getAttribute('data-selected')).toBe('true')
    fireEvent.click(screen.getByTestId('cat-sidebar-session-1'))
    expect(screen.getByTestId('cat-sidebar-session-1').getAttribute('data-selected')).toBe('true')

    fireEvent.click(screen.getByTestId('cat-sidebar-new-session'))
    await waitFor(() => expect(mockCatsApi.forgetCat).toHaveBeenCalledWith('cat-o1'))
    await waitFor(() => expect(events).toContain('3'))
    window.removeEventListener('nexus:cat-session-changed', onChanged)
  })

  it('home menu pauses/resumes and requires explicit delete confirmation', async () => {
    const onDeleted = vi.fn()
    renderSidebar({ onDeleted })
    await waitFor(() => expect(screen.getByTestId('cat-sidebar-more')).toBeTruthy())

    fireEvent.click(screen.getByTestId('cat-sidebar-more'))
    fireEvent.click(screen.getByTestId('cat-sidebar-pause'))
    await waitFor(() => expect(mockCatsApi.pauseCat).toHaveBeenCalledWith('cat-o1'))
    await waitFor(() => expect(screen.getByTestId('cat-sidebar-state').getAttribute('data-state')).toBe('paused'))

    fireEvent.click(screen.getByTestId('cat-sidebar-more'))
    fireEvent.click(screen.getByTestId('cat-sidebar-resume'))
    await waitFor(() => expect(mockCatsApi.resumeCat).toHaveBeenCalledWith('cat-o1'))
    await waitFor(() => expect(screen.getByTestId('cat-sidebar-state').getAttribute('data-state')).toBe('active'))
    const stateDot = screen.getByTestId('cat-sidebar-state')
    expect(stateDot.getAttribute('aria-label')).toBe('Active')
    expect(stateDot.querySelector('span.sr-only')?.textContent).toBe('Active')

    fireEvent.click(screen.getByTestId('cat-sidebar-more'))
    fireEvent.click(screen.getByTestId('cat-sidebar-delete'))
    expect(screen.getByTestId('cat-sidebar-delete-confirm')).toBeTruthy()
    expect(mockCatsApi.deleteCat).not.toHaveBeenCalled()
    fireEvent.click(screen.getByTestId('cat-sidebar-delete-cancel'))
    expect(screen.queryByTestId('cat-sidebar-delete-confirm')).toBeNull()

    fireEvent.click(screen.getByTestId('cat-sidebar-more'))
    fireEvent.click(screen.getByTestId('cat-sidebar-delete'))
    fireEvent.click(screen.getByTestId('cat-sidebar-confirm-delete'))
    await waitFor(() => expect(mockCatsApi.deleteCat).toHaveBeenCalledWith('cat-o1'))
    expect(mockMetaApi.deleteCatMeta).toHaveBeenCalledWith('cat-o1')
    await waitFor(() => expect(onDeleted).toHaveBeenCalledWith('cat-o1'))
  })

  it('renders Orca settings groups and saves general/model/preferences/workspace with 409 surfaced', async () => {
    renderSidebar()
    await waitFor(() => expect(screen.getByTestId('cat-sidebar-home-settings')).toBeTruthy())
    fireEvent.click(screen.getByTestId('cat-sidebar-home-settings'))

    const breadcrumb = screen.getByTestId('cat-settings-breadcrumb')
    expect(breadcrumb.textContent).toContain('Settings')
    expect(breadcrumb.textContent).toContain('Orca settings')
    for (const id of [
      'cat-settings-general',
      'cat-settings-model',
      'cat-settings-behavior',
      'cat-settings-workspace',
      'cat-settings-advanced',
      'cat-settings-updates',
      'cat-settings-soul-memory',
    ]) {
      expect(screen.getByTestId(id)).toBeTruthy()
    }
    expect(screen.getByTestId('cat-settings-header')).toBeTruthy()
    expect(screen.getByTestId('cat-settings-computer').textContent).toContain('Local Windows')
    expect(screen.getByTestId('cat-settings-access')).toBeTruthy()
    expect(screen.getByTestId('cat-settings-share')).toBeTruthy()
    expect(screen.getByTestId('cat-settings-danger')).toBeTruthy()

    // 保存按钮按分区脏状态区分权重：初始无改动为禁用次按钮。
    expect((screen.getByTestId('cat-settings-save-general') as HTMLButtonElement).disabled).toBe(true)
    expect((screen.getByTestId('cat-settings-save-model') as HTMLButtonElement).disabled).toBe(true)
    expect((screen.getByTestId('cat-settings-save-permission') as HTMLButtonElement).disabled).toBe(true)
    expect(screen.getByTestId('cat-settings-save-general').className).not.toContain('bg-neutral-900')

    // 基础设置：显示名称保存 + 预设头像
    fireEvent.change(screen.getByTestId('cat-settings-display-name'), { target: { value: 'Renamed O1' } })
    expect((screen.getByTestId('cat-settings-save-general') as HTMLButtonElement).disabled).toBe(false)
    expect(screen.getByTestId('cat-settings-save-general').className).toContain('bg-neutral-900')
    expect((screen.getByTestId('cat-settings-save-model') as HTMLButtonElement).disabled).toBe(true)
    fireEvent.click(screen.getByTestId('cat-settings-save-general'))
    await waitFor(() =>
      expect(mockCatsApi.updateCatConfig).toHaveBeenCalledWith('cat-o1', {
        expected_config_version: 3,
        display_name: 'Renamed O1',
      })
    )
    await waitFor(() => expect(mockToast.showToast).toHaveBeenCalledWith('General settings saved', 'success'))
    expect(screen.queryByTestId('cat-sidebar-notice')).toBeNull()
    await waitFor(() =>
      expect((screen.getByTestId('cat-settings-save-general') as HTMLButtonElement).disabled).toBe(true)
    )

    fireEvent.click(screen.getByTestId('cat-settings-preset-cat-nova'))
    await waitFor(() =>
      expect(mockMetaApi.upsertCatMeta).toHaveBeenCalledWith({
        cat_id: 'cat-o1',
        avatar_hash: 'preset:cat-nova',
      })
    )

    // 模型选择：切换 provider/model/effort + 409 冲突
    fireEvent.change(screen.getByTestId('cat-settings-provider'), { target: { value: 'openai' } })
    await waitFor(() => expect((screen.getByTestId('cat-settings-model-select') as HTMLSelectElement).value).toBe('gpt-5'))
    fireEvent.change(screen.getByTestId('cat-settings-effort'), { target: { value: 'high' } })
    expect((screen.getByTestId('cat-settings-save-model') as HTMLButtonElement).disabled).toBe(false)
    expect(screen.getByTestId('cat-settings-save-model').className).toContain('bg-neutral-900')
    mockCatsApi.updateCatConfig.mockRejectedValueOnce(
      new CatsApiError(409, 'config_version_conflict', 'configuration version changed')
    )
    fireEvent.click(screen.getByTestId('cat-settings-save-model'))
    await waitFor(() => expect(screen.getByTestId('cat-sidebar-error').textContent).toContain('409'))
    expect(screen.getByTestId('cat-sidebar-error').textContent).toContain('Configuration conflict (409).')
    expect(screen.getByTestId('cat-sidebar-error').textContent).toContain('Refreshed to the latest version')
    expect(screen.getByTestId('cat-sidebar-error').textContent).toContain('your draft is preserved')
    // Auto-refresh re-reads the Cat (initial load + post-409 refresh) while keeping the draft.
    await waitFor(() => expect(mockCatsApi.getCat).toHaveBeenCalledTimes(2))
    expect((screen.getByTestId('cat-settings-model-select') as HTMLSelectElement).value).toBe('gpt-5')

    fireEvent.click(screen.getByTestId('cat-settings-save-model'))
    await waitFor(() =>
      expect(mockCatsApi.updateCatConfig).toHaveBeenLastCalledWith('cat-o1', {
        expected_config_version: 4,
        provider: 'openai',
        provider_account_id: 'default',
        model: 'gpt-5',
        effort: 'high',
      })
    )
    await waitFor(() =>
      expect((screen.getByTestId('cat-settings-save-model') as HTMLButtonElement).disabled).toBe(true)
    )

    // 行为偏好：自动保存到 catsMetaApi
    expect(screen.getByTestId('cat-settings-memory-maintenance').getAttribute('role')).toBe('switch')
    expect(screen.getAllByRole('switch').length).toBeGreaterThanOrEqual(7)
    fireEvent.click(screen.getByTestId('cat-settings-memory-maintenance'))
    await waitFor(() =>
      expect(mockCatsApi.updateCatAutomation).toHaveBeenCalledWith('cat-o1', 'auto-memory', {
        enabled: false,
      })
    )
    await waitFor(() =>
      expect(screen.getByTestId('cat-settings-memory-maintenance').getAttribute('aria-checked')).toBe('false')
    )
    fireEvent.change(screen.getByTestId('cat-settings-stale-days'), { target: { value: '14' } })
    await waitFor(() =>
      expect(mockMetaApi.updateCatPreferences).toHaveBeenLastCalledWith(
        expect.objectContaining({ cat_id: 'cat-o1', stale_after_days: 14 })
      )
    )
    fireEvent.change(screen.getByTestId('cat-settings-who-can-ask'), { target: { value: 'group_members' } })
    await waitFor(() =>
      expect(mockMetaApi.updateCatPreferences).toHaveBeenLastCalledWith(
        expect.objectContaining({ cat_id: 'cat-o1', who_can_ask: 'group_members' })
      )
    )
    fireEvent.click(screen.getByTestId('cat-settings-notify-muted'))
    await waitFor(() =>
      expect(mockMetaApi.updateCatPreferences).toHaveBeenLastCalledWith(
        expect.objectContaining({
          cat_id: 'cat-o1',
          notifications: expect.objectContaining({ muted: true }),
        })
      )
    )

    // 工作区绑定添加/移除与权限模式保存
    fireEvent.change(screen.getByTestId('cat-settings-workspace-path'), { target: { value: 'D:\\work\\o1-repo' } })
    fireEvent.change(screen.getByTestId('cat-settings-workspace-ref'), { target: { value: 'main' } })
    fireEvent.click(screen.getByTestId('cat-settings-add-workspace'))
    await waitFor(() =>
      expect(mockCatsApi.createWorkspaceBinding).toHaveBeenCalledWith('cat-o1', {
        repo_path: 'D:\\work\\o1-repo',
        base_ref: 'main',
      })
    )
    await waitFor(() => expect(screen.getByTestId('cat-settings-workspace-binding-1')).toBeTruthy())
    fireEvent.change(screen.getByTestId('cat-settings-permission-mode'), { target: { value: 'workspace_write' } })
    expect((screen.getByTestId('cat-settings-save-permission') as HTMLButtonElement).disabled).toBe(false)
    expect(screen.getByTestId('cat-settings-save-permission').className).toContain('bg-neutral-900')
    fireEvent.click(screen.getByTestId('cat-settings-save-permission'))
    await waitFor(() =>
      expect(mockCatsApi.updateCatConfig).toHaveBeenLastCalledWith('cat-o1', {
        expected_config_version: 5,
        permission_mode: 'workspace_write',
      })
    )
    await waitFor(() =>
      expect((screen.getByTestId('cat-settings-save-permission') as HTMLButtonElement).disabled).toBe(true)
    )
    fireEvent.click(screen.getByTestId('cat-settings-workspace-delete-binding-1'))
    await waitFor(() => expect(mockCatsApi.deleteWorkspaceBinding).toHaveBeenCalledWith('cat-o1', 'binding-1'))
    await waitFor(() => expect(screen.queryByTestId('cat-settings-workspace-binding-1')).toBeNull())

    // 智能体“已启用”开关走 pauseCat / resumeCat
    fireEvent.click(screen.getByTestId('cat-settings-enabled-toggle'))
    await waitFor(() => expect(mockCatsApi.pauseCat).toHaveBeenCalledWith('cat-o1'))
    await waitFor(() =>
      expect(screen.getByTestId('cat-settings-enabled-toggle').getAttribute('aria-checked')).toBe('false')
    )
    fireEvent.click(screen.getByTestId('cat-settings-enabled-toggle'))
    await waitFor(() => expect(mockCatsApi.resumeCat).toHaveBeenCalledWith('cat-o1'))

    // 高级/版本
    fireEvent.click(screen.getByTestId('cat-settings-debug-toggle'))
    expect(screen.getByTestId('cat-settings-debug-info').textContent).toContain('cat_id=cat-o1')
    fireEvent.click(screen.getByTestId('cat-settings-check-updates'))
    expect(screen.getByTestId('cat-settings-update-status').textContent).toContain('Already up to date')

    // 灵魂与记忆：数量 + 跳转文件 Tab
    expect(screen.getByTestId('cat-settings-memory-count').textContent).toContain('2 memory files')
    fireEvent.click(screen.getByTestId('cat-settings-open-memory'))
    await waitFor(() => expect(screen.getByTestId('cat-sidebar-files')).toBeTruthy())
    await waitFor(() => expect(screen.getByTestId('cat-sidebar-files-tree')).toBeTruthy())
    expect(screen.queryByTestId('cat-home-activity-panel')).toBeNull()
    fireEvent.click(screen.getByTestId('cat-sidebar-files-activity-toggle'))
    await waitFor(() => expect(screen.getByTestId('cat-home-activity-panel')).toBeTruthy())

    // 再打开设置并通过“灵魂”跳转（设置齿轮只在主页身份头保留一个）
    fireEvent.click(screen.getByTestId('cat-sidebar-tab-home'))
    fireEvent.click(screen.getByTestId('cat-sidebar-home-settings'))
    fireEvent.click(screen.getByTestId('cat-settings-open-soul'))
    await waitFor(() => expect(screen.getByTestId('cat-sidebar-files')).toBeTruthy())
  })

  it('O3-J shows live action in identity preview, ignores other cats, clears on null/switch', async () => {
    const view = renderSidebar()
    await waitFor(() => expect(screen.getByTestId('cat-sidebar-name').textContent).toContain('O1 Tester'))
    const recent = screen.getByTestId('cat-sidebar-recent-line')
    await waitFor(() => expect(recent.textContent).toContain('Latest answer summary'))
    const originalPreview = recent.textContent
    expect(recent.getAttribute('data-live-action')).toBe('false')

    act(() => {
      window.dispatchEvent(
        new CustomEvent('cats:live-action', {
          detail: { catId: 'cat-o1', actionText: 'execute: gh api repos/nexus/cats' },
        })
      )
    })
    await waitFor(() =>
      expect(recent.textContent).toBe('execute: gh api repos/nexus/cats')
    )
    expect(recent.getAttribute('data-live-action')).toBe('true')

    // Another Cat's live event must not leak into this identity header.
    act(() => {
      window.dispatchEvent(
        new CustomEvent('cats:live-action', {
          detail: { catId: 'cat-other', actionText: 'read: secret.txt' },
        })
      )
    })
    expect(recent.textContent).toBe('execute: gh api repos/nexus/cats')

    // null immediately falls back to the latest reply/group summary.
    act(() => {
      window.dispatchEvent(
        new CustomEvent('cats:live-action', {
          detail: { catId: 'cat-o1', actionText: null },
        })
      )
    })
    await waitFor(() => expect(recent.textContent).toBe(originalPreview))
    expect(recent.getAttribute('data-live-action')).toBe('false')

    // Switching Cat clears any live preview state.
    act(() => {
      window.dispatchEvent(
        new CustomEvent('cats:live-action', {
          detail: { catId: 'cat-o1', actionText: 'search: orca cats' },
        })
      )
    })
    await waitFor(() => expect(recent.textContent).toBe('search: orca cats'))
    view.rerender(
      <I18nProvider>
        <CatRightSidebar catId="cat-o2" onClose={vi.fn()} onDeleted={vi.fn()} />
      </I18nProvider>
    )
    await waitFor(() =>
      expect(screen.getByTestId('cat-sidebar-recent-line').getAttribute('data-live-action')).toBe(
        'false'
      )
    )
    expect(screen.getByTestId('cat-sidebar-recent-line').textContent).not.toContain('search: orca cats')
  })

  it('uploads avatar file via uploadAvatar and falls back to error on failure', async () => {
    renderSidebar()
    await waitFor(() => expect(screen.getByTestId('cat-sidebar-home-settings')).toBeTruthy())
    fireEvent.click(screen.getByTestId('cat-sidebar-home-settings'))
    const input = screen.getByTestId('cat-settings-avatar-file') as HTMLInputElement
    const file = new File(['png-bytes'], 'avatar.png', { type: 'image/png' })
    Object.defineProperty(file, 'arrayBuffer', { value: async () => new ArrayBuffer(4) })
    fireEvent.change(input, { target: { files: [file] } })
    await waitFor(() => expect(mockMetaApi.uploadAvatar).toHaveBeenCalled())
    expect(mockMetaApi.uploadAvatar.mock.calls[0][0].catId).toBe('cat-o1')
    expect(mockMetaApi.uploadAvatar.mock.calls[0][0].mimeType).toBe('image/png')
    await waitFor(() => expect(mockToast.showToast).toHaveBeenCalledWith('Avatar updated', 'success'))
    expect(screen.queryByTestId('cat-sidebar-notice')).toBeNull()

    mockMetaApi.uploadAvatar.mockRejectedValueOnce(new Error('avatar too large'))
    fireEvent.change(input, { target: { files: [file] } })
    await waitFor(() => expect(screen.getByTestId('cat-sidebar-error').textContent).toContain('avatar too large'))
  })

it('renders the clean connector list, QQ Mail detail, Feishu QR onboarding, whitelist and delete confirmation', async () => {
    localStorage.setItem('nexus_language', 'zh')
    let stored: Array<Record<string, any>> = []
    mockCatsApi.listCatConnectors.mockImplementation(async () => ({
      connectors: [...stored],
      count: stored.length,
    }))
    mockCatsApi.upsertCatConnector.mockImplementation(async (_catId: string, input: {
      connector_id?: string
      connector_type: 'feishu' | 'qq_mail'
      label?: string
      enabled?: boolean
      config: Record<string, unknown>
    }) => {
      const connectorId = input.connector_id ?? `conn-${input.connector_type}`
      const config =
        input.connector_type === 'feishu'
          ? {
              ...input.config,
              app_id: input.config.app_id ?? 'cli_0123456789abcdef',
              app_secret: '***9876',
            }
          : {
              ...input.config,
              auth_code: '***4321',
            }
      const record = {
        connector_id: connectorId,
        cat_id: 'cat-o1',
        connector_type: input.connector_type,
        label: input.label ?? '',
        enabled: input.enabled ?? true,
        config,
      }
      stored = stored.some(item => item.connector_id === connectorId)
        ? stored.map(item => (item.connector_id === connectorId ? record : item))
        : [...stored, record]
      return { connector: record }
    })
    mockCatsApi.patchCatConnector.mockImplementation(async (
      _catId: string,
      connectorId: string,
      patch: { add_members?: Array<Record<string, unknown>>; remove_members?: Array<Record<string, unknown>> }
    ) => {
      const current = stored.find(item => item.connector_id === connectorId)
      if (!current) throw new Error('connector_not_found')
      const existing = Array.isArray(current.config.allow_members)
        ? [...current.config.allow_members]
        : []
      let allow = existing
      for (const member of patch.add_members ?? []) {
        if (!allow.some((m: any) => m.kind === member.kind && m.id === member.id)) allow.push(member)
      }
      for (const member of patch.remove_members ?? []) {
        allow = allow.filter((m: any) => !(m.kind === member.kind && m.id === member.id))
      }
      const next = { ...current, config: { ...current.config, allow_members: allow } }
      stored = stored.map(item => (item.connector_id === connectorId ? next : item))
      return { connector: next }
    })
    mockCatsApi.deleteCatConnector.mockImplementation(async (_catId: string, connectorId: string) => {
      stored = stored.filter(item => item.connector_id !== connectorId)
      return { deleted: true, connector_id: connectorId }
    })

    renderSidebar()
    await waitFor(() => expect(screen.getByTestId('cat-sidebar-tab-tools')).toBeTruthy())
    fireEvent.click(screen.getByTestId('cat-sidebar-tab-tools'))
    await waitFor(() => expect(screen.getByTestId('cat-sidebar-connectors')).toBeTruthy())

    // O3-K: only two clean connector rows; no legacy debug cards or old add button.
    const feishuRow = screen.getByTestId('cat-connector-row-feishu')
    const qqRow = screen.getByTestId('cat-connector-row-qq_mail')
    expect(feishuRow.getAttribute('data-connected')).toBe('false')
    expect(screen.getByTestId('cat-connector-status-feishu').textContent).toContain('未连接')
    expect(screen.getByTestId('cat-connector-status-qq_mail').textContent).toContain('未连接')
    expect(screen.queryByTestId('cat-connector-add')).toBeNull()
    expect(screen.queryByTestId('cat-tool-policy-panel')).toBeNull()
    expect(screen.queryByTestId('cat-sidebar-workspace-permissions')).toBeNull()

    // QQ Mail: connect through sidebar form, then inspect masked detail, probe, back.
    fireEvent.click(qqRow)
    expect(screen.getByTestId('cat-connector-form')).toBeTruthy()
    fireEvent.change(screen.getByTestId('cat-connector-label'), { target: { value: '个人提醒邮箱' } })
    fireEvent.change(screen.getByTestId('cat-connector-email'), { target: { value: 'owner@qq.com' } })
    fireEvent.change(screen.getByTestId('cat-connector-auth-code'), { target: { value: 'auth-code-4321' } })
    fireEvent.click(screen.getByTestId('cat-connector-save'))
    await waitFor(() =>
      expect(mockCatsApi.upsertCatConnector).toHaveBeenLastCalledWith('cat-o1', {
        connector_type: 'qq_mail',
        label: '个人提醒邮箱',
        enabled: true,
        config: { email: 'owner@qq.com', auth_code: 'auth-code-4321' },
      })
    )
    await waitFor(() => expect(screen.getByTestId('cat-connector-conn-conn-qq_mail')).toBeTruthy())
    const qqDetailText = screen.getByTestId('cat-connector-conn-conn-qq_mail').textContent ?? ''
    expect(qqDetailText).toContain('***4321')
    expect(qqDetailText).not.toContain('auth-code-4321')
    fireEvent.click(screen.getByTestId('cat-connector-detail-menu'))
    fireEvent.click(screen.getByTestId('cat-connector-test-conn-qq_mail'))
    await waitFor(() =>
      expect(mockCatsApi.testCatConnector).toHaveBeenCalledWith('cat-o1', 'conn-qq_mail')
    )
    await waitFor(() =>
      expect(screen.getByTestId('cat-connector-test-result-conn-qq_mail').textContent).toContain('连通性正常')
    )
    fireEvent.click(screen.getByTestId('cat-connector-detail-back'))
    await waitFor(() =>
      expect(screen.getByTestId('cat-connector-row-qq_mail').getAttribute('data-connected')).toBe('true')
    )

    // Feishu QR onboarding: step1 -> step2 -> cancel closes modal.
    fireEvent.click(screen.getByTestId('cat-connector-row-feishu'))
    await waitFor(() => expect(screen.getByTestId('feishu-onboarding-step1')).toBeTruthy())
    expect(screen.getByTestId('feishu-onboarding-modal').textContent).toContain('O1 Tester')
    expect(screen.getByTestId('feishu-onboarding-modal').textContent).toContain('连接到 飞书')
    fireEvent.click(screen.getByTestId('feishu-show-qr'))
    await waitFor(() => expect(screen.getByTestId('feishu-onboarding-step2')).toBeTruthy())
    await waitFor(() =>
      expect(mockCatsApi.startCatFeishuQr).toHaveBeenCalledWith('cat-o1', 'feishu')
    )
    fireEvent.click(screen.getByTestId('feishu-step2-cancel'))
    await waitFor(() => expect(screen.queryByTestId('feishu-onboarding-step2')).toBeNull())
    expect(mockCatsApi.cancelCatFeishuQr).toHaveBeenCalledWith('cat-o1', 'qr-session-1')

    // Re-open and complete QR flow -> step3 -> detail with whitelist add/remove.
    const completedConnector = {
      connector_id: 'conn-feishu',
      cat_id: 'cat-o1',
      connector_type: 'feishu' as const,
      label: '飞书',
      enabled: true,
      config: {
        region: 'feishu',
        app_id: 'cli_0123456789abcdef',
        app_secret: '***9876',
        owner_open_id: 'ou_owner',
        owner_name: 'Tester',
        allow_members: [],
        bot_name: 'Cat Bot',
      },
    }
    stored = [...stored, completedConnector]
    mockCatsApi.pollCatFeishuQr.mockResolvedValueOnce({
      status: 'completed',
      connector: completedConnector,
      owner_open_id: 'ou_owner',
      owner_name: 'Tester',
      tenant_name: '测试团队',
      probe_status: 'pending_enable',
      app_enabled: false,
      group_msg_status: 'pending_admin',
    })
    fireEvent.click(screen.getByTestId('cat-connector-row-feishu'))
    await waitFor(() => expect(screen.getByTestId('feishu-onboarding-step1')).toBeTruthy())
    fireEvent.click(screen.getByTestId('feishu-show-qr'))
    await waitFor(() => expect(screen.getByTestId('feishu-onboarding-step3')).toBeTruthy(), {
      timeout: 3000,
    })
    expect(screen.getByTestId('feishu-onboarding-step3').textContent).toContain('已接入')
    fireEvent.click(screen.getByTestId('feishu-step3-done'))
    await waitFor(() => expect(screen.getByTestId('cat-connector-conn-conn-feishu')).toBeTruthy())

    const detail = screen.getByTestId('cat-connector-conn-conn-feishu')
    expect(detail.textContent).toContain('***9876')
    expect(detail.textContent).not.toContain('secret-value')
    expect(screen.getByTestId('cat-connector-whitelist').textContent).toContain('谁可以提问')
    expect(screen.getByTestId('cat-connector-owner').textContent).toContain('Tester')
    expect(screen.getByTestId('cat-connector-members-empty')).toBeTruthy()
    // R7: poll probe fields must survive into the detail warning (never fake "connected").
    const probeWarning = screen.getByTestId('cat-connector-probe-warning')
    expect(probeWarning.textContent).toContain('pending_enable')
    expect(probeWarning.textContent).toContain('尚未启用')
    expect(probeWarning.textContent).toContain('待管理员开通')

    fireEvent.click(screen.getByTestId('cat-connector-add-member'))
    expect(screen.getByTestId('cat-connector-member-form')).toBeTruthy()
    fireEvent.change(screen.getByTestId('cat-connector-member-id'), { target: { value: 'ou_member1' } })
    fireEvent.change(screen.getByTestId('cat-connector-member-name'), { target: { value: '小王' } })
    fireEvent.click(screen.getByTestId('cat-connector-member-submit'))
    await waitFor(() =>
      expect(mockCatsApi.patchCatConnector).toHaveBeenCalledWith('cat-o1', 'conn-feishu', {
        add_members: [{ kind: 'person', id: 'ou_member1', name: '小王' }],
      })
    )
    await waitFor(() => expect(screen.getByTestId('cat-connector-member-person-ou_member1')).toBeTruthy())
    expect(screen.getByTestId('cat-connector-member-person-ou_member1').textContent).toContain('小王')

    fireEvent.click(screen.getByTestId('cat-connector-remove-member-person-ou_member1'))
    await waitFor(() =>
      expect(mockCatsApi.patchCatConnector).toHaveBeenLastCalledWith('cat-o1', 'conn-feishu', {
        remove_members: [{ kind: 'person', id: 'ou_member1' }],
      })
    )
    await waitFor(() => expect(screen.queryByTestId('cat-connector-member-person-ou_member1')).toBeNull())

    // Delete with two-step confirmation: first click opens confirm and does not delete.
    fireEvent.click(screen.getByTestId('cat-connector-detail-menu'))
    fireEvent.click(screen.getByTestId('cat-connector-delete-conn-feishu'))
    expect(screen.getByTestId('cat-connector-delete-confirm-conn-feishu')).toBeTruthy()
    expect(mockCatsApi.deleteCatConnector).not.toHaveBeenCalled()
    fireEvent.click(screen.getByTestId('cat-connector-delete-cancel-conn-feishu'))
    expect(screen.queryByTestId('cat-connector-delete-confirm-conn-feishu')).toBeNull()
    expect(screen.getByTestId('cat-connector-conn-conn-feishu')).toBeTruthy()
    fireEvent.click(screen.getByTestId('cat-connector-detail-menu'))
    fireEvent.click(screen.getByTestId('cat-connector-delete-conn-feishu'))
    fireEvent.click(screen.getByTestId('cat-connector-delete-confirm-btn-conn-feishu'))
    await waitFor(() =>
      expect(mockCatsApi.deleteCatConnector).toHaveBeenCalledWith('cat-o1', 'conn-feishu')
    )
    await waitFor(() => expect(screen.queryByTestId('cat-connector-conn-conn-feishu')).toBeNull())
  })

  it('supports Feishu manual fallback with local validation', async () => {
    localStorage.setItem('nexus_language', 'zh')
    mockCatsApi.listCatConnectors.mockResolvedValue({ connectors: [], count: 0 })
    mockCatsApi.upsertCatConnector.mockImplementation(async (_catId: string, input: Record<string, any>) => ({
      connector: {
        connector_id: 'conn-feishu-manual',
        cat_id: 'cat-o1',
        connector_type: 'feishu',
        label: input.label ?? '飞书机器人',
        enabled: true,
        config: {
          webhook_url: input.config.webhook_url,
          app_id: 'cli_0123456789abcdef',
          app_secret: '***9876',
        },
      },
    }))

    renderSidebar()
    await waitFor(() => expect(screen.getByTestId('cat-sidebar-tab-tools')).toBeTruthy())
    fireEvent.click(screen.getByTestId('cat-sidebar-tab-tools'))
    fireEvent.click(await screen.findByTestId('cat-connector-row-feishu'))
    await waitFor(() => expect(screen.getByTestId('feishu-onboarding-step1')).toBeTruthy())
    fireEvent.click(screen.getByTestId('feishu-manual-mode'))
    await waitFor(() => expect(screen.getByTestId('feishu-onboarding-step4')).toBeTruthy())

    fireEvent.click(screen.getByTestId('cat-connector-save'))
    await waitFor(() =>
      expect(screen.getByTestId('feishu-manual-error').textContent).toContain('请填写 App ID')
    )
    fireEvent.change(screen.getByTestId('cat-connector-webhook-url'), { target: { value: 'ftp://bad' } })
    fireEvent.click(screen.getByTestId('cat-connector-save'))
    await waitFor(() =>
      expect(screen.getByTestId('feishu-manual-error').textContent).toContain('http(s)')
    )
    fireEvent.change(screen.getByTestId('cat-connector-label'), { target: { value: '研发群通知' } })
    fireEvent.change(screen.getByTestId('cat-connector-webhook-url'), {
      target: { value: 'https://open.feishu.cn/open-apis/bot/v2/hook/abcdef1234567890' },
    })
    fireEvent.click(screen.getByTestId('cat-connector-save'))
    await waitFor(() =>
      expect(mockCatsApi.upsertCatConnector).toHaveBeenCalledWith('cat-o1', {
        connector_type: 'feishu',
        label: '研发群通知',
        enabled: true,
        config: {
          webhook_url: 'https://open.feishu.cn/open-apis/bot/v2/hook/abcdef1234567890',
        },
      })
    )
    await waitFor(() => expect(screen.getByTestId('feishu-onboarding-step3')).toBeTruthy())
    fireEvent.click(screen.getByTestId('feishu-step3-done'))
    await waitFor(() =>
      expect(screen.getByTestId('cat-connector-conn-conn-feishu-manual')).toBeTruthy()
    )
  })
  it('renders live automations from backend, runs and toggles custom automation and deletes only custom rows', async () => {
    let rows = [{ ...MEMORY_AUTOMATION }, { ...CUSTOM_AUTOMATION }]
    mockCatsApi.listCatAutomations.mockImplementation(async () => ({
      automations: rows.map(row => ({ ...row })),
      count: rows.length,
    }))
    mockCatsApi.updateCatAutomation.mockImplementation(async (
      _catId: string,
      automationId: string,
      patch: Record<string, unknown>
    ) => {
      const target = rows.find(row => row.automation_id === automationId)!
      const updated = { ...target, ...patch }
      rows = rows.map(row => (row.automation_id === automationId ? updated : row))
      return { automation: updated }
    })
    mockCatsApi.runCatAutomation.mockImplementation(async (_catId: string, automationId: string) => {
      const target = rows.find(row => row.automation_id === automationId)!
      const updated = {
        ...target,
        last_run_at: '2026-12-19T06:00:00Z',
        last_status: 'ok',
        last_summary: '自定义日报运行完成',
      }
      rows = rows.map(row => (row.automation_id === automationId ? updated : row))
      return { ok: true, mode: 'chat_wake', detail: '自定义日报运行完成', automation: updated }
    })
    mockCatsApi.deleteCatAutomation.mockImplementation(async (_catId: string, automationId: string) => {
      rows = rows.filter(row => row.automation_id !== automationId)
      return { deleted: true, automation_id: automationId }
    })

    renderSidebar()
    await waitFor(() => expect(screen.getByTestId('cat-home-automation-auto-custom')).toBeTruthy())
    const memoryRow = screen.getByTestId('cat-home-automation-memory')
    expect(memoryRow.textContent).toContain('Consolidate memory')
    expect(memoryRow.textContent).toContain('Ask O1 Tester in chat to run tasks on a schedule')
    expect(memoryRow.textContent).not.toContain('Built-in')
    expect(memoryRow.textContent).not.toContain('Daily')
    expect(memoryRow.textContent).not.toContain('Enabled')
    expect(memoryRow.getAttribute('data-enabled')).toBe('true')
    expect(screen.queryByTestId('cat-home-automation-memory-toggle')).toBeNull()
    expect(screen.queryByTestId('cat-home-automation-memory-run')).toBeNull()
    const customRow = screen.getByTestId('cat-home-automation-auto-custom')
    expect(customRow.textContent).toContain('每日日报')
    expect(customRow.textContent).not.toContain('0 9 * * *')
    expect(customRow.getAttribute('data-enabled')).toBe('true')
    expect(screen.queryByTestId('cat-home-automation-run-auto-custom')).toBeNull()

    // Custom automation actions live inside the compact "..." menu.
    fireEvent.click(screen.getByTestId('cat-home-automation-menu-auto-custom'))
    expect(screen.getByTestId('cat-home-automation-run-auto-custom').textContent).toContain('Run once')
    expect(screen.getByTestId('cat-home-automation-toggle-auto-custom').textContent).toBe('Pause')
    fireEvent.click(screen.getByTestId('cat-home-automation-run-auto-custom'))
    await waitFor(() =>
      expect(mockCatsApi.runCatAutomation).toHaveBeenCalledWith('cat-o1', 'auto-custom')
    )
    await waitFor(() =>
      expect(mockToast.showToast).toHaveBeenCalledWith(
        expect.stringContaining('Ran “每日日报” once'),
        'success'
      )
    )
    expect(screen.queryByTestId('cat-sidebar-notice')).toBeNull()

    fireEvent.click(screen.getByTestId('cat-home-automation-menu-auto-custom'))
    fireEvent.click(screen.getByTestId('cat-home-automation-toggle-auto-custom'))
    await waitFor(() =>
      expect(mockCatsApi.updateCatAutomation).toHaveBeenCalledWith('cat-o1', 'auto-custom', {
        enabled: false,
      })
    )
    await waitFor(() => expect(screen.getByTestId('cat-home-automation-auto-custom').getAttribute('data-enabled')).toBe('false'))
    fireEvent.click(screen.getByTestId('cat-home-automation-menu-auto-custom'))
    expect(screen.getByTestId('cat-home-automation-toggle-auto-custom').textContent).toBe('Resume')

    // Built-in automation menu is narrowed to pause/resume + integrity settings.
    fireEvent.click(screen.getByTestId('cat-home-automation-memory-menu'))
    expect(screen.getByTestId('cat-home-automation-memory-pause-resume').textContent).toBe('Pause')
    expect(screen.getByTestId('cat-home-automation-memory-settings').textContent).toBe('Memory consolidation settings')
    expect(screen.queryByTestId('cat-home-automation-memory-run')).toBeNull()
    expect(screen.queryByTestId('cat-home-automation-delete-auto-memory')).toBeNull()
    expect(screen.queryByTestId('cat-home-automation-memory-view')).toBeNull()

    // Pause via the menu calls updateCatAutomation with enabled:false.
    fireEvent.click(screen.getByTestId('cat-home-automation-memory-pause-resume'))
    await waitFor(() =>
      expect(mockCatsApi.updateCatAutomation).toHaveBeenCalledWith('cat-o1', 'auto-memory', {
        enabled: false,
      })
    )
    await waitFor(() => expect(screen.getByTestId('cat-home-automation-memory').getAttribute('data-enabled')).toBe('false'))
    fireEvent.click(screen.getByTestId('cat-home-automation-memory-menu'))
    expect(screen.getByTestId('cat-home-automation-memory-pause-resume').textContent).toBe('Resume')

    // Clicking Memory consolidation settings opens the 3-level memory maintenance view.
    fireEvent.click(screen.getByTestId('cat-home-automation-memory-settings'))
    expect(screen.getByTestId('cat-memory-maintenance-view')).toBeTruthy()
    expect(screen.getByTestId('cat-settings-breadcrumb').textContent).toContain('O1 Tester')
    expect(screen.getByTestId('cat-settings-breadcrumb').textContent).toContain('Settings')
    expect(screen.getByTestId('cat-settings-breadcrumb-current').textContent).toBe('Memory maintenance')
    expect(screen.getByTestId('cat-memory-schedule-section').textContent).toContain('Uses the computer clock.')
    expect(screen.getByTestId('cat-memory-last-run').textContent).toContain('Not run yet')
    fireEvent.change(screen.getByTestId('cat-memory-frequency'), { target: { value: 'weekly' } })
    await waitFor(() =>
      expect(mockCatsApi.updateCatAutomation).toHaveBeenCalledWith('cat-o1', 'auto-memory', {
        schedule_type: 'cron',
        schedule_expr: '0 3 * * 1',
      })
    )
    await waitFor(() =>
      expect(screen.getByTestId('cat-memory-schedule-expr').textContent).toContain('0 3 * * 1')
    )
    fireEvent.change(screen.getByTestId('cat-memory-frequency'), { target: { value: 'hourly' } })
    await waitFor(() =>
      expect(mockCatsApi.updateCatAutomation).toHaveBeenCalledWith('cat-o1', 'auto-memory', {
        schedule_type: 'cron',
        schedule_expr: '0 * * * *',
      })
    )
    expect((screen.getByTestId('cat-memory-time') as HTMLSelectElement).disabled).toBe(true)
    fireEvent.click(screen.getByTestId('cat-memory-run-now'))
    await waitFor(() => expect(mockCatsApi.runCatAutomation).toHaveBeenCalledWith('cat-o1', 'auto-memory'))
    await waitFor(() => expect(screen.getByTestId('cat-memory-last-run').textContent).toContain('Last run'))
    fireEvent.click(screen.getByTestId('cat-settings-breadcrumb-settings'))
    expect(screen.getByTestId('cat-settings-header')).toBeTruthy()
    expect(screen.queryByTestId('cat-memory-maintenance-view')).toBeNull()

    // Back to home to continue custom automation management.
    fireEvent.click(screen.getByTestId('cat-settings-breadcrumb-home'))
    await waitFor(() => expect(screen.getByTestId('cat-home-automation-auto-custom')).toBeTruthy())

    // Custom automation delete requires an explicit second confirmation (Cancel is a no-op).
    fireEvent.click(screen.getByTestId('cat-home-automation-menu-auto-custom'))
    fireEvent.click(screen.getByTestId('cat-home-automation-delete-auto-custom'))
    expect(screen.getByTestId('cat-home-automation-delete-cancel-auto-custom')).toBeTruthy()
    expect(mockCatsApi.deleteCatAutomation).not.toHaveBeenCalled()
    fireEvent.click(screen.getByTestId('cat-home-automation-delete-cancel-auto-custom'))
    expect(screen.queryByTestId('cat-home-automation-delete-confirm-auto-custom')).toBeNull()
    expect(mockCatsApi.deleteCatAutomation).not.toHaveBeenCalled()
    fireEvent.click(screen.getByTestId('cat-home-automation-delete-auto-custom'))
    fireEvent.click(screen.getByTestId('cat-home-automation-delete-confirm-auto-custom'))
    await waitFor(() =>
      expect(mockCatsApi.deleteCatAutomation).toHaveBeenCalledWith('cat-o1', 'auto-custom')
    )
    await waitFor(() => expect(screen.queryByTestId('cat-home-automation-auto-custom')).toBeNull())
    expect(screen.getByTestId('cat-home-automation-memory')).toBeTruthy()
  })

  it('shows recent memory history, undoes an undoable row, refreshes the list and surfaces 409 errors (G-04)', async () => {
    const rowA = {
      id: 'MEMORY.md@2',
      row_id: 'MEMORY.md@2',
      path: 'MEMORY.md',
      version: 2,
      at: '2026-12-19T05:00:00Z',
      actor: 'automation:cat-o1',
      op: 'add_fact',
      kind: 'add_fact',
      summary: '整理记忆 · 添加记忆',
      can_undo: true,
    }
    const rowC = {
      id: 'MEMORY.md@3',
      row_id: 'MEMORY.md@3',
      path: 'MEMORY.md',
      version: 3,
      at: '2026-12-19T05:05:00Z',
      actor: 'automation:cat-o1',
      op: 'add_fact',
      kind: 'add_fact',
      summary: '另一条可撤销记录',
      can_undo: true,
    }
    const rowB = {
      id: 'SOUL.md@1',
      row_id: 'SOUL.md@1',
      path: 'SOUL.md',
      version: 1,
      at: '2026-12-19T04:59:00Z',
      actor: 'owner',
      op: 'layout_init',
      kind: 'layout_init',
      summary: '初始化记忆文件',
      can_undo: false,
    }
    let historyRows = [rowA, rowC, rowB]
    mockCatsApi.listCatMemoryHistory.mockImplementation(async () => ({
      cat_id: 'cat-o1',
      items: historyRows.map(row => ({ ...row })),
      count: historyRows.length,
    }))
    mockCatsApi.undoCatMemory.mockImplementation(async (_catId: string, rowId: string) => {
      historyRows = historyRows.filter(row => row.row_id !== rowId)
      return { ok: true, row_id: rowId, action: 'undo' }
    })

    renderSidebar()
    await waitFor(() => expect(screen.getByTestId('cat-home-automation-memory-menu')).toBeTruthy())
    fireEvent.click(screen.getByTestId('cat-home-automation-memory-menu'))
    fireEvent.click(screen.getByTestId('cat-home-automation-memory-settings'))

    await waitFor(() => expect(mockCatsApi.listCatMemoryHistory).toHaveBeenCalledWith('cat-o1', 20))
    await waitFor(() => expect(screen.getAllByTestId('cat-memory-history-row')).toHaveLength(3))
    expect(screen.getByTestId('cat-memory-history-list').textContent).toContain('整理记忆 · 添加记忆')
    expect(screen.getByTestId('cat-memory-history-list').textContent).toContain('MEMORY.md@2')
    expect(screen.getByTestId('cat-memory-history-list').textContent).toContain('SOUL.md@1')

    let undoButtons = screen.getAllByTestId('cat-memory-history-undo') as HTMLButtonElement[]
    expect(undoButtons[0].disabled).toBe(false)
    expect(undoButtons[2].disabled).toBe(true)

    fireEvent.click(undoButtons[0])
    await waitFor(() => expect(mockCatsApi.undoCatMemory).toHaveBeenCalledWith('cat-o1', 'MEMORY.md@2'))
    await waitFor(() => expect(screen.getAllByTestId('cat-memory-history-row')).toHaveLength(2))
    expect(screen.getByTestId('cat-memory-history-list').textContent).not.toContain('MEMORY.md@2')
    expect(
      (mockCatsApi.listCatMemoryHistory as unknown as { mock: { calls: unknown[] } }).mock.calls.length
    ).toBeGreaterThanOrEqual(2)

    // Conflict during undo: keep the row, disable while in-flight, show error text.
    const callsBeforeFailure = (
      mockCatsApi.listCatMemoryHistory as unknown as { mock: { calls: unknown[] } }
    ).mock.calls.length
    mockCatsApi.undoCatMemory.mockRejectedValueOnce(
      new CatsApiError(409, 'memory_undo_conflict', 'already undone or superseded')
    )
    undoButtons = screen.getAllByTestId('cat-memory-history-undo') as HTMLButtonElement[]
    fireEvent.click(undoButtons[0])
    await waitFor(() =>
      expect(screen.getByTestId('cat-memory-history-error').textContent).toContain(
        'Configuration conflict (409).'
      )
    )
    expect(screen.getAllByTestId('cat-memory-history-row')).toHaveLength(2)
    expect(
      (mockCatsApi.listCatMemoryHistory as unknown as { mock: { calls: unknown[] } }).mock.calls.length
    ).toBe(callsBeforeFailure)
  })

  it('aggregates newest group reply in home header and opens joined group chat from chat tab', async () => {
    mockCatsApi.listGroups.mockResolvedValue({
      groups: [
        { group_id: 'grp-new', title: '新品群', updated_at: '2026-12-18T09:00:00Z' },
        { group_id: 'grp-other', title: '无关群', updated_at: '2026-12-18T08:00:00Z' },
      ],
    })
    mockCatsApi.getGroupDetail.mockImplementation(async (groupId: string) => {
      if (groupId === 'grp-new') {
        return {
          group: { group_id: 'grp-new', title: '新品群', updated_at: '2026-12-18T09:00:00Z' },
          members: [{ cat_id: 'cat-o1' }, { cat_id: 'cat-o2' }],
          messages: [
            {
              message_id: 'gm-1',
              sender_cat_id: 'cat-o2',
              sender_role: 'assistant',
              body: '别人的回复',
              created_at: '2026-12-18T08:00:00Z',
            },
            {
              message_id: 'gm-2',
              sender_cat_id: 'cat-o1',
              sender_role: 'assistant',
              body: '群里最新的回复内容',
              created_at: '2026-12-18T07:00:00Z',
            },
            {
              message_id: 'gm-human',
              sender_cat_id: 'cat-o1',
              sender_role: 'user',
              body: '这是真人消息不算',
              created_at: '2026-12-18T10:00:00Z',
            },
          ],
        }
      }
      return {
        group: { group_id: 'grp-other', title: '无关群' },
        members: [{ cat_id: 'cat-o2' }],
        messages: [],
      }
    })
    mockMetaApi.listGroupUserMessages.mockResolvedValue(['gm-human'])

    renderSidebar()
    await waitFor(() =>
      expect(screen.getByTestId('cat-sidebar-recent-line').textContent).toContain('新品群 · 群里最新的回复内容')
    )
    fireEvent.click(screen.getByTestId('cat-sidebar-tab-chat'))
    await waitFor(() => expect(screen.getByTestId('cat-sidebar-chat-groups')).toBeTruthy())
    expect(screen.getByTestId('cat-sidebar-chat-group-grp-new').textContent).toContain('新品群')
    expect(screen.getByTestId('cat-sidebar-chat-group-grp-new').textContent).toContain('群里最新的回复内容')
    expect(screen.queryByTestId('cat-sidebar-chat-group-grp-other')).toBeNull()

    const opened: Array<{ groupId?: string; title?: string }> = []
    const onOpen = (event: Event) => opened.push((event as CustomEvent).detail)
    window.addEventListener('cats:open-group-chat', onOpen)
    fireEvent.click(screen.getByTestId('cat-sidebar-chat-group-grp-new'))
    window.removeEventListener('cats:open-group-chat', onOpen)
    expect(opened).toEqual([{ groupId: 'grp-new', title: '新品群' }])
  })

  it('refreshes home group summary on cats:inventory-changed with 300ms debounce for joined groups only (G2-2)', async () => {
    let latestReply = '初始群回复'
    mockCatsApi.listGroups.mockResolvedValue({
      groups: [
        { group_id: 'grp-live', title: '实时群', updated_at: '2026-12-18T09:00:00Z' },
        { group_id: 'grp-other', title: '无关群', updated_at: '2026-12-18T08:00:00Z' },
      ],
    })
    mockCatsApi.getGroupDetail.mockImplementation(async (groupId: string) => {
      if (groupId === 'grp-live') {
        return {
          group: { group_id: 'grp-live', title: '实时群', updated_at: '2026-12-18T09:00:00Z' },
          members: [{ cat_id: 'cat-o1' }],
          messages: [
            {
              message_id: 'gm-live-1',
              sender_cat_id: 'cat-o1',
              sender_role: 'assistant',
              body: latestReply,
              created_at: '2026-12-18T09:00:00Z',
            },
          ],
        }
      }
      return {
        group: { group_id: 'grp-other', title: '无关群' },
        members: [{ cat_id: 'cat-o2' }],
        messages: [],
      }
    })
    mockMetaApi.listGroupUserMessages.mockResolvedValue([])

    renderSidebar()
    await waitFor(() =>
      expect(screen.getByTestId('cat-sidebar-recent-line').textContent).toContain('实时群 · 初始群回复')
    )
    const callsBefore = mockCatsApi.listGroups.mock.calls.length

    // An unrelated group event must not trigger a sidebar refresh.
    act(() => {
      window.dispatchEvent(new CustomEvent('cats:inventory-changed', { detail: { groupId: 'grp-other' } }))
    })
    await new Promise(resolve => window.setTimeout(resolve, 380))
    expect(mockCatsApi.listGroups).toHaveBeenCalledTimes(callsBefore)

    // Repeated events for a joined group debounce into one refresh and update the summary.
    latestReply = '浏览器发来的最新回复'
    act(() => {
      window.dispatchEvent(new CustomEvent('cats:inventory-changed', { detail: { groupId: 'grp-live' } }))
      window.dispatchEvent(new CustomEvent('cats:inventory-changed', { detail: { groupId: 'grp-live' } }))
    })
    await waitFor(
      () =>
        expect(screen.getByTestId('cat-sidebar-recent-line').textContent).toContain(
          '实时群 · 浏览器发来的最新回复'
        ),
      { timeout: 2000 }
    )
    expect(mockCatsApi.listGroups).toHaveBeenCalledTimes(callsBefore + 1)
  })

  it('dispatches composer prefill when clicking the automation guide', async () => {
    renderSidebar()
    await waitFor(() => expect(screen.getByTestId('cat-automation-guide')).toBeTruthy())
    const received: Array<{ catId?: string; text?: string }> = []
    const onPrefill = (event: Event) => received.push((event as CustomEvent).detail)
    window.addEventListener('nexus:cat-composer-prefill', onPrefill)
    fireEvent.click(screen.getByTestId('cat-automation-guide'))
    window.removeEventListener('nexus:cat-composer-prefill', onPrefill)
    expect(received).toEqual([{ catId: 'cat-o1', text: 'Set up an automation to' }])
  })

  it('preserves enabled=false when editing a disabled connector', async () => {
    const stored = [
      {
        connector_id: 'conn-disabled',
        cat_id: 'cat-o1',
        connector_type: 'feishu' as const,
        label: '停用群通知',
        enabled: false,
        config: { webhook_url: '***0000', app_id: 'cli_old', app_secret: '***1234' },
      },
    ]
    mockCatsApi.listCatConnectors.mockResolvedValue({ connectors: [...stored], count: 1 })
    mockCatsApi.upsertCatConnector.mockImplementation(async (_catId: string, input: Record<string, any>) => ({
      connector: { ...stored[0], ...input, connector_id: 'conn-disabled' },
    }))

    renderSidebar()
    await waitFor(() => expect(screen.getByTestId('cat-sidebar-tab-tools')).toBeTruthy())
    fireEvent.click(screen.getByTestId('cat-sidebar-tab-tools'))
    await waitFor(() => expect(screen.getByTestId('cat-connector-row-feishu')).toBeTruthy())
    expect(screen.getByTestId('cat-connector-row-feishu').getAttribute('data-connected')).toBe('true')
    fireEvent.click(screen.getByTestId('cat-connector-row-feishu'))
    await waitFor(() => expect(screen.getByTestId('cat-connector-detail-menu')).toBeTruthy())
    fireEvent.click(screen.getByTestId('cat-connector-detail-menu'))
    await waitFor(() => expect(screen.getByTestId('cat-connector-edit-conn-disabled')).toBeTruthy())
    fireEvent.click(screen.getByTestId('cat-connector-edit-conn-disabled'))
    expect(screen.getByTestId('cat-connector-enabled').getAttribute('role')).toBe('switch')
    expect(screen.getByTestId('cat-connector-enabled').getAttribute('aria-checked')).toBe('false')
    fireEvent.change(screen.getByTestId('cat-connector-label'), { target: { value: '停用群通知 v2' } })
    fireEvent.click(screen.getByTestId('cat-connector-save'))
    await waitFor(() =>
      expect(mockCatsApi.upsertCatConnector).toHaveBeenCalledWith(
        'cat-o1',
        expect.objectContaining({ connector_id: 'conn-disabled', enabled: false, label: '停用群通知 v2' })
      )
    )
  })
})

describe('Cat right sidebar titlebar + Ctrl+L wiring', () => {
  beforeEach(() => {
    vi.resetAllMocks()
    cleanup()
    localStorage.clear()
    useWorkspaceCatalog.setState({ catalog: null, activeWorkspaceId: null, refreshFailed: false })
    useLayoutStore.getState().resetLayout()
    useLayoutStore.setState({ hydrated: true, workspaceId: null, layoutKey: 'nexus_workspace_layout' })
    mockCatsApi.getCat.mockResolvedValue({ cat: { ...CAT }, trace: {} })
    mockCatsApi.getChatMessages.mockResolvedValue({ generation: 2, messages: MESSAGES, active_run: null })
    mockCatsApi.listCatFiles.mockImplementation(async (_catId: string, relPath?: string) => {
      const path = relPath ?? ''
      if (path === 'memory') {
        return {
          cat_id: 'cat-o1',
          path: 'memory',
          root: 'C:\\Cats\\memory',
          entries: [
            { name: 'notes.md', path: 'memory/notes.md', kind: 'file', size: 20, mtime: 1766100000000 },
          ],
        }
      }
      return {
        cat_id: 'cat-o1',
        path,
        root: 'C:\\Cats\\memory',
        entries: [
          { name: 'memory', path: 'memory', kind: 'dir', size: 0, mtime: 1766100000000 },
          { name: 'skills', path: 'skills', kind: 'dir', size: 0, mtime: 1766100000000 },
          { name: 'AGENTS.md', path: 'AGENTS.md', kind: 'file', size: 12, mtime: 1766100000000 },
          { name: 'SOUL.md', path: 'SOUL.md', kind: 'file', size: 19, mtime: 1766100000000 },
        ],
      }
    })
    mockCatsApi.readCatFile.mockImplementation(async (_catId: string, relPath: string) => ({
      cat_id: 'cat-o1',
      path: relPath,
      name: relPath.split('/').pop() ?? relPath,
      content: relPath === 'memory/notes.md' ? '# Notes\nhello memory' : 'You are O1 Tester.',
      size: 20,
      truncated: false,
      mtime: 1766100000000,
    }))
    mockCatsApi.listGroups.mockResolvedValue({ groups: [] })
    mockCatsApi.getGroupDetail.mockResolvedValue(null)
    mockMetaApi.listGroupUserMessages.mockResolvedValue([])
    mockCatsApi.getCatActivity.mockResolvedValue({ cat_id: 'cat-o1', audit_events: [], runs: [] })
    mockCatsApi.getModels.mockResolvedValue({
      providers: [],
      models: [],
      efforts: ['low', 'medium', 'high', 'max'],
      permission_modes: ['read_only', 'controlled', 'workspace_write'],
      trace: { correlation_id: 'c1' },
    })
    mockCatsApi.listWorkspaceBindings.mockResolvedValue({ bindings: [] })
    mockCatsApi.getToolsCatalog.mockResolvedValue({ catalog_version: 1, mcp_servers: [], skills: [] })
    mockCatsApi.getCatToolPolicy.mockResolvedValue({
      policy: {
        cat_id: 'cat-o1',
        allowed_mcp_servers: [],
        allowed_mcp_tools: [],
        allowed_skills: [],
        policy_version: 1,
        updated_at: '2026-12-18T00:00:00Z',
      },
      effective: { mcp_tools: [], skills: [] },
    })
    mockCatsApi.getCatsMemory.mockResolvedValue({
      soul: 'Soul',
      memory: 'Memory',
      files: { 'SOUL.md': { text: 'Soul', version: 1 }, 'MEMORY.md': { text: 'Memory', version: 1 } },
      facts: [],
    })
    mockCatsApi.getCatAutomations.mockResolvedValue({ cat_id: 'cat-o1', scheduled_jobs: [], pr_watches: [] })
    mockCatsApi.listCatAutomations.mockResolvedValue({
      automations: [{ ...MEMORY_AUTOMATION }],
      count: 1,
    })
    mockCatsApi.listCatConnectors.mockResolvedValue({ connectors: [], count: 0 })
    mockCatsApi.listCatMemoryHistory.mockResolvedValue({ cat_id: 'cat-o1', items: [], count: 0 })
    mockCatsApi.undoCatMemory.mockResolvedValue({ ok: true, row_id: 'MEMORY.md@2' })
    mockCatsApi.listHandoffItems.mockResolvedValue({ cat_id: 'cat-o1', items: [] })
    mockMetaApi.getCatMeta.mockResolvedValue(null)
    mockMetaApi.getAvatarDataUrl.mockResolvedValue(null)
    mockMetaApi.getCatPreferences.mockResolvedValue({ ...PREFS, notifications: { ...PREFS.notifications } })
  })

  afterEach(() => {
    cleanup()
    delete (window as any).electronAPI
  })

  it('shows the titlebar toggle only for a focused Cat chat and toggles collapse via button and Ctrl+L', async () => {
    const api = {
      workspaceCatalog: vi.fn().mockResolvedValue({
        hostId: 'host-1',
        projects: [],
        workspaces: [],
        sessionWorkspaces: {},
      }),
      getCurrentWorkspace: vi.fn().mockResolvedValue(null),
      listSessions: vi.fn().mockResolvedValue([]),
      createSession: vi.fn().mockResolvedValue({ id: 'sess-1' }),
      getProviderConfig: vi.fn().mockResolvedValue(null),
      readWorkspaceFiles: vi.fn().mockResolvedValue([]),
      setPermissionMode: vi.fn(),
      onAgentHostStatus: vi.fn(() => () => {}),
      onCronNavigate: vi.fn(() => () => {}),
      onAgentEvent: vi.fn(() => () => {}),
      onAgentEventBatch: vi.fn(() => () => {}),
      browser: { onStarted: vi.fn(() => () => {}) },
    }
    ;(window as any).electronAPI = api

    render(
      <I18nProvider>
        <App />
      </I18nProvider>
    )
    await waitFor(() => expect(screen.getByTestId('desktop-titlebar')).toBeTruthy())
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(screen.queryByTestId('cats-sidebar-toggle')).toBeNull()

    // Normal native chat: no titlebar button, Ctrl+L must not render a Cat sidebar.
    act(() => {
      useLayoutStore.getState().openTab({ kind: 'chat', sessionId: 'sess-plain' })
    })
    await waitFor(() => expect(useLayoutStore.getState().layout.focusedPaneId).toBeTruthy())
    expect(screen.queryByTestId('cats-sidebar-toggle')).toBeNull()
    fireEvent.keyDown(window, { key: 'l', ctrlKey: true })
    expect(screen.queryByTestId('cat-right-sidebar')).toBeNull()

    // Focused Cat chat: titlebar button appears with exact tooltip and Ctrl+L toggles.
    act(() => {
      useLayoutStore.getState().openTab({ kind: 'cat_chat', catId: 'cat-o1', title: 'O1 Tester' })
    })
    const toggle = await screen.findByTestId('cats-sidebar-toggle')
    expect(toggle.getAttribute('title')).toBe('切换右侧边栏 (Ctrl+L)')
    expect(toggle.getAttribute('aria-label')).toBe('切换右侧边栏 (Ctrl+L)')
    expect(screen.queryByTestId('cat-right-sidebar')).toBeNull()

    fireEvent.keyDown(window, { key: 'l', ctrlKey: true })
    await waitFor(() => expect(screen.getByTestId('cat-right-sidebar')).toBeTruthy())
    expect(localStorage.getItem('nexus_cat_right_sidebar_open')).toBe('true')
    await waitFor(() => expect(screen.getByTestId('cat-sidebar-name').textContent).toContain('O1 Tester'))

    fireEvent.click(screen.getByTestId('cats-sidebar-toggle'))
    await waitFor(() => expect(screen.queryByTestId('cat-right-sidebar')).toBeNull())
    expect(localStorage.getItem('nexus_cat_right_sidebar_open')).toBe('false')

    fireEvent.click(screen.getByTestId('cats-sidebar-toggle'))
    await waitFor(() => expect(screen.getByTestId('cat-right-sidebar')).toBeTruthy())
    fireEvent.keyDown(window, { key: 'l', ctrlKey: true })
    await waitFor(() => expect(screen.queryByTestId('cat-right-sidebar')).toBeNull())
  })

  it('O3-B files tree lazily expands, previews read-only text, filters loaded nodes and keeps activity collapsed', async () => {
    renderSidebar()
    await waitFor(() => expect(screen.getByTestId('cat-sidebar-name').textContent).toContain('O1 Tester'))

    fireEvent.click(screen.getByTestId('cat-sidebar-tab-files'))
    await waitFor(() => expect(screen.getByTestId('cat-sidebar-files-tree')).toBeTruthy())
    await waitFor(() => expect(screen.getByTestId('cat-file-node-file-SOUL.md')).toBeTruthy())
    expect(mockCatsApi.listCatFiles).toHaveBeenCalledWith('cat-o1', '')
    expect(screen.getByTestId('cat-file-node-dir-memory')).toBeTruthy()
    expect(screen.queryByTestId('cat-home-activity-panel')).toBeNull()
    expect(screen.getByTestId('cat-sidebar-files-activity-toggle').getAttribute('aria-expanded')).toBe('false')

    fireEvent.click(screen.getByTestId('cat-file-node-dir-memory'))
    await waitFor(() => expect(mockCatsApi.listCatFiles).toHaveBeenCalledWith('cat-o1', 'memory'))
    await waitFor(() => expect(screen.getByTestId('cat-file-node-file-memory/notes.md')).toBeTruthy())

    fireEvent.click(screen.getByTestId('cat-file-node-file-memory/notes.md'))
    await waitFor(() => expect(screen.getByTestId('cat-file-preview-panel')).toBeTruthy())
    await waitFor(() =>
      expect(screen.getByTestId('cat-file-preview-content').textContent).toContain('hello memory')
    )
    expect(mockCatsApi.readCatFile).toHaveBeenCalledWith('cat-o1', 'memory/notes.md')

    fireEvent.click(screen.getByTestId('cat-file-preview-close'))
    await waitFor(() => expect(screen.queryByTestId('cat-file-preview-panel')).toBeNull())

    fireEvent.change(screen.getByTestId('cat-sidebar-files-search'), { target: { value: 'notes' } })
    expect(screen.getByTestId('cat-file-search-node-file-memory/notes.md')).toBeTruthy()
    expect(screen.queryByTestId('cat-file-search-node-file-SOUL.md')).toBeNull()
    fireEvent.change(screen.getByTestId('cat-sidebar-files-search'), { target: { value: 'no-such-file' } })
    expect(screen.getByTestId('cat-sidebar-files-no-match').textContent).toContain('No matching files')
    fireEvent.change(screen.getByTestId('cat-sidebar-files-search'), { target: { value: '' } })

    fireEvent.click(screen.getByTestId('cat-sidebar-files-activity-toggle'))
    await waitFor(() => expect(screen.getByTestId('cat-home-activity-panel')).toBeTruthy())
    expect(screen.getByTestId('cat-sidebar-files-activity-toggle').getAttribute('aria-expanded')).toBe('true')
  })

  it('O3-B chat search filters pinned home chat, groups and sessions with no-match state and home click callback', async () => {
    mockCatsApi.listGroups.mockResolvedValue({
      groups: [
        {
          group_id: 'grp-alpha',
          title: 'Research Group',
          updated_at: '2026-12-19T03:00:00Z',
        },
      ],
    })
    mockCatsApi.getGroupDetail.mockResolvedValue({
      group: { group_id: 'grp-alpha', title: 'Research Group' },
      members: [{ cat_id: 'cat-o1', role: 'member' }],
      messages: [
        {
          message_id: 'gm1',
          group_id: 'grp-alpha',
          sender_cat_id: 'cat-o1',
          sender_kind: 'cat',
          body: 'Latest group reply about files',
          created_at: '2026-12-19T03:00:00Z',
        },
      ],
    })
    const onOpenCatChat = vi.fn()
    const onSessionSelected = vi.fn()
    window.addEventListener('cats:open-cat-chat', onOpenCatChat)
    window.addEventListener('nexus:cat-session-selected', onSessionSelected)

    try {
      renderSidebar()
      await waitFor(() => expect(screen.getByTestId('cat-sidebar-name').textContent).toContain('O1 Tester'))
      fireEvent.click(screen.getByTestId('cat-sidebar-tab-chat'))

      await waitFor(() =>
        expect(screen.getByTestId('cat-sidebar-chat-group-grp-alpha')).toBeTruthy()
      )
      const search = screen.getByTestId('cat-sidebar-chat-search')
      expect(search.getAttribute('placeholder')).toBe('Search chats and workers')
      const homeRow = screen.getByTestId('cat-sidebar-chat-home-row')
      expect(homeRow.textContent).toContain('Main chat')
      expect(homeRow.textContent).toContain('Home Chat')
      expect(screen.getByTestId('cat-sidebar-chat-home-summary').textContent).toContain(
        'Latest answer summary'
      )
      fireEvent.click(homeRow)
      expect(onOpenCatChat).toHaveBeenCalledTimes(1)
      expect((onOpenCatChat.mock.calls[0][0] as CustomEvent).detail.catId).toBe('cat-o1')
      expect(onSessionSelected).toHaveBeenCalled()

      fireEvent.change(search, { target: { value: 'Research' } })
      expect(screen.getByTestId('cat-sidebar-chat-group-grp-alpha')).toBeTruthy()
      expect(screen.queryByTestId('cat-sidebar-chat-home-row')).toBeNull()
      expect(screen.queryByTestId('cat-sidebar-chat-no-match')).toBeNull()

      fireEvent.change(search, { target: { value: 'First session' } })
      expect(screen.getByTestId('cat-sidebar-session-1')).toBeTruthy()
      expect(screen.queryByTestId('cat-sidebar-session-2')).toBeNull()

      fireEvent.change(search, { target: { value: 'zzz-no-such-chat' } })
      expect(screen.getByTestId('cat-sidebar-chat-no-match').textContent).toContain('No matching chats')
      expect(screen.queryByTestId('cat-sidebar-chat-home-row')).toBeNull()
      expect(screen.queryByTestId('cat-sidebar-chat-group-grp-alpha')).toBeNull()
      expect(screen.getByTestId('cat-sidebar-new-session')).toBeTruthy()
    } finally {
      window.removeEventListener('cats:open-cat-chat', onOpenCatChat)
      window.removeEventListener('nexus:cat-session-selected', onSessionSelected)
    }
  })

  it('O3-D ToggleSwitch exposes role=switch, aria-checked, focus ring, and Space/Enter toggling', () => {
    const onChange = vi.fn()
    function Harness() {
      const [checked, setChecked] = React.useState(false)
      return (
        <ToggleSwitch
          data-testid="o3d-switch"
          aria-label="测试开关"
          checked={checked}
          onChange={e => {
            onChange(e.target.checked)
            setChecked(e.target.checked)
          }}
        />
      )
    }
    render(<Harness />)
    const sw = screen.getByTestId('o3d-switch')
    expect(sw.tagName).toBe('BUTTON')
    expect(sw.getAttribute('role')).toBe('switch')
    expect(sw.getAttribute('aria-checked')).toBe('false')
    expect(sw.getAttribute('aria-label')).toBe('测试开关')
    expect(sw.className).toContain('focus-visible:ring-2')

    fireEvent.click(sw)
    expect(sw.getAttribute('aria-checked')).toBe('true')
    expect(onChange).toHaveBeenLastCalledWith(true)

    fireEvent.keyDown(sw, { key: ' ', code: 'Space' })
    expect(sw.getAttribute('aria-checked')).toBe('false')
    expect(onChange).toHaveBeenLastCalledWith(false)

    fireEvent.keyDown(sw, { key: 'Enter', code: 'Enter' })
    expect(sw.getAttribute('aria-checked')).toBe('true')
    expect(onChange).toHaveBeenLastCalledWith(true)
    expect(onChange).toHaveBeenCalledTimes(3)
  })

it('O3-L renders borderless minimal chat tab with running indicator, collapsible sessions and hint', async () => {
    renderSidebar()
    await waitFor(() => expect(screen.getByTestId('cat-sidebar-tab-chat')).toBeTruthy())
    fireEvent.click(screen.getByTestId('cat-sidebar-tab-chat'))
    await waitFor(() => expect(screen.getByTestId('cat-sidebar-chat-home-row')).toBeTruthy())

    const search = screen.getByTestId('cat-sidebar-chat-search')
    expect(search.className).toContain('rounded-full')
    expect(search.className).toContain('border-transparent')
    const homeRow = screen.getByTestId('cat-sidebar-chat-home-row')
    expect(homeRow.className).not.toContain('rounded-xl')
    expect(homeRow.className).not.toContain('border')
    expect(screen.queryByTestId('cat-sidebar-chat-groups')).toBeNull()
    expect(screen.queryByTestId('cat-sidebar-chat-groups-empty')).toBeNull()
    expect(screen.getByTestId('cat-sidebar-chat-hint').textContent).toBe(
      'Only this Cat’s Home Chat sessions are shown here; group chats and Feishu connector messages are not listed, while QQ and automation task messages may still appear in Home Chat sessions and count toward previews and totals.'
    )
    expect(screen.getByTestId('cat-sidebar-session-list')).toBeTruthy()
    expect(screen.getByTestId('cat-sidebar-chat-home-row').getAttribute('data-running')).toBe('false')
    expect(screen.queryByTestId('cat-sidebar-chat-home-running')).toBeNull()

    // Sessions collapse / expand without losing the list.
    fireEvent.click(screen.getByTestId('cat-sidebar-sessions-toggle'))
    expect(screen.queryByTestId('cat-sidebar-session-list')).toBeNull()
    fireEvent.click(screen.getByTestId('cat-sidebar-sessions-toggle'))
    expect(screen.getByTestId('cat-sidebar-session-list')).toBeTruthy()

    // Active live-action drives the orange dot, "现在" time and "正在回复...".
    act(() => {
      window.dispatchEvent(
        new CustomEvent('cats:live-action', {
          detail: { catId: 'cat-o1', actionText: 'execute: gh api repos/nexus/cats' },
        })
      )
    })
    await waitFor(() =>
      expect(screen.getByTestId('cat-sidebar-chat-home-row').getAttribute('data-running')).toBe('true')
    )
    expect(screen.getByTestId('cat-sidebar-chat-home-running').textContent).toBe('Replying...')
    expect(screen.getByTestId('cat-sidebar-chat-home-time').textContent).toBe('Now')
    expect(screen.getByTestId('cat-sidebar-chat-home-running-dot')).toBeTruthy()
    expect(screen.getByTestId('cat-sidebar-chat-home-summary').textContent).toContain(
      'Latest answer summary'
    )
    act(() => {
      window.dispatchEvent(
        new CustomEvent('cats:live-action', {
          detail: { catId: 'cat-o1', actionText: null },
        })
      )
    })
    await waitFor(() =>
      expect(screen.getByTestId('cat-sidebar-chat-home-row').getAttribute('data-running')).toBe('false')
    )
    expect(screen.queryByTestId('cat-sidebar-chat-home-running')).toBeNull()
  })

  it('O3-N R7 shows readable Feishu probe_status warning and clears it after a healthy probe', async () => {
    const connector = {
      connector_id: 'conn-feishu-abnormal',
      cat_id: 'cat-o1',
      connector_type: 'feishu' as const,
      label: '飞书',
      enabled: true,
      config: {
        region: 'feishu',
        app_id: 'cli_0123456789abcdef',
        app_secret: '***9876',
        probe_status: 'auth_error',
        app_enabled: false,
        // N-3: auth_error must not early-return and swallow pending_admin guidance.
        group_msg_status: 'pending_admin',
      },
    }
    mockCatsApi.listCatConnectors.mockResolvedValue({ connectors: [connector], count: 1 })
    mockCatsApi.testCatConnector.mockResolvedValueOnce({
      ok: true,
      detail: 'connected · Cat Bot',
      probe_status: 'connected',
      app_enabled: true,
      group_msg_status: 'connected',
    })

    renderSidebar()
    await waitFor(() => expect(screen.getByTestId('cat-sidebar-tab-tools')).toBeTruthy())
    fireEvent.click(screen.getByTestId('cat-sidebar-tab-tools'))
    fireEvent.click(await screen.findByTestId('cat-connector-row-feishu'))

    const warning = await screen.findByTestId('cat-connector-probe-warning')
    expect(warning.textContent).toContain('credentials check failed')
    expect(warning.textContent).toContain('auth_error')
    expect(warning.textContent).toContain('pending_admin')
    expect(warning.textContent).toContain('group message permission is waiting for an admin')

    fireEvent.click(screen.getByTestId('cat-connector-detail-menu'))
    fireEvent.click(screen.getByTestId('cat-connector-test-conn-feishu-abnormal'))
    await waitFor(() =>
      expect(screen.queryByTestId('cat-connector-probe-warning')).toBeNull()
    )
  })

  it('O3-L/O3-N sorts automations by failed -> running -> next trigger -> paused (paused always bottom)', async () => {
    const rows = [
      {
        ...CUSTOM_AUTOMATION,
        automation_id: 'auto-paused',
        name: '暂停任务',
        enabled: false,
        schedule_type: 'interval' as const,
        schedule_expr: '5m',
        last_status: 'ok',
      },
      {
        ...CUSTOM_AUTOMATION,
        automation_id: 'auto-paused-failed',
        name: '暂停且失败',
        enabled: false,
        schedule_type: 'interval' as const,
        schedule_expr: '1m',
        last_status: 'error',
      },
      {
        ...CUSTOM_AUTOMATION,
        automation_id: 'auto-later',
        name: '一小时后',
        enabled: true,
        schedule_type: 'interval' as const,
        schedule_expr: '1h',
        last_status: 'ok',
      },
      {
        ...CUSTOM_AUTOMATION,
        automation_id: 'auto-running',
        name: '运行中任务',
        enabled: true,
        schedule_type: 'interval' as const,
        schedule_expr: '2h',
        last_status: 'running',
      },
      {
        ...CUSTOM_AUTOMATION,
        automation_id: 'auto-sooner',
        name: '十分钟后',
        enabled: true,
        schedule_type: 'interval' as const,
        schedule_expr: '10m',
        last_status: 'ok',
      },
      {
        ...CUSTOM_AUTOMATION,
        automation_id: 'auto-failed',
        name: '失败任务',
        enabled: true,
        schedule_type: 'interval' as const,
        schedule_expr: '3h',
        last_status: 'error',
      },
    ]
    mockCatsApi.listCatAutomations.mockResolvedValue({ automations: rows, count: rows.length })
    renderSidebar()
    await waitFor(() => expect(screen.getByTestId('cat-home-automation-auto-failed')).toBeTruthy())
    const ordered = Array.from(
      screen.getByTestId('cat-sidebar-automations').querySelectorAll('[data-testid]')
    )
      .filter(el => el.getAttribute('data-testid')?.startsWith('cat-home-automation-auto-'))
      .map(el => el.getAttribute('data-testid'))
    expect(ordered).toEqual([
      'cat-home-automation-auto-failed',
      'cat-home-automation-auto-running',
      'cat-home-automation-auto-sooner',
      'cat-home-automation-auto-later',
      'cat-home-automation-auto-paused-failed',
      'cat-home-automation-auto-paused',
    ])
    expect(
      screen.getByTestId('cat-home-automation-auto-paused').getAttribute('data-sort-rank')
    ).toBe('3')
    // R3: paused + failed must ALSO be rank 3 (paused always sinks), never rank 0.
    expect(
      screen.getByTestId('cat-home-automation-auto-paused-failed').getAttribute('data-sort-rank')
    ).toBe('3')
    expect(
      screen.getByTestId('cat-home-automation-auto-failed').getAttribute('data-sort-rank')
    ).toBe('0')
  })

  it('O3-L centers the Feishu onboarding modal', async () => {
    renderSidebar()
    await waitFor(() => expect(screen.getByTestId('cat-sidebar-tab-tools')).toBeTruthy())
    fireEvent.click(screen.getByTestId('cat-sidebar-tab-tools'))
    fireEvent.click(await screen.findByTestId('cat-connector-row-feishu'))
    const modal = await screen.findByTestId('feishu-onboarding-modal')
    expect(modal.className).toContain('items-center')
    expect(modal.className).toContain('justify-center')
    const panel = modal.firstElementChild as HTMLElement
    expect(panel.className).toContain('rounded-2xl')
    expect(panel.className).not.toContain('h-full')
  })

  it('O3-M opens < Cat / 设置 directly from cats:open-cat-settings signal', async () => {
    renderSidebar()
    await waitFor(() => expect(screen.getByTestId('cat-sidebar-home-settings')).toBeTruthy())
    expect(screen.queryByTestId('cat-right-sidebar-settings')).toBeNull()

    act(() => {
      window.dispatchEvent(
        new CustomEvent('cats:open-cat-settings', { detail: { catId: 'another-cat' } })
      )
    })
    expect(screen.queryByTestId('cat-right-sidebar-settings')).toBeNull()

    act(() => {
      window.dispatchEvent(
        new CustomEvent('cats:open-cat-settings', { detail: { catId: 'cat-o1' } })
      )
    })
    await waitFor(() => expect(screen.getByTestId('cat-right-sidebar-settings')).toBeTruthy())
    const breadcrumb = screen.getByTestId('cat-settings-breadcrumb')
    expect(breadcrumb.textContent).toContain('O1 Tester')
    expect(screen.getByTestId('cat-settings-breadcrumb-current').textContent).toBe('Settings')
    for (const id of [
      'cat-settings-general',
      'cat-settings-model',
      'cat-settings-behavior',
      'cat-settings-workspace',
      'cat-settings-access',
      'cat-settings-share',
      'cat-settings-danger',
      'cat-settings-advanced-tools',
    ]) {
      expect(screen.getByTestId(id)).toBeTruthy()
    }
  })

  it('O3-D ToggleSwitch ignores clicks and keys while disabled', () => {
    const onChange = vi.fn()
    render(
      <ToggleSwitch
        data-testid="o3d-disabled-switch"
        aria-label="禁用开关"
        checked={false}
        disabled
        onChange={onChange}
      />
    )
    const sw = screen.getByTestId('o3d-disabled-switch') as HTMLButtonElement
    expect(sw.disabled).toBe(true)
    fireEvent.click(sw)
    fireEvent.keyDown(sw, { key: 'Enter' })
    fireEvent.keyDown(sw, { key: ' ' })
    expect(onChange).not.toHaveBeenCalled()
  })
})
