import { afterEach, describe, expect, it, vi } from 'vitest'
import { DatabaseSync } from 'node:sqlite'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import {
  CatsHostMetaStore,
  HostMetaError,
  HostMetaReadOnlyError,
  REPLY_ORDER_HARD_MAX,
  REPLY_ORDER_REBASE_AT,
  allocateReplyOrder,
  allocateReplyTie,
  isSafeOrderValue,
  needsReplyOrderRebase,
  rebaseReplyOrders,
  runReplyOrderTransaction,
  type ReplyOrderSqlDb,
} from '../../src/main/cats/CatsHostMetaStore'

const tempDirs: string[] = []
const stores: CatsHostMetaStore[] = []

function makeDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'cats-group-meta-v2-'))
  tempDirs.push(dir)
  return dir
}

function makeStore(dir: string): CatsHostMetaStore {
  const store = new CatsHostMetaStore({ dataDir: dir })
  stores.push(store)
  return store
}

function rawOpen(dir: string): DatabaseSync {
  return new DatabaseSync(join(dir, 'host_meta.db'))
}

function rawQuery<T = Record<string, unknown>>(db: DatabaseSync, sql: string, ...params: unknown[]): T[] {
  return db.prepare(sql).all(...(params as never[])) as unknown as T[]
}

function rawGet<T = Record<string, unknown>>(db: DatabaseSync, sql: string, ...params: unknown[]): T | undefined {
  return db.prepare(sql).get(...(params as never[])) as unknown as T | undefined
}

function tableNames(db: DatabaseSync): string[] {
  return rawQuery<{ name: string }>(db, "SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").map(
    r => r.name
  )
}

function viewNames(db: DatabaseSync): string[] {
  return rawQuery<{ name: string }>(db, "SELECT name FROM sqlite_master WHERE type = 'view' ORDER BY name").map(
    r => r.name
  )
}

function columnNames(db: DatabaseSync, table: string): string[] {
  return rawQuery<{ name: string }>(db, `PRAGMA table_info(${table})`).map(r => r.name)
}

function errorCode(fn: () => unknown): string | null {
  try {
    fn()
  } catch (err) {
    if (err instanceof HostMetaError) return err.code
    if (err && typeof err === 'object' && 'code' in err) {
      const code = String((err as { code: unknown }).code)
      if (code.startsWith('ERR_SQLITE')) return err instanceof Error ? err.message : String(err)
      return code
    }
    if (err instanceof Error) return err.message
    return `non-host-meta: ${String(err)}`
  }
  return null
}

const CANONICAL_OP = `1700000000000-${'a'.repeat(32)}`

function baseTurnInput(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    operationId: CANONICAL_OP,
    operationKind: 'orca',
    groupId: 'grp-1',
    triggerMessageId: 'msg-trigger-1',
    messageText: 'hello group',
    relayMode: 'all_bots',
    replyMode: { kind: 'all' },
    followUps: 'steer',
    memberSnapshot: [{ cat_id: 'cat-a', display_name: 'Alpha', state: 'active' }],
    targetCatIds: ['cat-a', 'cat-b'],
    mentionedIds: ['cat-a'],
    maxSteps: 4,
    tokenBudget: 1000,
    deadlineAt: new Date(Date.now() + 60_000).toISOString(),
    context: {
      v: 1,
      messageText: 'hello group',
      relayMode: 'all_bots',
      replyMode: { kind: 'all' },
      followUps: 'steer',
      targetCatIds: ['cat-a', 'cat-b'],
      triggerMessageId: 'msg-trigger-1',
    },
    ...overrides,
  }
}

/** Legacy pre-P0C database: old group tables (no schema_meta, no P0C columns/tables). */
function createLegacyGroupDb(dir: string): { base: number } {
  const base = Date.now() - 3_600_000
  const db = rawOpen(dir)
  db.exec(`
    CREATE TABLE group_turns (
      turn_id TEXT PRIMARY KEY,
      operation_id TEXT,
      group_id TEXT NOT NULL,
      trigger_message_id TEXT NOT NULL UNIQUE,
      relay_mode TEXT NOT NULL,
      member_snapshot_json TEXT NOT NULL,
      target_cat_ids_json TEXT NOT NULL,
      current_step INTEGER NOT NULL DEFAULT 0,
      max_steps INTEGER NOT NULL DEFAULT 4,
      token_budget INTEGER,
      tokens_used INTEGER NOT NULL DEFAULT 0,
      cancel_epoch INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL,
      error TEXT,
      deadline_at TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE UNIQUE INDEX idx_group_turns_operation_id ON group_turns (operation_id) WHERE operation_id IS NOT NULL;
    CREATE TABLE group_turn_steps (
      turn_id TEXT NOT NULL,
      step_index INTEGER NOT NULL,
      cat_id TEXT NOT NULL,
      operation_key TEXT NOT NULL UNIQUE,
      state TEXT NOT NULL CHECK(state IN ('prepared','run_started','run_completed','post_pending','posted','failed','indeterminate')),
      run_id TEXT,
      reply_text TEXT,
      reply_hash TEXT,
      posted_message_id TEXT,
      error TEXT,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY(turn_id, step_index)
    );
  `)
  const insertTurn = db.prepare(`
    INSERT INTO group_turns (
      turn_id, operation_id, group_id, trigger_message_id, relay_mode, member_snapshot_json,
      target_cat_ids_json, current_step, max_steps, token_budget, tokens_used, cancel_epoch,
      status, error, deadline_at, created_at, updated_at
    ) VALUES (?, ?, ?, ?, 'all_bots', '[]', '["cat-a"]', 0, 4, NULL, 0, 0, ?, NULL, ?, ?, ?)
  `)
  insertTurn.run(
    'legacy-t1',
    'op-legacy-1',
    'grp-legacy',
    'legacy-trig-1',
    'completed',
    '2026-12-31T00:00:00.000Z',
    new Date(base).toISOString(),
    new Date(base).toISOString()
  )
  insertTurn.run(
    'legacy-t2',
    'op-legacy-2',
    'grp-legacy',
    'legacy-trig-2',
    'running',
    '2026-12-31T00:00:00.000Z',
    new Date(base + 1000).toISOString(),
    new Date(base + 1000).toISOString()
  )
  insertTurn.run(
    'legacy-t3',
    null,
    'grp-legacy',
    'legacy-trig-3',
    'failed',
    '2026-12-31T00:00:00.000Z',
    new Date(base + 2000).toISOString(),
    new Date(base + 2000).toISOString()
  )
  const insertStep = db.prepare(`
    INSERT INTO group_turn_steps
      (turn_id, step_index, cat_id, operation_key, state, run_id, reply_text, reply_hash, posted_message_id, error, updated_at)
    VALUES (?, ?, ?, ?, ?, NULL, ?, NULL, ?, NULL, ?)
  `)
  insertStep.run('legacy-t1', 1, 'cat-a', 'legacy-t1:1:cat-a', 'posted', 'reply-one', 'msg-legacy-1', base + 10)
  insertStep.run('legacy-t1', 2, 'cat-b', 'legacy-t1:2:cat-b', 'posted', 'reply-two', 'msg-legacy-2', base + 20)
  insertStep.run('legacy-t2', 1, 'cat-a', 'legacy-t2:1:cat-a', 'prepared', null, null, base + 30)
  insertStep.run('legacy-t3', 1, 'cat-a', 'legacy-t3:1:cat-a', 'failed', 'reply-three', null, base + 40)
  db.close()
  return { base }
}

function createHigherVersionDb(dir: string, version: number, floor: number): void {
  const db = rawOpen(dir)
  db.exec(`
    CREATE TABLE schema_meta (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      version INTEGER NOT NULL,
      min_writer_version INTEGER NOT NULL,
      updated_at TEXT NOT NULL
    );
    INSERT INTO schema_meta (id, version, min_writer_version, updated_at)
      VALUES (1, ${version}, ${floor}, '2099-01-01T00:00:00.000Z');
  `)
  db.close()
}

afterEach(() => {
  for (const store of stores.splice(0)) {
    try {
      store.close()
    } catch {
      // ignore
    }
  }
  for (const dir of tempDirs.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      // ignore
    }
  }
})

describe('B-META-B migration: P0C group meta v2 ensure', () => {
  it('creates the four P0C tables + columns and performs zero writes on repeated opens', () => {
    const dir = makeDir()
    const first = makeStore(dir)
    first.init()
    expect(first.getSchemaMeta()).toEqual({ version: 2, minWriterVersion: 2 })
    first.close()

    const monitor = rawOpen(dir)
    try {
      const beforeData = rawGet<{ data_version: number }>(monitor, 'PRAGMA data_version')?.data_version
      const beforeSchema = rawGet<{ schema_version: number }>(monitor, 'PRAGMA schema_version')?.schema_version
      const beforeUpdated = rawGet<{ updated_at: string }>(monitor, 'SELECT updated_at FROM schema_meta WHERE id = 1')
        ?.updated_at
      const beforeCounts = {
        intents: rawGet<{ c: number }>(monitor, 'SELECT count(*) AS c FROM group_reply_intents')?.c,
        posted: rawGet<{ c: number }>(monitor, 'SELECT count(*) AS c FROM group_posted_replies')?.c,
        ops: rawGet<{ c: number }>(monitor, 'SELECT count(*) AS c FROM group_operations')?.c,
        pending: rawGet<{ c: number }>(monitor, 'SELECT count(*) AS c FROM group_pending')?.c,
      }

      const second = makeStore(dir)
      second.init()
      expect(second.isReadOnly()).toBe(false)
      expect(second.getSchemaMeta()).toEqual({ version: 2, minWriterVersion: 2 })
      second.close()

      expect(rawGet<{ data_version: number }>(monitor, 'PRAGMA data_version')?.data_version).toBe(beforeData)
      expect(rawGet<{ schema_version: number }>(monitor, 'PRAGMA schema_version')?.schema_version).toBe(beforeSchema)
      expect(
        rawGet<{ updated_at: string }>(monitor, 'SELECT updated_at FROM schema_meta WHERE id = 1')?.updated_at
      ).toBe(beforeUpdated)
      expect({
        intents: rawGet<{ c: number }>(monitor, 'SELECT count(*) AS c FROM group_reply_intents')?.c,
        posted: rawGet<{ c: number }>(monitor, 'SELECT count(*) AS c FROM group_posted_replies')?.c,
        ops: rawGet<{ c: number }>(monitor, 'SELECT count(*) AS c FROM group_operations')?.c,
        pending: rawGet<{ c: number }>(monitor, 'SELECT count(*) AS c FROM group_pending')?.c,
      }).toEqual(beforeCounts)

      const tables = tableNames(monitor)
      expect(tables).toEqual(
        expect.arrayContaining([
          'group_reply_intents',
          'group_posted_replies',
          'group_operations',
          'group_pending',
        ])
      )
      expect(viewNames(monitor)).toEqual(
        expect.arrayContaining([
          'bot_group_reply_intents',
          'bot_group_posted_replies',
          'bot_group_operations',
          'bot_group_pending',
        ])
      )
      const turnCols = columnNames(monitor, 'group_turns')
      for (const col of [
        'message_text',
        'reply_mode',
        'follow_ups',
        'reply_order',
        'last_reply_tie',
        'operation_id_kind',
        'steer_fallback',
        'mentioned_ids_json',
      ]) {
        expect(turnCols).toContain(col)
      }
      const stepCols = columnNames(monitor, 'group_turn_steps')
      for (const col of [
        'reply_order',
        'reply_tie',
        'steer_messages_json',
        'answered_in_turn_json',
        'reply_quoted_json',
        'prompt_meta_json',
      ]) {
        expect(stepCols).toContain(col)
      }
    } finally {
      monitor.close()
    }
  })

  it('upgrades a legacy group DB: backfills operations, intents and posted replies in order', () => {
    const dir = makeDir()
    const { base } = createLegacyGroupDb(dir)
    const store = makeStore(dir)
    store.init()
    expect(store.getSchemaMeta()).toEqual({ version: 2, minWriterVersion: 2 })
    store.close()

    const db = rawOpen(dir)
    try {
      const ops = rawQuery<Record<string, unknown>>(db, 'SELECT * FROM group_operations ORDER BY operation_id')
      expect(ops.map(o => o.operation_id)).toEqual(['op-legacy-1', 'op-legacy-2'])
      const op1 = ops[0]
      expect(op1.message_id).toBe('msg-legacy-2')
      expect(op1.state).toBe('posted')
      expect(op1.operation_id_kind).toBe('legacy')
      expect(op1.turn_id).toBe('legacy-t1')
      const op2 = ops[1]
      expect(op2.message_id).toBeNull()
      expect(op2.state).toBe('bound')

      const intents = rawQuery<Record<string, unknown>>(
        db,
        'SELECT * FROM group_reply_intents ORDER BY reply_order ASC'
      )
      expect(intents.map(i => `${i.turn_id}:${i.step_index}`)).toEqual([
        'legacy-t1:1',
        'legacy-t1:2',
        'legacy-t2:1',
        'legacy-t3:1',
      ])
      expect(intents.map(i => i.session_id)).toEqual(['cat-a', 'cat-b', 'cat-a', 'cat-a'])
      for (let i = 1; i < intents.length; i += 1) {
        const prev = Number(intents[i - 1].reply_order)
        const cur = Number(intents[i].reply_order)
        expect(cur).toBeGreaterThan(prev)
        expect(isSafeOrderValue(cur)).toBe(true)
      }
      expect(intents[0].reply_order).toBeGreaterThanOrEqual(base)
      expect(Number(intents[0].ended_at)).toBe(base + 10)
      expect(Number(intents[1].ended_at)).toBe(base + 20)
      expect(Number(intents[2].ended_at)).toBe(0)
      expect(Number(intents[3].ended_at)).toBe(base + 40)

      const posted = rawQuery<Record<string, unknown>>(db, 'SELECT * FROM group_posted_replies ORDER BY reply_tie ASC')
      expect(posted.map(p => p.message_id)).toEqual(['msg-legacy-1', 'msg-legacy-2'])
      expect(posted.map(p => p.operation_key)).toEqual(['legacy-t1:1:cat-a', 'legacy-t1:2:cat-b'])
      expect(Number(posted[0].reply_tie)).toBeLessThan(Number(posted[1].reply_tie))
      expect(Number(posted[0].reply_order)).toBe(Number(intents[0].reply_order))
      expect(Number(posted[1].reply_order)).toBe(Number(intents[1].reply_order))
      expect(posted[0].outcome).toBe('posted')
      expect(posted[0].turn_excerpt).toBeNull()

      // Convenience columns stay in sync with authoritative tables.
      const t1 = rawGet<Record<string, unknown>>(db, "SELECT * FROM group_turns WHERE turn_id = 'legacy-t1'")
      expect(t1?.reply_order).toBe(intents[0].reply_order)
      expect(t1?.last_reply_tie).toBe(posted[1].reply_tie)
      expect(t1?.operation_id_kind).toBe('legacy')
      const t2 = rawGet<Record<string, unknown>>(db, "SELECT * FROM group_turns WHERE turn_id = 'legacy-t2'")
      expect(t2?.reply_order).toBe(intents[2].reply_order)
      expect(t2?.last_reply_tie).toBeNull()
      const steps = rawQuery<Record<string, unknown>>(
        db,
        'SELECT * FROM group_turn_steps ORDER BY turn_id, step_index'
      )
      for (const step of steps) {
        expect(step.reply_order).not.toBeNull()
      }
      const s1 = steps.find(s => s.turn_id === 'legacy-t1' && s.step_index === 1)
      const s2 = steps.find(s => s.turn_id === 'legacy-t1' && s.step_index === 2)
      expect(s1?.reply_tie).toBe(posted[0].reply_tie)
      expect(s2?.reply_tie).toBe(posted[1].reply_tie)
      expect(steps.find(s => s.turn_id === 'legacy-t2')?.reply_tie).toBeNull()
    } finally {
      db.close()
    }
  })

  it('heals a half-migrated DB (missing table / missing intent row) without duplicating rows', () => {
    const dir = makeDir()
    createLegacyGroupDb(dir)
    const store = makeStore(dir)
    store.init()
    store.close()

    {
      const db = rawOpen(dir)
      try {
        db.exec('DROP TABLE group_posted_replies')
        db.exec("DELETE FROM group_reply_intents WHERE turn_id = 'legacy-t2'")
        db.exec('DROP VIEW bot_group_posted_replies')
      } finally {
        db.close()
      }
    }

    const healed = makeStore(dir)
    healed.init()
    healed.close()

    const db = rawOpen(dir)
    try {
      const intents = rawQuery<Record<string, unknown>>(db, 'SELECT * FROM group_reply_intents')
      expect(intents).toHaveLength(4)
      const posted = rawQuery<Record<string, unknown>>(db, 'SELECT * FROM group_posted_replies ORDER BY reply_tie ASC')
      expect(posted).toHaveLength(2)
      expect(posted.map(p => p.message_id)).toEqual(['msg-legacy-1', 'msg-legacy-2'])
      expect(viewNames(db)).toContain('bot_group_posted_replies')
      expect(rawGet<{ version: number }>(db, 'SELECT version FROM schema_meta WHERE id = 1')?.version).toBe(2)
    } finally {
      db.close()
    }
  })
})

describe('reply_order / reply_tie allocator + out-of-range rebase', () => {
  it('allocates strictly monotonic safe integers even for same-ms/rollback clocks (O-07/O-08)', () => {
    const dir = makeDir()
    const store = makeStore(dir)
    store.init()
    const db = rawOpen(dir) as unknown as ReplyOrderSqlDb
    try {
      const result = runReplyOrderTransaction(db, () => {
        const first = allocateReplyOrder(db, 1000)
        db.prepare(
          `INSERT INTO group_reply_intents (reply_order, group_id, turn_id, step_index, session_id, after_sequence, ended_at, created_at)
           VALUES (?, 'g', 't', 1, 'c', NULL, 0, 'now')`
        ).run(first)
        const second = allocateReplyOrder(db, 1000)
        expect(second).toBe(first + 1)
        db.prepare(
          `INSERT INTO group_reply_intents (reply_order, group_id, turn_id, step_index, session_id, after_sequence, ended_at, created_at)
           VALUES (?, 'g', 't', 2, 'c', NULL, 0, 'now')`
        ).run(second)
        const third = allocateReplyOrder(db, 900)
        expect(third).toBe(second + 1)
        return { first, second, third }
      })
      expect(isSafeOrderValue(result.first)).toBe(true)
      expect(result.second).toBeGreaterThan(result.first)
      expect(result.third).toBeGreaterThan(result.second)
    } finally {
      ;(db as unknown as DatabaseSync).close()
    }
  })

  it('rebases out-of-range intents + posted ties preserving relative order (O-01/O-02/O-03)', () => {
    const dir = makeDir()
    const store = makeStore(dir)
    store.init()
    store.createGroupTurnIfAbsent({
      turnId: 't-a',
      operationId: 'op-a',
      groupId: 'g',
      triggerMessageId: 'm-a',
      relayMode: 'all_bots',
      memberSnapshot: [],
      targetCatIds: ['cat-a'],
      maxSteps: 4,
      status: 'running',
      deadlineAt: new Date(Date.now() + 60_000).toISOString(),
    })
    store.close()

    const now = 5_000_000
    const db = rawOpen(dir)
    try {
      const insertIntent = db.prepare(
        `INSERT INTO group_reply_intents (reply_order, group_id, turn_id, step_index, session_id, after_sequence, ended_at, created_at)
         VALUES (?, 'g', ?, ?, 'cat-a', NULL, 0, 'now')`
      )
      insertIntent.run(REPLY_ORDER_REBASE_AT + 5, 't-a', 1)
      insertIntent.run(REPLY_ORDER_REBASE_AT + 9, 't-b', 1)
      insertIntent.run(REPLY_ORDER_REBASE_AT + 1, 't-c', 1)
      db.prepare(
        `INSERT INTO group_posted_replies (reply_tie, id, operation_key, message_id, group_id, turn_id, cat_id, step_index, reply_order, outcome, turn_excerpt, reply_quoted_json, created_at)
         VALUES (?, 1, 't-a:1:cat-a', 'msg-1', 'g', 't-a', 'cat-a', 1, ?, 'posted', NULL, NULL, 'now')`
      ).run(REPLY_ORDER_REBASE_AT + 2, REPLY_ORDER_REBASE_AT + 5)
      db.prepare(
        `INSERT INTO group_turn_steps (turn_id, step_index, cat_id, operation_key, state, run_id, reply_text, reply_hash, posted_message_id, error, updated_at, reply_order, reply_tie)
         VALUES ('t-a', 1, 'cat-a', 't-a:1:cat-a', 'posted', NULL, 'r', NULL, 'msg-1', NULL, 1, ?, ?)`
      ).run(REPLY_ORDER_REBASE_AT + 5, REPLY_ORDER_REBASE_AT + 2)
      db.prepare('UPDATE group_turns SET reply_order = ?, last_reply_tie = ? WHERE turn_id = ?').run(
        REPLY_ORDER_REBASE_AT + 5,
        REPLY_ORDER_REBASE_AT + 2,
        't-a'
      )
    } finally {
      db.close()
    }

    const reopened = makeStore(dir)
    reopened.init()
    expect(reopened.needsReplyOrderRebase()).toBe(true)
    const maxFresh = reopened.rebaseReplyOrders(now)
    expect(maxFresh).toBe(now + 4)
    expect(reopened.needsReplyOrderRebase()).toBe(false)

    const checkDb = rawOpen(dir)
    try {
      const intents = rawQuery<Record<string, unknown>>(checkDb, 'SELECT * FROM group_reply_intents')
      const byKey = Object.fromEntries(intents.map(i => [`${i.turn_id}:${i.step_index}`, Number(i.reply_order)]))
      expect(byKey['t-c:1']).toBe(now + 1) // old QMn+1
      expect(byKey['t-a:1']).toBe(now + 3) // old QMn+5
      expect(byKey['t-b:1']).toBe(now + 4) // old QMn+9
      const posted = rawGet<Record<string, unknown>>(checkDb, 'SELECT * FROM group_posted_replies')
      expect(Number(posted?.reply_tie)).toBe(now + 2) // old QMn+2
      expect(isSafeOrderValue(Number(posted?.reply_tie))).toBe(true)
      // Convenience columns synced with authoritative tables.
      const step = rawGet<Record<string, unknown>>(checkDb, "SELECT * FROM group_turn_steps WHERE turn_id = 't-a'")
      expect(Number(step?.reply_order)).toBe(now + 3)
      expect(Number(step?.reply_tie)).toBe(now + 2)
      const turn = rawGet<Record<string, unknown>>(checkDb, "SELECT * FROM group_turns WHERE turn_id = 't-a'")
      expect(Number(turn?.reply_order)).toBe(now + 3)
      expect(Number(turn?.last_reply_tie)).toBe(now + 2)
      expect(rawQuery(checkDb, 'SELECT * FROM group_reply_intents')).toHaveLength(3)
      expect(rawQuery(checkDb, 'SELECT * FROM group_posted_replies')).toHaveLength(1)
    } finally {
      checkDb.close()
    }
    // Second rebase is a no-op.
    expect(reopened.rebaseReplyOrders(now)).toBe(0)
  })

  it('allocateReplyOrder rebases first when now > QMn and returns above the rebased max (O-07)', () => {
    const dir = makeDir()
    const store = makeStore(dir)
    store.init()
    store.close()
    const raw = rawOpen(dir)
    const db = raw as unknown as ReplyOrderSqlDb
    try {
      const insertIntent = raw.prepare(
        `INSERT INTO group_reply_intents (reply_order, group_id, turn_id, step_index, session_id, after_sequence, ended_at, created_at)
         VALUES (?, 'g', ?, 1, 'cat', NULL, 0, 'now')`
      )
      insertIntent.run(REPLY_ORDER_REBASE_AT + 5, 't1')
      insertIntent.run(REPLY_ORDER_REBASE_AT + 9, 't2')
      insertIntent.run(REPLY_ORDER_REBASE_AT + 1, 't3')
      raw
        .prepare(
          `INSERT INTO group_posted_replies (reply_tie, id, operation_key, message_id, group_id, turn_id, cat_id, step_index, reply_order, outcome, turn_excerpt, reply_quoted_json, created_at)
           VALUES (?, 1, 'k1', 'm1', 'g', 't1', 'cat', 1, NULL, 'posted', NULL, NULL, 'now')`
        )
        .run(REPLY_ORDER_REBASE_AT + 2)
      const now = REPLY_ORDER_REBASE_AT + 100
      const allocated = runReplyOrderTransaction(db, () => allocateReplyOrder(db, now))
      expect(allocated).toBe(now + 5)
      expect(isSafeOrderValue(allocated)).toBe(true)
      const intents = rawQuery<Record<string, unknown>>(raw, 'SELECT reply_order FROM group_reply_intents ORDER BY reply_order')
      expect(intents.map(i => Number(i.reply_order))).toEqual([now + 1, now + 3, now + 4])
      const posted = rawGet<Record<string, unknown>>(raw, 'SELECT reply_tie, reply_order FROM group_posted_replies')
      expect(Number(posted?.reply_tie)).toBe(now + 2)
      expect(posted?.reply_order).toBeNull()
    } finally {
      raw.close()
    }
  })

  it('fails closed on corrupt order values (O-04), exhaustion (O-05) and non-transaction calls (O-06)', () => {
    // O-04 corrupt value 0
    {
      const dir = makeDir()
      const store = makeStore(dir)
      store.init()
      store.close()
      const raw = rawOpen(dir)
      raw
        .prepare(
          `INSERT INTO group_reply_intents (reply_order, group_id, turn_id, step_index, session_id, after_sequence, ended_at, created_at)
           VALUES (0, 'g', 't0', 1, 'cat', NULL, 0, 'now')`
        )
        .run()
      raw.close()
      const s = makeStore(dir)
      s.init()
      const before = errorCode(() => s.rebaseReplyOrders(1000))
      expect(before).toBe('reply_order_corrupt')
      const check = rawOpen(dir)
      try {
        expect(rawQuery(check, 'SELECT * FROM group_reply_intents')).toHaveLength(1)
        expect(rawQuery(check, 'SELECT * FROM group_reply_intents')[0].reply_order).toBe(0)
      } finally {
        check.close()
      }
    }
    // O-05 exhausted
    {
      const dir = makeDir()
      const store = makeStore(dir)
      store.init()
      store.close()
      const raw = rawOpen(dir)
      raw
        .prepare(
          `INSERT INTO group_reply_intents (reply_order, group_id, turn_id, step_index, session_id, after_sequence, ended_at, created_at)
           VALUES (?, 'g', 'tx', 1, 'cat', NULL, 0, 'now')`
        )
        .run(REPLY_ORDER_REBASE_AT + 1)
      raw.close()
      const s = makeStore(dir)
      s.init()
      expect(errorCode(() => s.rebaseReplyOrders(REPLY_ORDER_HARD_MAX))).toBe('reply_order_exhausted')
      const check = rawOpen(dir)
      try {
        expect(Number(rawGet<{ reply_order: number }>(check, 'SELECT reply_order FROM group_reply_intents')?.reply_order)).toBe(
          REPLY_ORDER_REBASE_AT + 1
        )
      } finally {
        check.close()
      }
    }
    // O-06 outside transaction (store's own wrapper + raw DatabaseSync)
    {
      const dir = makeDir()
      const store = makeStore(dir)
      store.init()
      const internalDb = (store as unknown as { ensureDb: () => ReplyOrderSqlDb }).ensureDb()
      expect(errorCode(() => rebaseReplyOrders(internalDb, 1000))).toBe('reply_order_rebase_requires_tx')
      const raw = rawOpen(dir)
      try {
        expect(errorCode(() => rebaseReplyOrders(raw as unknown as ReplyOrderSqlDb, 1000))).toBe(
          'reply_order_rebase_requires_tx'
        )
      } finally {
        raw.close()
      }
    }
  })

  it('rolls back the whole rebase atomically when a mid-way update fails (I-ORD-3)', () => {
    const dir = makeDir()
    const store = makeStore(dir)
    store.init()
    store.close()
    const now = 7_000_000
    const raw = rawOpen(dir)
    raw.exec(`
      INSERT INTO group_reply_intents (reply_order, group_id, turn_id, step_index, session_id, after_sequence, ended_at, created_at)
      VALUES (${REPLY_ORDER_REBASE_AT + 1}, 'g', 'ta', 1, 'cat', NULL, 0, 'now');
      INSERT INTO group_reply_intents (reply_order, group_id, turn_id, step_index, session_id, after_sequence, ended_at, created_at)
      VALUES (${REPLY_ORDER_REBASE_AT + 2}, 'g', 'tb', 1, 'cat', NULL, 0, 'now');
    `)
    const beforeIntents = JSON.stringify(rawQuery(raw, 'SELECT * FROM group_reply_intents ORDER BY reply_order'))
    const beforePosted = JSON.stringify(rawQuery(raw, 'SELECT * FROM group_posted_replies ORDER BY reply_tie'))
    raw.exec(
      `CREATE TRIGGER trg_rebase_fail BEFORE UPDATE ON group_reply_intents
         WHEN NEW.reply_order = ${now + 2}
         BEGIN SELECT RAISE(ABORT, 'boom'); END;`
    )
    raw.close()

    const s = makeStore(dir)
    s.init()
    expect(errorCode(() => s.rebaseReplyOrders(now))).toBe('boom')
    const check = rawOpen(dir)
    try {
      expect(JSON.stringify(rawQuery(check, 'SELECT * FROM group_reply_intents ORDER BY reply_order'))).toBe(beforeIntents)
      expect(JSON.stringify(rawQuery(check, 'SELECT * FROM group_posted_replies ORDER BY reply_tie'))).toBe(beforePosted)
      check.exec('DROP TRIGGER trg_rebase_fail')
    } finally {
      check.close()
    }
    expect(s.rebaseReplyOrders(now)).toBe(now + 2)
  })

  it('allocateReplyTie shares the same global monotonic/exhaustion guards', () => {
    const dir = makeDir()
    const store = makeStore(dir)
    store.init()
    const db = rawOpen(dir) as unknown as ReplyOrderSqlDb
    try {
      const a = runReplyOrderTransaction(db, () => allocateReplyTie(db, 2000))
      db.prepare(
        `INSERT INTO group_posted_replies (reply_tie, id, operation_key, message_id, group_id, turn_id, cat_id, step_index, reply_order, outcome, turn_excerpt, reply_quoted_json, created_at)
         VALUES (?, 1, 'k-a', 'm-a', 'g', 't', 'c', 1, NULL, 'posted', NULL, NULL, 'now')`
      ).run(a)
      const b = runReplyOrderTransaction(db, () => allocateReplyTie(db, 2000))
      expect(b).toBe(a + 1)
      expect(isSafeOrderValue(a)).toBe(true)
    } finally {
      ;(db as unknown as DatabaseSync).close()
    }
  })
})

describe('group turn/step/operation/posted reply store methods', () => {
  it('createGroupTurnRecorded persists P0C turn fields, operation ledger and pending atomically', () => {
    const dir = makeDir()
    const store = makeStore(dir)
    store.init()
    const result = store.createGroupTurnRecorded(baseTurnInput() as never)
    expect(result.created).toBe(true)
    const turn = result.turn
    expect(turn.turn_id).toBe(CANONICAL_OP)
    expect(turn.message_text).toBe('hello group')
    expect(turn.reply_mode).toEqual({ kind: 'all' })
    expect(turn.follow_ups).toBe('steer')
    expect(turn.mentioned_ids_json).toBe('["cat-a"]')
    expect((turn as unknown as { operation_id_kind?: string }).operation_id_kind).toBe('orca')
    expect(turn.reply_order).toBeNull()
    expect(turn.last_reply_tie).toBeNull()
    const op = store.findGroupOperation(CANONICAL_OP)
    expect(op?.state).toBe('bound')
    expect(op?.operation_id_kind).toBe('orca')
    expect(op?.turn_id).toBe(CANONICAL_OP)
    expect(op?.message_id).toBeNull()
    expect(store.findTurnByOperation(CANONICAL_OP)?.turn_id).toBe(CANONICAL_OP)
    const pending = store.listPendingGroupOperations()
    expect(pending).toHaveLength(1)
    expect(pending[0].operation_id).toBe(CANONICAL_OP)
    expect(pending[0].context?.messageText).toBe('hello group')
    expect(store.getPendingContext(CANONICAL_OP)).toContain('hello group')

    // Idempotent replay on same op/group.
    const replay = store.createGroupTurnRecorded(baseTurnInput() as never)
    expect(replay.created).toBe(false)
    expect(replay.turn.turn_id).toBe(CANONICAL_OP)
    expect(store.listGroupOperations()).toHaveLength(1)
    expect(store.listPendingGroupOperations()).toHaveLength(1)

    // Same op with another group is a hard conflict (G-02).
    expect(errorCode(() => store.createGroupTurnRecorded(baseTurnInput({ groupId: 'grp-other' }) as never))).toBe(
      'group_operation_conflict'
    )

    // Same trigger with a different op binds the new op to the original turn, without overwriting turns.operation_id.
    const secondOp = `1700000000001-${'b'.repeat(32)}`
    const byTrigger = store.createGroupTurnRecorded(
      baseTurnInput({ operationId: secondOp, operationKind: 'orca', triggerMessageId: 'msg-trigger-1' }) as never
    )
    expect(byTrigger.created).toBe(false)
    expect(byTrigger.turn.turn_id).toBe(CANONICAL_OP)
    expect(store.getGroupTurnOperationId(CANONICAL_OP)).toBe(CANONICAL_OP)
    expect(store.findGroupOperation(secondOp)?.turn_id).toBe(CANONICAL_OP)
    expect(store.listGroupOperations()).toHaveLength(2)
    expect(store.listPendingGroupOperations()).toHaveLength(1)

    // Same trigger with a different group conflicts.
    expect(
      errorCode(() =>
        store.createGroupTurnRecorded(
          baseTurnInput({ operationId: `1700000000002-${'c'.repeat(32)}`, groupId: 'grp-other' }) as never
        )
      )
    ).toBe('group_operation_conflict')
  })

  it('zero-target turn completes immediately with no pending row; empty context skips pending', () => {
    const dir = makeDir()
    const store = makeStore(dir)
    store.init()
    const completed = store.createGroupTurnRecorded(
      baseTurnInput({
        operationId: 'op-zero',
        operationKind: 'legacy',
        triggerMessageId: 'trig-zero',
        targetCatIds: [],
        status: 'pending',
      }) as never
    )
    expect(completed.created).toBe(true)
    expect(completed.turn.status).toBe('completed')
    expect(store.listPendingGroupOperations()).toHaveLength(0)
    expect(store.findGroupOperation('op-zero')?.state).toBe('bound')

    const noContext = store.createGroupTurnRecorded(
      baseTurnInput({
        operationId: 'op-nocontext',
        triggerMessageId: 'trig-nocontext',
        context: undefined,
        contextJson: undefined,
      }) as never
    )
    expect(noContext.created).toBe(true)
    expect(store.getPendingContext('op-nocontext')).toBeNull()
  })

  it('createGroupTurnRecorded rolls back turn + operation when the pending insert fails (I-12)', () => {
    const dir = makeDir()
    const store = makeStore(dir)
    store.init()
    const raw = rawOpen(dir)
    raw.exec(
      `CREATE TRIGGER trg_pending_fail BEFORE INSERT ON group_pending
         BEGIN SELECT RAISE(ABORT, 'pending boom'); END;`
    )
    raw.close()
    expect(errorCode(() => store.createGroupTurnRecorded(baseTurnInput() as never))).toContain('pending boom')
    expect(store.getGroupTurn(CANONICAL_OP)).toBeNull()
    expect(store.listGroupOperations()).toHaveLength(0)
    expect(store.listPendingGroupOperations()).toHaveLength(0)
    expect(store.listReplyIntents()).toHaveLength(0)
    const check = rawOpen(dir)
    check.exec('DROP TRIGGER trg_pending_fail')
    check.close()
    expect(store.createGroupTurnRecorded(baseTurnInput() as never).created).toBe(true)
  })

  it('bindGroupOperation records operationId idempotency and detects conflicts', () => {
    const dir = makeDir()
    const store = makeStore(dir)
    store.init()
    store.bindGroupOperation('op-x', 'grp-1', 'trig-x', 'turn-x', 'legacy')
    expect(store.findGroupOperation('op-x')).toMatchObject({
      operation_id: 'op-x',
      group_id: 'grp-1',
      trigger_message_id: 'trig-x',
      turn_id: 'turn-x',
      operation_id_kind: 'legacy',
      state: 'bound',
      message_id: null,
    })
    // Idempotent repeat (also fills a missing turn_id).
    store.bindGroupOperation('op-x', 'grp-1', 'trig-x', 'turn-x', 'legacy')
    expect(store.listGroupOperations()).toHaveLength(1)
    // Different group or trigger is a conflict.
    expect(errorCode(() => store.bindGroupOperation('op-x', 'grp-2', 'trig-x', 'turn-x'))).toBe(
      'group_operation_conflict'
    )
    expect(errorCode(() => store.bindGroupOperation('op-x', 'grp-1', 'trig-other', 'turn-x'))).toBe(
      'group_operation_conflict'
    )
    // orca kind is inferred from the canonical id shape when omitted.
    const orcaId = `1700000000005-${'d'.repeat(32)}`
    store.bindGroupOperation(orcaId, 'grp-1', 'trig-orca', null)
    expect(store.findGroupOperation(orcaId)?.operation_id_kind).toBe('orca')
    // bind can attach a turn later.
    store.bindGroupOperation(orcaId, 'grp-1', 'trig-orca', 'turn-orca', 'orca')
    expect(store.findGroupOperation(orcaId)?.turn_id).toBe('turn-orca')
    store.markGroupOperationIndeterminate(orcaId)
    expect(store.findGroupOperation(orcaId)?.state).toBe('indeterminate')
  })

  it('beginTurnStepRecorded allocates reply_order once per step and re-entry is idempotent (I-11)', () => {
    const dir = makeDir()
    const store = makeStore(dir)
    store.init()
    store.createGroupTurnRecorded(baseTurnInput() as never)
    const step1 = store.beginTurnStepRecorded(CANONICAL_OP, 1, 'cat-a')
    expect(step1.state).toBe('prepared')
    expect(isSafeOrderValue(step1.reply_order)).toBe(true)
    const intent1 = store.getReplyIntent(CANONICAL_OP, 1)
    expect(intent1?.reply_order).toBe(step1.reply_order)
    expect(intent1?.session_id).toBe('cat-a')
    expect(intent1?.ended_at).toBe(0)
    const countBefore = store.listReplyIntents().length

    const again = store.beginTurnStepRecorded(CANONICAL_OP, 1, 'cat-a')
    expect(again.reply_order).toBe(step1.reply_order)
    expect(store.listReplyIntents()).toHaveLength(countBefore)

    const step2 = store.beginTurnStepRecorded(CANONICAL_OP, 2, 'cat-b')
    expect(Number(step2.reply_order)).toBeGreaterThan(Number(step1.reply_order))
    expect(store.listReplyIntents()).toHaveLength(countBefore + 1)
    const turn = store.getGroupTurn(CANONICAL_OP)
    expect(turn?.reply_order).toBe(step1.reply_order)
    expect(turn?.current_step).toBe(2)
    // Legacy beginTurnStep overload delegates and preserves the same behavior.
    const legacyStep = store.beginTurnStep(CANONICAL_OP, 3, 'cat-c')
    expect(Number(legacyStep.reply_order)).toBeGreaterThan(Number(step2.reply_order))
  })

  it('commitPostedReplyRecorded persists reply_tie, posted row, ops + intent ended_at idempotently', () => {
    const dir = makeDir()
    const store = makeStore(dir)
    store.init()
    store.createGroupTurnRecorded(baseTurnInput() as never)
    const step1 = store.beginTurnStepRecorded(CANONICAL_OP, 1, 'cat-a')
    const step2 = store.beginTurnStepRecorded(CANONICAL_OP, 2, 'cat-b')
    store.markStepState(CANONICAL_OP, 1, 'run_started', { runId: 'r1' })
    store.markStepState(CANONICAL_OP, 1, 'run_completed', { replyText: 'reply 1', replyHash: 'h1' })
    store.markStepState(CANONICAL_OP, 1, 'post_pending', { replyText: 'reply 1', replyHash: 'h1' })
    expect(store.claimGroupDispatch(step1.operation_key, CANONICAL_OP, 'cat-a')).toBe(true)

    const committed1 = store.commitPostedReplyRecorded({
      operationKey: step1.operation_key,
      messageId: 'posted-msg-1',
      groupId: 'grp-1',
      turnId: CANONICAL_OP,
      catId: 'cat-a',
      stepIndex: 1,
      excerpt: 'reply 1',
      replyQuotedJson: '[[0,3]]',
    })
    expect(committed1.created).toBe(true)
    expect(isSafeOrderValue(committed1.replyTie)).toBe(true)
    expect(committed1.posted.message_id).toBe('posted-msg-1')
    expect(committed1.posted.reply_order).toBe(step1.reply_order)
    expect(committed1.posted.turn_excerpt).toBe('reply 1')
    expect(committed1.posted.reply_quoted_json).toBe('[[0,3]]')
    expect(committed1.posted.outcome).toBe('posted')

    const step1After = store.getTurnStep(CANONICAL_OP, 1)
    expect(step1After?.state).toBe('posted')
    expect(step1After?.posted_message_id).toBe('posted-msg-1')
    expect(step1After?.reply_tie).toBe(committed1.replyTie)
    expect(step1After?.reply_quoted_json).toBe('[[0,3]]')
    expect(store.getReplyIntent(CANONICAL_OP, 1)?.ended_at).toBeGreaterThan(0)
    expect(store.findGroupOperation(CANONICAL_OP)?.state).toBe('posted')
    expect(store.findGroupOperation(CANONICAL_OP)?.message_id).toBe('posted-msg-1')
    expect(store.getGroupTurn(CANONICAL_OP)?.last_reply_tie).toBe(committed1.replyTie)
    // dispatch log updated in the same transaction
    const raw = rawOpen(dir)
    try {
      expect(
        rawGet<{ message_id: string }>(raw, 'SELECT message_id FROM group_dispatch_log WHERE operation_key = ?', step1.operation_key)
          ?.message_id
      ).toBe('posted-msg-1')
    } finally {
      raw.close()
    }

    // Idempotent re-entry (same operation key) returns existing row, no new tie/count.
    const dup = store.commitPostedReplyRecorded({
      operationKey: step1.operation_key,
      messageId: 'posted-msg-1',
      groupId: 'grp-1',
      turnId: CANONICAL_OP,
      catId: 'cat-a',
      stepIndex: 1,
    })
    expect(dup.created).toBe(false)
    expect(dup.replyTie).toBe(committed1.replyTie)
    expect(store.listPostedReplies('grp-1')).toHaveLength(1)

    // Same message_id under another operation key is also idempotent (message recorded once).
    const dupMessage = store.commitPostedReplyRecorded({
      operationKey: 'other-op-key',
      messageId: 'posted-msg-1',
      groupId: 'grp-1',
      turnId: CANONICAL_OP,
      catId: 'cat-a',
      stepIndex: 1,
    })
    expect(dupMessage.created).toBe(false)
    expect(dupMessage.replyTie).toBe(committed1.replyTie)
    expect(store.listPostedReplies('grp-1')).toHaveLength(1)

    store.markStepState(CANONICAL_OP, 2, 'run_started')
    store.markStepState(CANONICAL_OP, 2, 'run_completed', { replyText: 'reply 2' })
    store.markStepState(CANONICAL_OP, 2, 'post_pending', { replyText: 'reply 2' })
    expect(store.claimGroupDispatch(step2.operation_key, CANONICAL_OP, 'cat-b')).toBe(true)
    const committed2 = store.commitPostedReplyRecorded({
      operationKey: step2.operation_key,
      messageId: 'posted-msg-2',
      groupId: 'grp-1',
      turnId: CANONICAL_OP,
      catId: 'cat-b',
      stepIndex: 2,
      excerpt: 'reply 2',
    })
    expect(committed2.replyTie).toBeGreaterThan(committed1.replyTie)
    const postedList = store.listPostedReplies('grp-1')
    expect(postedList.map(p => p.reply_tie)).toEqual([committed1.replyTie, committed2.replyTie])
    expect(postedList.map(p => p.operation_key)).toEqual([step1.operation_key, step2.operation_key])
    expect(store.getGroupTurn(CANONICAL_OP)?.last_reply_tie).toBe(committed2.replyTie)
    expect(store.getPostedReplyByOperationKey(step2.operation_key)?.message_id).toBe('posted-msg-2')
  })

  it('appendSteerToActiveStep and markSteerFallback persist steer state with guards', () => {
    const dir = makeDir()
    const store = makeStore(dir)
    store.init()
    store.createGroupTurnRecorded(baseTurnInput({ status: 'running' }) as never)
    store.beginTurnStepRecorded(CANONICAL_OP, 1, 'cat-a')
    expect(store.appendSteerToActiveStep('grp-1', 'cat-a', CANONICAL_OP, 1, { messageId: 's1', text: 'one' })).toBe(true)
    expect(store.appendSteerToActiveStep('grp-1', 'cat-a', CANONICAL_OP, 1, { message_id: 's2', body: 'two' })).toBe(true)
    const step = store.getTurnStep(CANONICAL_OP, 1)
    expect(JSON.parse(step?.steer_messages_json ?? '[]')).toHaveLength(2)
    // Wrong group / cat / step are rejected.
    expect(store.appendSteerToActiveStep('grp-other', 'cat-a', CANONICAL_OP, 1, { text: 'x' })).toBe(false)
    expect(store.appendSteerToActiveStep('grp-1', 'cat-b', CANONICAL_OP, 1, { text: 'x' })).toBe(false)
    expect(store.appendSteerToActiveStep('grp-1', 'cat-a', CANONICAL_OP, 9, { text: 'x' })).toBe(false)
    // Terminal step rejects steer.
    store.markStepFailed(CANONICAL_OP, 1, 'dead')
    expect(store.appendSteerToActiveStep('grp-1', 'cat-a', CANONICAL_OP, 1, { text: 'late' })).toBe(false)

    store.markSteerFallback(CANONICAL_OP, 'no_active_turn')
    expect(store.getGroupTurn(CANONICAL_OP)?.steer_fallback).toBe('no_active_turn')
    store.markSteerFallback(CANONICAL_OP, 'deferred_to_queue')
    expect(store.getGroupTurn(CANONICAL_OP)?.steer_fallback).toBe('deferred_to_queue')
    expect(() => store.markSteerFallback(CANONICAL_OP, 'bogus')).toThrow()
  })
})

describe('group_pending verdicts and crash recovery (recoverGroupState / judgePending)', () => {
  const storeDirs = new WeakMap<CatsHostMetaStore, string>()

  function prepareResumableStore(): CatsHostMetaStore {
    const dir = makeDir()
    const store = makeStore(dir)
    storeDirs.set(store, dir)
    store.init()
    store.setGroupRelayPrefs({ group_id: 'grp-rec', relay_mode: 'all_bots', max_steps: 4 })
    return store
  }

  function createResumable(store: CatsHostMetaStore, opId: string, overrides: Record<string, unknown> = {}) {
    return store.createGroupTurnRecorded(
      baseTurnInput({
        operationId: opId,
        operationKind: 'legacy',
        groupId: 'grp-rec',
        triggerMessageId: `trig-${opId}`,
        status: 'running',
        targetCatIds: ['cat-a'],
        context: { v: 1, messageText: 'resume me', relayMode: 'all_bots', targetCatIds: ['cat-a'], triggerMessageId: `trig-${opId}` },
        ...overrides,
      }) as never
    )
  }

  it('launch: zero-step and prepared-only turns stay running with pending kept; recovery is idempotent', () => {
    const store = prepareResumableStore()
    createResumable(store, 'op-launch-0')
    const turn2 = createResumable(store, 'op-launch-prepared').turn
    const step = store.beginTurnStepRecorded(turn2.turn_id, 1, 'cat-a')
    expect(store.claimGroupDispatch(step.operation_key, turn2.turn_id, 'cat-a')).toBe(true)

    const pending = store.listPendingGroupOperations()
    expect(pending).toHaveLength(2)
    for (const p of pending) expect(store.judgePending(p)).toBe('launch')

    const report1 = store.recoverGroupState()
    expect(report1.launch.map(l => l.operation_id).sort()).toEqual(['op-launch-0', 'op-launch-prepared'])
    expect(report1.settled).toBe(0)
    expect(report1.strand).toBe(0)
    expect(report1.unverifiable).toBe(0)
    expect(store.listPendingGroupOperations()).toHaveLength(2)
    const t2 = store.getGroupTurn(turn2.turn_id)
    expect(t2?.status).toBe('running')
    expect(store.getTurnStep(turn2.turn_id, 1)?.state).toBe('prepared')
    // prepared step's uncommitted dispatch claim is retained on launch (not released).
    expect(store.claimGroupDispatch(step.operation_key, turn2.turn_id, 'cat-a')).toBe(false)

    const report2 = store.recoverGroupState()
    expect(report2.launch.map(l => l.operation_id).sort()).toEqual(['op-launch-0', 'op-launch-prepared'])
    expect(report2.settled + report2.strand + report2.unverifiable + report2.legacyRecovered).toBe(0)
  })

  it('settled: completed turn, all-posted turn, and R-06 post_pending with dispatch message_id', () => {
    const store = prepareResumableStore()

    // R-09: pending row survived a turn already marked completed; ops message backfilled from posted step.
    const t1 = createResumable(store, 'op-settled-done').turn
    const s1 = store.beginTurnStepRecorded(t1.turn_id, 1, 'cat-a')
    store.markStepState(t1.turn_id, 1, 'run_started')
    store.markStepState(t1.turn_id, 1, 'run_completed', { replyText: 'done' })
    store.markStepState(t1.turn_id, 1, 'post_pending', { replyText: 'done' })
    store.commitPostedReplyRecorded({
      operationKey: s1.operation_key,
      messageId: 'msg-settled-1',
      groupId: 'grp-rec',
      turnId: t1.turn_id,
      catId: 'cat-a',
      stepIndex: 1,
    })
    store.finishGroupTurnRecorded(t1.turn_id, 'completed', null)
    expect(store.listPendingGroupOperations().find(p => p.operation_id === 'op-settled-done')).toBeUndefined()
    store.insertPendingGroupOperation('op-settled-done', 'grp-rec', t1.turn_id, JSON.stringify({ v: 1, messageText: 'resume me' }))

    // R-10: all steps posted but turn still running.
    const t2 = createResumable(store, 'op-settled-running').turn
    const s2 = store.beginTurnStepRecorded(t2.turn_id, 1, 'cat-a')
    store.markStepState(t2.turn_id, 1, 'run_started')
    store.markStepState(t2.turn_id, 1, 'run_completed', { replyText: 'posted' })
    store.markStepState(t2.turn_id, 1, 'post_pending', { replyText: 'posted' })
    store.commitPostedReplyRecorded({
      operationKey: s2.operation_key,
      messageId: 'msg-settled-2',
      groupId: 'grp-rec',
      turnId: t2.turn_id,
      catId: 'cat-a',
      stepIndex: 1,
    })

    // R-06: post_pending step whose dispatch claim already has message_id (response persisted, commit lost).
    const t3 = createResumable(store, 'op-settled-r06').turn
    const s3 = store.beginTurnStepRecorded(t3.turn_id, 1, 'cat-a')
    store.markStepState(t3.turn_id, 1, 'run_started')
    store.markStepState(t3.turn_id, 1, 'run_completed', { replyText: 'r06 reply', replyHash: 'hash-r06' })
    store.markStepState(t3.turn_id, 1, 'post_pending', { replyText: 'r06 reply', replyHash: 'hash-r06' })
    expect(store.claimGroupDispatch(s3.operation_key, t3.turn_id, 'cat-a')).toBe(true)
    expect(store.markGroupDispatchDone(s3.operation_key, 'msg-r06')).toBe(true)

    const pendings = store.listPendingGroupOperations()
    for (const p of pendings) expect(store.judgePending(p)).toBe('settled')

    const report = store.recoverGroupState()
    expect(report.settled).toBe(3)
    expect(report.unverifiable).toBe(0)
    expect(store.listPendingGroupOperations()).toHaveLength(0)
    expect(store.getGroupTurn(t1.turn_id)?.status).toBe('completed')
    expect(store.getGroupTurn(t2.turn_id)?.status).toBe('completed')
    expect(store.getGroupTurn(t2.turn_id)?.error).toBeNull()
    expect(store.getGroupTurn(t3.turn_id)?.status).toBe('completed')

    const r06Step = store.getTurnStep(t3.turn_id, 1)
    expect(r06Step?.state).toBe('posted')
    expect(r06Step?.posted_message_id).toBe('msg-r06')
    expect(r06Step?.reply_text).toBe('r06 reply')
    const r06Posted = store.getPostedReplyByOperationKey(s3.operation_key)
    expect(r06Posted?.message_id).toBe('msg-r06')
    expect(isSafeOrderValue(r06Posted?.reply_tie)).toBe(true)
    expect(store.findGroupOperation('op-settled-r06')?.state).toBe('posted')
    expect(store.findGroupOperation('op-settled-r06')?.message_id).toBe('msg-r06')
    // Never re-claimed / re-posted.
    expect(store.claimGroupDispatch(s3.operation_key, t3.turn_id, 'cat-a')).toBe(false)

    const second = store.recoverGroupState()
    expect(second.settled + second.strand + second.unverifiable + second.legacyRecovered).toBe(0)
  })

  it('unverifiable: in-flight steps become indeterminate, turn interrupted, claims kept, pending removed', () => {
    const store = prepareResumableStore()
    const turn = createResumable(store, 'op-unverifiable').turn
    const step = store.beginTurnStepRecorded(turn.turn_id, 1, 'cat-a')
    store.markStepState(turn.turn_id, 1, 'run_started', { runId: 'run-1' })
    store.markStepState(turn.turn_id, 1, 'run_completed', { replyText: 'maybe posted', replyHash: 'hash-1' })
    const postPending = store.markStepState(turn.turn_id, 1, 'post_pending', { replyText: 'maybe posted', replyHash: 'hash-1' })
    expect(postPending?.state).toBe('post_pending')
    expect(store.claimGroupDispatch(step.operation_key, turn.turn_id, 'cat-a')).toBe(true)

    expect(store.judgePending(store.listPendingGroupOperations()[0])).toBe('unverifiable')
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    try {
      const report = store.recoverGroupState()
      expect(report.unverifiable).toBe(1)
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('unverified delivery'))
    } finally {
      warn.mockRestore()
    }

    const after = store.getTurnStep(turn.turn_id, 1)
    expect(after?.state).toBe('indeterminate')
    expect(after?.error).toContain('Host restarted while group step was in flight')
    expect(after?.reply_text).toBe('maybe posted')
    expect(after?.reply_hash).toBe('hash-1')
    expect(store.getGroupTurn(turn.turn_id)?.status).toBe('interrupted')
    expect(store.getGroupTurn(turn.turn_id)?.error).toBe('group_delivery_unverifiable')
    expect(store.listPendingGroupOperations()).toHaveLength(0)
    expect(store.findGroupOperation('op-unverifiable')?.state).toBe('indeterminate')
    expect(store.listPostedReplies('grp-rec')).toHaveLength(0)
    // Uncommitted claim is retained, never released or re-claimed.
    expect(store.claimGroupDispatch(step.operation_key, turn.turn_id, 'cat-a')).toBe(false)
    const raw = rawOpen(storeDirs.get(store)!)
    try {
      expect(
        rawGet(raw, 'SELECT 1 AS f FROM group_dispatch_log WHERE operation_key = ?', step.operation_key)?.f
      ).toBe(1)
    } finally {
      raw.close()
    }
  })

  it('strand: missing turn, terminal turn, deadline expired, relay off, corrupt context', () => {
    const store = prepareResumableStore()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    try {
      // Missing turn → orphan + warn
      store.bindGroupOperation('op-ghost', 'grp-rec', 'trig-ghost', 'turn-ghost', 'legacy')
      store.insertPendingGroupOperation('op-ghost', 'grp-rec', 'turn-ghost', JSON.stringify({ v: 1, messageText: 'x' }))
      const ghostPending = store.listPendingGroupOperations().find(p => p.operation_id === 'op-ghost')!
      expect(store.judgePending(ghostPending)).toBe('strand')

      // Terminal failed turn with re-inserted pending
      const term = createResumable(store, 'op-terminal').turn
      store.finishGroupTurnRecorded(term.turn_id, 'failed', 'model boom')
      store.insertPendingGroupOperation('op-terminal', 'grp-rec', term.turn_id, JSON.stringify({ v: 1, messageText: 'x' }))

      // Deadline expired with prepared step
      const expired = createResumable(store, 'op-expired', {
        deadlineAt: new Date(Date.now() - 5_000).toISOString(),
      }).turn
      store.beginTurnStepRecorded(expired.turn_id, 1, 'cat-a')

      // Relay off (prefs changed after turn creation)
      const off = createResumable(store, 'op-off').turn
      store.beginTurnStepRecorded(off.turn_id, 1, 'cat-a')

      // Corrupt context JSON (prepared only)
      const corrupt = createResumable(store, 'op-corrupt').turn
      store.beginTurnStepRecorded(corrupt.turn_id, 1, 'cat-a')
      store.insertPendingGroupOperation('op-corrupt', 'grp-rec', corrupt.turn_id, '{not-json')

      // Missing messageText in context
      const noText = createResumable(store, 'op-notext').turn
      store.beginTurnStepRecorded(noText.turn_id, 1, 'cat-a')
      store.insertPendingGroupOperation('op-notext', 'grp-rec', noText.turn_id, JSON.stringify({ v: 1 }))

      // Confirm relay-off verdict before recovering the rest.
      store.setGroupRelayPrefs({ group_id: 'grp-rec', relay_mode: 'off' })
      expect(store.judgePending(store.listPendingGroupOperations().find(p => p.operation_id === 'op-off')!)).toBe(
        'strand'
      )

      // Restore relay for the remaining cases first so op-corrupt/op-notext/op-expired hit their own branches.
      store.setGroupRelayPrefs({ group_id: 'grp-rec', relay_mode: 'all_bots' })
      expect(store.judgePending(store.listPendingGroupOperations().find(p => p.operation_id === 'op-expired')!)).toBe(
        'strand'
      )
      expect(store.judgePending(store.listPendingGroupOperations().find(p => p.operation_id === 'op-corrupt')!)).toBe(
        'strand'
      )
      expect(store.judgePending(store.listPendingGroupOperations().find(p => p.operation_id === 'op-notext')!)).toBe(
        'strand'
      )
      store.setGroupRelayPrefs({ group_id: 'grp-rec', relay_mode: 'off' })

      const report = store.recoverGroupState()
      expect(report.strand).toBe(6)
      expect(report.launch).toHaveLength(0)
      expect(store.listPendingGroupOperations()).toHaveLength(0)
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('group_pending_orphan'))

      expect(store.findGroupOperation('op-ghost')?.state).toBe('orphan')
      expect(store.getGroupTurn(term.turn_id)?.status).toBe('failed')
      expect(store.getGroupTurn(term.turn_id)?.error).toBe('model boom')
      expect(store.findGroupOperation('op-terminal')?.state).toBe('orphan')

      expect(store.getGroupTurn(expired.turn_id)?.status).toBe('interrupted')
      expect(store.getGroupTurn(expired.turn_id)?.error).toBe('group_turn_deadline_expired')
      for (const opId of ['op-off', 'op-corrupt', 'op-notext']) {
        expect(store.findGroupOperation(opId)?.turn_id).toBeTruthy()
      }
      expect(store.getGroupTurn(off.turn_id)?.status).toBe('interrupted')
      expect(store.getGroupTurn(off.turn_id)?.error).toBe('group_turn_resume_unavailable')
      expect(store.getGroupTurn(corrupt.turn_id)?.status).toBe('interrupted')
      expect(store.getGroupTurn(corrupt.turn_id)?.error).toBe('group_turn_resume_unavailable')
      expect(store.getGroupTurn(noText.turn_id)?.status).toBe('interrupted')
      expect(store.getGroupTurn(noText.turn_id)?.error).toBe('group_turn_resume_unavailable')

      const second = store.recoverGroupState()
      expect(second.settled + second.strand + second.unverifiable + second.legacyRecovered).toBe(0)
    } finally {
      warn.mockRestore()
    }
  })

  it('launch resumes mixed prepared+posted turns without touching posted steps', () => {
    const store = prepareResumableStore()
    const turn = createResumable(store, 'op-mixed').turn
    const s1 = store.beginTurnStepRecorded(turn.turn_id, 1, 'cat-a')
    store.markStepState(turn.turn_id, 1, 'run_started')
    store.commitPostedReplyRecorded({
      operationKey: s1.operation_key,
      messageId: 'msg-mixed-1',
      groupId: 'grp-rec',
      turnId: turn.turn_id,
      catId: 'cat-a',
      stepIndex: 1,
    })
    // Note: second step is prepared, and step 1 is posted => resumable.
    store.beginTurnStepRecorded(turn.turn_id, 2, 'cat-b')
    // Second step's operation key is not committed; first step is already posted (no pending intent for the second? both in same turn).
    const p = store.listPendingGroupOperations().find(item => item.operation_id === 'op-mixed')!
    expect(store.judgePending(p)).toBe('launch')
    const report = store.recoverGroupState()
    expect(report.launch.map(l => l.operation_id)).toEqual(['op-mixed'])
    expect(store.listPendingGroupOperations()).toHaveLength(1)
    expect(store.getTurnStep(turn.turn_id, 1)?.state).toBe('posted')
    expect(store.getTurnStep(turn.turn_id, 2)?.state).toBe('prepared')
  })

  it('finishGroupTurnRecorded and markTurnUnverifiableRecorded delete pending rows', () => {
    const store = prepareResumableStore()
    const t1 = createResumable(store, 'op-finish').turn
    expect(store.listPendingGroupOperations()).toHaveLength(1)
    store.finishGroupTurnRecorded(t1.turn_id, 'cancelled', 'user cancelled')
    expect(store.listPendingGroupOperations()).toHaveLength(0)
    expect(store.getGroupTurn(t1.turn_id)?.status).toBe('cancelled')

    const t2 = createResumable(store, 'op-unverifiable-api', { status: 'running' }).turn
    const s2 = store.beginTurnStepRecorded(t2.turn_id, 1, 'cat-a')
    store.markStepState(t2.turn_id, 1, 'run_started', { runId: 'r' })
    expect(store.claimGroupDispatch(s2.operation_key, t2.turn_id, 'cat-a')).toBe(true)
    store.markTurnUnverifiableRecorded(t2.turn_id, 'fatal boom')
    expect(store.getTurnStep(t2.turn_id, 1)?.state).toBe('indeterminate')
    expect(store.getGroupTurn(t2.turn_id)?.status).toBe('interrupted')
    expect(store.getGroupTurn(t2.turn_id)?.error).toBe('group_delivery_unverifiable')
    expect(store.findGroupOperation('op-unverifiable-api')?.state).toBe('indeterminate')
    expect(store.listPendingGroupOperations()).toHaveLength(0)
    expect(store.claimGroupDispatch(s2.operation_key, t2.turn_id, 'cat-a')).toBe(false)
  })

  it('legacy turns without pending rows still recover through the compatible shell', () => {
    const store = prepareResumableStore()
    // Legacy turn created through the old API (no pending row, no operation ledger).
    store.createGroupTurnIfAbsent({
      turnId: 'legacy-running',
      groupId: 'grp-rec',
      triggerMessageId: 'trig-legacy-running',
      relayMode: 'all_bots',
      memberSnapshot: [],
      targetCatIds: ['cat-a'],
      maxSteps: 4,
      status: 'running',
      deadlineAt: new Date(Date.now() + 60_000).toISOString(),
    })
    store.beginTurnStep('legacy-running', 1, 'cat-a')
    store.markStepState('legacy-running', 1, 'run_started', { runId: 'old' })
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    try {
      expect(store.recoverInterruptedGroupTurns()).toBe(1)
      expect(store.recoverInterruptedGroupTurns()).toBe(0)
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('1 interrupted group turn(s)'))
    } finally {
      warn.mockRestore()
    }
    expect(store.getGroupTurn('legacy-running')?.status).toBe('interrupted')
    expect(store.getTurnStep('legacy-running', 1)?.state).toBe('indeterminate')
  })
})

describe('read-only downgrade (write floor) for P0C group methods', () => {
  it('all new write methods throw host_meta_read_only first and leave the DB untouched', () => {
    const dir = makeDir()
    createHigherVersionDb(dir, 3, 3)
    const before = rawOpen(dir)
    const beforeMeta = JSON.stringify(rawQuery(before, 'SELECT * FROM schema_meta'))
    const beforeTables = tableNames(before)
    before.close()

    const store = makeStore(dir)
    store.init()
    expect(store.isReadOnly()).toBe(true)
    expect(store.getSchemaVersion()).toBe(3)
    expect(store.getSchemaMeta()).toEqual({ version: 3, minWriterVersion: 3 })

    const calls: Array<[string, () => unknown]> = [
      ['bindGroupOperation', () => store.bindGroupOperation('op', 'g', 't', 'turn')],
      ['markGroupOperationIndeterminate', () => store.markGroupOperationIndeterminate('op')],
      ['createGroupTurnRecorded', () => store.createGroupTurnRecorded({} as never)],
      ['finishGroupTurnRecorded', () => store.finishGroupTurnRecorded('turn', 'completed')],
      ['markTurnUnverifiableRecorded', () => store.markTurnUnverifiableRecorded('turn', 'err')],
      ['beginTurnStepRecorded', () => store.beginTurnStepRecorded('turn', 1, 'cat')],
      ['commitPostedReplyRecorded', () => store.commitPostedReplyRecorded({} as never)],
      ['markGroupDispatchDoneRecorded', () => store.markGroupDispatchDoneRecorded('key', 'msg')],
      ['insertPendingGroupOperation', () => store.insertPendingGroupOperation('op', 'g', 'turn', '{}')],
      ['deletePendingGroupOperations', () => store.deletePendingGroupOperations(['op'])],
      ['appendSteerToActiveStep', () => store.appendSteerToActiveStep('g', 'cat', 'turn', 1, { text: 'x' })],
      ['markSteerFallback', () => store.markSteerFallback('turn', 'no_active_turn')],
      ['allocateReplyOrder', () => store.allocateReplyOrder()],
      ['allocateReplyTie', () => store.allocateReplyTie()],
      ['rebaseReplyOrders', () => store.rebaseReplyOrders(1000)],
      ['recoverGroupState', () => store.recoverGroupState()],
      ['recoverInterruptedGroupTurns', () => store.recoverInterruptedGroupTurns()],
    ]
    for (const [name, fn] of calls) {
      let caught: unknown = null
      try {
        fn()
      } catch (err) {
        caught = err
      }
      expect(caught, `${name} should throw`).toBeInstanceOf(HostMetaReadOnlyError)
      expect((caught as HostMetaError).code, `${name} code`).toBe('host_meta_read_only')
    }

    const after = rawOpen(dir)
    try {
      expect(JSON.stringify(rawQuery(after, 'SELECT * FROM schema_meta'))).toBe(beforeMeta)
      expect(tableNames(after)).toEqual(beforeTables)
      expect(tableNames(after)).not.toContain('group_pending')
      expect(tableNames(after)).not.toContain('group_operations')
    } finally {
      after.close()
    }
  })
})