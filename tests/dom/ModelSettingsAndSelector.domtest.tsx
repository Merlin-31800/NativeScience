// @vitest-environment happy-dom
import React from 'react'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, fireEvent, screen } from '@testing-library/react'
import {
  createDefaultProviders,
  getEnabledModelsGrouped,
  findActiveModelAndProvider
} from '../../src/shared/models'
import { createProvider } from '../../src/main/agent/providers/ProviderFactory'
import { AnthropicProvider } from '../../src/main/agent/providers/AnthropicProvider'
import { ResponsesProvider } from '../../src/main/agent/providers/ResponsesProvider'
import { OpenAICompatibleProvider } from '../../src/main/agent/providers/LLMProvider'
import { ModelSelector } from '../../src/renderer/src/components/ModelSelector'
import { SettingsModal } from '../../src/renderer/src/components/SettingsModal'
import { ModelProvider } from '../../src/shared/types'

describe('Multi-Provider & Model Systems', () => {
  beforeEach(() => {
    ;(window as any).electronAPI = {
      getProviderConfig: vi.fn().mockResolvedValue({
        providers: [],
        activeModelId: 'deepseek-chat'
      }),
      saveProviderConfig: vi.fn().mockResolvedValue(true),
      switchModel: vi.fn().mockResolvedValue(true),
      testProviderConnectivity: vi.fn().mockResolvedValue({
        success: true,
        latencyMs: 142,
        statusCode: 200
      })
    }
  })

  it('createDefaultProviders preserves legacy DeepSeek baseURL and apiKey without loss', () => {
    const legacy = {
      baseURL: 'https://api.deepseek.com',
      apiKey: 'sk-deepseek-test-123',
      model: 'deepseek-chat'
    }
    const providers = createDefaultProviders(legacy)
    const ds = providers.find((p) => p.id === 'deepseek')
    expect(ds).toBeDefined()
    expect(ds?.apiKey).toBe('sk-deepseek-test-123')
    expect(ds?.baseURL).toBe('https://api.deepseek.com')
    expect(ds?.apiFormat).toBe('chat_completions')
  })

  it('getEnabledModelsGrouped filters out disabled providers and disabled models', () => {
    const sample: ModelProvider[] = [
      {
        id: 'p1',
        name: 'Provider 1',
        enabled: true,
        baseURL: 'https://p1.com',
        apiKey: 'k1',
        apiFormat: 'chat_completions',
        models: [
          { id: 'm1', name: 'Model 1', enabled: true },
          { id: 'm2', name: 'Model 2', enabled: false }
        ]
      },
      {
        id: 'p2',
        name: 'Provider 2 (Disabled)',
        enabled: false,
        baseURL: 'https://p2.com',
        apiKey: 'k2',
        apiFormat: 'anthropic_messages',
        models: [{ id: 'm3', name: 'Model 3', enabled: true }]
      }
    ]

    const grouped = getEnabledModelsGrouped(sample)
    expect(grouped.length).toBe(1)
    expect(grouped[0].provider.id).toBe('p1')
    expect(grouped[0].models.map((m) => m.id)).toEqual(['m1'])
  })

  it('ProviderFactory routes the 3 API formats accurately', () => {
    // 1. Anthropic Messages (/v1/messages)
    const anthropicP = createProvider({
      apiFormat: 'anthropic_messages',
      baseURL: 'https://api.z.ai/api/anthropic',
      apiKey: 'sk-ant-test',
      model: 'GLM-5.3'
    } as any)
    expect(anthropicP).toBeInstanceOf(AnthropicProvider)

    // 2. Responses (/responses)
    const responsesP = createProvider({
      apiFormat: 'responses',
      baseURL: 'https://api.openai.com/v1',
      apiKey: 'sk-resp-test',
      model: 'gpt-4o'
    } as any)
    expect(responsesP).toBeInstanceOf(ResponsesProvider)

    // 3. Chat Completions (/chat/completions)
    const chatP = createProvider({
      apiFormat: 'chat_completions',
      baseURL: 'https://api.deepseek.com',
      apiKey: 'sk-chat-test',
      model: 'deepseek-chat'
    } as any)
    expect(chatP).toBeInstanceOf(OpenAICompatibleProvider)
  })

  it('ModelSelector renders dynamically configured user providers and responds to selection', async () => {
    const mockProviders: ModelProvider[] = [
      {
        id: 'custom-zai',
        name: 'Z.ai Coding Plan 2',
        enabled: true,
        baseURL: 'https://api.z.ai/api/anthropic',
        apiKey: 'sk-test',
        apiFormat: 'anthropic_messages',
        models: [
          { id: 'GLM-5.3', name: 'GLM-5.3', tags: ['1M', '思考'], enabled: true },
          { id: 'GLM-5.3-Flash', name: 'GLM-5.3-Flash', tags: ['1M', '视觉'], enabled: true }
        ]
      }
    ]

    const onModelChange = vi.fn()
    const onOpenSettings = vi.fn()

    const { getByText } = render(
      <ModelSelector
        currentModelId="GLM-5.3"
        onModelChange={onModelChange}
        providers={mockProviders}
        onOpenSettings={onOpenSettings}
      />
    )

    // Display name on trigger button
    expect(getByText('GLM-5.3')).toBeDefined()

    // Open dropdown
    fireEvent.click(getByText('GLM-5.3'))

    // Provider heading
    expect(getByText('Z.ai Coding Plan 2')).toBeDefined()
    expect(getByText('GLM-5.3-Flash')).toBeDefined()

    // Click another model
    fireEvent.click(getByText('GLM-5.3-Flash'))
    await vi.waitFor(() => {
      expect(window.electronAPI.switchModel).toHaveBeenCalledWith('GLM-5.3-Flash', 'custom-zai')
      expect(onModelChange).toHaveBeenCalledWith('GLM-5.3-Flash', 'custom-zai')
    })
  })

  it('ModelSelector disambiguates identical model IDs when currentProviderId is provided', () => {
    const multiProviders: ModelProvider[] = [
      {
        id: 'provider-a',
        name: 'Provider A',
        enabled: true,
        baseURL: 'https://a.com',
        apiKey: 'key-a',
        apiFormat: 'chat_completions',
        models: [{ id: 'gpt-4o', name: 'GPT-4o (A)', enabled: true }]
      },
      {
        id: 'provider-b',
        name: 'Provider B',
        enabled: true,
        baseURL: 'https://b.com',
        apiKey: 'key-b',
        apiFormat: 'chat_completions',
        models: [{ id: 'gpt-4o', name: 'GPT-4o (B)', enabled: true }]
      }
    ]

    const onModelChange = vi.fn()
    const { getByText } = render(
      <ModelSelector
        currentModelId="gpt-4o"
        currentProviderId="provider-b"
        onModelChange={onModelChange}
        providers={multiProviders}
      />
    )

    // Should display Provider B's model name
    expect(getByText('GPT-4o (B)')).toBeDefined()
  })

  it('SettingsModal performs connectivity speed test and renders ms latency badge', async () => {
    const testConfig = {
      activeModelId: 'deepseek-chat',
      activeProviderId: 'deepseek',
      providers: [
        {
          id: 'deepseek',
          name: 'DeepSeek',
          group: 'preset',
          enabled: true,
          baseURL: 'https://api.deepseek.com',
          apiKey: 'sk-test',
          apiFormat: 'chat_completions' as const,
          models: [{ id: 'deepseek-chat', name: 'DeepSeek V3', enabled: true }]
        }
      ]
    }

    ;(window as any).electronAPI.getProviderConfig = vi.fn().mockResolvedValue(testConfig)
    ;(window as any).electronAPI.testProviderConnectivity = vi.fn().mockResolvedValue({
      success: true,
      latencyMs: 142,
      statusCode: 200
    })

    const { findByText, findAllByText } = render(
      <SettingsModal isOpen={true} onClose={() => {}} />
    )

    // Find "测试连接" button
    const pingBtn = await findByText('测试连接')
    expect(pingBtn).toBeDefined()

    // Trigger test
    fireEvent.click(pingBtn)

    // Verify electronAPI called with right params
    await vi.waitFor(() => {
      expect(window.electronAPI.testProviderConnectivity).toHaveBeenCalledWith({
        baseURL: 'https://api.deepseek.com',
        apiKey: 'sk-test',
        apiFormat: 'chat_completions',
        modelId: 'deepseek-chat'
      })
    })

    // Verify latency badge displayed
    const badges = await findAllByText(/142ms/)
    expect(badges.length).toBeGreaterThan(0)
  })

  it('SettingsModal supports fast template selection when adding provider', async () => {
    const testConfig = {
      activeModelId: 'deepseek-chat',
      activeProviderId: 'deepseek',
      providers: []
    }
    ;(window as any).electronAPI.getProviderConfig = vi.fn().mockResolvedValue(testConfig)
    ;(window as any).electronAPI.saveProviderConfig = vi.fn().mockResolvedValue(true)

    const { findByText, getByPlaceholderText } = render(
      <SettingsModal isOpen={true} onClose={() => {}} />
    )

    // Open add provider modal
    const addBtn = await findByText('添加供应商')
    fireEvent.click(addBtn)

    // Click Moonshot (Kimi) template
    const kimiTmpl = await findByText('Moonshot')
    fireEvent.click(kimiTmpl)

    // Should auto-fill Base URL
    const urlInput = getByPlaceholderText('https://api.z.ai/api/anthropic') as HTMLInputElement
    expect(urlInput.value).toBe('https://api.moonshot.cn/v1')
  })

  it('SettingsModal supports model tag chips click-to-toggle', async () => {
    const testConfig = {
      activeModelId: 'deepseek-chat',
      activeProviderId: 'deepseek',
      providers: [
        {
          id: 'deepseek',
          name: 'DeepSeek',
          group: 'preset',
          enabled: true,
          baseURL: 'https://api.deepseek.com',
          apiKey: 'sk-test',
          apiFormat: 'chat_completions' as const,
          models: [{ id: 'deepseek-chat', name: 'DeepSeek V3', enabled: true }]
        }
      ]
    }
    ;(window as any).electronAPI.getProviderConfig = vi.fn().mockResolvedValue(testConfig)

    const { findByText, getByPlaceholderText } = render(
      <SettingsModal isOpen={true} onClose={() => {}} />
    )

    // Open add model modal
    const addModelBtn = await findByText('添加模型')
    fireEvent.click(addModelBtn)

    // Find tags input and chip
    const tagsInput = getByPlaceholderText('例如: 1M, 思考, 视觉') as HTMLInputElement
    expect(tagsInput.value).toBe('1M')

    // Click '思考' chip
    const thinkingChip = await findByText('思考')
    fireEvent.click(thinkingChip)
    expect(tagsInput.value).toContain('思考')

    // Click '思考' chip again to remove
    fireEvent.click(thinkingChip)
    expect(tagsInput.value).not.toContain('思考')
  })
  // 「只显示真实模型」:下拉按校验结果过滤,而不是把配置里写着的一律当成可用。
  // 实测背景:deepseek-v4.1-flash 被供应商 400 拒绝(不存在的模型名),
  // 而 deepseek-v4.1-flash-expires-on-0910 是可用别名(不在 /models 列表里)。
  it('ModelSelector 只展示已校验可用的模型:无 key/不可达的供应商整组隐藏,被拒模型名隐藏', async () => {
    const providers: ModelProvider[] = [
      {
        id: 'deepseek',
        name: 'DeepSeek',
        enabled: true,
        baseURL: 'https://api.deepseek.com',
        apiKey: 'sk-x',
        apiFormat: 'chat_completions',
        models: [
          { id: 'deepseek-v4.1-flash', name: 'deepseek-v4.1-flash', enabled: true },
          { id: 'deepseek-v4.1-flash-expires-on-0910', name: 'deepseek-v4.1-flash-expires-on-0910', enabled: true }
        ]
      },
      {
        id: 'anthropic',
        name: 'Anthropic',
        enabled: true,
        baseURL: 'https://api.anthropic.com',
        apiKey: '',
        apiFormat: 'anthropic_messages',
        models: [{ id: 'claude-3-5-sonnet-20241022', name: 'Claude Sonnet 3.5', enabled: true }]
      },
      {
        id: 'ollama',
        name: 'Ollama (Local)',
        enabled: true,
        baseURL: 'http://localhost:11434/v1',
        apiKey: '',
        apiFormat: 'chat_completions',
        models: [{ id: 'llama3.2', name: 'Llama 3.2', enabled: true }]
      }
    ]
    ;(window as any).electronAPI = {
      getProviderConfig: vi.fn().mockResolvedValue({ providers: [], activeModelId: 'deepseek-v4.1-flash-expires-on-0910' }),
      switchModel: vi.fn().mockResolvedValue(true),
      getProviderAvailability: vi.fn().mockResolvedValue({
        checkedAt: 1,
        providers: [
          {
            providerId: 'deepseek',
            status: 'ok',
            checkedAt: 1,
            models: [
              { modelId: 'deepseek-v4.1-flash', status: 'invalid-model', error: 'HTTP 400', checkedAt: 1 },
              {
                modelId: 'deepseek-v4.1-flash-expires-on-0910',
                status: 'ok',
                resolvedModelId: 'deepseek-flash',
                checkedAt: 1
              }
            ]
          },
          { providerId: 'anthropic', status: 'no-key', checkedAt: 1, models: [] },
          { providerId: 'ollama', status: 'unreachable', checkedAt: 1, models: [] }
        ]
      })
    }

    const { getByText, getAllByText, queryByText } = render(
      <ModelSelector
        currentModelId="deepseek-v4.1-flash-expires-on-0910"
        currentProviderId="deepseek"
        onModelChange={vi.fn()}
        providers={providers}
      />
    )
    fireEvent.click(getByText('deepseek-v4.1-flash-expires-on-0910'))

    await vi.waitFor(() => expect(queryByText('Anthropic')).toBeNull())
    expect(queryByText('Ollama (Local)')).toBeNull()
    expect(queryByText('deepseek-v4.1-flash')).toBeNull()
    expect(getAllByText('deepseek-v4.1-flash-expires-on-0910').length).toBeGreaterThan(0)
    // 对齐 ZCode:列表只呈现可用项,不做「已隐藏 N 个」汇总提示,也没有重试入口
    expect(queryByText(/已隐藏/)).toBeNull()
    expect(queryByText('重新校验')).toBeNull()
  })

  it('无可用性校验能力时(远端/网页端)退化为乐观渲染,不隐藏任何模型', async () => {
    const providers: ModelProvider[] = [
      {
        id: 'anthropic',
        name: 'Anthropic',
        enabled: true,
        baseURL: 'https://api.anthropic.com',
        apiKey: '',
        apiFormat: 'anthropic_messages',
        models: [{ id: 'claude-3-5-sonnet-20241022', name: 'Claude Sonnet 3.5', enabled: true }]
      }
    ]

    const { getByText, getAllByText, queryByText } = render(
      <ModelSelector currentModelId="" onModelChange={vi.fn()} providers={providers} />
    )
    fireEvent.click(getByText('Claude Sonnet 3.5'))

    expect(getByText('Anthropic')).toBeDefined()
    expect(getAllByText('Claude Sonnet 3.5').length).toBeGreaterThan(0)
    expect(queryByText('正在校验模型可用性…')).toBeNull()
  })
  // 列表只呈现可用项:被剔除的条目不出现在 DOM 里,也不留汇总计数/重试入口。
  it('ModelSelector 剔除不可用项时不留任何汇总提示', async () => {
    const providers: ModelProvider[] = [
      {
        id: 'ollama',
        name: 'Ollama (Local)',
        enabled: true,
        baseURL: 'http://localhost:11434/v1',
        apiKey: '',
        apiFormat: 'chat_completions',
        models: [{ id: 'llama3.2', name: 'Llama 3.2', enabled: true }]
      },
      {
        id: 'mock',
        name: 'Mock Provider',
        enabled: true,
        baseURL: 'https://api.example.com/v1',
        apiKey: 'sk-x',
        apiFormat: 'chat_completions',
        models: [{ id: 'good', name: 'good', enabled: true }]
      }
    ]
    ;(window as any).electronAPI = {
      getProviderConfig: vi.fn().mockResolvedValue({ providers: [], activeModelId: '' }),
      switchModel: vi.fn().mockResolvedValue(true),
      getProviderAvailability: vi.fn().mockResolvedValue({
        checkedAt: 1,
        providers: [
          { providerId: 'ollama', status: 'unreachable', error: 'Unable to connect', checkedAt: 1, models: [] },
          { providerId: 'mock', status: 'ok', checkedAt: 1, models: [{ modelId: 'good', status: 'ok', checkedAt: 1 }] }
        ]
      })
    }

    const { getByText, queryByText } = render(
      <ModelSelector currentModelId="good" currentProviderId="mock" onModelChange={vi.fn()} providers={providers} />
    )
    fireEvent.click(getByText('good'))

    await vi.waitFor(() => expect(queryByText('Ollama (Local)')).toBeNull())
    expect(queryByText('Mock Provider')).toBeDefined()
    expect(queryByText(/已隐藏/)).toBeNull()
    expect(queryByText('重新校验')).toBeNull()
  })
})
