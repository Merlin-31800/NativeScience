import { describe, expect, it } from 'bun:test'
import { EventEmitter } from 'node:events'
import { AgentHostClient } from '../src/main/host/AgentHostClient'
import type { HostInit } from '../src/shared/agentHostProtocol'
import type { UtilityProcess } from 'electron'

/**
 * P1-3 回归(上游精神:响亮失败,不静默僵尸):宿主启动失败不得让应用永久失去
 * Agent 能力 —— ensureStarted 必须能在下一次用户动作时重试成功,且并发调用共享
 * 同一次尝试。fork 通过注入模拟,不触碰真实 UtilityProcess。
 */

class FakeHostChild extends EventEmitter implements Partial<UtilityProcess> {
  killed = false
  constructor() {
    super()
    // The real utilityProcess emits 'spawn' once the process is live.
    setImmediate(() => this.emit('spawn'))
  }
  postMessage(message: any): void {
    if (message?.type !== 'request') return
    queueMicrotask(() => {
      this.emit('message', { type: 'response', hostEpoch: message.hostEpoch, requestId: message.requestId, result: { ready: true } })
    })
  }
  kill(): void { this.killed = true; setImmediate(() => this.emit('exit', 0)) }
}

function makeClient(forkHost: (entry: string, argv: string[], options: any) => any) {
  const init: HostInit = { sessionDir: 'x', indexDir: 'x', workspaceRoot: 'x', providerConfig: {} as any }
  return new AgentHostClient('agent-host.js', init, () => {}, forkHost as any)
}

describe('AgentHostClient.ensureStarted — lazy start recovery', () => {
  it('a failed start is retried and succeeds on the next ensureStarted call', async () => {
    let attempts = 0
    const client = makeClient(() => {
      attempts++
      if (attempts === 1) throw new Error('ENOENT: agent-host.js missing (stale build)')
      return new FakeHostChild() as any
    })
    await expect(client.ensureStarted()).rejects.toThrow(/ENOENT/)
    await expect(client.ensureStarted()).resolves.toBeUndefined()
    expect(attempts).toBe(2)
    await client.call('health')
  })

  it('concurrent ensureStarted calls share exactly one start attempt', async () => {
    let attempts = 0
    const client = makeClient(() => {
      attempts++
      return new FakeHostChild() as any
    })
    await Promise.all([client.ensureStarted(), client.ensureStarted(), client.ensureStarted()])
    expect(attempts).toBe(1)
  })

  it('an unhealthy leftover child from a failed init is killed before the retry forks a new one', async () => {
    const children: FakeHostChild[] = []
    let failInit = true
    const client = makeClient(() => {
      const child = new FakeHostChild()
      children.push(child)
      const original = child.postMessage.bind(child)
      child.postMessage = (message: any) => {
        if (message?.method === 'init' && failInit) {
          // init 拒绝但子进程仍存活:ready 永久 rejected 的残留场景
          queueMicrotask(() => child.emit('message', { type: 'response', hostEpoch: message.hostEpoch, requestId: message.requestId, error: { code: 'HOST_ERROR', message: 'init failed' } }))
          return
        }
        original(message)
      }
      return child as any
    })
    await expect(client.start()).rejects.toThrow(/init failed/)
    failInit = false
    await client.ensureStarted()
    // 残留子进程必须先被杀掉再 fork 新的(防御 start() 顶部的 kill 分支被删)
    expect(children[0].killed).toBe(true)
    expect(children).toHaveLength(2)
    expect(children[1].killed).toBe(false)
  })
})
