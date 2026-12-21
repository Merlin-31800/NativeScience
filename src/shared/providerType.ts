/**
 * Pure provider-type derivation (NEW-04 / J2AF).
 *
 * Legacy `ProviderConfig.providerType` is a coarse tag consumed by provider factories and
 * diagnostics. Main-process config writers and the Cats agent host runner must map an active
 * `ModelProvider` to that tag with identical precedence:
 *
 *   1. `apiFormat === 'anthropic_messages'` -> `'anthropic'`
 *   2. `id === 'deepseek'`                  -> `'deepseek'`
 *   3. `id === 'ollama'`                    -> `'ollama'`
 *   4. otherwise                            -> `'openai'`
 *
 * Matching is exact and case-sensitive, mirroring the inline branches this module replaced.
 * Keep this module dependency-free and side-effect-free so both `src/main/index.ts` and
 * `src/main/cats/CatsAgentHostRunner.ts` can import it.
 */

/** Strict union of every provider type this derivation can produce. */
export type DerivedProviderType = 'openai' | 'anthropic' | 'deepseek' | 'ollama'

/** The subset of `ModelProvider` the derivation reads. `apiFormat` stays a loose string so unknown wire values are handled explicitly. */
export interface ProviderTypeSource {
  id: string
  apiFormat?: string | null
}

/**
 * Derive the legacy `providerType` tag from an active provider selection.
 * `anthropic_messages` wins over the provider id; unknown formats fall through to the id rules.
 */
export function deriveProviderType(provider: ProviderTypeSource): DerivedProviderType {
  if (provider.apiFormat === 'anthropic_messages') return 'anthropic'
  if (provider.id === 'deepseek') return 'deepseek'
  if (provider.id === 'ollama') return 'ollama'
  return 'openai'
}