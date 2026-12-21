/**
 * Batch J2AN (NEW-04 final raw-id tail): remoteModels.resolveRemoteModel now derives
 * ProviderConfig.providerType via shared deriveProviderType instead of copying provider.id raw.
 *
 * Call chain checked:
 * - host/entry.ts: turn.submit calls resolveRemoteModel(config.providerConfig, p.model), then passes
 *   the result to manager.ensureEngine -> createDefaultAgentEngine -> AgentEngine ->
 *   ProviderFactory.createProvider; generateSessionTitle also calls createProvider. ProviderFactory
 *   re-resolves the active provider and dispatches by apiFormat first.
 * - ProviderFactory has a documented legacy carve-out: gemini without a recognized apiFormat keeps
 *   tag 'gemini' so its legacy switch still builds GeminiProvider. remoteModels mirrors that narrow
 *   carve-out so the returned tag matches the factory's effectiveConfig tag and legacy behavior is
 *   preserved. All other resolved providers follow deriveProviderType.
 * - When no selection is supplied, resolveRemoteModel returns the same config object untouched.
 */
import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { resolveRemoteModel } from '../../src/main/remote/remoteModels'
import { createProvider } from '../../src/main/agent/providers/ProviderFactory'
import { OpenAICompatibleProvider } from '../../src/main/agent/providers/LLMProvider'
import { AnthropicProvider } from '../../src/main/agent/providers/AnthropicProvider'
import { GeminiProvider } from '../../src/main/agent/providers/GeminiProvider'
import { OllamaProvider } from '../../src/main/agent/providers/OllamaProvider'
import { ResponsesProvider } from '../../src/main/agent/providers/ResponsesProvider'
import { deriveProviderType } from '../../src/shared/providerType'
import type { ModelProvider, ProviderConfig } from '../../src/shared/types'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const REMOTE_MODELS_PATH = resolve(REPO_ROOT, 'src/main/remote/remoteModels.ts')
const remoteModelsSource = readFileSync(REMOTE_MODELS_PATH, 'utf8')

type Ctor = new (...args: any[]) => unknown

function makeProvider(id: string, apiFormat: string | undefined, overrides: Partial<ModelProvider> = {}): ModelProvider {
  return {
    id,
    name: id,
    enabled: true,
    baseURL: `https://${id}.example/v1`,
    apiKey: `key-${id}`,
    apiFormat: apiFormat as ModelProvider['apiFormat'],
    models: [{ id: `${id}-model`, name: `${id} model`, enabled: true }],
    ...overrides,
  }
}

function configWith(provider: ModelProvider, extraProviders: ModelProvider[] = [makeProvider('other', 'chat_completions')]): ProviderConfig {
  return {
    providers: [provider, ...extraProviders],
    activeProviderId: 'other',
    activeModelId: 'other-model',
    model: 'other-model',
    providerType: 'openai-compatible',
    temperature: 0.3,
  }
}

// ---------------------------------------------------------------------------
// Static migration guard
// ---------------------------------------------------------------------------

describe('J2AN (NEW-04): remoteModels static migration', () => {
  it('imports deriveProviderType from shared/providerType and uses it for resolved providerType', () => {
    expect(remoteModelsSource).toContain("import { deriveProviderType } from '../../shared/providerType'")
    expect(remoteModelsSource).toContain('deriveProviderType(provider)')
  })

  it('removes the raw-id providerType cast; only the documented gemini carve-out remains', () => {
    expect(remoteModelsSource).not.toMatch(/providerType\s*:\s*provider\.id\s*(,|\})/)
    expect(remoteModelsSource).not.toMatch(/providerType\s*:\s*provider\.id\s+as\b/)
    expect(remoteModelsSource).not.toContain("provider.id as ProviderConfig['providerType']")
    expect(remoteModelsSource).not.toMatch(/providerType[^\n]*\bas\s+any\b/)
    const geminiChecks = remoteModelsSource.match(/provider\.id === 'gemini'/g) ?? []
    expect(geminiChecks.length).toBe(1)
    expect(remoteModelsSource).toContain(
      "provider.id === 'gemini' && !hasRecognizedApiFormat ? 'gemini' : deriveProviderType(provider)"
    )
  })
})

// ---------------------------------------------------------------------------
// resolveRemoteModel tag matrix (mirrors ProviderFactory apiFormat-first behavior)
// ---------------------------------------------------------------------------

describe('J2AN (NEW-04): resolveRemoteModel providerType derivation', () => {
  const cases: Array<{
    id: string
    apiFormat: string | undefined
    tag: ProviderConfig['providerType']
    cls: Ctor
  }> = [
    // gemini id across formats: recognized apiFormat wins for the tag; unknown format keeps legacy gemini
    { id: 'gemini', apiFormat: 'chat_completions', tag: 'openai', cls: OpenAICompatibleProvider },
    { id: 'gemini', apiFormat: 'responses', tag: 'openai', cls: ResponsesProvider },
    { id: 'gemini', apiFormat: 'anthropic_messages', tag: 'anthropic', cls: AnthropicProvider },
    { id: 'gemini', apiFormat: undefined, tag: 'gemini', cls: GeminiProvider },
    { id: 'gemini', apiFormat: 'grpc', tag: 'gemini', cls: GeminiProvider },
    // deepseek id across formats
    { id: 'deepseek', apiFormat: 'chat_completions', tag: 'deepseek', cls: OpenAICompatibleProvider },
    { id: 'deepseek', apiFormat: 'responses', tag: 'deepseek', cls: ResponsesProvider },
    { id: 'deepseek', apiFormat: 'anthropic_messages', tag: 'anthropic', cls: AnthropicProvider },
    { id: 'deepseek', apiFormat: undefined, tag: 'deepseek', cls: OpenAICompatibleProvider },
    // ollama id across formats
    { id: 'ollama', apiFormat: 'chat_completions', tag: 'ollama', cls: OllamaProvider },
    { id: 'ollama', apiFormat: 'responses', tag: 'ollama', cls: ResponsesProvider },
    { id: 'ollama', apiFormat: 'anthropic_messages', tag: 'anthropic', cls: AnthropicProvider },
    { id: 'ollama', apiFormat: undefined, tag: 'ollama', cls: OllamaProvider },
    // custom / built-in ids normalized by shared deriveProviderType
    { id: 'custom-proxy', apiFormat: 'chat_completions', tag: 'openai', cls: OpenAICompatibleProvider },
    { id: 'custom-proxy', apiFormat: 'responses', tag: 'openai', cls: ResponsesProvider },
    { id: 'custom-proxy', apiFormat: 'anthropic_messages', tag: 'anthropic', cls: AnthropicProvider },
    { id: 'custom-proxy', apiFormat: undefined, tag: 'openai', cls: OpenAICompatibleProvider },
    { id: 'custom-proxy', apiFormat: 'grpc', tag: 'openai', cls: OpenAICompatibleProvider },
    { id: 'openai', apiFormat: 'chat_completions', tag: 'openai', cls: OpenAICompatibleProvider },
    { id: 'anthropic', apiFormat: 'anthropic_messages', tag: 'anthropic', cls: AnthropicProvider },
    { id: 'anthropic', apiFormat: 'chat_completions', tag: 'openai', cls: OpenAICompatibleProvider },
    { id: 'openai-compatible', apiFormat: undefined, tag: 'openai', cls: OpenAICompatibleProvider },
  ]

  for (const c of cases) {
    it(`${c.id} + ${String(c.apiFormat)} -> tag '${String(c.tag)}' and ${c.cls.name}`, () => {
      const provider = makeProvider(c.id, c.apiFormat)
      const config = configWith(provider)
      const original = { ...config }

      const selected = resolveRemoteModel(config, { providerId: c.id, modelId: `${c.id}-model` })

      // Tag is normalized/derived (or preserves the narrow gemini legacy carve-out).
      expect(selected.providerType).toBe(c.tag)
      // Existing resolution fields and immutability are locked as-is.
      expect(selected.baseURL).toBe(`https://${c.id}.example/v1`)
      expect(selected.apiKey).toBe(`key-${c.id}`)
      expect(selected.model).toBe(`${c.id}-model`)
      expect(selected.activeProviderId).toBe(c.id)
      expect(selected.activeModelId).toBe(`${c.id}-model`)
      expect(selected.providers).toBe(config.providers)
      expect(selected.temperature).toBe(0.3)
      expect(config).toEqual(original)
      expect(config.activeProviderId).toBe('other')
      expect(config.providerType).toBe('openai-compatible')

      // Downstream factory parity: routing/effective tag must match ProviderFactory J2AK behavior.
      const built = createProvider(selected) as any
      expect(built).toBeInstanceOf(c.cls)
      expect(built.config.providerType).toBe(c.tag)
      expect(built.config.activeProviderId).toBe(c.id)
      expect(built.config.activeModelId).toBe(`${c.id}-model`)
      expect(built.config.apiKey).toBe(`key-${c.id}`)
      if (c.id === 'deepseek' && c.apiFormat === undefined) {
        // Existing ProviderFactory legacy deepseek fallback deliberately forces the official endpoint.
        expect(built.config.baseURL).toBe('https://api.deepseek.com/v1')
      } else {
        expect(built.config.baseURL).toBe(`https://${c.id}.example/v1`)
      }
    })
  }

  it('recognized apiFormats always equal deriveProviderType(provider) for every provider id', () => {
    for (const apiFormat of ['anthropic_messages', 'chat_completions', 'responses'] as const) {
      for (const id of ['custom-proxy', 'deepseek', 'ollama', 'gemini', 'anthropic', 'openai', 'openai-compatible']) {
        const provider = makeProvider(id, apiFormat)
        const selected = resolveRemoteModel(configWith(provider), { providerId: id, modelId: `${id}-model` })
        expect(selected.providerType).toBe(deriveProviderType(provider))
      }
    }
  })

  it('keeps the documented legacy gemini carve-out only when apiFormat is missing/unknown', () => {
    for (const apiFormat of [undefined, 'grpc']) {
      const provider = makeProvider('gemini', apiFormat)
      const selected = resolveRemoteModel(configWith(provider), { providerId: 'gemini', modelId: 'gemini-model' })
      expect(selected.providerType).toBe('gemini')
      const built = createProvider(selected) as any
      expect(built).toBeInstanceOf(GeminiProvider)
      expect(built.config.providerType).toBe('gemini')
    }
  })

  it('non-gemini providers without recognized apiFormat still derive via id rules', () => {
    const deepseek = resolveRemoteModel(configWith(makeProvider('deepseek', undefined)), {
      providerId: 'deepseek',
      modelId: 'deepseek-model',
    })
    expect(deepseek.providerType).toBe('deepseek')

    const ollama = resolveRemoteModel(configWith(makeProvider('ollama', undefined)), {
      providerId: 'ollama',
      modelId: 'ollama-model',
    })
    expect(ollama.providerType).toBe('ollama')

    const custom = resolveRemoteModel(configWith(makeProvider('custom-proxy', undefined)), {
      providerId: 'custom-proxy',
      modelId: 'custom-proxy-model',
    })
    expect(custom.providerType).toBe('openai')
  })

  it('selects the same model id under each provider with that provider credentials and derived tag', () => {
    const providers = [
      { ...makeProvider('alpha', 'chat_completions'), models: [{ id: 'shared', name: 'A', enabled: true }] },
      { ...makeProvider('beta', 'responses'), models: [{ id: 'shared', name: 'B', enabled: true }] },
      { ...makeProvider('gamma', 'anthropic_messages'), models: [{ id: 'shared', name: 'C', enabled: true }] },
      { ...makeProvider('deepseek', 'chat_completions'), models: [{ id: 'shared', name: 'D', enabled: true }] },
      { ...makeProvider('ollama', 'chat_completions'), models: [{ id: 'shared', name: 'E', enabled: true }] },
    ]
    const config: ProviderConfig = {
      providers,
      activeProviderId: 'alpha',
      activeModelId: 'shared',
      model: 'shared',
      providerType: 'openai',
    }
    const expectations: Array<[string, ProviderConfig['providerType']]> = [
      ['alpha', 'openai'],
      ['beta', 'openai'],
      ['gamma', 'anthropic'],
      ['deepseek', 'deepseek'],
      ['ollama', 'ollama'],
    ]
    for (const [providerId, tag] of expectations) {
      const selected = resolveRemoteModel(config, { providerId, modelId: 'shared' })
      expect(selected.activeProviderId).toBe(providerId)
      expect(selected.activeModelId).toBe('shared')
      expect(selected.model).toBe('shared')
      expect(selected.baseURL).toBe(`https://${providerId}.example/v1`)
      expect(selected.apiKey).toBe(`key-${providerId}`)
      expect(selected.providerType).toBe(tag)
      expect(config.activeProviderId).toBe('alpha')
      expect(config.providerType).toBe('openai')
    }
  })

  it('without a selection returns the exact same config object without normalizing caller tag', () => {
    const config = configWith(makeProvider('alpha', 'anthropic_messages'))
    config.providerType = 'deepseek'
    const result = resolveRemoteModel(config)
    expect(result).toBe(config)
    expect(result.providerType).toBe('deepseek')
    expect(result.activeProviderId).toBe('other')
  })

  it('strict lookup failures keep the existing MODEL_UNAVAILABLE message/code and do not mutate config', () => {
    const disabledModelProvider = makeProvider('a', 'chat_completions', {
      models: [
        { id: 'disabled', name: 'Disabled', enabled: false },
        { id: 'enabled', name: 'Enabled', enabled: true },
      ],
    })
    const disabledProvider = makeProvider('off', 'responses', { enabled: false })
    const config: ProviderConfig = {
      providers: [disabledModelProvider, disabledProvider],
      activeProviderId: 'a',
      activeModelId: 'enabled',
      providerType: 'openai-compatible',
    }
    const snapshot = { ...config, providers: [disabledModelProvider, disabledProvider] }
    for (const selection of [
      { providerId: 'a', modelId: 'disabled' },
      { providerId: 'off', modelId: 'off-model' },
      { providerId: 'missing', modelId: 'enabled' },
      { providerId: 'a', modelId: 'missing' },
    ]) {
      let caught: any
      try {
        resolveRemoteModel(config, selection)
      } catch (error) {
        caught = error
      }
      expect(caught).toBeInstanceOf(Error)
      expect(caught.message).toBe('模型已停用或不存在，请刷新模型列表并重新选择')
      expect(caught.code).toBe('MODEL_UNAVAILABLE')
    }
    expect(config).toEqual(snapshot)
    expect(config.activeProviderId).toBe('a')
    expect(config.providerType).toBe('openai-compatible')
  })
})