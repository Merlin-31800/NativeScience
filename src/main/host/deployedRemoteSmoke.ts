import assert from 'node:assert/strict'
import dns from 'node:dns'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import nacl from 'tweetnacl'
import WebSocket from 'ws'
import { generateKeyPair, exportPublicKey } from '@getpaseo/relay/e2ee'
import { RemoteService } from '../remote/RemoteService'
import { RemoteCloud } from '../../shared/remoteCloud'
import { RemoteClient } from '../../shared/RemoteClient'
import { comparisonCode, deviceProof, toHex } from '../../shared/remoteIdentity'
import type { AgentHostClient } from './AgentHostClient'
import type { HostEventEnvelope } from '../../shared/agentHostProtocol'
import type { RemoteSnapshot } from '../../shared/remoteProtocol'
import { runRemoteModelSmoke } from './remoteModelSmoke'

/** Real production adapters and shipping Host, with an isolated test account.
 * The optional DNS redirect exists only inside this smoke process. TLS still
 * checks the public hostname/certificate; the report explicitly identifies SSH.
 */
export async function runDeployedRemoteSmoke(host: AgentHostClient, userData: string) {
  if (process.env.NEXUS_HOST_SMOKE !== '1') throw new Error('Smoke mode required')
  const origin = process.env.NEXUS_SMOKE_ORIGIN ?? 'https://remote.soulboy.cn'
  const hostname = new URL(origin).hostname
  assert.equal(new URL(origin).protocol, 'https:')
  const tunneled = process.env.NEXUS_SMOKE_SSH_DNS === '1'
  const originalLookup = dns.lookup
  if (tunneled) {
    dns.lookup = ((name: string, options: any, callback?: any) => {
      if (name !== hostname) return (originalLookup as any)(name, options, callback)
      const done = typeof options === 'function' ? options : callback
      queueMicrotask(() => options?.all ? done(null, [{ address: '127.0.0.1', family: 4 }]) : done(null, '127.0.0.1', 4))
    }) as typeof dns.lookup
  }
  const checks: string[] = []
  const started = new Date().toISOString()
  const pass = (value: string) => { checks.push(value); console.log('PASS deployed Host: ' + value) }
  const wait = async (predicate: () => any, label: string, timeout = 30000) => {
    const end = Date.now() + timeout
    while (Date.now() < end) {
      if (await predicate()) return
      await new Promise(resolve => setTimeout(resolve, 100))
    }
    throw new Error('Timed out: ' + label)
  }
  const auth = async (path: string, value?: object) => {
    for (let attempt = 0; attempt < 3; attempt++) {
      const response = await fetch(origin + '/api/auth' + path, {
        method: value ? 'POST' : 'GET',
        headers: { 'Content-Type': 'application/json', Origin: origin },
        ...(value ? { body: JSON.stringify(value) } : {}),
        redirect: 'manual', signal: AbortSignal.timeout(15000)
      })
      if (response.status !== 429) return response
      const seconds = Math.min(61, Math.max(1, Number(response.headers.get('X-Retry-After') ?? 10)))
      await new Promise(resolve => setTimeout(resolve, seconds * 1000 + 100))
    }
    throw new Error('Authentication rate limit did not clear')
  }
  let service: RemoteService | undefined, client: RemoteClient | undefined
  try {
    assert.equal((await fetch(origin + '/ready', { signal: AbortSignal.timeout(15000) })).status, 200)
    const credentials = { email: `host-smoke-${randomUUID()}@nexus.invalid`, password: 'Smoke-' + randomUUID() }
    assert.equal((await auth('/sign-up/email', { ...credentials, name: 'Real Host smoke', callbackURL: origin + '/verified' })).status, 200)
    const mail = process.env.NEXUS_SMOKE_MAIL ?? 'http://127.0.0.1:19825'
    const messages = await (await fetch(mail + '/api/v1/messages')).json()
    const entry = messages.messages.find((m: any) => m.To.some((t: any) => t.Address === credentials.email))
    assert.ok(entry, 'Verification must be delivered to real SMTP capture')
    const message = await (await fetch(mail + '/api/v1/message/' + entry.ID)).json()
    const verification = new URL(message.Text.match(/https:\/\/\S+/)[0])
    assert.equal(verification.origin, origin)
    assert.ok([200, 302].includes((await auth(verification.pathname.replace('/api/auth', '') + verification.search)).status))
    const response = await auth('/sign-in/email', credentials)
    assert.equal(response.status, 200)
    const token = response.headers.get('set-auth-token')!
    assert.ok(token)
    service = new RemoteService(origin, join(userData, 'deployed-remote-state.json'), host, () => userData, () => {})
    await service.init()
    await service.login(credentials)
    await service.exposeCurrentWorkspace(true)
    await service.enable(true)
    await wait(() => service!.status().connected, 'computer relay control')
    const computer = service.status().host!
    const box = generateKeyPair(), sign = nacl.sign.keyPair()
    const phone = { id: randomUUID(), name: 'Real Host smoke phone', kind: 'phone' as const, publicKey: exportPublicKey(box.publicKey), signingKey: toHex(sign.publicKey) }
    const secret = toHex(sign.secretKey)
    const cloud = new RemoteCloud(origin, () => ({ Authorization: 'Bearer ' + token }), (method, path, body) => deviceProof(phone.id, secret, method, path, body, randomUUID()))
    await cloud.register(phone)
    await assert.rejects(cloud.relay(computer.id, 'client', phone.id), (e: any) => e.status === 403)
    await cloud.access(computer.id, phone.id)
    await wait(() => service!.status().requests.some(r => r.phone.id === phone.id), 'desktop first authorization')
    assert.equal(service.status().requests.find(r => r.phone.id === phone.id)!.code, comparisonCode(computer.id, computer.publicKey, phone.id, phone.signingKey))
    await service.decide(phone.id, true)
    let connected = false, readyCount = 0
    let latestSnapshot: RemoteSnapshot | undefined
    const events: HostEventEnvelope[] = []
    client = new RemoteClient({ cloud, host: { ...computer, online: true, enabled: true }, phoneId: phone.id, secretKey: secret, uuid: randomUUID,
      socket: url => new WebSocket(url) as any,
      status: value => { connected = value === 'connected' },
      snapshot: value => { latestSnapshot = value }, events: batch => events.push(...batch), ready: () => { readyCount++ }
    })
    await client.connect()
    await wait(() => connected, 'production client authenticated')
    assert.deepEqual(await client.request({ method: 'workspace.list', params: {} }), [userData])
    pass('production RemoteService/RemoteClient, signed phone challenge, OS-encrypted identity and real deployed E2EE relay')

    const desktopSession = await host.call('session.create', { workspace: userData, title: 'Desktop through relay' })
    const desktopRun = await host.call('send', { sessionId: desktopSession.id, workspace: userData, prompt: '__perf desktop relay' })
    const listed = await client.request<any[]>({ method: 'session.list', params: { workspace: userData } })
    assert.ok(listed.some(s => s.id === desktopSession.id))
    await client.request({ method: 'session.subscribe', params: { sessionId: desktopSession.id } })
    assert.ok(latestSnapshot?.session.messages.some(m => m.id === desktopRun.assistantMessageId))
    await wait(() => events.some(e => e.sessionId === desktopSession.id), 'desktop stream reaches remote client')
    await client.request({ method: 'turn.abort', params: { sessionId: desktopSession.id } })
    pass('desktop-started session discovered, snapshotted, streamed and stopped through deployed relay')

    const session = await client.request<any>({ method: 'session.create', params: { workspace: userData, title: 'Phone through relay' } })
    const command = { method: 'turn.send' as const, params: { sessionId: session.id, prompt: '__perf phone relay', commandId: randomUUID() } }
    const [first, duplicate] = await Promise.all([client.request<any>(command), client.request<any>(command)])
    assert.deepEqual(duplicate, first)
    await assert.rejects(client.request({ ...command, params: { ...command.params, commandId: randomUUID() } }), /busy/)
    const desktopView = await host.call('session.get', { id: session.id })
    assert.equal(desktopView.messages.filter((m: any) => m.role === 'user').length, 1)
    assert.ok(desktopView.messages.some((m: any) => m.id === first.assistantMessageId))
    await client.request({ method: 'session.subscribe', params: { sessionId: session.id } })
    const beforeSuspend = readyCount
    client.suspend()
    await new Promise(resolve => setTimeout(resolve, 250))
    assert.ok((await host.call('health')).active > 0, 'Phone suspension must not cancel Host task')
    client.resume()
    await wait(() => connected && readyCount > beforeSuspend, 'client reconnect after suspension')
    const restored = await client.request<RemoteSnapshot>({ method: 'session.subscribe', params: { sessionId: session.id } })
    assert.ok(restored.session.messages.some(m => m.id === first.assistantMessageId))
    await client.request({ method: 'turn.abort', params: { sessionId: session.id } })
    pass('phone-started task visible on desktop; concurrent duplicate send runs once; busy rejection; suspended client leaves task running and reconnects')

    const approvalSession = await host.call('session.create', { workspace: userData, title: 'Relay approval' })
    await host.call('send', { sessionId: approvalSession.id, workspace: userData, prompt: 'Synthetic approval fixture', smokeScenario: 'approval' })
    await wait(async () => (await host.call('remote.snapshot', { id: approvalSession.id })).session.runtime?.pendingApprovals?.length > 0, 'real Host pending approval')
    const pending = await client.request<RemoteSnapshot>({ method: 'session.subscribe', params: { sessionId: approvalSession.id } })
    const requestId = pending.session.runtime!.pendingApprovals![0].id
    const decisions = await Promise.all([
      client.request({ method: 'approval.respond', params: { sessionId: approvalSession.id, requestId, approved: false } }),
      host.call('approval', { sessionId: approvalSession.id, requestId, verdict: { approved: false } })
    ])
    assert.equal(decisions.filter(Boolean).length, 1)
    const afterApproval = await client.request<RemoteSnapshot>({ method: 'session.subscribe', params: { sessionId: approvalSession.id } })
    assert.equal(afterApproval.session.runtime?.pendingApprovals?.length ?? 0, 0)
    pass('desktop and phone approval race settles once and reconnect snapshot removes resolved approval')

    const previous = await host.call('health')
    await host.call('send', { sessionId: session.id, workspace: userData, prompt: '__perf interrupted through relay' })
    await assert.rejects(host.call('test.crash'), /exited/)
    await wait(async () => { try { return (await host.call('health')).pid !== previous.pid } catch { return false } }, 'Host restart')
    const recovered = await client.request<RemoteSnapshot>({ method: 'session.subscribe', params: { sessionId: session.id } })
    assert.notEqual(recovered.hostEpoch, restored.hostEpoch)
    assert.ok(recovered.session.messages.some(m => m.content.includes('Interrupted')))
    assert.deepEqual(await client.request(command), first)
    pass('shipping Host restart recovers interrupted task, changes epoch and preserves remote send idempotency')

    const remoteModels = await runRemoteModelSmoke(host, userData, request => client!.request(request))
    assert.ok(remoteModels.passed)
    pass('model catalog redacts secrets; public encrypted requests select the correct provider, preserve desktop default, reject disabled models, deduplicate and recover after Host restart (local SSE provider fixture)')

    await service.decide(phone.id, false)
    await wait(() => !connected, 'revocation closes production client')
    await assert.rejects(cloud.relay(computer.id, 'client', phone.id), (e: any) => e.status === 403)
    pass('local permission revocation closes live client and denies a new relay ticket')
    return { passed: true, started, finished: new Date().toISOString(), environment: tunneled ? 'Real Electron UtilityProcess Host + deployed HTTPS/WSS over SSH with process-local DNS redirect; not public or phone acceptance' : 'Real Electron UtilityProcess Host + public HTTPS/WSS; not phone acceptance', checks }
  } finally {
    client?.close()
    await service?.stop()
    dns.lookup = originalLookup
  }
}
