import { expect, it } from 'vitest'
import { probeCodexAccount } from '../../../../src/main/host/codexAccount'
import { testProviderConnectivity } from '../../../../src/main/host/providerConnectivity'
import { shutdownCodexAppServers } from '../../../../src/packages/ai-provider/codex-app-server'

// Opt in only. No prompts or local files are sent to a model.
it.runIf(process.env.DW_CODEX_CATALOG === '1')('queries the local ChatGPT session via account/read and model/list', async () => {
  try {
    const { account } = await probeCodexAccount()
    expect(account.signedIn, account.error).toBe(true)
    expect(account.models.length).toBeGreaterThan(0)
    expect(account.models).toContain(account.defaultModel)
    const result = await testProviderConnectivity({
      apiFormat: 'codex_app_server', baseURL: '', modelId: account.defaultModel
    })
    console.log({ count: account.models.length, defaultModel: account.defaultModel, catalogMs: result.latencyMs })
    expect(result.success, result.error).toBe(true)
  } finally {
    shutdownCodexAppServers()
  }
}, 35000)
