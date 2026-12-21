import { afterEach, describe, expect, it } from 'bun:test'
import { mkdtemp, readFile, rm, appendFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SessionStore } from '../src/main/session/sessionStore'
import type { ChatMessage } from '../src/shared/types'
import type { LLMMessage } from '../src/main/agent/providers/LLMProvider'

const temporary: string[] = []
afterEach(async () => {
  await Promise.all(temporary.splice(0).map((path) => rm(path, { recursive: true, force: true })))
})
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'nexus-turn-journal-'))
  temporary.push(root)
  const store = new SessionStore(root)
  const session = await store.createSession('Journal', 'D:/workspace')
  return { store, session, root }
}
function turn(n: number) {
  return { runId: `run-${n}`, userMessageId: `user-${n}`, assistantMessageId: `assistant-${n}`, timestamp: n * 1000 }
}
function assistant(n: number, content: string): ChatMessage {
  return { id: `assistant-${n}`, role: 'assistant', content, timestamp: n * 1000,
    blocks: [{ type: 'text', id: `text-${n}`, content }] }
}
function checkpoint(n: number): LLMMessage[] {
  return [{ role: 'user', content: `compact summary ${n}` }, { role: 'assistant', content: `answer ${n}` }]
}

describe('Host-owned authoritative turn journal', () => {
  it('rebuilds an empty session workspace from JSONL without relying on index.json', async () => {
    const { store, session, root } = await fixture()
    expect((await store.getSessionSnapshot(session.id))?.workspacePath).toBe('D:/workspace')
    await rm(join(root, 'index.json'))
    const restarted = new SessionStore(root)
    expect((await restarted.listSessions('D:/workspace')).map((item) => item.id)).toEqual([session.id])
    expect((await restarted.getSessionSnapshot(session.id))?.workspacePath).toBe('D:/workspace')
  })
  it('serializes snapshots and commit into one assistant node with committed model context', async () => {
    const { store, session, root } = await fixture()
    await store.beginTurn(session.id, 'task', turn(1))
    await Promise.all([
      store.appendTurnSnapshot(session.id, 'run-1', assistant(1, 'a')),
      store.appendTurnSnapshot(session.id, 'run-1', assistant(1, 'answer')),
      store.commitTurn(session.id, 'run-1', assistant(1, 'answer 1'), checkpoint(1), 'completed')
    ])
    await store.commitTurn(session.id, 'run-1', assistant(1, 'answer 1'), checkpoint(1), 'completed')
    await store.appendTurnSnapshot(session.id, 'run-1', assistant(1, 'late delta'))
    const restored = await new SessionStore(root).getSession(session.id)
    expect(restored?.messages.map((message) => message.id)).toEqual(['user-1', 'assistant-1'])
    expect(restored?.messages[1].content).toBe('answer 1')
    expect(restored?.messages[1].isStreaming).toBe(false)
    expect(await store.readModelCheckpoint(session.id)).toEqual(checkpoint(1))
    const raw = await readFile((await store.findSessionFilePath(session.id))!, 'utf-8')
    expect(raw.split('\n').filter((line) => line.includes('"type":"turn-commit"')).length).toBe(1)
  })

  it('retains an empty committed assistant after immediate abort and links the next turn to it', async () => {
    const { store, session, root } = await fixture()
    await store.beginTurn(session.id, 'cancel immediately', turn(1))
    await store.commitTurn(session.id, 'run-1', { id: 'assistant-1', role: 'assistant', content: '', timestamp: 1000 },
      [{ role: 'user', content: 'cancel immediately' }], 'aborted')
    const reopened = new SessionStore(root)
    const cancelled = await reopened.getSession(session.id)
    expect(cancelled?.messages.map((message) => message.id)).toEqual(['user-1', 'assistant-1'])
    expect(cancelled?.messages[1].content).toBe('')
    expect(cancelled?.activeLeafId).toBe('assistant-1')
    const fork = await reopened.forkSession(session.id, 'assistant-1')
    expect((await reopened.getSession(fork!.id))?.messages.map((message) => message.id)).toEqual(['user-1', 'assistant-1'])
    await reopened.beginTurn(session.id, 'continue', turn(2))
    const continued = await reopened.getSessionSnapshot(session.id)
    expect(continued?.messages.find((message) => message.id === 'user-2')?.parentId).toBe('assistant-1')
    expect(continued?.messages.map((message) => message.id)).toEqual(['user-1', 'assistant-1', 'user-2', 'assistant-2'])
  })

  it('recovers partial blocks once and never adopts an uncommitted checkpoint or torn tail', async () => {
    const { store, session, root } = await fixture()
    await store.beginTurn(session.id, 'task', turn(1))
    const partial = assistant(1, 'partial')
    partial.blocks!.push({ type: 'tool', id: 'shell-1', toolCall: { id: 'shell-1', name: 'Bash', arguments: { command: 'echo hi' } }, status: 'running' })
    await store.appendTurnSnapshot(session.id, 'run-1', partial)
    const file = (await store.findSessionFilePath(session.id))!
    await appendFile(file, JSON.stringify({ type: 'model-checkpoint', version: 1, runId: 'run-1', leafUuid: 'assistant-1', messages: checkpoint(1) }) + '\n{"type":"turn-commit","runId":')
    const restarted = new SessionStore(root)
    expect(await restarted.readModelCheckpoint(session.id)).toBeNull()
    await restarted.recoverInterruptedTurns()
    const once = await readFile(file, 'utf-8')
    await restarted.recoverInterruptedTurns()
    expect(await readFile(file, 'utf-8')).toBe(once)
    const messages = (await restarted.getSession(session.id))!.messages
    expect(messages.map((message) => message.id)).toEqual(['user-1', 'assistant-1'])
    expect(messages[1].content).toContain('partial')
    expect(messages[1].content.match(/Interrupted:/g)?.length).toBe(1)
    expect(messages[1].blocks!.find((block) => block.type === 'tool')?.status).toBe('error')
    expect(await restarted.readModelCheckpoint(session.id)).toBeNull()
    await restarted.beginTurn(session.id, 'new work', turn(2))
  })

  it('restores checkpoints from the selected branch and copies a fork checkpoint independently', async () => {
    const { store, session } = await fixture()
    await store.beginTurn(session.id, 'first', turn(1))
    await store.commitTurn(session.id, 'run-1', assistant(1, 'first answer'), checkpoint(1), 'completed')
    await store.beginTurn(session.id, 'second', turn(2))
    await store.commitTurn(session.id, 'run-2', assistant(2, 'second answer'), checkpoint(2), 'completed')
    await store.setActiveBranch(session.id, 'assistant-1')
    await store.beginTurn(session.id, 'alternative', turn(3))
    await store.commitTurn(session.id, 'run-3', assistant(3, 'alternative answer'), checkpoint(3), 'completed')
    expect((await store.getSessionSnapshot(session.id))?.messages.length).toBe(6)
    expect((await store.getSession(session.id))?.messages.map((message) => message.id)).toEqual(['user-1', 'assistant-1', 'user-3', 'assistant-3'])
    expect(await store.readModelCheckpoint(session.id, 'assistant-2')).toEqual(checkpoint(2))
    expect(await store.readModelCheckpoint(session.id)).toEqual(checkpoint(3))
    const fork = await store.forkSession(session.id, 'assistant-1')
    expect(fork?.messages.map((message) => message.id)).toEqual(['user-1', 'assistant-1'])
    await store.deleteSession(session.id)
    expect(await store.readModelCheckpoint(fork!.id)).toEqual(checkpoint(1))
  })

  it('preserves the newer final assistant when a crash occurs before its commit marker', async () => {
    const { store, session, root } = await fixture()
    await store.beginTurn(session.id, 'task', turn(1))
    await store.appendTurnSnapshot(session.id, 'run-1', assistant(1, 'older streamed text'))
    const file = (await store.findSessionFilePath(session.id))!
    const final = assistant(1, 'complete final text')
    await appendFile(file, JSON.stringify({ type: 'assistant', uuid: final.id, parentUuid: 'user-1',
      sessionId: session.id, cwd: session.workspacePath, timestamp: new Date(final.timestamp).toISOString(), message: final }) + '\n' +
      JSON.stringify({ type: 'model-checkpoint', version: 1, runId: 'run-1', leafUuid: final.id, messages: checkpoint(1) }) + '\n')
    const restarted = new SessionStore(root)
    expect(await restarted.readModelCheckpoint(session.id)).toBeNull()
    await restarted.recoverInterruptedTurns(session.id)
    const recovered = (await restarted.getSession(session.id))!.messages[1]
    expect(recovered.content).toContain('complete final text')
    expect(recovered.content).not.toContain('older streamed text')
    expect(recovered.isStreaming).toBe(false)
    expect(await restarted.readModelCheckpoint(session.id)).toBeNull()
  })

  it('rejects cross-turn IDs and branch switching during an unfinished run', async () => {
    const { store, session } = await fixture()
    await store.beginTurn(session.id, 'task', turn(1))
    await expect(store.beginTurn(session.id, 'overlap', turn(2))).rejects.toThrow('unfinished turn')
    await expect(store.appendTurnSnapshot(session.id, 'run-1', assistant(2, 'wrong'))).rejects.toThrow('does not belong')
    await expect(store.setActiveBranch(session.id, 'user-1')).rejects.toThrow('running')
    await store.recoverInterruptedTurns()
    await expect(store.commitTurn(session.id, 'run-1', assistant(1, 'late completion'), checkpoint(1), 'completed')).rejects.toThrow('interrupted')
  })

  it('discovers flat legacy JSONL and retains it when rebuilding metadata', async () => {
    const { root } = await fixture()
    await writeFile(join(root, 'legacy-flat.jsonl'), JSON.stringify({ t: 'meta', id: 'legacy-flat', title: 'Old', workspacePath: 'D:/old' }) + '\n' +
      JSON.stringify({ t: 'msg', id: 'old-user', role: 'user', content: 'legacy prompt', timestamp: 1 }) + '\n')
    const restarted = new SessionStore(root)
    expect((await restarted.listSessions()).some((summary) => summary.id === 'legacy-flat')).toBe(true)
    expect((await restarted.getSession('legacy-flat'))?.messages[0].content).toBe('legacy prompt')
  })

  describe('append-only transcript contract (cc-haha sessionStorage alignment)', () => {
    it('refuses to rewrite an existing transcript and leaves journal + checkpoint intact', async () => {
      const { store, session, root } = await fixture()
      await store.beginTurn(session.id, 'task', turn(1))
      await store.commitTurn(session.id, 'run-1', assistant(1, 'answer 1'), checkpoint(1), 'completed')
      const filePath = (await store.findSessionFilePath(session.id))!
      const before = await readFile(filePath, 'utf-8')
      const record = (await store.getSession(session.id))!
      // Mutated payload: one message edited, one deleted — under the old
      // whole-file-rewrite semantics this stripped every turn-journal marker
      // and resurrected the deleted message.
      const mutated = {
        ...record,
        messages: record.messages
          .filter((message) => message.id !== 'assistant-1')
          .map((message) => message.id === 'user-1' ? { ...message, content: 'tampered' } : message)
      }
      await expect(store.saveSession(mutated as any)).rejects.toThrow(/append-only/i)
      expect(await readFile(filePath, 'utf-8')).toBe(before)
      expect(await store.readModelCheckpoint(session.id)).toEqual(checkpoint(1))
      const raw = await readFile(filePath, 'utf-8')
      expect(raw.includes('"type":"turn-commit"')).toBe(true)
      const restored = (await new SessionStore(root).getSession(session.id))
      expect(restored?.messages.some((message) => message.content === 'tampered')).toBe(false)
    })

    it('still materializes a brand-new session file with messages', async () => {
      const { store } = await fixture()
      const fresh = {
        id: 'new-bootstrap-session', title: 'Bootstrap', workspacePath: 'D:/workspace',
        createdAt: 1, updatedAt: 1, activeLeafId: null,
        messages: [
          { id: 'u1', parentId: null, role: 'user', content: 'first prompt', timestamp: 1 } as ChatMessage,
          { id: 'a1', parentId: 'u1', role: 'assistant', content: 'first answer', timestamp: 2 } as ChatMessage
        ]
      }
      await expect(store.saveSession(fresh as any)).resolves.toBe(true)
      const record = await store.getSession('new-bootstrap-session')
      expect(record?.messages.map((message) => message.id)).toEqual(['u1', 'a1'])
    })
  })
})
