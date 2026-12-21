import { expect, it } from 'vitest'
import { assertBrowserModelSupported, providerForSwitch } from '../../../../src/main/host/desktopProviderRoute'
import { normalizeDesktopConfig } from '../../../../src/shared/modelSettings'

const codex = {
  id: 'codex', apiFormat: 'codex_app_server', enabled: true, baseURL: '', apiKey: '',
  models: [{ id: 'same', enabled: true }, { id: 'unique', enabled: true }]
}
const other = { ...codex, id: 'http', apiFormat: 'chat_completions', baseURL: 'https://example.invalid', apiKey: 'fixture', models: [codex.models[0]] }
const config = { providers: [other, codex], activeProviderId: 'codex', activeModelId: 'same' }

it('blocks the browser HTTP fallback even if the Codex model is no longer configured', () => {
  expect(() => assertBrowserModelSupported(normalizeDesktopConfig(config))).toThrow(/Codex/)
  expect(() => assertBrowserModelSupported(normalizeDesktopConfig({ ...config, providers: [other] }))).toThrow(/Codex/)
  expect(() => assertBrowserModelSupported(normalizeDesktopConfig({ ...config, activeProviderId: 'http' }))).not.toThrow()
})

it('requires explicit provider selection for a name shared by two accounts', () => {
  expect(providerForSwitch(config, 'same')).toBeUndefined()
  expect(providerForSwitch(config, 'same', 'codex')?.id).toBe('codex')
  expect(providerForSwitch(config, 'same', 'http')?.id).toBe('http')
  expect(providerForSwitch(config, 'unique')?.id).toBe('codex')
  expect(providerForSwitch(config, 'unique', 'http')).toBeUndefined()
  expect(providerForSwitch({ providers: [codex, codex] }, 'same', 'codex')).toBeUndefined()
})
