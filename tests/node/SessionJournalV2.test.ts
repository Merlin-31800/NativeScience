import { afterEach, describe, expect, it } from 'vitest'
import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { SessionStore, promptPayloadFingerprint } from '../../src/main/session/sessionStore'
import {
  readTurnJournal, parseTurnJournal, readJournalMeta, readJournalVersion,
  JOURNAL_VERSION, lifecycleFromReason, sealInterruptedMessage, resolveContextBoundary,
  type JournalTurn, type TurnStartOptions
} from '../../src/main/session/turnJournal'
import {
  SQLiteIndexService, SUPPORTED_INDEX_VERSION, SQLITE_INDEX_READ_ONLY_CODE,
  type SQLiteDatabase
} from '../../src/main/session/SQLiteIndexService'
import type { ChatMessage } from '../../src/shared/types'
import type { LLMMessage } from '../../src/main/agent/providers/LLMProvider'

const temporary: string[] = []
afterEach(async () => {
  await Promise.all(temporary.splice(0).map((path) => rm(path, { recursive: true, force: true })))
})

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'nexus-journal-v2-'))
  temporary.push(root)
  const store = new SessionStore(root)
  const session = await store.createSession('Journal V2', 'D:/workspace')
  return { store, session, root }
}

function turn(n: number): TurnStartOptions {
  return { runId: `run-${n}`, userMessageId: `user-${n}`, assistantMessageId: `assistant-${n}`, timestamp: n * 1000 }
}

function assistant(n: number, content: string): ChatMessage {
  return { id: `assistant-${n}`, role: 'assistant', content, timestamp: n * 1000,
    blocks: [{ type: 'text', id: `text-${n}`, content }] }
}

function checkpoint(n: number): LLMMessage[] {
  return [{ role: 'user', content: `compact summary ${n}` }, { role: 'assistant', content: `answer ${n}` }]
}

async function readLines(filePath: string): Promise<string[]> {
  return (await readFile(filePath, 'utf-8')).split('\n').filter((line) => line.trim().length > 0)
}

function jsonLines(entries: unknown[]): string {
  return entries.map((entry) => JSON.stringify(entry)).join('\n') + '\n'
}

async function forgeHeaderVersion(filePath: string, journalVersion: number): Promise<void> {
  const lines = await readLines(filePath)
  const header = { type: 'journal-meta', journalVersion, sessionId: 'forged', createdAt: new Date().toISOString() }
  lines[0] = JSON.stringify(header)
  await writeFile(filePath, lines.join('\n') + '\n', 'utf-8')
}

function openNodeSqlite(file: string, options?: { readonly?: boolean }): SQLiteDatabase {
  const db = new DatabaseSync(file, options?.readonly ? { readOnly: true } : {})
  return {
    exec(sql: string) { db.exec(sql) },
    pragma(sql: string) {
      if (sql.includes('=')) { db.exec(`PRAGMA ${sql}`); return undefined }
      return db.prepare(`PRAGMA ${sql}`).all()
    },
    prepare(sql: string) {
      const statement = db.prepare(sql)
      return {
        run(...values: unknown[]) { return statement.run(...values as never[]) },
        all(...values: unknown[]) { return statement.all(...values as never[]) as Array<Record<string, unknown>> }
      }
    },
    transaction<T extends unknown[]>(body: (...args: T) => void) {
      return (...args: T) => {
        db.exec('BEGIN')
        try {
          const result = body(...args)
          db.exec('COMMIT')
          return result as void
        } catch (error) {
          try { db.exec('ROLLBACK') } catch { /* ignore */ }
          throw error
        }
      }
    },
    close() { db.close() }
  }
}

function queryRows(file: string, sql: string, ...params: unknown[]): Array<Record<string, unknown>> {
  const db = new DatabaseSync(file, { readOnly: true })
  try {
    return db.prepare(sql).all(...params as never[]) as Array<Record<string, unknown>>
  } finally {
    db.close()
  }
}

describe('turnJournal v2 pure parsing (W6)', () => {
  it('reads legacy journal files without journal-meta as v1 and keeps old derived fields intact', () => {
    const raw = jsonLines([
      { type: 'turn-start', runId: 'old-1', userMessageId: 'u1', assistantMessageId: 'a1', timestamp: 1000, parentId: null, cwd: 'D:/legacy' },
      { type: 'user', uuid: 'u1', parentUuid: null, sessionId: 'legacy', cwd: 'D:/legacy', timestamp: new Date(1000).toISOString(), message: { role: 'user', content: 'old prompt' } },
      { type: 'turn-snapshot', runId: 'old-1', leafUuid: 'a1', assistant: { id: 'a1', role: 'assistant', content: 'partial', timestamp: 1000, isStreaming: true } },
      { type: 'model-checkpoint', version: 1, runId: 'old-1', leafUuid: 'a1', messages: checkpoint(1) },
      { type: 'turn-commit', runId: 'old-1', leafUuid: 'a1', reason: 'completed', timestamp: 1500 },
      { type: 'turn-start', runId: 'old-2', userMessageId: 'u2', assistantMessageId: 'a2', timestamp: 2000, parentId: 'a1', cwd: 'D:/legacy' },
      { type: 'turn-interrupted', runId: 'old-2', leafUuid: 'a2', timestamp: 2500 },
      { type: 'queue-operation', operation: 'enqueue', content: 'legacy sample without op/clientMessageId' }
    ])
    expect(readJournalMeta(raw)).toBeUndefined()
    expect(readJournalVersion(raw)).toBe(1)
    const parsed = parseTurnJournal(raw)
    expect(parsed.journalVersion).toBe(1)
    expect(parsed.queueOperations).toEqual([])
    expect(parsed.boundaries).toEqual([])
    const turns = parsed.turns
    expect(turns.size).toBe(2)
    const first = turns.get('old-1')!
    expect(first.committed).toBe(true)
    expect(first.interrupted).toBe(false)
    expect(first.leafId).toBe('a1')
    expect(first.lifecycle).toBe('completed')
    expect(first.endedAs).toBeUndefined()
    expect(first.workspacePath).toBe('D:/legacy')
    expect(first.checkpoint).toEqual(checkpoint(1))
    const second = turns.get('old-2')!
    expect(second.committed).toBe(false)
    expect(second.interrupted).toBe(true)
    expect(second.leafId).toBe('a2')
    expect(second.lifecycle).toBe('interrupted')
    expect(second.endedAs).toBe('interrupted')
  })

  it('keeps old legacy session files readable and writable through SessionStore', async () => {
    const root = await mkdtemp(join(tmpdir(), 'nexus-journal-legacy-'))
    temporary.push(root)
    const store = new SessionStore(root)
    await store.init()
    const projectDir = store.getProjectDir('D:/Legacy')
    await mkdir(projectDir, { recursive: true })
    await writeFile(join(projectDir, 'legacy-session.jsonl'), jsonLines([
      { type: 'custom-title', sessionId: 'legacy-session', customTitle: 'Legacy Session' },
      { type: 'session-meta', id: 'legacy-session', sessionId: 'legacy-session', title: 'Legacy Session', workspacePath: 'D:/Legacy', customTitle: 'Legacy Session', createdAt: 1, updatedAt: 2 },
      { type: 'user', uuid: 'legacy-u1', parentUuid: null, sessionId: 'legacy-session', cwd: 'D:/Legacy', timestamp: new Date(1).toISOString(), message: { role: 'user', content: 'legacy question' } },
      { type: 'assistant', uuid: 'legacy-a1', parentUuid: 'legacy-u1', sessionId: 'legacy-session', cwd: 'D:/Legacy', timestamp: new Date(2).toISOString(), message: { role: 'assistant', content: 'legacy answer' } },
      { type: 'queue-operation', operation: 'dequeue', timestamp: '2026-09-18T00:00:04.000Z' }
    ]), 'utf-8')
    const reopened = new SessionStore(root)
    const session = await reopened.getSession('legacy-session')
    expect(session?.title).toBe('Legacy Session')
    expect(session?.messages.map((message) => message.id)).toEqual(['legacy-u1', 'legacy-a1'])
    expect(session?.readOnly).toBeUndefined()
    const summaries = await reopened.listSessions()
    expect(summaries.find((item) => item.id === 'legacy-session')?.readOnly).toBeUndefined()
    expect(await reopened.renameSession('legacy-session', 'Renamed Legacy')).toBe(true)
    expect(await reopened.appendMessage('legacy-session', { id: 'legacy-u2', role: 'user', content: 'follow up', timestamp: 3 })).toBe(true)
  })

  it('reads journal-meta only on the first line and derives lifecycle / endedAs honestly', () => {
    const raw = jsonLines([
      { type: 'journal-meta', journalVersion: 2, sessionId: 's1', createdAt: new Date(0).toISOString() },
      { type: 'journal-meta', journalVersion: 99, sessionId: 's1', createdAt: new Date(0).toISOString() },
      { type: 'turn-start', runId: 'r-failed', userMessageId: 'u1', assistantMessageId: 'a1', timestamp: 1, parentId: null },
      { type: 'turn-commit', runId: 'r-failed', leafUuid: 'a1', reason: 'error', lifecycle: 'failed', timestamp: 2 },
      { type: 'turn-start', runId: 'r-aborted', userMessageId: 'u2', assistantMessageId: 'a2', timestamp: 3, parentId: 'a1' },
      { type: 'turn-commit', runId: 'r-aborted', leafUuid: 'a2', reason: 'aborted', lifecycle: 'interrupted', timestamp: 4 },
      { type: 'turn-start', runId: 'r-unverified', userMessageId: 'u3', assistantMessageId: 'a3', timestamp: 5, parentId: 'a2' },
      { type: 'turn-commit', runId: 'r-unverified', leafUuid: 'a3', reason: 'persistence_error', lifecycle: 'unverifiable', endedAs: 'unverifiable', timestamp: 6 },
      { type: 'turn-start', runId: 'r-interrupted', userMessageId: 'u4', assistantMessageId: 'a4', timestamp: 7, parentId: 'a3' },
      { type: 'turn-interrupted', runId: 'r-interrupted', leafUuid: 'a4', endedAs: 'unverifiable', recovered: true, timestamp: 8 },
      { type: 'turn-start', runId: 'r-live', userMessageId: 'u5', assistantMessageId: 'a5', timestamp: 9, parentId: 'a4' },
      '{"type":"turn-commit","runId":'
    ])
    const parsed = parseTurnJournal(raw)
    expect(parsed.journalVersion).toBe(2)
    expect(parsed.meta?.sessionId).toBe('s1')
    expect(parsed.turns.get('r-failed')).toMatchObject({ committed: true, lifecycle: 'failed', reason: 'error' })
    expect(parsed.turns.get('r-failed')!.endedAs).toBeUndefined()
    expect(parsed.turns.get('r-aborted')).toMatchObject({ committed: true, lifecycle: 'interrupted', endedAs: 'interrupted', reason: 'aborted' })
    expect(parsed.turns.get('r-unverified')).toMatchObject({ committed: true, lifecycle: 'unverifiable', endedAs: 'unverifiable' })
    expect(parsed.turns.get('r-interrupted')).toMatchObject({ interrupted: true, lifecycle: 'unverifiable', endedAs: 'unverifiable', recovered: true })
    const live = parsed.turns.get('r-live')!
    expect(live.committed).toBe(false)
    expect(live.interrupted).toBe(false)
    expect(live.lifecycle).toBe('interrupted')
    expect(live.endedAs).toBe('unverifiable')
    expect(readTurnJournal(raw).size).toBe(5)
    expect(lifecycleFromReason('completed')).toBe('completed')
    expect(lifecycleFromReason('aborted')).toBe('interrupted')
    expect(lifecycleFromReason('cancelled')).toBe('interrupted')
    expect(lifecycleFromReason('aborted', 'unverifiable')).toBe('unverifiable')
    expect(lifecycleFromReason('error')).toBe('failed')
    expect(lifecycleFromReason('error', 'unverifiable')).toBe('unverifiable')
  })

  it('derives steer ownership and context-boundary selection from the journal', () => {
    const raw = jsonLines([
      { type: 'journal-meta', journalVersion: 2, sessionId: 's1', createdAt: new Date(0).toISOString() },
      { type: 'turn-start', runId: 'r1', userMessageId: 'u1', assistantMessageId: 'a1', timestamp: 1, parentId: null, cwd: 'D:/w' },
      { type: 'user', uuid: 'u1', parentUuid: null, sessionId: 's1', cwd: 'D:/w', timestamp: new Date(1).toISOString(), message: { role: 'user', content: 'first' } },
      { type: 'user', uuid: 'steer_cmd-7', parentUuid: 'u1', sessionId: 's1', cwd: 'D:/w', timestamp: new Date(2).toISOString(), steerRunId: 'r1', message: { role: 'user', content: 'steer me' } },
      { type: 'turn-snapshot', runId: 'r1', leafUuid: 'a1', assistant: { id: 'a1', role: 'assistant', content: 'partial', timestamp: 2, isStreaming: true } },
      { type: 'assistant', uuid: 'a1', parentUuid: 'steer_cmd-7', sessionId: 's1', cwd: 'D:/w', timestamp: new Date(3).toISOString(), message: { role: 'assistant', content: 'done' } },
      { type: 'model-checkpoint', version: 1, runId: 'r1', leafUuid: 'a1', messages: checkpoint(1) },
      { type: 'turn-commit', runId: 'r1', leafUuid: 'a1', reason: 'completed', timestamp: 4 },
      { type: 'context-boundary', sessionId: 's1', boundaryId: 'b1', afterMessageId: 'a1', reason: 'compact', timestamp: new Date(5).toISOString() },
      { type: 'context-boundary', sessionId: 's1', boundaryId: 'b2', afterMessageId: 'a1', reason: 'clear', timestamp: new Date(6).toISOString() },
      { type: 'turn-start', runId: 'r2', userMessageId: 'u2', assistantMessageId: 'a2', timestamp: 6, parentId: 'a1', cwd: 'D:/w' },
      { type: 'turn-start', runId: 'r3', userMessageId: 'u3', assistantMessageId: 'a3', timestamp: 8, parentId: 'missing-branch', cwd: 'D:/w' },
      { type: 'context-boundary', sessionId: 's1', boundaryId: 'b3', afterMessageId: 'off-chain', reason: 'fork', timestamp: new Date(9).toISOString() }
    ])
    const parsed = parseTurnJournal(raw)
    const r1 = parsed.turns.get('r1')!
    expect(r1.steers).toEqual([{ messageId: 'steer_cmd-7', commandId: 'cmd-7', via: 'steer', answeredInTurn: true }])
    expect(parsed.boundaries.map((boundary) => boundary.boundaryId)).toEqual(['b1', 'b2', 'b3'])
    expect(r1.contextBoundaryId).toBeUndefined()
    expect(parsed.turns.get('r2')!.contextBoundaryId).toBe('b2')
    // r3 is anchored on a separate root; b3's anchor is not on its chain.
    expect(parsed.turns.get('r3')!.contextBoundaryId).toBeUndefined()
    expect(resolveContextBoundary(parsed.boundaries, new Set(['a1', 'u2']))?.boundaryId).toBe('b2')
    expect(resolveContextBoundary(parsed.boundaries, new Set(['u1']))).toBeUndefined()
  })

  it('seals interrupted messages with distinct INTERRUPTED / UNVERIFIABLE markers', () => {
    const journalTurn: JournalTurn = {
      ...turn(1), parentId: null, committed: false, interrupted: true, lifecycle: 'interrupted', steers: []
    }
    const interrupted = sealInterruptedMessage({ id: 'assistant-1', role: 'assistant', content: 'partial', timestamp: 1 }, journalTurn)
    expect(interrupted.errorCode).toBe('INTERRUPTED')
    expect(interrupted.content).toContain('[Interrupted: Agent Host stopped before this turn was committed.]')
    expect(interrupted.content).not.toContain('(state unverified)')
    const unverifiable = sealInterruptedMessage({ id: 'assistant-1', role: 'assistant', content: 'partial', timestamp: 1 }, journalTurn, 'unverifiable')
    expect(unverifiable.errorCode).toBe('UNVERIFIABLE')
    expect(unverifiable.content).toContain('[Interrupted: Agent Host stopped before this turn was committed.] (state unverified)')
  })
})

describe('SessionStore journal v2 storage (W7)', () => {
  it('writes journal-meta as the first line of new files and round-trips lifecycle opts', async () => {
    const { store, session } = await fixture()
    const filePath = (await store.findSessionFilePath(session.id))!
    const lines = await readLines(filePath)
    const header = JSON.parse(lines[0])
    expect(header.type).toBe('journal-meta')
    expect(header.journalVersion).toBe(JOURNAL_VERSION)
    expect(header.sessionId).toBe(session.id)

    await store.beginTurn(session.id, 'first', turn(1))
    await store.commitTurn(session.id, 'run-1', assistant(1, 'answer 1'), checkpoint(1), 'completed')
    let journal = readTurnJournal(await readFile(filePath, 'utf-8'))
    expect(journal.get('run-1')).toMatchObject({ committed: true, lifecycle: 'completed' })
    expect((await store.getSession(session.id))?.lifecycle).toBe('completed')

    await store.beginTurn(session.id, 'second', turn(2))
    await store.commitTurn(session.id, 'run-2', assistant(2, 'answer 2'), checkpoint(2), 'error', undefined, { lifecycle: 'failed' })
    journal = readTurnJournal(await readFile(filePath, 'utf-8'))
    expect(journal.get('run-2')).toMatchObject({ committed: true, lifecycle: 'failed', reason: 'error' })
    expect(journal.get('run-2')!.endedAs).toBeUndefined()
    expect((await store.getSession(session.id))?.lifecycle).toBe('failed')

    await store.beginTurn(session.id, 'third', turn(3))
    await store.commitTurn(session.id, 'run-3', assistant(3, 'answer 3'), checkpoint(3), 'aborted', { lifecycle: 'interrupted' })
    journal = readTurnJournal(await readFile(filePath, 'utf-8'))
    expect(journal.get('run-3')).toMatchObject({ committed: true, lifecycle: 'interrupted', endedAs: 'interrupted', reason: 'aborted' })
    expect((await store.getSession(session.id))?.lifecycle).toBe('interrupted')

    await store.beginTurn(session.id, 'fourth', turn(4))
    await store.commitTurn(session.id, 'run-4', assistant(4, 'answer 4'), checkpoint(4), 'persistence_error', [], { lifecycle: 'unverifiable', endedAs: 'unverifiable' })
    journal = readTurnJournal(await readFile(filePath, 'utf-8'))
    expect(journal.get('run-4')).toMatchObject({ committed: true, lifecycle: 'unverifiable', endedAs: 'unverifiable', reason: 'persistence_error' })
    const reopened = await new SessionStore((store as unknown as { baseDir: string }).baseDir).getSession(session.id)
    expect(reopened?.lifecycle).toBe('unverifiable')
    expect(reopened?.messages.map((message) => message.id)).toEqual(['user-1', 'assistant-1', 'user-2', 'assistant-2', 'user-3', 'assistant-3', 'user-4', 'assistant-4'])
    expect(await reopened!.messages.length).toBe(8)
    expect(lines[0].includes('"type":"journal-meta"')).toBe(true)
  })

  it('recovers interrupted turns with interrupted and unverifiable endedAs (J-05)', async () => {
    const { store, session, root } = await fixture()
    const filePath = (await store.findSessionFilePath(session.id))!
    await store.beginTurn(session.id, 'task', turn(1))
    const partial = assistant(1, 'partial content')
    partial.blocks!.push({ type: 'tool', id: 'shell-1', toolCall: { id: 'shell-1', name: 'Bash', arguments: { command: 'echo hi' } }, status: 'running' })
    await store.appendTurnSnapshot(session.id, 'run-1', partial)

    // Default legacy behavior stays INTERRUPTED/interrupted.
    const defaultSession = await store.createSession('Default recovery', 'D:/workspace')
    const defaultFile = (await store.findSessionFilePath(defaultSession.id))!
    await store.beginTurn(defaultSession.id, 'task default', turn(1))
    const restarted = new SessionStore(root)
    await restarted.recoverInterruptedTurns(defaultSession.id)
    const defaultJournal = readTurnJournal(await readFile(defaultFile, 'utf-8')).get('run-1')!
    expect(defaultJournal).toMatchObject({ interrupted: true, lifecycle: 'interrupted', endedAs: 'interrupted', recovered: true })
    const defaultMessage = (await restarted.getSession(defaultSession.id))!.messages.find((message) => message.id === 'assistant-1')!
    expect(defaultMessage.errorCode).toBe('INTERRUPTED')
    expect(defaultMessage.content).toContain('[Interrupted: Agent Host stopped before this turn was committed.]')
    expect(defaultMessage.content).not.toContain('(state unverified)')

    // Explicit startup recovery marks the state unverifiable.
    await restarted.recoverInterruptedTurns(session.id, { endedAs: 'unverifiable' })
    const once = await readFile(filePath, 'utf-8')
    const unverifiableJournal = readTurnJournal(once).get('run-1')!
    expect(unverifiableJournal).toMatchObject({ interrupted: true, lifecycle: 'unverifiable', endedAs: 'unverifiable', recovered: true })
    const rawEntry = (await readLines(filePath)).map((line) => JSON.parse(line)).find((entry) => entry.type === 'turn-interrupted')
    expect(rawEntry.endedAs).toBe('unverifiable')
    const recovered = (await restarted.getSession(session.id))!.messages.find((message) => message.id === 'assistant-1')!
    expect(recovered.errorCode).toBe('UNVERIFIABLE')
    expect(recovered.content).toContain('partial content')
    expect(recovered.content).toContain('(state unverified)')
    expect(recovered.blocks!.find((block) => block.type === 'tool')?.status).toBe('error')
    await restarted.recoverInterruptedTurns(session.id, { endedAs: 'unverifiable' })
    expect(await readFile(filePath, 'utf-8')).toBe(once)
  })

  it('truncates model checkpoints at a context boundary and invalidates stale boundaries on branch switch (J-11/J-12/J-13)', async () => {
    const { store, session, root } = await fixture()
    const filePath = (await store.findSessionFilePath(session.id))!
    await store.beginTurn(session.id, 'first', turn(1))
    await store.commitTurn(session.id, 'run-1', assistant(1, 'answer 1'), checkpoint(1), 'completed')
    await store.beginTurn(session.id, 'second', turn(2))
    await store.commitTurn(session.id, 'run-2', assistant(2, 'answer 2'), checkpoint(2), 'completed')

    // Before any boundary, reading at user-2 sees checkpoint(1) + user-2.
    const before = await store.readModelCheckpoint(session.id, 'user-2')
    expect(before?.[0]).toEqual(checkpoint(1)[0])

    const boundary = await store.markContextBoundary(session.id, { afterMessageId: 'user-2', reason: 'compact' })
    expect(boundary.boundaryId).toBeTruthy()
    expect((await store.getSession(session.id))?.contextBoundaryId).toBe(boundary.boundaryId)
    // UI history still keeps m1 and all messages.
    expect((await store.getSession(session.id))?.messages.map((message) => message.id)).toEqual(['user-1', 'assistant-1', 'user-2', 'assistant-2'])
    // Reading at user-2 now stops at the boundary and excludes checkpoint(1).
    expect(await store.readModelCheckpoint(session.id, 'user-2')).toEqual([])
    // Reading at the full leaf uses only checkpoint(2) (after the boundary).
    expect((await store.readModelCheckpoint(session.id))?.[0]).toEqual(checkpoint(2)[0])

    // A boundary at the leaf clears context entirely.
    const leafBoundary = await store.markContextBoundary(session.id, { afterMessageId: 'assistant-2', reason: 'clear' })
    expect((await store.getSession(session.id))?.contextBoundaryId).toBe(leafBoundary.boundaryId)
    expect(await store.readModelCheckpoint(session.id)).toEqual([])

    // Invalid anchor: throws INVALID_CONTEXT_BOUNDARY and appends nothing.
    const linesBefore = (await readLines(filePath)).length
    await expect(store.markContextBoundary(session.id, { afterMessageId: 'no-such-message', reason: 'clear' }))
      .rejects.toMatchObject({ code: 'INVALID_CONTEXT_BOUNDARY' })
    expect((await readLines(filePath)).length).toBe(linesBefore)

    // Branch back to assistant-1: the user-2/assistant-2 boundaries are off-chain; none remains.
    const reopened = new SessionStore(root)
    await reopened.setActiveBranch(session.id, 'assistant-1')
    expect((await reopened.getSession(session.id))?.contextBoundaryId).toBeUndefined()
    // Marking a fresh boundary on the branch makes it active again.
    const branchBoundary = await reopened.markContextBoundary(session.id, { afterMessageId: 'assistant-1', reason: 'fork' })
    expect((await reopened.getSession(session.id))?.contextBoundaryId).toBe(branchBoundary.boundaryId)
    expect((await reopened.readModelCheckpoint(session.id, 'assistant-1'))).toEqual([])
  })

  it('marks newer journal versions read-only and rejects every mutation (J-09)', async () => {
    const { store, session, root } = await fixture()
    const filePath = (await store.findSessionFilePath(session.id))!
    await store.beginTurn(session.id, 'seed', turn(1))
    await store.commitTurn(session.id, 'run-1', assistant(1, 'seed answer'), checkpoint(1), 'completed')
    await forgeHeaderVersion(filePath, 99)
    const frozen = await readFile(filePath, 'utf-8')

    const reopened = new SessionStore(root)
    const listed = await reopened.listSessions()
    const summary = listed.find((item) => item.id === session.id)!
    expect(summary.readOnly).toBe(true)
    expect(summary.readOnlyReason).toBe('journal_read_only')
    const record = await reopened.getSession(session.id)
    expect(record?.readOnly).toBe(true)
    expect(record?.readOnlyReason).toBe('journal_read_only')
    expect(record?.messages.map((message) => message.id)).toEqual(['user-1', 'assistant-1'])
    expect((await reopened.getSessionSnapshot(session.id))?.messages.length).toBe(2)

    const expectReadOnly = async (operation: Promise<unknown>) => {
      await expect(operation).rejects.toMatchObject({ code: 'journal_read_only' })
    }
    await expectReadOnly(reopened.beginTurn(session.id, 'blocked', turn(2)))
    await expectReadOnly(reopened.appendTurnSnapshot(session.id, 'run-1', assistant(1, 'late')))
    await expectReadOnly(reopened.commitTurn(session.id, 'run-2', assistant(2, 'blocked'), [], 'completed'))
    await expectReadOnly(reopened.recoverInterruptedTurns(session.id))
    await expectReadOnly(reopened.recoverInterruptedTurns())
    await expectReadOnly(reopened.markContextBoundary(session.id, { afterMessageId: 'assistant-1', reason: 'clear' }))
    await expectReadOnly(reopened.queuePrompt(session.id, { clientMessageId: 'c-1', prompt: 'queued' }))
    await expectReadOnly(reopened.cancelQueuedPrompt(session.id, 'c-1'))
    await expectReadOnly(reopened.setActiveBranch(session.id, 'user-1'))
    await expectReadOnly(reopened.renameSession(session.id, 'Blocked rename'))
    await expectReadOnly(reopened.setSessionTag(session.id, 'blocked'))
    await expectReadOnly(reopened.appendMessage(session.id, { id: 'm-x', role: 'user', content: 'blocked', timestamp: 9 }))
    await expectReadOnly(reopened.deleteSession(session.id))
    expect(existsSync(filePath)).toBe(true)
    expect(await readFile(filePath, 'utf-8')).toBe(frozen)
    expect((await store.getSession(session.id))?.messages.length).toBe(2)
  })

  it('queues and cancels prompts idempotently and clears the queue on cancelled commits (J-14)', async () => {
    const { store, session } = await fixture()
    await store.beginTurn(session.id, 'in flight', turn(1))

    const first = await store.queuePrompt(session.id, { clientMessageId: 'client-1', prompt: 'queued prompt', payloadFingerprint: 'fp-1' })
    expect(first).toMatchObject({ clientMessageId: 'client-1', prompt: 'queued prompt', payloadFingerprint: 'fp-1', duplicate: false })
    const duplicate = await store.queuePrompt(session.id, { clientMessageId: 'client-1', prompt: 'queued prompt', payloadFingerprint: 'fp-1' })
    expect(duplicate.duplicate).toBe(true)
    const filePath = (await store.findSessionFilePath(session.id))!
    const enqueueLines = (await readLines(filePath)).filter((line) => line.includes('"op":"enqueue"'))
    expect(enqueueLines.length).toBe(1)
    expect(await store.readQueuedPrompts(session.id)).toHaveLength(1)
    expect(promptPayloadFingerprint('queued prompt')).toBe(promptPayloadFingerprint('queued prompt'))
    expect(promptPayloadFingerprint('queued prompt')).not.toBe(promptPayloadFingerprint('other'))

    expect(await store.cancelQueuedPrompt(session.id, 'client-1')).toBe(true)
    expect(await store.cancelQueuedPrompt(session.id, 'client-1')).toBe(false)
    expect(await store.readQueuedPrompts(session.id)).toEqual([])

    await store.queuePrompt(session.id, { clientMessageId: 'client-2', prompt: 'survives commit' })
    await store.commitTurn(session.id, 'run-1', assistant(1, 'answer 1'), checkpoint(1), 'completed')
    expect((await store.readQueuedPrompts(session.id)).map((item) => item.clientMessageId)).toEqual(['client-2'])

    await store.beginTurn(session.id, 'second', turn(2))
    await store.queuePrompt(session.id, { clientMessageId: 'client-3', prompt: 'cleared by cancel' })
    await store.commitTurn(session.id, 'run-2', assistant(2, 'answer 2'), checkpoint(2), 'cancelled', [], { lifecycle: 'interrupted' })
    expect(await store.readQueuedPrompts(session.id)).toEqual([])
    const raw = await readTurnJournal(await readFile(filePath, 'utf-8'))
    expect(raw.get('run-2')?.lifecycle).toBe('interrupted')
  })
})

describe('SQLiteIndexService user_version=3 (W8)', () => {
  it('migrates a fresh database to version 3 with all projection columns and is idempotent', async () => {
    const root = await mkdtemp(join(tmpdir(), 'nexus-index-fresh-'))
    temporary.push(root)
    const dbPath = join(root, 'index.db')
    const service = new SQLiteIndexService(dbPath, { openDatabase: openNodeSqlite })
    await service.init()
    expect(service.readOnly).toBe(false)
    expect(queryRows(dbPath, 'PRAGMA user_version')[0].user_version).toBe(SUPPORTED_INDEX_VERSION)
    const sessionColumns = queryRows(dbPath, 'PRAGMA table_info(sessions)').map((row) => String(row.name))
    const messageColumns = queryRows(dbPath, 'PRAGMA table_info(messages)').map((row) => String(row.name))
    expect(sessionColumns).toEqual(expect.arrayContaining(['read_only', 'context_boundary_id', 'source_size', 'source_mtime']))
    expect(messageColumns).toEqual(expect.arrayContaining(['lifecycle_state', 'quoted_json']))
    await service.close()

    const reopened = new SQLiteIndexService(dbPath, { openDatabase: openNodeSqlite })
    await reopened.init()
    expect(reopened.readOnly).toBe(false)
    expect(queryRows(dbPath, 'PRAGMA user_version')[0].user_version).toBe(3)
    await reopened.close()
  })

  it('migrates an old v2 database in place, backfills defaults, and tolerates a half-migrated schema', async () => {
    const root = await mkdtemp(join(tmpdir(), 'nexus-index-legacy-'))
    temporary.push(root)
    const dbPath = join(root, 'index.db')
    const legacy = new DatabaseSync(dbPath)
    legacy.exec(`
      CREATE TABLE sessions (
        id TEXT PRIMARY KEY, workspace TEXT NOT NULL, updated_at REAL NOT NULL,
        summary_json TEXT NOT NULL, source_path TEXT NOT NULL
      );
      CREATE TABLE messages (
        session_id TEXT NOT NULL, message_id TEXT NOT NULL, parent_id TEXT, role TEXT NOT NULL,
        ordinal INTEGER NOT NULL, byte_offset INTEGER NOT NULL, content TEXT NOT NULL,
        PRIMARY KEY (session_id, message_id)
      );
      INSERT INTO sessions(id,workspace,updated_at,summary_json,source_path) VALUES('old-1','d:/w',1,'{"id":"old-1"}','x');
      INSERT INTO messages(session_id,message_id,parent_id,role,ordinal,byte_offset,content) VALUES('old-1','m1',NULL,'user',0,0,'hello');
      PRAGMA user_version = 2;
    `)
    legacy.close()

    const service = new SQLiteIndexService(dbPath, { openDatabase: openNodeSqlite })
    await service.init()
    expect(queryRows(dbPath, 'PRAGMA user_version')[0].user_version).toBe(3)
    const sessionColumns = queryRows(dbPath, 'PRAGMA table_info(sessions)').map((row) => String(row.name))
    const messageColumns = queryRows(dbPath, 'PRAGMA table_info(messages)').map((row) => String(row.name))
    expect(sessionColumns).toEqual(expect.arrayContaining(['read_only', 'context_boundary_id', 'source_size', 'source_mtime']))
    expect(messageColumns).toEqual(expect.arrayContaining(['lifecycle_state', 'quoted_json']))
    const oldSession = queryRows(dbPath, 'SELECT * FROM sessions WHERE id = ?', 'old-1')[0]
    expect(Number(oldSession.read_only)).toBe(0)
    expect(oldSession.context_boundary_id).toBeNull()
    expect(Number(oldSession.source_size)).toBe(-1)
    const oldMessage = queryRows(dbPath, 'SELECT * FROM messages WHERE message_id = ?', 'm1')[0]
    expect(oldMessage.lifecycle_state).toBeNull()
    expect(oldMessage.quoted_json).toBeNull()
    await service.close()

    // Simulate half migration: version says 3 but one column was manually dropped.
    const half = new DatabaseSync(dbPath)
    half.exec('ALTER TABLE sessions DROP COLUMN read_only')
    half.close()
    const repaired = new SQLiteIndexService(dbPath, { openDatabase: openNodeSqlite })
    await repaired.init()
    expect(queryRows(dbPath, 'PRAGMA table_info(sessions)').map((row) => String(row.name))).toContain('read_only')
    expect(queryRows(dbPath, 'PRAGMA user_version')[0].user_version).toBe(3)
    await repaired.close()
  })

  it('projects read_only, context_boundary_id and per-message lifecycle_state (J-17)', async () => {
    const { store, session } = await fixture()
    await store.beginTurn(session.id, 'first', turn(1))
    await store.commitTurn(session.id, 'run-1', assistant(1, 'failed answer'), checkpoint(1), 'error', [], { lifecycle: 'failed' })
    const boundary = await store.markContextBoundary(session.id, { afterMessageId: 'assistant-1', reason: 'compact' })
    const filePath = (await store.findSessionFilePath(session.id))!

    const normal = await store.createSession('Normal', 'D:/workspace')
    await store.beginTurn(normal.id, 'ok', turn(1))
    await store.commitTurn(normal.id, 'run-1', assistant(1, 'ok answer'), checkpoint(1), 'completed')

    // Forge the first session as written by a newer build.
    await forgeHeaderVersion(filePath, 99)

    const root = (store as unknown as { baseDir: string }).baseDir
    const reader = new SessionStore(root)
    const summaries = await reader.listSessions()
    const roSummary = summaries.find((item) => item.id === session.id)!
    expect(roSummary.readOnly).toBe(true)
    expect(roSummary.contextBoundaryId).toBe(boundary.boundaryId)
    expect(roSummary.lifecycle).toBe('failed')

    const dbPath = join(root, 'projection.db')
    const service = new SQLiteIndexService(dbPath, { openDatabase: openNodeSqlite })
    await service.refresh(reader)
    const rows = queryRows(dbPath, 'SELECT id, read_only, context_boundary_id FROM sessions')
    const roRow = rows.find((row) => row.id === session.id)!
    expect(Number(roRow.read_only)).toBe(1)
    expect(roRow.context_boundary_id).toBe(boundary.boundaryId)
    const normalRow = rows.find((row) => row.id === normal.id)!
    expect(Number(normalRow.read_only)).toBe(0)
    expect(normalRow.context_boundary_id).toBeNull()

    const roMessages = queryRows(dbPath, 'SELECT message_id, lifecycle_state FROM messages WHERE session_id = ? ORDER BY ordinal', session.id)
    expect(roMessages.map((row) => [row.message_id, row.lifecycle_state])).toEqual([
      ['user-1', 'failed'], ['assistant-1', 'failed']
    ])
    const normalMessages = queryRows(dbPath, 'SELECT message_id, lifecycle_state FROM messages WHERE session_id = ? ORDER BY ordinal', normal.id)
    expect(normalMessages.map((row) => [row.message_id, row.lifecycle_state])).toEqual([
      ['user-1', 'completed'], ['assistant-1', 'completed']
    ])
    const projected = await service.listSessions()
    expect(projected.find((item) => item.id === session.id)?.readOnly).toBe(true)
    await service.close()
  })

  it('degrades to read-only on user_version > 3 without touching the file (J-16)', async () => {
    const { store, session } = await fixture()
    await store.beginTurn(session.id, 'seed', turn(1))
    await store.commitTurn(session.id, 'run-1', assistant(1, 'seed answer'), checkpoint(1), 'completed')
    const root = (store as unknown as { baseDir: string }).baseDir
    const dbPath = join(root, 'future.db')
    const seed = new SQLiteIndexService(dbPath, { openDatabase: openNodeSqlite })
    await seed.refresh(store)
    await seed.close()

    const raw = new DatabaseSync(dbPath)
    raw.exec('PRAGMA user_version = 99')
    raw.close()
    const bytesBefore = readFileSync(dbPath)

    const warns: string[] = []
    const originalWarn = console.warn
    console.warn = (...args: unknown[]) => { warns.push(args.map(String).join(' ')) }
    try {
      const service = new SQLiteIndexService(dbPath, { openDatabase: openNodeSqlite })
      await service.init()
      expect(service.readOnly).toBe(true)
      await service.refresh(store)
      await service.refresh(store)
      expect(warns.filter((line) => line.includes('SQLiteIndexReadOnly')).length).toBe(1)
      await expect(service.rebuild(store)).rejects.toMatchObject({ code: SQLITE_INDEX_READ_ONLY_CODE })
      const listed = await service.listSessions()
      expect(listed.some((item) => item.id === session.id)).toBe(true)
      await service.close()
    } finally {
      console.warn = originalWarn
    }

    expect(existsSync(dbPath)).toBe(true)
    expect(readdirSync(root).some((name) => name.includes('.corrupt-'))).toBe(false)
    expect(queryRows(dbPath, 'PRAGMA user_version')[0].user_version).toBe(99)
    expect(readFileSync(dbPath).equals(bytesBefore)).toBe(true)
  })

  it('works through the default opener under the Node test ABI', async () => {
    const root = await mkdtemp(join(tmpdir(), 'nexus-index-default-'))
    temporary.push(root)
    const dbPath = join(root, 'default.db')
    const service = new SQLiteIndexService(dbPath)
    await service.init()
    expect(service.readOnly).toBe(false)
    expect(queryRows(dbPath, 'PRAGMA user_version')[0].user_version).toBe(3)
    await service.close()
  })

  it('quarantines a corrupt projection and rebuilds a fresh v3 index', async () => {
    const { store } = await fixture()
    const root = (store as unknown as { baseDir: string }).baseDir
    const dbPath = join(root, 'corrupt.db')
    await writeFile(dbPath, 'not a sqlite database at all', 'utf-8')
    const originalWarn = console.warn
    console.warn = () => {}
    try {
      const service = new SQLiteIndexService(dbPath, { openDatabase: openNodeSqlite })
      await service.init()
      expect(service.readOnly).toBe(false)
      expect(queryRows(dbPath, 'PRAGMA user_version')[0].user_version).toBe(3)
      expect(readdirSync(root).some((name) => name.startsWith('corrupt.db.corrupt-'))).toBe(true)
      await service.close()
    } finally {
      console.warn = originalWarn
    }
  })
})