import { describe, it, expect } from 'vitest'
import {
  applyModelOptions,
  makeProvider,
  templates,
  normalizeDesktopConfig,
  modelOptions,
} from '../../src/shared/modelSettings'
import { selectAvailableModelGroups } from '../../src/shared/modelAvailability'
import { buildCompletionProbe } from '../../src/main/host/providerProbe'
import type { ModelProvider } from '../../src/shared/types'

function configured(templateId: string) {
  return { ...makeProvider(templateId, 'provider'), enabled: true, apiKey: 'local-test' }
}
function request(p: ModelProvider, id: string, effort?: string) {
  const body: Record<string, any> = {}
  applyModelOptions({ providers: [p], activeProviderId: p.id, model: id }, body, effort)
  return body
}

describe('ZCode model configuration', () => {
  it('keeps all templates outside chat until configured, including when the last provider is removed', () => {
    expect(templates.length).toBe(37)
    expect(selectAvailableModelGroups(templates.map((t) => makeProvider(t.id)))).toHaveLength(0)
    expect(normalizeDesktopConfig({}).providers).toEqual([])
    const p = configured('moonshot-kimi')
    const cfg = normalizeDesktopConfig({ providers: [p] })
    expect(cfg.activeModelId).toBe('kimi-k3.1-pro')
    const removed = normalizeDesktopConfig({ ...cfg, providers: [] })
    expect(removed.providers).toEqual([])
    expect(removed.apiKey).toBeUndefined()
    expect(removed.activeModelId).toBeUndefined()
    expect(removed.model).toBeUndefined()
    expect(removed.baseURL).toBeUndefined()
  })
  it('preserves keyless local endpoints and ignores stale cloud presets and placeholders', () => {
    const p = configured('deepseek')
    const local = {
      ...p,
      id: 'local',
      apiKey: '',
      baseURL: 'http://localhost:9000',
      models: [{ id: 'abc', name: 'My model', enabled: true }],
    }
    const cloud = { ...p, apiKey: '  ' }
    const placeholder = {
      ...p,
      id: 'placeholder',
      models: [{ id: 'default-model', name: 'Default Model', enabled: true }],
    }
    const providers = [cloud, placeholder, local]
    expect(selectAvailableModelGroups(providers).map((g) => g.provider.id)).toEqual(['local'])
    expect(
      normalizeDesktopConfig({ providers, activeProviderId: cloud.id, activeModelId: cloud.models[0].id }).model,
    ).toBe('abc')
  })
  it('matches all shipped levels with a valid request mapping', () => {
    let count = 0
    for (const template of templates) {
      const p = configured(template.id)
      expect(p.apiFormat).toBeTruthy()
      for (const model of p.models) {
        count++
        const opts = modelOptions(p, model)
        expect(opts.effort).toBe(opts.levels.at(-1))
        for (const level of opts.levels) expect(request(p, model.id, level)).toBeDefined()
      }
    }
    expect(count).toBe(362)
  })
  it('matches Kimi, DeepSeek and Responses formats and respects a saved override', () => {
    const p = configured('moonshot-kimi')
    const m = p.models.find((m) => m.id === 'kimi-k3')!
    expect(modelOptions(p, m).levels).toEqual(['low', 'high', 'max'])
    expect(request(p, m.id).output_config.effort).toBe('max')
    m.reasoningEffort = 'low'
    expect(request(p, m.id).output_config.effort).toBe('low')
    const ds = configured('deepseek')
    expect(request(ds, 'deepseek-v4-pro', 'disabled').thinking.type).toBe('disabled')
    expect(request(ds, 'deepseek-v4-pro', 'disabled').output_config).toBeUndefined()
    expect(request(ds, 'deepseek-v4-pro', 'high').output_config.effort).toBe('high')
    expect(request(configured('openai'), 'gpt-5.4', 'xhigh').reasoning.effort).toBe('xhigh')
    expect(buildCompletionProbe('https://api.anthropic.com/v1', 'anthropic_messages', 'test', 'x').url).toBe(
      'https://api.anthropic.com/v1/messages',
    )
  })
  it('allows custom ordered levels and maps without running JS', () => {
    const p = configured('openai')
    const m = p.models[0]
    m.supportedReasoningEfforts = ['A', 'B']
    m.reasoningEffort = 'high'
    m.reasoningMap = '{"reasoning":{"effort":reasoningLevel}}'
    expect(request(p, m.id).reasoning.effort).toBe('B')
    m.reasoningMap = 'process.exit(0)'
    expect(() => request(p, m.id)).toThrow()
  })
})
