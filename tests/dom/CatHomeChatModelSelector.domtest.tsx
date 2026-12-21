// @vitest-environment happy-dom
/**
 * 去重 P5-3 C1：CatHomeChat 的 ModelSelector 外部目录契约补齐。
 * 覆盖：externalCatalog 不触发全局探测/switchModel；多账户 provider_account_id 精确回写；
 * max 档可选并保存；切到不支持 max 的模型时 effort 合理复位。
 */
import React from 'react'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, fireEvent, screen, waitFor, cleanup } from '@testing-library/react'

const mockCatsApi = vi.hoisted(() => ({
  getChatMessages: vi.fn(),
  getHostTraces: vi.fn(),
  getCat: vi.fn(),
  getModels: vi.fn(),
  updateCatConfig: vi.fn(),
  sendChatMessage: vi.fn(),
  cancelRun: vi.fn(),
  forgetCat: vi.fn(),
}))
const mockApprovalApi = vi.hoisted(() => ({
  listPending: vi.fn(),
  onUpdated: vi.fn(),
}))
const mockStream = vi.hoisted(() => vi.fn())

vi.mock('../../src/renderer/src/services/catsApi', async () => {
  const actual = await vi.importActual<typeof import('../../src/renderer/src/services/catsApi')>(
    '../../src/renderer/src/services/catsApi'
  )
  return {
    ...actual,
    catsApi: { ...actual.catsApi, ...mockCatsApi },
    catsApprovalApi: { ...actual.catsApprovalApi, ...mockApprovalApi },
    openCatsEventStream: mockStream,
  }
})

import { CatHomeChat } from '../../src/renderer/src/components/cats/CatHomeChat'
import { I18nProvider } from '../../src/renderer/src/i18n'
import type { CatRecord, CatsModelInfo, CatsModelsResponse } from '../../src/renderer/src/services/catsApi'

const BASE_CAT: CatRecord = {
  cat_id: 'cat-alpha',
  display_name: 'Alpha Scholar',
  state: 'active',
  soul_sha256: null,
  provider: 'anthropic',
  provider_account_id: 'default',
  model: 'claude-a',
  effort: 'high',
  permission_mode: 'controlled',
  config_version: 1,
  created_at: '2026-12-17T00:00:00Z',
  updated_at: '2026-12-17T00:00:00Z',
  version: 1,
}

function modelInfo(overrides: Partial<CatsModelInfo>): CatsModelInfo {
  return {
    model: 'claude-a',
    display_name: 'Claude A',
    provider: 'anthropic',
    provider_account_id: 'default',
    supported_efforts: ['low', 'high', 'max'],
    supports_streaming: true,
    supports_tools: true,
    context_window: 200000,
    available: true,
    ...overrides,
  }
}

const MODELS_CATALOG: CatsModelsResponse = {
  providers: [
    { provider: 'anthropic', provider_account_id: 'default', available: true },
    { provider: 'anthropic', provider_account_id: 'work', available: true },
  ],
  models: [
    modelInfo({ model: 'claude-a', display_name: 'Claude A', provider_account_id: 'default' }),
    modelInfo({
      model: 'claude-basic',
      display_name: 'Claude Basic',
      provider_account_id: 'default',
      supported_efforts: ['low', 'high'],
    }),
    modelInfo({
      model: 'claude-work',
      display_name: 'Claude Work',
      provider_account_id: 'work',
      supported_efforts: ['low', 'high', 'max'],
    }),
  ],
  efforts: ['low', 'medium', 'high', 'max'],
  permission_modes: ['read_only', 'controlled', 'workspace_write'],
  trace: { correlation_id: 'c1' },
}

let catState: CatRecord = BASE_CAT

function chatTree() {
  return (
    <I18nProvider>
      <CatHomeChat catId="cat-alpha" fullBleed />
    </I18nProvider>
  )
}

async function renderReady() {
  render(chatTree())
  await waitFor(() => expect(screen.getByTestId('model-selector-trigger')).toBeTruthy())
  await waitFor(() => expect(screen.getByTestId('model-selector-trigger').textContent).toContain('Claude A'))
}

describe('CatHomeChat × ModelSelector external catalog contract', () => {
  beforeEach(() => {
    vi.resetAllMocks()
    cleanup()
    localStorage.clear()
    localStorage.setItem('nexus_language', 'en')
    catState = { ...BASE_CAT }

    mockStream.mockImplementation(async () => undefined)
    mockApprovalApi.listPending.mockResolvedValue([])
    mockApprovalApi.onUpdated.mockReturnValue(() => undefined)
    mockCatsApi.getChatMessages.mockResolvedValue({ generation: 1, messages: [], active_run: null })
    mockCatsApi.getHostTraces.mockResolvedValue({ traces: {} })
    mockCatsApi.getCat.mockImplementation(async () => ({ cat: { ...catState } }))
    mockCatsApi.getModels.mockResolvedValue(MODELS_CATALOG)
    mockCatsApi.updateCatConfig.mockImplementation(
      async (_catId: string, body: Record<string, unknown>) => {
        const { expected_config_version: expected, ...changes } = body
        if (expected !== catState.config_version) {
          throw new Error(`config_version mismatch: expected ${catState.config_version}`)
        }
        catState = {
          ...catState,
          ...(changes as Partial<CatRecord>),
          config_version: catState.config_version + 1,
        }
        return { cat: { ...catState }, trace: { correlation_id: 'c1' } }
      }
    )
    mockCatsApi.sendChatMessage.mockResolvedValue(null)

    ;(window as unknown as { electronAPI?: unknown }).electronAPI = {
      getProviderConfig: vi.fn(async () => ({ providers: [] })),
      getProviderAvailability: vi.fn(async () => ({})),
      switchModel: vi.fn(async () => undefined),
    }
  })

  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
  })

  it('reuses Native provider config & availability read-only, while switching Cat model never calls global switchModel', async () => {
    await renderReady()
    const electronAPI = (window as unknown as {
      electronAPI: {
        getProviderConfig: ReturnType<typeof vi.fn>
        getProviderAvailability: ReturnType<typeof vi.fn>
        switchModel: ReturnType<typeof vi.fn>
      }
    }).electronAPI

    fireEvent.click(screen.getByTestId('model-selector-trigger'))
    const basic = await waitFor(() =>
      screen.getByTestId('model-selector-model-anthropic::default::claude-basic')
    )
    expect(electronAPI.getProviderConfig).toHaveBeenCalled()
    expect(electronAPI.getProviderAvailability).toHaveBeenCalled()

    fireEvent.click(basic)
    await waitFor(() =>
      expect(mockCatsApi.updateCatConfig).toHaveBeenCalledWith(
        'cat-alpha',
        expect.objectContaining({
          provider: 'anthropic',
          provider_account_id: 'default',
          model: 'claude-basic',
        })
      )
    )
    expect(electronAPI.switchModel).not.toHaveBeenCalled()
  })

  it('saves the exact provider_account_id for a multi-account selection (anthropic::work)', async () => {
    await renderReady()

    fireEvent.click(screen.getByTestId('model-selector-trigger'))
    await waitFor(() => expect(screen.getByTestId('model-selector-provider-anthropic::work')).toBeTruthy())
    expect(screen.getByTestId('model-selector-provider-anthropic::default')).toBeTruthy()
    const workModel = screen.getByTestId('model-selector-model-anthropic::work::claude-work')

    fireEvent.click(workModel)
    await waitFor(() =>
      expect(mockCatsApi.updateCatConfig).toHaveBeenCalledWith(
        'cat-alpha',
        expect.objectContaining({
          provider: 'anthropic',
          provider_account_id: 'work',
          model: 'claude-work',
          expected_config_version: 1,
        })
      )
    )
    expect(mockCatsApi.updateCatConfig).not.toHaveBeenCalledWith(
      'cat-alpha',
      expect.objectContaining({ provider_account_id: 'default' })
    )
  })

  it('offers and saves max effort, then resets unsupported effort when switching to a low/high-only model', async () => {
    catState = { ...BASE_CAT, effort: 'high' }
    await renderReady()

    fireEvent.click(screen.getByTestId('model-selector-trigger'))
    await waitFor(() => expect(screen.getByTestId('model-selector-effort-max')).toBeTruthy())
    expect(screen.getByTestId('model-selector-effort-low')).toBeTruthy()
    expect(screen.getByTestId('model-selector-effort-high')).toBeTruthy()
    expect(screen.queryByTestId('model-selector-effort-medium')).toBeNull()

    fireEvent.click(screen.getByTestId('model-selector-effort-max'))
    await waitFor(() =>
      expect(mockCatsApi.updateCatConfig).toHaveBeenCalledWith('cat-alpha', {
        effort: 'max',
        expected_config_version: 1,
      })
    )
    await waitFor(() => expect(screen.getByTestId('model-selector-trigger').textContent).toContain('max'))

    // Close and reopen the menu, then switch to a model that only supports low/high.
    fireEvent.click(screen.getByTestId('model-selector-trigger'))
    fireEvent.click(screen.getByTestId('model-selector-trigger'))
    await waitFor(() =>
      screen.getByTestId('model-selector-model-anthropic::default::claude-basic')
    )
    fireEvent.click(screen.getByTestId('model-selector-model-anthropic::default::claude-basic'))

    await waitFor(() =>
      expect(mockCatsApi.updateCatConfig).toHaveBeenCalledWith(
        'cat-alpha',
        expect.objectContaining({
          model: 'claude-basic',
          effort: null,
          expected_config_version: 2,
        })
      )
    )

    // The new model only exposes low/high options and falls back to (not set).
    fireEvent.click(screen.getByTestId('model-selector-trigger'))
    await waitFor(() => expect(screen.getByTestId('model-selector-menu')).toBeTruthy())
    expect(screen.queryByTestId('model-selector-effort-max')).toBeNull()
    expect(screen.queryByTestId('model-selector-effort-medium')).toBeNull()
    expect(screen.getByTestId('model-selector-effort-low')).toBeTruthy()
    expect(screen.getByTestId('model-selector-effort-high')).toBeTruthy()
    expect(screen.getByTestId('model-selector-effort-follow').getAttribute('aria-selected')).toBe('true')
  })

  it('keeps null provider_account_id semantics when the catalog aligns the default account', async () => {
    catState = { ...BASE_CAT, provider_account_id: null }
    await renderReady()

    fireEvent.click(screen.getByTestId('model-selector-trigger'))
    const basic = await waitFor(() =>
      screen.getByTestId('model-selector-model-anthropic::default::claude-basic')
    )
    fireEvent.click(basic)

    await waitFor(() =>
      expect(mockCatsApi.updateCatConfig).toHaveBeenCalledWith(
        'cat-alpha',
        expect.objectContaining({
          provider: 'anthropic',
          provider_account_id: null,
          model: 'claude-basic',
        })
      )
    )
  })

  it('keeps a current binding missing from the available catalog as a fallback provider/model option', async () => {
    catState = {
      ...BASE_CAT,
      provider: 'retired-provider',
      provider_account_id: 'ghost',
      model: 'legacy-model',
      effort: 'low',
    }
    render(chatTree())

    await waitFor(() => expect(screen.getByTestId('model-selector-trigger')).toBeTruthy())
    await waitFor(() =>
      expect(screen.getByTestId('model-selector-trigger').textContent).toContain('legacy-model')
    )

    fireEvent.click(screen.getByTestId('model-selector-trigger'))
    await waitFor(() =>
      expect(screen.getByTestId('model-selector-provider-retired-provider::ghost')).toBeTruthy()
    )
    expect(
      screen.getByTestId('model-selector-model-retired-provider::ghost::legacy-model')
    ).toBeTruthy()
  })

  it('merges Native provider metadata, hides unreachable providers, uses localized effort labels, and dispatches open-settings', async () => {
    const win = window as unknown as { electronAPI?: Record<string, unknown> }
    const prevElectronApi = win.electronAPI
    win.electronAPI = {
      getProviderConfig: vi.fn().mockResolvedValue({
        providers: [
          {
            id: 'bigmodel-coding-plan',
            name: 'BigModel Coding Plan',
            group: 'custom',
            enabled: true,
            baseURL: 'https://open.bigmodel.cn/api/anthropic',
            apiKey: 'test-key',
            apiFormat: 'anthropic_messages',
            models: [{ id: 'glm-5.3-flash', name: 'GLM-5.3 Flash', tags: ['Coding', 'Fast'], enabled: true }],
          },
          {
            id: 'ollama',
            name: 'Ollama (Local)',
            group: 'preset',
            enabled: true,
            baseURL: 'http://localhost:11434/v1',
            apiKey: 'ollama',
            apiFormat: 'chat_completions',
            models: [{ id: 'llama3.2', name: 'Llama 3.2', enabled: true }],
          },
        ],
      }),
      getProviderAvailability: vi.fn().mockResolvedValue({
        checkedAt: Date.now(),
        providers: [
          { providerId: 'bigmodel-coding-plan', status: 'available', models: [] },
          { providerId: 'ollama', status: 'unreachable', models: [] },
        ],
      }),
    }

    mockCatsApi.getModels.mockResolvedValue({
      providers: [
        { provider: 'bigmodel-coding-plan', provider_account_id: 'default', available: true },
        { provider: 'ollama', provider_account_id: 'default', available: true },
      ],
      models: [
        modelInfo({
          model: 'glm-5.3-flash',
          display_name: 'glm-5.3-flash',
          provider: 'bigmodel-coding-plan',
          provider_account_id: 'default',
          supported_efforts: ['low', 'medium', 'high'],
        }),
        modelInfo({
          model: 'llama3.2',
          display_name: 'llama3.2',
          provider: 'ollama',
          provider_account_id: 'default',
          supported_efforts: ['low'],
        }),
      ],
    })
    catState = {
      ...BASE_CAT,
      provider: 'bigmodel-coding-plan',
      provider_account_id: 'default',
      model: 'glm-5.3-flash',
      effort: 'high',
    }

    const openSettingsSpy = vi.fn()
    window.addEventListener('nexus:open-settings', openSettingsSpy)
    try {
      render(chatTree())
      await waitFor(() => expect(screen.getByTestId('model-selector-trigger')).toBeTruthy())
      await waitFor(() =>
        expect(screen.getByTestId('model-selector-trigger').textContent).toContain('GLM-5.3 Flash')
      )

      fireEvent.click(screen.getByTestId('model-selector-trigger'))
      await waitFor(() =>
        expect(screen.getByTestId('model-selector-provider-bigmodel-coding-plan::default')).toBeTruthy()
      )
      const menuText = screen.getByTestId('model-selector-menu').textContent ?? ''
      expect(menuText).toContain('anthropic messages')
      expect(menuText).toContain('Coding')
      expect(menuText).toContain('Fast')
      expect(screen.queryByTestId('model-selector-provider-ollama::default')).toBeNull()

      const manageBtn = screen.getByRole('button', { name: /管理自定义模型供应商|Manage Custom/i })
      fireEvent.click(manageBtn)
      expect(openSettingsSpy).toHaveBeenCalledTimes(1)
    } finally {
      window.removeEventListener('nexus:open-settings', openSettingsSpy)
      win.electronAPI = prevElectronApi
    }
  })
})