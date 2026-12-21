/**
 * Batch J2AG (NEW-04 close-out): src/main/index.ts providerType derivation unified on
 * src/shared/providerType.ts `deriveProviderType`.
 *
 * Part 1 — static source assertions: index.ts imports the shared helper and no longer contains
 *   the inline anthropic_messages/deepseek/ollama branch or `as any` raw-id assignments.
 * Part 2 — behavior tests: the real `loadConfig`, `saveConfig` and the `agent:switch-model`
 *   handler are extracted verbatim from index.ts (TypeScript AST), transpiled and executed with
 *   mocked fs / agentHost / logger, while `../shared/models` and `../shared/providerType` resolve
 *   to the real modules. No production logic was refactored for testability.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import ts from 'typescript'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import * as sharedModels from '../../src/shared/models'
import { deriveProviderType } from '../../src/shared/providerType'
import type { ModelProvider, ProviderConfig } from '../../src/shared/types'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const INDEX_PATH = resolve(REPO_ROOT, 'src/main/index.ts')
const indexSource = readFileSync(INDEX_PATH, 'utf8')

// ---------------------------------------------------------------------------
// Extract the real config functions + switch-model handler from index.ts
// ---------------------------------------------------------------------------

function extractIndexConfigFunctions(): {
  loadConfigText: string
  saveConfigText: string
  switchHandlerText: string
} {
  const sf = ts.createSourceFile(INDEX_PATH, indexSource, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
  let loadConfigText: string | undefined
  let saveConfigText: string | undefined
  let switchHandlerText: string | undefined

  const visit = (node: ts.Node): void => {
    if (ts.isFunctionDeclaration(node) && node.name) {
      if (node.name.text === 'loadConfig') loadConfigText = node.getText(sf)
      if (node.name.text === 'saveConfig') saveConfigText = node.getText(sf)
    }
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === 'handle' &&
      node.arguments.length >= 2 &&
      ts.isStringLiteral(node.arguments[0]) &&
      node.arguments[0].text === 'agent:switch-model'
    ) {
      switchHandlerText = node.arguments[1].getText(sf)
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)

  if (!loadConfigText || !saveConfigText || !switchHandlerText) {
    throw new Error('Failed to locate loadConfig / saveConfig / agent:switch-model in src/main/index.ts')
  }
  return { loadConfigText, saveConfigText, switchHandlerText }
}

const extracted = extractIndexConfigFunctions()
const harnessJs = ts.transpileModule(
  [
    extracted.loadConfigText,
    extracted.saveConfigText,
    `const __switchModelHandler = (${extracted.switchHandlerText});`,
    'return { loadConfig, saveConfig, switchModel: __switchModelHandler };',
  ].join('\n'),
  {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      removeComments: true,
    },
  }
).outputText

interface Harness {
  loadConfig: () => Promise<ProviderConfig>
  saveConfig: (config: ProviderConfig) => Promise<boolean>
  switchModel: (event: unknown, modelId: string, providerId?: string) => Promise<boolean>
  fs: {
    readFile: ReturnType<typeof vi.fn>
    writeFile: ReturnType<typeof vi.fn>
  }
  agentHost: { call: ReturnType<typeof vi.fn> } | null
  logger: { info: ReturnType<typeof vi.fn>; error: ReturnType<typeof vi.fn> }
  readStored: () => ProviderConfig | null
}

function createHarness(initial: ProviderConfig | null, opts: { agentHost?: boolean } = {}): Harness {
  let stored: string | null = initial ? JSON.stringify(initial, null, 2) : null
  const fsMock = {
    readFile: vi.fn(async (_path: string, _encoding: string) => {
      if (stored == null) throw new Error('ENOENT: no such file')
      return stored
    }),
    writeFile: vi.fn(async (_path: string, data: string, _encoding: string) => {
      stored = data
    }),
  }
  const agentHost =
    opts.agentHost === false
      ? null
      : { call: vi.fn(async (_method: string, _params?: unknown) => true) }
  const logger = { info: vi.fn(), error: vi.fn() }
  const fakeRequire = (id: string): unknown => {
    if (id === '../shared/models') return sharedModels
    if (id === '../shared/providerType') return { deriveProviderType }
    throw new Error(`unexpected require(${id})`)
  }
  const factory = new Function(
    'require',
    'fs',
    'configPath',
    'agentHost',
    'logger',
    'deriveProviderType',
    harnessJs
  )
  const api = factory(
    fakeRequire,
    fsMock,
    'C:/virtual-userdata/agent-config.json',
    agentHost,
    logger,
    deriveProviderType
  ) as Pick<Harness, 'loadConfig' | 'saveConfig' | 'switchModel'>
  return {
    ...api,
    fs: fsMock,
    agentHost,
    logger,
    readStored: () => (stored == null ? null : (JSON.parse(stored) as ProviderConfig)),
  }
}

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

function makeProvider(
  id: string,
  apiFormat: string,
  overrides: Partial<ModelProvider> = {}
): ModelProvider {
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

/** Each provider exercises one branch/precedence edge of deriveProviderType. */
const PROVIDERS: ModelProvider[] = [
  makeProvider('zai-anthropic', 'anthropic_messages'), // custom id + anthropic_messages -> anthropic
  makeProvider('deepseek', 'chat_completions'), // id deepseek -> deepseek
  makeProvider('ollama', 'chat_completions'), // id ollama -> ollama
  makeProvider('my-proxy', 'chat_completions'), // custom id -> openai
  makeProvider('gemini-relay', 'responses'), // gemini-ish custom id -> openai
  makeProvider('weird-format', 'grpc'), // unknown apiFormat -> openai
  makeProvider('anthropic', 'chat_completions'), // id 'anthropic' but non-anthropic format -> openai (rule order)
]

const EXPECTED_BY_PROVIDER_ID: Record<string, ProviderConfig['providerType']> = {
  'zai-anthropic': 'anthropic',
  deepseek: 'deepseek',
  ollama: 'ollama',
  'my-proxy': 'openai',
  'gemini-relay': 'openai',
  'weird-format': 'openai',
  anthropic: 'openai',
}

function configWithActive(providerId: string): ProviderConfig {
  const provider = PROVIDERS.find(p => p.id === providerId)
  if (!provider) throw new Error(`unknown fixture provider ${providerId}`)
  return {
    temperature: 0.2,
    providers: PROVIDERS,
    activeProviderId: providerId,
    activeModelId: `${providerId}-model`,
    model: `${providerId}-model`,
  }
}

const disabledProviders = (): ModelProvider[] => PROVIDERS.map(p => ({ ...p, enabled: false }))

afterEach(() => {
  vi.restoreAllMocks()
})

// ---------------------------------------------------------------------------
// Part 1 — static migration assertions
// ---------------------------------------------------------------------------

describe('J2AG (NEW-04): src/main/index.ts static migration', () => {
  it('imports deriveProviderType from ../shared/providerType', () => {
    expect(indexSource).toContain("import { deriveProviderType } from '../shared/providerType'")
    expect(indexSource).not.toMatch(/import[^\n]*deriveProviderType[^\n]*from\s+'(?!\.\.\/shared\/providerType')/)
  })

  it('no longer contains the inline apiFormat/provider-id branch or raw-id providerType casts', () => {
    expect(indexSource).not.toContain("apiFormat === 'anthropic_messages'")
    expect(indexSource).not.toMatch(/providerType\s*=\s*active\.provider\.id\s+as\s+any/)
    expect(indexSource).not.toMatch(/providerType\s*=\s*modelDef\.provider\s+as\s+any/)
    expect(indexSource).not.toMatch(/providerType[^\n]*\bas any\b/)
    expect(indexSource).not.toMatch(
      /config\.providerType\s*=\s*['"](anthropic|deepseek|ollama|openai|gemini|openai-compatible)['"]/
    )
    expect(indexSource).not.toMatch(/else if\s*\(\s*active\.provider\.id\s*===/)
  })

  it('routes every config.providerType assignment through deriveProviderType (loadConfig, saveConfig, switch-model x2)', () => {
    const assignments = indexSource.match(/\.providerType\s*=/g) ?? []
    expect(assignments.length).toBe(4)
    const derived = indexSource.match(/config\.providerType\s*=\s*deriveProviderType\(/g) ?? []
    expect(derived.length).toBe(4)
  })
})

// ---------------------------------------------------------------------------
// Part 2 — behavior of the real extracted functions
// ---------------------------------------------------------------------------

describe('J2AG (NEW-04): loadConfig providerType normalization', () => {
  for (const provider of PROVIDERS) {
    const expected = EXPECTED_BY_PROVIDER_ID[provider.id]
    it(`normalizes active provider '${provider.id}' (${provider.apiFormat}) to '${expected}' and keeps legacy field sync`, async () => {
      const h = createHarness(configWithActive(provider.id))
      const config = await h.loadConfig()
      expect(config.providerType).toBe(expected)
      expect(config.activeProviderId).toBe(provider.id)
      expect(config.activeModelId).toBe(`${provider.id}-model`)
      expect(config.model).toBe(`${provider.id}-model`)
      expect(config.baseURL).toBe(provider.baseURL)
      expect(config.apiKey).toBe(provider.apiKey)
    })
  }

  it('auto-creates default providers for legacy configs and derives providerType from them', async () => {
    const h = createHarness({ model: 'deepseek-chat', temperature: 0.2, providerType: 'deepseek', apiKey: 'legacy-key' })
    const config = await h.loadConfig()
    expect(config.providers?.length).toBe(4)
    expect(config.providerType).toBe('deepseek')
    expect(config.activeProviderId).toBe('deepseek')
    expect(config.model).toBe('deepseek-chat')
  })

  it('handles a missing config file with defaults deriving deepseek for deepseek-chat', async () => {
    const h = createHarness(null)
    const config = await h.loadConfig()
    expect(config.providerType).toBe('deepseek')
    expect(config.activeProviderId).toBe('deepseek')
    expect(config.model).toBe('deepseek-chat')
  })

  it('no longer leaks raw custom/gemini ids (documented behavior delta vs `active.provider.id as any`)', async () => {
    for (const [id, expected] of [
      ['my-proxy', 'openai'],
      ['gemini-relay', 'openai'],
      ['anthropic', 'openai'],
    ] as const) {
      const h = createHarness(configWithActive(id))
      const config = await h.loadConfig()
      expect(config.providerType).toBe(expected)
      expect(config.providerType).not.toBe(id)
    }
  })
})

describe('J2AG (NEW-04): saveConfig providerType normalization', () => {
  for (const provider of PROVIDERS) {
    const expected = EXPECTED_BY_PROVIDER_ID[provider.id]
    it(`derives '${expected}' for active provider '${provider.id}' and preserves validate/write/update/log flow`, async () => {
      const h = createHarness(configWithActive(provider.id))
      const config = configWithActive(provider.id)
      config.providerType = 'openai-compatible'
      const ok = await h.saveConfig(config)
      expect(ok).toBe(true)
      expect(config.providerType).toBe(expected)
      const stored = h.readStored()
      expect(stored?.providerType).toBe(expected)
      expect(stored?.activeProviderId).toBe(provider.id)
      expect(stored?.model).toBe(`${provider.id}-model`)
      expect(stored?.baseURL).toBe(provider.baseURL)
      expect(stored?.apiKey).toBe(provider.apiKey)
      expect(h.fs.writeFile).toHaveBeenCalledTimes(1)
      expect(h.agentHost?.call).toHaveBeenNthCalledWith(1, 'config.validate', config)
      expect(h.agentHost?.call).toHaveBeenNthCalledWith(2, 'config.update', config)
      expect(h.logger.info).toHaveBeenCalledTimes(1)
    })
  }

  it('leaves providerType untouched when no providers are configured', async () => {
    const h = createHarness({ model: 'gpt-4o', providerType: 'openai', temperature: 0.1 })
    const ok = await h.saveConfig({ model: 'gpt-4o', providerType: 'openai', temperature: 0.1 })
    expect(ok).toBe(true)
    expect(h.readStored()?.providerType).toBe('openai')
    expect(h.readStored()?.providers).toBeUndefined()
  })

  it('still returns false and logs on write failure', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const h = createHarness(configWithActive('deepseek'))
    h.fs.writeFile.mockRejectedValueOnce(new Error('disk full'))
    const ok = await h.saveConfig(configWithActive('deepseek'))
    expect(ok).toBe(false)
    expect(h.logger.error).toHaveBeenCalledTimes(1)
    expect(consoleError).toHaveBeenCalled()
  })
})

describe('J2AG (NEW-04): agent:switch-model providerType normalization', () => {
  for (const provider of PROVIDERS) {
    const expected = EXPECTED_BY_PROVIDER_ID[provider.id]
    it(`active branch: switching to '${provider.id}' persists providerType '${expected}'`, async () => {
      const h = createHarness(configWithActive('deepseek'))
      const ok = await h.switchModel(null, `${provider.id}-model`, provider.id)
      expect(ok).toBe(true)
      const stored = h.readStored()
      expect(stored?.providerType).toBe(expected)
      expect(stored?.activeProviderId).toBe(provider.id)
      expect(stored?.activeModelId).toBe(`${provider.id}-model`)
      expect(stored?.model).toBe(`${provider.id}-model`)
      // The in-memory config handed to saveConfig -> config.validate already carries the derived tag.
      const validateArgs = (h.agentHost?.call.mock.calls ?? []).find(c => c[0] === 'config.validate')
      expect((validateArgs?.[1] as ProviderConfig | undefined)?.providerType).toBe(expected)
    })
  }

  it('active branch: providerId wins even when the requested modelId is not in that provider (falls back to its first enabled model)', async () => {
    const h = createHarness(configWithActive('deepseek'))
    const ok = await h.switchModel(null, 'not-in-provider', 'zai-anthropic')
    expect(ok).toBe(true)
    const stored = h.readStored()
    expect(stored?.providerType).toBe('anthropic')
    expect(stored?.activeProviderId).toBe('zai-anthropic')
    expect(stored?.activeModelId).toBe('zai-anthropic-model')
  })

  it('legacy ModelDef fallback (all providers disabled so saveConfig does not overwrite) derives from catalog provider', async () => {
    const cases: Array<[string, ProviderConfig['providerType']]> = [
      ['claude-sonnet-4-5', 'anthropic'], // 'anthropic' tag mapped to anthropic_messages -> stays anthropic
      ['deepseek-chat', 'deepseek'],
      ['llama3.2', 'ollama'],
      ['gpt-4o', 'openai'],
      ['gemini-2.0-flash', 'openai'], // documented delta: raw 'gemini' collapses to 'openai' under the shared rule
    ]
    for (const [modelId, expected] of cases) {
      const h = createHarness({ providers: disabledProviders(), activeProviderId: 'deepseek', model: 'stale-model' })
      const ok = await h.switchModel(null, modelId)
      expect(ok).toBe(true)
      const stored = h.readStored()
      expect(stored?.providerType).toBe(expected)
      expect(stored?.model).toBe(modelId)
      expect(stored?.activeModelId).toBe(modelId)
      expect(h.fs.writeFile).toHaveBeenCalledTimes(1)
    }
  })

  it('returns false without writing when modelId is neither in providers nor in the legacy catalog', async () => {
    const h = createHarness(configWithActive('deepseek'))
    const ok = await h.switchModel(null, 'definitely-not-a-model', 'no-such-provider')
    // providerId unknown -> findActiveModelAndProvider falls back to the first enabled model, so the
    // handler still succeeds via the active branch; assert it persisted a derived tag, not a raw id.
    expect(ok).toBe(true)
    expect(h.readStored()?.providerType).toBe('anthropic')

    const h2 = createHarness({ providers: disabledProviders(), model: 'stale-model' })
    const ok2 = await h2.switchModel(null, 'definitely-not-a-model', 'no-such-provider')
    expect(ok2).toBe(false)
    expect(h2.fs.writeFile).not.toHaveBeenCalled()
  })
})