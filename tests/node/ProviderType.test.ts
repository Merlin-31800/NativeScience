import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  deriveProviderType,
  type DerivedProviderType,
  type ProviderTypeSource
} from '../../src/shared/providerType'
import type { ModelProvider, ProviderConfig } from '../../src/shared/types'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..')

/** Build a descriptor that mimics the fields available on an active ModelProvider. */
function provider(
  id: string,
  apiFormat?: ModelProvider['apiFormat'] | string | null
): ProviderTypeSource {
  return { id, apiFormat }
}

describe('J2AF (NEW-04): shared providerType derivation', () => {
  it('maps apiFormat anthropic_messages to anthropic regardless of provider id', () => {
    for (const id of ['anthropic', 'z-ai-coding-plan', 'custom', 'openai', 'deepseek', 'ollama']) {
      expect(deriveProviderType(provider(id, 'anthropic_messages'))).toBe('anthropic')
    }
  })

  it('maps provider id deepseek to deepseek when apiFormat is not anthropic_messages', () => {
    expect(deriveProviderType(provider('deepseek', 'chat_completions'))).toBe('deepseek')
    expect(deriveProviderType(provider('deepseek', 'responses'))).toBe('deepseek')
    expect(deriveProviderType(provider('deepseek', undefined))).toBe('deepseek')
    expect(deriveProviderType(provider('deepseek', null))).toBe('deepseek')
    expect(deriveProviderType(provider('deepseek', ''))).toBe('deepseek')
  })

  it('maps provider id ollama to ollama when apiFormat is not anthropic_messages', () => {
    expect(deriveProviderType(provider('ollama', 'chat_completions'))).toBe('ollama')
    expect(deriveProviderType(provider('ollama', 'responses'))).toBe('ollama')
    expect(deriveProviderType(provider('ollama', undefined))).toBe('ollama')
    expect(deriveProviderType(provider('ollama', null))).toBe('ollama')
  })

  it('falls back to openai for custom and built-in ids with non-anthropic formats', () => {
    for (const id of ['custom', 'openai', 'gemini', 'anthropic', 'openai-compatible', 'z-ai-coding-plan']) {
      for (const apiFormat of ['chat_completions', 'responses', undefined, null, ''] as const) {
        expect(deriveProviderType(provider(id, apiFormat))).toBe('openai')
      }
    }
  })

  it('treats unknown apiFormat values as non-anthropic and falls through to the id rules', () => {
    for (const apiFormat of ['grpc', 'anthropic-messages', 'messages', 'chat', ' chat_completions ', 'ANTHROPIC_MESSAGES']) {
      expect(deriveProviderType(provider('custom', apiFormat))).toBe('openai')
      expect(deriveProviderType(provider('deepseek', apiFormat))).toBe('deepseek')
      expect(deriveProviderType(provider('ollama', apiFormat))).toBe('ollama')
    }
  })

  it('keeps the original precedence: anthropic_messages beats deepseek/ollama ids', () => {
    expect(deriveProviderType(provider('deepseek', 'anthropic_messages'))).toBe('anthropic')
    expect(deriveProviderType(provider('ollama', 'anthropic_messages'))).toBe('anthropic')
  })

  it('is case-sensitive and does not trim ids or formats (exact parity with the old inline branches)', () => {
    expect(deriveProviderType(provider('DeepSeek', 'chat_completions'))).toBe('openai')
    expect(deriveProviderType(provider('DEEPSEEK', 'chat_completions'))).toBe('openai')
    expect(deriveProviderType(provider(' deepseek', 'chat_completions'))).toBe('openai')
    expect(deriveProviderType(provider('deepseek ', 'chat_completions'))).toBe('openai')
    expect(deriveProviderType(provider('Ollama', 'chat_completions'))).toBe('openai')
    expect(deriveProviderType(provider('OLLAMA', 'chat_completions'))).toBe('openai')
    // Wrong-case apiFormat does not trigger anthropic; id rules still apply afterwards.
    expect(deriveProviderType(provider('custom', 'Anthropic_Messages'))).toBe('openai')
    expect(deriveProviderType(provider('deepseek', 'Anthropic_Messages'))).toBe('deepseek')
    expect(deriveProviderType(provider('ollama', 'ANTHROPIC_MESSAGES'))).toBe('ollama')
  })

  it('returns only the strict DerivedProviderType union and fits legacy ProviderConfig.providerType', () => {
    const samples: Array<[string, string | undefined, DerivedProviderType]> = [
      ['anthropic', 'anthropic_messages', 'anthropic'],
      ['deepseek', 'chat_completions', 'deepseek'],
      ['ollama', 'chat_completions', 'ollama'],
      ['gemini', 'chat_completions', 'openai'],
      ['openai-compatible', 'responses', 'openai'],
      ['custom', 'grpc', 'openai']
    ]
    for (const [id, apiFormat, expected] of samples) {
      const derived: DerivedProviderType = deriveProviderType(provider(id, apiFormat))
      expect(derived).toBe(expected)
      const legacy: ProviderConfig['providerType'] = derived
      expect(legacy).toBe(expected)
      // Never leaks raw ids such as 'gemini' or 'openai-compatible' / arbitrary custom ids.
      expect(['openai', 'anthropic', 'deepseek', 'ollama']).toContain(derived)
    }
  })

  it('is wired into CatsAgentHostRunner and the inline branch is gone', () => {
    const runner = readFileSync(
      resolve(REPO_ROOT, 'src/main/cats/CatsAgentHostRunner.ts'),
      'utf8'
    )
    expect(runner).toContain("import { deriveProviderType } from '../../shared/providerType'")
    expect(runner).toContain('next.providerType = deriveProviderType(active.provider)')
    expect(runner).not.toContain("active.provider.apiFormat === 'anthropic_messages'")
    expect(runner).not.toMatch(/next\.providerType\s*=\s*'(anthropic|deepseek|ollama|openai)'/)
  })
})