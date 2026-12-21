import { readFileSync } from 'node:fs'
import { describe, it, expect } from 'vitest'
import {
  DEFAULT_CONTEXT_WINDOW_TOKENS,
  parseContextWindowTag,
  resolveModelContextWindow,
} from '../../src/shared/models'
import { resolveContextWindowTokens } from '../../src/main/agent/providers/contextWindow'
import type { ModelItem, ProviderConfig } from '../../src/shared/types'

interface ContextWindowCase {
  id: string
  input: {
    model: Record<string, unknown> & { id: string }
    providerConfig: { contextWindowTokens?: number }
  }
  expectedTagParse: number | null
  expectedContextWindow: number
}

const fixture = JSON.parse(
  readFileSync(new URL('../fixtures/contextWindowCases.json', import.meta.url), 'utf8')
) as { cases: ContextWindowCase[] }

describe('F09 context window parity fixtures (TS canonical)', () => {
  it('fixture set covers the required window shapes', () => {
    expect(fixture.cases.length).toBeGreaterThanOrEqual(15)
    const ids = fixture.cases.map((entry) => entry.id)
    expect(new Set(ids).size).toBe(ids.length)
  })

  for (const entry of fixture.cases) {
    it(entry.id, () => {
      const model = entry.input.model as unknown as ModelItem
      const config = {
        ...entry.input.providerConfig,
        activeProviderId: 'fixture-provider',
        activeModelId: model.id,
        providers: [
          {
            id: 'fixture-provider',
            name: 'Fixture Provider',
            enabled: true,
            baseURL: 'https://example.test/v1',
            apiKey: 'test-key',
            apiFormat: 'chat_completions',
            models: [model],
          },
        ],
      } as ProviderConfig

      const parsedTag = parseContextWindowTag(model.tags) ?? null
      expect(parsedTag).toBe(entry.expectedTagParse)
      expect(resolveModelContextWindow(model) ?? null).toBe(
        typeof model.contextWindowTokens === 'number' && model.contextWindowTokens > 0
          ? model.contextWindowTokens
          : entry.expectedTagParse
      )

      const effective =
        resolveContextWindowTokens(config) ?? DEFAULT_CONTEXT_WINDOW_TOKENS
      expect(effective).toBe(entry.expectedContextWindow)
    })
  }
})