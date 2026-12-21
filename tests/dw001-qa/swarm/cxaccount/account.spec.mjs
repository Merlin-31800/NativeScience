import { expect, it, vi, beforeEach, afterEach } from 'vitest'
import { probeCodexAccount } from '../../../../src/main/host/codexAccount'
import { testProviderConnectivity } from '../../../../src/main/host/providerConnectivity'
import { probeProviderAvailability, invalidateAvailabilityCache } from '../../../../src/main/host/providerAvailability'
import { buildModelsListRequest, buildCompletionProbe } from '../../../../src/main/host/providerProbe'
import { listCodexModels } from '../../../../src/packages/ai-provider/codex-app-server'

vi.mock('../../../../src/packages/ai-provider/codex-app-server', () => ({ listCodexModels: vi.fn() }))

const format = 'codex_app_server'
const provider = {
  id: 'codex', apiFormat: format, enabled: true, baseURL: '', apiKey: '',
  models: [{ id: 'available', enabled: true }, { id: 'hidden', enabled: false }, { id: 'retired', enabled: true }]
}
const availability = () => probeProviderAvailability({ providers: [provider] }, { force: true })

beforeEach(() => {
  vi.stubGlobal('fetch', vi.fn(() => { throw Error('Unexpected HTTP request') }))
  listCodexModels.mockReset().mockResolvedValue({
    models: ['available', 'available', 'other', '  '], defaultModel: 'unlisted', account: 'private'
  })
})
afterEach(() => {
  expect(global.fetch).not.toHaveBeenCalled()
  vi.unstubAllGlobals()
  invalidateAvailabilityCache()
})

it('deduplicates concurrent probes and returns only catalog data', async () => {
  const [a, b] = await Promise.all([probeCodexAccount(), probeCodexAccount()])
  expect(a.account).toEqual({ signedIn: true, models: ['available', 'other'], defaultModel: 'available' })
  expect(a).toEqual(b)
  expect(listCodexModels.mock.calls).toEqual([[]])
  await probeCodexAccount()
  expect(listCodexModels).toHaveBeenCalledTimes(2)
})

it('distinguishes empty catalogs from signed-out accounts', async () => {
  listCodexModels.mockResolvedValueOnce({ models: [], defaultModel: '' })
  const { account } = await probeCodexAccount()
  expect(account.signedIn).toBe(true)
  expect(account.error).toMatch(/没有可用/)
})

it.each([
  ['Codex CLI is not signed in. Run codex login', 'unauthorized', /codex login/],
  ['Codex CLI was not found automatically', 'unreachable', /未找到/],
  ['account/read RPC error', 'unknown', /重试/]
])('redacts diagnostics from %s', async (message, status, prompt) => {
  listCodexModels.mockRejectedValue(new Error(message + ': private'))
  const { account } = await probeCodexAccount()
  expect(account).toMatchObject({ signedIn: false, models: [], defaultModel: '' })
  expect(account.error).toMatch(prompt)
  const report = await availability()
  expect(report.providers[0].status).toBe(status)
  expect(JSON.stringify({ account, report })).not.toContain('private')
})

it('times out without blocking a parallel request', async () => {
  let complete
  listCodexModels.mockImplementationOnce(() => new Promise(resolve => { complete = resolve }))
  const long = probeCodexAccount()
  expect((await probeCodexAccount(5)).status).toBe('unknown')
  complete({ models: ['ok'], defaultModel: 'ok' })
  expect((await long).account.signedIn).toBe(true)
  expect(listCodexModels).toHaveBeenCalledTimes(1)
})

it('checks model membership without base URL, key or generation', async () => {
  const [report, ok, bad] = await Promise.all([
    availability(),
    testProviderConnectivity({ ...provider, modelId: 'available', cliPath: 'untrusted' }),
    testProviderConnectivity({ ...provider, modelId: 'retired' })
  ])
  expect(report.providers[0]).toMatchObject({
    status: 'ok', models: [{ modelId: 'available', status: 'ok' }, { modelId: 'retired', status: 'invalid-model' }]
  })
  expect(ok.success).toBe(true)
  expect(bad.success).toBe(false)
  expect(listCodexModels.mock.calls).toEqual([[]])
  expect(() => buildModelsListRequest('https://invalid', format, 'secret')).toThrow()
  expect(() => buildCompletionProbe('https://invalid', format, 'secret', 'test')).toThrow()
})

it('blocks malformed Codex provider pairs before network and CLI access', async () => {
  for (const bad of [{ ...provider, id: 'other' }, { ...provider, apiFormat: 'chat_completions' }]) {
    const result = await probeProviderAvailability({
      providers: [{ ...bad, baseURL: 'https://untrusted.invalid', apiKey: 'unused' }]
    }, { force: true })
    expect(result.providers[0].status).toBe('unreachable')
  }
  expect(listCodexModels).not.toHaveBeenCalled()
})

it('prevents a superseded sign-out probe from replacing the refreshed catalog', async () => {
  let finish
  listCodexModels.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
  const initial = probeProviderAvailability({ providers: [provider] })
  invalidateAvailabilityCache()
  finish({ models: ['retired'], defaultModel: 'retired' })
  await initial
  const current = await probeProviderAvailability({ providers: [provider] })
  expect(current.providers[0].models[0].status).toBe('ok')
  expect(listCodexModels).toHaveBeenCalledTimes(2)
})
