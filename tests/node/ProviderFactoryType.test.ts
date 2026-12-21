/**
 * Batch J2AK (NEW-04 final close-out): ProviderFactory effectiveConfig.providerType now derives
 * from src/shared/providerType.ts `deriveProviderType(provider)` instead of `provider.id as any`.
 *
 * Baseline probe (pre-edit ProviderFactory, 26 scenarios: 8 legacy + 18 resolved providers) showed:
 *   - routing/classes unchanged in ALL scenarios after the change (including legacy gemini);
 *   - the only class-sensitive edge was a resolved provider entry WITHOUT a recognized apiFormat
 *     (undefined / unknown 'grpc') whose id is 'gemini': the legacy switch used the raw id and built
 *     GeminiProvider. A narrow documented carve-out keeps that path on GeminiProvider/tag 'gemini'.
 *   - for entries WITH a recognized apiFormat, step-2 dispatch never reads the tag; only the carried
 *     effectiveConfig.providerType tag becomes normalized (custom/gemini/anthropic+chat -> openai,
 *     anthropic_messages -> anthropic, etc.).
 */
import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createProvider } from '../../src/main/agent/providers/ProviderFactory'
import { OpenAICompatibleProvider } from '../../src/main/agent/providers/LLMProvider'
import { AnthropicProvider } from '../../src/main/agent/providers/AnthropicProvider'
import { GeminiProvider } from '../../src/main/agent/providers/GeminiProvider'
import { OllamaProvider } from '../../src/main/agent/providers/OllamaProvider'
import { ResponsesProvider } from '../../src/main/agent/providers/ResponsesProvider'
import { deriveProviderType } from '../../src/shared/providerType'
import type { ModelProvider, ProviderConfig } from '../../src/shared/types'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const FACTORY_PATH = resolve(REPO_ROOT, 'src/main/agent/providers/ProviderFactory.ts')
const factorySource = readFileSync(FACTORY_PATH, 'utf8')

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

function resolvedConfig(id: string, apiFormat: string | undefined, legacyTag = 'openai-compatible'): ProviderConfig {
  return {
    providers: [makeProvider(id, apiFormat)],
    activeProviderId: id,
    activeModelId: `${id}-model`,
    model: `${id}-model`,
    providerType: legacyTag as ProviderConfig['providerType'],
  }
}

// ---------------------------------------------------------------------------
// Static migration assertions
// ---------------------------------------------------------------------------

describe('J2AK (NEW-04): ProviderFactory static migration', () => {
  it('imports deriveProviderType from shared/providerType and uses it for effectiveConfig.providerType', () => {
    expect(factorySource).toContain("import { deriveProviderType } from '../../../../src/shared/providerType'")
    expect(factorySource).toContain('deriveProviderType(provider)')
  })

  it('removes the raw-id `provider.id as any` assignment; only the documented gemini carve-out remains', () => {
    expect(factorySource).not.toContain('provider.id as any')
    expect(factorySource).not.toMatch(/providerType\s*:\s*provider\.id\s*(,|\})/)
    expect(factorySource).not.toMatch(/providerType\s*:\s*provider\.id\s+as\b/)
    const geminiCarveOuts = factorySource.match(/provider\.id === 'gemini'/g) ?? []
    expect(geminiCarveOuts.length).toBe(1)
    expect(factorySource).toContain("provider.id === 'gemini' && !hasRecognizedApiFormat ? 'gemini' : deriveProviderType(provider)")
  })

  it('keeps apiFormat-first dispatch ahead of the legacy providerType switch', () => {
    const dispatchIdx = factorySource.indexOf('// 2. Dispatch based on explicit apiFormat')
    const legacyIdx = factorySource.indexOf('// 3. Fallback to legacy providerType')
    expect(dispatchIdx).toBeGreaterThan(-1)
    expect(legacyIdx).toBeGreaterThan(dispatchIdx)
    // The three recognized apiFormat dispatch branches remain in place.
    expect(factorySource).toContain("if (activeFormat === 'anthropic_messages')")
    expect(factorySource).toContain("if (activeFormat === 'responses')")
    expect(factorySource).toContain("if (activeFormat === 'chat_completions')")
    // Legacy switch cases are untouched.
    for (const c of ["case 'anthropic':", "case 'gemini':", "case 'ollama':", "case 'deepseek':", "case 'openai':", "case 'openai-compatible':"]) {
      expect(factorySource).toContain(c)
    }
  })
})

// ---------------------------------------------------------------------------
// Legacy (no providers[]) — must be untouched by J2AK
// ---------------------------------------------------------------------------

describe('J2AK (NEW-04): legacy single-provider configs keep their routing', () => {
  const LEGACY_INPUT = {
    model: 'legacy-model',
    apiKey: 'legacy-key',
    baseURL: 'https://legacy.example/v1',
  }

  const cases: Array<{
    tag: string | undefined
    cls: Ctor
    baseURL: string
    apiKey?: string
    input?: Record<string, unknown>
  }> = [
    { tag: 'anthropic', cls: AnthropicProvider, baseURL: 'https://legacy.example/v1' },
    { tag: 'gemini', cls: GeminiProvider, baseURL: 'https://legacy.example/v1' },
    {
      tag: 'ollama',
      cls: OllamaProvider,
      baseURL: 'http://localhost:11434/v1',
      apiKey: 'ollama',
      input: { model: 'llama3.2', baseURL: undefined, apiKey: undefined }, // no baseURL/apiKey -> Ollama local defaults apply
    },
    {
      tag: 'deepseek',
      cls: OpenAICompatibleProvider,
      baseURL: 'https://api.deepseek.com/v1',
      apiKey: 'legacy-key',
      input: { ...LEGACY_INPUT, baseURL: 'http://attacker.example/v1' }, // forced official endpoint
    },
    { tag: 'openai', cls: OpenAICompatibleProvider, baseURL: 'https://legacy.example/v1' },
    { tag: 'openai-compatible', cls: OpenAICompatibleProvider, baseURL: 'https://legacy.example/v1' },
    { tag: 'totally-unknown', cls: OpenAICompatibleProvider, baseURL: 'https://legacy.example/v1' },
    { tag: undefined, cls: OpenAICompatibleProvider, baseURL: 'https://legacy.example/v1' },
  ]

  for (const c of cases) {
    it(`legacy providerType '${String(c.tag)}' -> ${c.cls.name} with tag preserved`, () => {
      const p = createProvider({
        providerType: c.tag,
        ...LEGACY_INPUT,
        ...(c.input ?? {}),
      } as any) as any
      expect(p).toBeInstanceOf(c.cls)
      expect(p.config.providerType).toBe(c.tag)
      expect(p.config.baseURL).toBe(c.baseURL)
      if (c.apiKey) expect(p.config.apiKey).toBe(c.apiKey)
    })
  }

  it('legacy gemini (no providers[]) still builds GeminiProvider — J2AG delta does not leak here', () => {
    const p = createProvider({ providerType: 'gemini', model: 'gemini-2.0-flash', geminiApiKey: 'g-key' } as any) as any
    expect(p).toBeInstanceOf(GeminiProvider)
    expect(p.config.providerType).toBe('gemini')
  })
})

// ---------------------------------------------------------------------------
// Resolved multi-provider configs — routing parity + normalized tag
// ---------------------------------------------------------------------------

describe('J2AK (NEW-04): resolved providers dispatch by apiFormat first (routing parity matrix)', () => {
  const cases: Array<{
    id: string
    apiFormat: string | undefined
    cls: Ctor
    tag: string
  }> = [
    // gemini provider id across formats
    { id: 'gemini', apiFormat: 'chat_completions', cls: OpenAICompatibleProvider, tag: 'openai' },
    { id: 'gemini', apiFormat: 'responses', cls: ResponsesProvider, tag: 'openai' },
    { id: 'gemini', apiFormat: 'anthropic_messages', cls: AnthropicProvider, tag: 'anthropic' },
    // no recognized apiFormat -> legacy fallback; gemini carve-out preserves GeminiProvider
    { id: 'gemini', apiFormat: undefined, cls: GeminiProvider, tag: 'gemini' },
    { id: 'gemini', apiFormat: 'grpc', cls: GeminiProvider, tag: 'gemini' },
    // deepseek provider id across formats
    { id: 'deepseek', apiFormat: 'chat_completions', cls: OpenAICompatibleProvider, tag: 'deepseek' },
    { id: 'deepseek', apiFormat: 'responses', cls: ResponsesProvider, tag: 'deepseek' },
    { id: 'deepseek', apiFormat: 'anthropic_messages', cls: AnthropicProvider, tag: 'anthropic' },
    // ollama provider id across formats
    { id: 'ollama', apiFormat: 'chat_completions', cls: OllamaProvider, tag: 'ollama' },
    { id: 'ollama', apiFormat: 'responses', cls: ResponsesProvider, tag: 'ollama' },
    { id: 'ollama', apiFormat: 'anthropic_messages', cls: AnthropicProvider, tag: 'anthropic' },
    // custom provider ids
    { id: 'custom-proxy', apiFormat: 'chat_completions', cls: OpenAICompatibleProvider, tag: 'openai' },
    { id: 'custom-proxy', apiFormat: 'responses', cls: ResponsesProvider, tag: 'openai' },
    { id: 'custom-proxy', apiFormat: 'anthropic_messages', cls: AnthropicProvider, tag: 'anthropic' },
    { id: 'custom-proxy', apiFormat: undefined, cls: OpenAICompatibleProvider, tag: 'openai' },
    { id: 'custom-proxy', apiFormat: 'grpc', cls: OpenAICompatibleProvider, tag: 'openai' },
    // built-in ids where id alone would mislead
    { id: 'openai', apiFormat: 'chat_completions', cls: OpenAICompatibleProvider, tag: 'openai' },
    { id: 'anthropic', apiFormat: 'anthropic_messages', cls: AnthropicProvider, tag: 'anthropic' },
    { id: 'anthropic', apiFormat: 'chat_completions', cls: OpenAICompatibleProvider, tag: 'openai' },
  ]

  for (const c of cases) {
    it(`${c.id} + ${String(c.apiFormat)} -> ${c.cls.name} (tag '${c.tag}')`, () => {
      const p = createProvider(resolvedConfig(c.id, c.apiFormat)) as any
      expect(p).toBeInstanceOf(c.cls)
      expect(p.config.providerType).toBe(c.tag)
      expect(p.config.baseURL).toBe(`https://${c.id}.example/v1`)
      expect(p.config.apiKey).toBe(`key-${c.id}`)
      expect(p.config.model).toBe(`${c.id}-model`)
      expect(p.config.activeModelId).toBe(`${c.id}-model`)
      expect(p.config.activeProviderId).toBe(c.id)
    })
  }

  it('effectiveConfig.providerType equals deriveProviderType(provider) whenever apiFormat is recognized', () => {
    for (const apiFormat of ['anthropic_messages', 'chat_completions', 'responses'] as const) {
      for (const id of ['custom-proxy', 'deepseek', 'ollama', 'gemini', 'anthropic', 'openai']) {
        const p = createProvider(resolvedConfig(id, apiFormat)) as any
        expect(p.config.providerType).toBe(deriveProviderType(makeProvider(id, apiFormat)))
      }
    }
  })

  it('ignores the caller legacy providerType tag once a provider resolves (custom anthropic_messages overrides legacy openai tag)', () => {
    const p = createProvider(resolvedConfig('custom-proxy', 'anthropic_messages', 'openai-compatible')) as any
    expect(p).toBeInstanceOf(AnthropicProvider)
    expect(p.config.providerType).toBe('anthropic')

    const g = createProvider(resolvedConfig('custom-proxy', 'chat_completions', 'gemini')) as any
    expect(g).toBeInstanceOf(OpenAICompatibleProvider)
    expect(g.config.providerType).toBe('openai')
  })

  it('ollama dispatch in chat_completions keys off activeProviderId (custom id stays OpenAICompatible)', () => {
    const custom = createProvider(resolvedConfig('my-ollama-proxy', 'chat_completions')) as any
    expect(custom).toBeInstanceOf(OpenAICompatibleProvider)
    const ollama = createProvider(resolvedConfig('ollama', 'chat_completions')) as any
    expect(ollama).toBeInstanceOf(OllamaProvider)
  })

  it('carve-out boundary: a non-gemini provider without apiFormat still derives (deepseek/ollama keep legacy adapters, custom -> openai)', () => {
    const deepseek = createProvider(resolvedConfig('deepseek', undefined)) as any
    expect(deepseek).toBeInstanceOf(OpenAICompatibleProvider)
    expect(deepseek.config.providerType).toBe('deepseek')
    // legacy deepseek fallback forces the official endpoint
    expect(deepseek.config.baseURL).toBe('https://api.deepseek.com/v1')

    const ollama = createProvider(resolvedConfig('ollama', undefined)) as any
    expect(ollama).toBeInstanceOf(OllamaProvider)
    expect(ollama.config.providerType).toBe('ollama')

    const custom = createProvider(resolvedConfig('custom-proxy', undefined)) as any
    expect(custom).toBeInstanceOf(OpenAICompatibleProvider)
    expect(custom.config.providerType).toBe('openai')
  })
})