import { listCodexModels } from '../../packages/ai-provider/codex-app-server'
import type { ProviderAvailabilityStatus } from '../../shared/modelAvailability'

interface CodexAccount {
  signedIn: boolean
  models: string[]
  defaultModel: string
  error?: string
}

interface Probe {
  status: ProviderAvailabilityStatus
  account: CodexAccount
}

function unavailable(status: Probe['status'], error: string): Probe {
  return { status, account: { signedIn: false, models: [], defaultModel: '', error } }
}

// Never accept a command, executable, path or account selection over IPC. Project only
// the picker data: server diagnostics can contain user paths and account identifiers.
async function query(): Promise<Probe> {
  try {
    const { models, defaultModel } = await listCodexModels()
    const ids = [...new Set(models.filter(id => id.trim() && id.trim() === id))]
    return {
      status: 'ok',
      account: {
        signedIn: true,
        models: ids,
        defaultModel: ids.includes(defaultModel) ? defaultModel : ids[0] ?? '',
        ...(!ids.length && { error: '已登录，但没有可用的 Codex 模型。' })
      }
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : ''
    if (/not signed in|codex login/i.test(message)) {
      return unavailable('unauthorized', '请在终端运行 codex login，用 ChatGPT 账号登录后刷新。')
    }
    if (/Codex CLI was not found|ENOENT/i.test(message)) {
      return unavailable('unreachable', '未找到 Codex CLI。安装后请运行 codex login 并用 ChatGPT 账号登录。')
    }
    return unavailable('unknown', '暂时无法读取 Codex 账号或模型列表，请稍后重试。')
  }
}

let pending: Promise<Probe> | undefined

// Coalesce concurrent UI and model-menu reads. A probe timing out must not kill
// the shared server in the middle of a chat turn. The RPC has its own deadline.
export async function probeCodexAccount(timeoutMs = 15_000): Promise<Probe> {
  const timeout = unavailable('unknown', '读取 Codex 账号超时，请稍后重试。')
  if (timeoutMs <= 0) return timeout
  pending ??= query().finally(() => { pending = undefined })
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      pending,
      new Promise<Probe>(resolve => { timer = setTimeout(() => resolve(timeout), timeoutMs) })
    ])
  } finally {
    clearTimeout(timer)
  }
}
