import { afterEach, describe, expect, it } from 'vitest'
import { DatabaseSync } from 'node:sqlite'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import {
  CatsHostMetaStore,
  HOST_META_SCHEMA_VERSION,
  HostMetaError,
  HostMetaReadOnlyError,
} from '../../src/main/cats/CatsHostMetaStore'

const tempDirs: string[] = []
const stores: CatsHostMetaStore[] = []

function makeDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'cats-host-meta-wave5c-'))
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

function rawRun(db: DatabaseSync, sql: string, ...params: unknown[]): void {
  db.prepare(sql).run(...(params as never[]))
}

function tableNames(db: DatabaseSync): string[] {
  return rawQuery<{ name: string }>(db, "SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").map(
    r => r.name
  )
}

function columnNames(db: DatabaseSync, table: string): string[] {
  return rawQuery<{ name: string }>(db, `PRAGMA table_info(${table})`).map(r => r.name)
}

function readStepAuditCell(
  dir: string,
  turnId: string,
  stepIndex: number
): { prompt_meta_json: unknown; answered_in_turn_json: unknown; updated_at: number } {
  const db = rawOpen(dir)
  try {
    const row = rawGet<{ prompt_meta_json: unknown; answered_in_turn_json: unknown; updated_at: number }>(
      db,
      'SELECT prompt_meta_json, answered_in_turn_json, updated_at FROM group_turn_steps WHERE turn_id = ? AND step_index = ?',
      turnId,
      stepIndex
    )
    if (!row) throw new Error('step row missing')
    return row
  } finally {
    db.close()
  }
}

/** Pre-Wave-5 cat_meta (no permission_mode) + legacy F3 group tables with one posted step. */
function createLegacyTables(dir: string): void {
  const db = rawOpen(dir)
  try {
    db.exec(`
      CREATE TABLE cat_meta (
        cat_id TEXT PRIMARY KEY,
        avatar_hash TEXT,
        template_id TEXT,
        template_version TEXT,
        soul_pending INTEGER NOT NULL DEFAULT 0,
        metadata_pending INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL
      );
      INSERT INTO cat_meta (cat_id, avatar_hash, template_id, template_version, soul_pending, metadata_pending, updated_at)
        VALUES ('cat_old_1', NULL, 'tpl_a', '1.0.0', 1, 0, '2026-01-01T00:00:00.000Z'),
               ('cat_old_2', 'abc', NULL, NULL, 0, 1, '2026-01-02T00:00:00.000Z');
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
      INSERT INTO group_turns (
        turn_id, operation_id, group_id, trigger_message_id, relay_mode, member_snapshot_json,
        target_cat_ids_json, current_step, max_steps, status, deadline_at, created_at, updated_at
      ) VALUES (
        't_old_1', 'op_old_1', 'grp_old', 'msg_trigger_old', 'mentions_only', '[]',
        '["cat_old_1"]', 1, 4, 'completed', '2026-01-01T00:05:00.000Z',
        '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:01.000Z'
      );
      INSERT INTO group_turn_steps (
        turn_id, step_index, cat_id, operation_key, state, reply_text, reply_hash, posted_message_id, updated_at
      ) VALUES (
        't_old_1', 1, 'cat_old_1', 't_old_1:1:cat_old_1', 'posted', 'old reply', 'hash_old', 'msg_old_1', 1700000000000
      );
    `)
  } finally {
    db.close()
  }
}

/** Version 1 = legacy DB without schema_meta. */
function createVersion1Db(dir: string): void {
  createLegacyTables(dir)
}

/** Version 2 DB written before Wave 5: schema_meta says (2,2) but cat_meta lacks permission_mode. */
function createVersion2Db(dir: string): void {
  createLegacyTables(dir)
  const db = rawOpen(dir)
  try {
    db.exec(`
      CREATE TABLE schema_meta (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        version INTEGER NOT NULL,
        min_writer_version INTEGER NOT NULL,
        updated_at TEXT NOT NULL
      );
      INSERT INTO schema_meta (id, version, min_writer_version, updated_at)
        VALUES (1, 2, 2, '2026-01-01T00:00:00.000Z');
    `)
  } finally {
    db.close()
  }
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
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('B-META-C: cat_meta.permission_mode migration + accessors', () => {
  it('fresh DB gets nullable permission_mode and round-trips five-tier / legacy / illegal values verbatim', () => {
    const dir = makeDir()
    const store = makeStore(dir)
    store.init()
    expect(store.getSchemaVersion()).toBe(HOST_META_SCHEMA_VERSION)
    expect(store.getSchemaMeta()).toEqual({ version: 2, minWriterVersion: 2 })
    {
      const inspect = rawOpen(dir)
      try {
        expect(columnNames(inspect, 'cat_meta')).toContain('permission_mode')
      } finally {
        inspect.close()
      }
    }

    expect(store.getCatPermissionMode('cat_missing')).toBeNull()
    store.upsertCatMeta({ cat_id: 'cat_a', template_id: 'tpl_x' })
    expect(store.getCatPermissionMode('cat_a')).toBeNull()
    expect(store.getCatMeta('cat_a')?.template_id).toBe('tpl_x')

    for (const mode of ['own', 'ask', 'accept-edits', 'auto', 'full-access', 'read_only', 'controlled', 'workspace_write']) {
      expect(store.setCatPermissionMode('cat_a', mode)).toBe(true)
      expect(store.getCatPermissionMode('cat_a')).toBe(mode)
    }

    // null clears back to inherit.
    expect(store.setCatPermissionMode('cat_a', null)).toBe(true)
    expect(store.getCatPermissionMode('cat_a')).toBeNull()

    // Store persists TEXT verbatim: illegal / padded values are NOT silently normalized or downgraded.
    for (const rawValue of ['bogus-mode', ' auto ', 'AUTO', '']) {
      expect(store.setCatPermissionMode('cat_a', rawValue)).toBe(true)
      expect(store.getCatPermissionMode('cat_a')).toBe(rawValue)
      expect(readStepAuditCellCatMode(dir, 'cat_a')).toBe(rawValue)
    }

    // Wrong JS types are rejected instead of being coerced.
    expect(store.setCatPermissionMode('cat_a', 'AUTO')).toBe(true)
    expect(() => store.setCatPermissionMode('cat_a', 123 as never)).toThrow(/string or null/)
    expect(() => store.setCatPermissionMode('cat_a', undefined as never)).toThrow(/string or null/)
    expect(store.getCatPermissionMode('cat_a')).toBe('AUTO')

    // Missing cat row: no implicit row creation.
    expect(store.setCatPermissionMode('cat_absent', 'auto')).toBe(false)
    expect(store.getCatMeta('cat_absent')).toBeNull()
    const db = rawOpen(dir)
    try {
      expect(rawGet<{ c: number }>(db, 'SELECT COUNT(*) AS c FROM cat_meta')?.c).toBe(1)
      expect(rawGet<{ permission_mode: unknown }>(db, "SELECT permission_mode FROM cat_meta WHERE cat_id = 'cat_a'")?.permission_mode).toBe('AUTO')
    } finally {
      db.close()
    }

    // Existing cat record readers stay backward compatible (no extra keys on CatMetaRecord).
    expect(Object.keys(store.getCatMeta('cat_a') ?? {}).sort()).toEqual([
      'avatar_hash',
      'cat_id',
      'metadata_pending',
      'soul_pending',
      'template_id',
      'template_version',
      'updated_at',
    ])
    store.close()

    const reopened = makeStore(dir)
    reopened.init()
    expect(reopened.getCatPermissionMode('cat_a')).toBe('AUTO')
  })

  it('upgrades a version 1 legacy DB: column + step audit columns added, old cat/turn/step rows intact', () => {
    const dir = makeDir()
    createVersion1Db(dir)
    const store = makeStore(dir)
    store.init()
    expect(store.isReadOnly()).toBe(false)
    expect(store.getSchemaMeta()).toEqual({ version: 2, minWriterVersion: 2 })

    const db = rawOpen(dir)
    try {
      const catCols = columnNames(db, 'cat_meta')
      expect(catCols).toContain('permission_mode')
      expect(catCols.length).toBe(8)
      const stepCols = columnNames(db, 'group_turn_steps')
      for (const col of ['prompt_meta_json', 'answered_in_turn_json', 'steer_messages_json', 'reply_quoted_json', 'reply_order', 'reply_tie']) {
        expect(stepCols).toContain(col)
      }
      const cats = rawQuery<Record<string, unknown>>(db, 'SELECT * FROM cat_meta ORDER BY cat_id')
      expect(cats.map(c => c.cat_id)).toEqual(['cat_old_1', 'cat_old_2'])
      expect(cats[0]).toMatchObject({
        avatar_hash: null,
        template_id: 'tpl_a',
        template_version: '1.0.0',
        soul_pending: 1,
        metadata_pending: 0,
        permission_mode: null,
      })
      expect(cats[1]).toMatchObject({ avatar_hash: 'abc', metadata_pending: 1, permission_mode: null })
      const step = rawGet<Record<string, unknown>>(
        db,
        "SELECT * FROM group_turn_steps WHERE turn_id = 't_old_1' AND step_index = 1"
      )
      expect(step).toMatchObject({
        cat_id: 'cat_old_1',
        state: 'posted',
        reply_text: 'old reply',
        reply_hash: 'hash_old',
        posted_message_id: 'msg_old_1',
        prompt_meta_json: null,
        answered_in_turn_json: null,
      })
    } finally {
      db.close()
    }

    // Old cat reads are unchanged for legacy fields and the new column is writable.
    expect(store.getCatMeta('cat_old_1')).toMatchObject({
      cat_id: 'cat_old_1',
      template_id: 'tpl_a',
      template_version: '1.0.0',
      soul_pending: 1,
    })
    expect(store.getCatPermissionMode('cat_old_1')).toBeNull()
    expect(store.setCatPermissionMode('cat_old_1', 'accept-edits')).toBe(true)

    // Old step can receive the new audit columns after upgrade.
    const promptMeta = JSON.stringify({ promptVersion: 2, quoted: [[0, 3]], fenceWidth: 4 })
    expect(store.recordStepPromptMeta('t_old_1', 1, promptMeta)?.prompt_meta_json).toBe(promptMeta)
    expect(store.markSteerAnsweredInTurn('t_old_1', 'cat_old_1', 1, ['msg_legacy_steer'])).toMatchObject({
      answered_in_turn_json: JSON.stringify([{ messageId: 'msg_legacy_steer', via: 'steer' }]),
    })
    store.close()

    // Re-open: values survive, legacy data still present, and a second open does not rewrite schema_meta.
    const reopened = makeStore(dir)
    reopened.init()
    expect(reopened.getCatPermissionMode('cat_old_1')).toBe('accept-edits')
    expect(reopened.getCatMeta('cat_old_2')).toMatchObject({ avatar_hash: 'abc', metadata_pending: 1 })
    expect(reopened.getTurnStep('t_old_1', 1)?.prompt_meta_json).toBe(promptMeta)
    reopened.close()
  })

  it('upgrades a version 2 DB written before Wave 5 (missing permission_mode and step audit columns)', () => {
    const dir = makeDir()
    createVersion2Db(dir)
    // Precondition: the fixture truly lacks the columns.
    {
      const db = rawOpen(dir)
      try {
        expect(columnNames(db, 'cat_meta')).not.toContain('permission_mode')
        expect(columnNames(db, 'group_turn_steps')).not.toContain('prompt_meta_json')
        expect(columnNames(db, 'group_turn_steps')).not.toContain('answered_in_turn_json')
      } finally {
        db.close()
      }
    }
    const store = makeStore(dir)
    store.init()
    expect(store.isReadOnly()).toBe(false)
    expect(store.getSchemaMeta()).toEqual({ version: 2, minWriterVersion: 2 })
    expect(store.getCatPermissionMode('cat_old_1')).toBeNull()
    expect(store.getCatPermissionMode('cat_old_2')).toBeNull()
    expect(store.setCatPermissionMode('cat_old_2', 'full-access')).toBe(true)
    expect(store.getCatPermissionMode('cat_old_2')).toBe('full-access')
    expect(store.getCatMeta('cat_old_1')?.template_id).toBe('tpl_a')
    const step = store.getTurnStep('t_old_1', 1)
    expect(step?.state).toBe('posted')
    expect(step?.posted_message_id).toBe('msg_old_1')
    expect(step?.prompt_meta_json).toBeNull()
    expect(step?.answered_in_turn_json).toBeNull()
    store.close()

    const db = rawOpen(dir)
    try {
      expect(columnNames(db, 'cat_meta')).toContain('permission_mode')
      expect(columnNames(db, 'group_turn_steps')).toContain('prompt_meta_json')
      expect(columnNames(db, 'group_turn_steps')).toContain('answered_in_turn_json')
      expect(rawGet<{ permission_mode: string }>(db, "SELECT permission_mode FROM cat_meta WHERE cat_id = 'cat_old_2'")?.permission_mode).toBe('full-access')
      expect(rawGet<{ c: number }>(db, 'SELECT COUNT(*) AS c FROM cat_meta')?.c).toBe(2)
      expect(rawGet<{ version: number }>(db, 'SELECT version FROM schema_meta WHERE id = 1')?.version).toBe(2)
    } finally {
      db.close()
    }
  })

  it('read-only high-version DB opens without migrating (no crash) and all new write methods fail closed', () => {
    const dir = makeDir()
    {
      const db = rawOpen(dir)
      db.exec(`
        CREATE TABLE schema_meta (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          version INTEGER NOT NULL,
          min_writer_version INTEGER NOT NULL,
          updated_at TEXT NOT NULL
        );
        INSERT INTO schema_meta (id, version, min_writer_version, updated_at)
          VALUES (1, 3, 3, '2099-01-01T00:00:00.000Z');
        CREATE TABLE cat_meta (
          cat_id TEXT PRIMARY KEY,
          avatar_hash TEXT,
          template_id TEXT,
          template_version TEXT,
          soul_pending INTEGER NOT NULL DEFAULT 0,
          metadata_pending INTEGER NOT NULL DEFAULT 0,
          updated_at TEXT NOT NULL
        );
        INSERT INTO cat_meta (cat_id, avatar_hash, template_id, template_version, soul_pending, metadata_pending, updated_at)
          VALUES ('cat_future', NULL, NULL, NULL, 0, 0, '2099-01-01T00:00:00.000Z');
      `)
      db.close()
    }
    const store = makeStore(dir)
    store.init()
    expect(store.isReadOnly()).toBe(true)
    expect(store.getSchemaVersion()).toBe(3)
    expect(store.listCatMeta().map(m => m.cat_id)).toEqual(['cat_future'])
    // Missing permission_mode column on a newer DB degrades to null instead of throwing.
    expect(store.getCatPermissionMode('cat_future')).toBeNull()

    const expectReadOnly = (fn: () => unknown) => {
      try {
        fn()
        throw new Error('expected HostMetaReadOnlyError')
      } catch (err) {
        expect(err).toBeInstanceOf(HostMetaReadOnlyError)
        expect(err).toBeInstanceOf(HostMetaError)
        expect((err as HostMetaError).code).toBe('host_meta_read_only')
      }
    }
    expectReadOnly(() => store.setCatPermissionMode('cat_future', 'auto'))
    expectReadOnly(() => store.setCatPermissionMode('cat_future', null))
    expectReadOnly(() => store.recordStepPromptMeta('t_any', 1, '{"promptVersion":2}'))
    expectReadOnly(() => store.recordStepPromptMeta('t_any', 1, null))
    expectReadOnly(() => store.markSteerAnsweredInTurn('t_any', 'cat_future', 1, ['m1']))
    store.close()

    const db = rawOpen(dir)
    try {
      expect(tableNames(db)).toEqual(['cat_meta', 'schema_meta'])
      expect(columnNames(db, 'cat_meta')).not.toContain('permission_mode')
      expect(rawGet<{ updated_at: string }>(db, 'SELECT updated_at FROM schema_meta WHERE id = 1')?.updated_at).toBe(
        '2099-01-01T00:00:00.000Z'
      )
    } finally {
      db.close()
    }

    // Second half: a DB that already has the Wave 5 columns turned read-only by a newer build
    // still serves reads but rejects every new write without mutating stored cells.
    const dir2 = makeDir()
    const writable = makeStore(dir2)
    writable.init()
    writable.upsertCatMeta({ cat_id: 'cat_r' })
    writable.setCatPermissionMode('cat_r', 'auto')
    writable.beginTurnStep('turn_r', 1, 'cat_r')
    const promptMeta = JSON.stringify({ promptVersion: 2, quoted: [], fenceWidth: 4 })
    writable.recordStepPromptMeta('turn_r', 1, promptMeta)
    writable.markSteerAnsweredInTurn('turn_r', 'cat_r', 1, ['m_r1'])
    writable.close()
    {
      const db = rawOpen(dir2)
      rawRun(db, 'UPDATE schema_meta SET version = 3, min_writer_version = 3 WHERE id = 1')
      db.close()
    }
    const readOnly = makeStore(dir2)
    readOnly.init()
    expect(readOnly.isReadOnly()).toBe(true)
    expect(readOnly.getCatPermissionMode('cat_r')).toBe('auto')
    expect(readOnly.getTurnStep('turn_r', 1)?.prompt_meta_json).toBe(promptMeta)
    expect(readOnly.getTurnStep('turn_r', 1)?.answered_in_turn_json).toBe(
      JSON.stringify([{ messageId: 'm_r1', via: 'steer' }])
    )
    expectReadOnly(() => readOnly.setCatPermissionMode('cat_r', 'bogus'))
    expectReadOnly(() => readOnly.setCatPermissionMode('cat_r', null))
    expectReadOnly(() => readOnly.recordStepPromptMeta('turn_r', 1, '{"promptVersion":3}'))
    expectReadOnly(() => readOnly.recordStepPromptMeta('turn_r', 1, null))
    expectReadOnly(() => readOnly.markSteerAnsweredInTurn('turn_r', 'cat_r', 1, ['m_r2']))
    expectReadOnly(() => readOnly.markSteerAnsweredInTurn('turn_r', 'cat_r', 1, []))
    readOnly.close()
    {
      const db = rawOpen(dir2)
      try {
        expect(rawGet<{ permission_mode: string }>(db, "SELECT permission_mode FROM cat_meta WHERE cat_id = 'cat_r'")?.permission_mode).toBe('auto')
        const step = rawGet<Record<string, unknown>>(db, "SELECT * FROM group_turn_steps WHERE turn_id = 'turn_r' AND step_index = 1")
        expect(step?.prompt_meta_json).toBe(promptMeta)
        expect(step?.answered_in_turn_json).toBe(JSON.stringify([{ messageId: 'm_r1', via: 'steer' }]))
      } finally {
        db.close()
      }
    }
  })
})

describe('B-META-C: group_turn_steps prompt_meta_json / answered_in_turn_json persistence', () => {
  it('recordStepPromptMeta stores valid JSON verbatim, no-ops identical writes, rejects bad input and survives restart', () => {
    const dir = makeDir()
    const store = makeStore(dir)
    store.init()
    const created = store.beginTurnStep('turn_p', 1, 'cat_p')
    expect(created.prompt_meta_json).toBeNull()

    const promptMeta = JSON.stringify({ promptVersion: 2, quoted: [[0, 12], [20, 24]], fenceWidth: 6 })
    const first = store.recordStepPromptMeta('turn_p', 1, promptMeta)
    expect(first?.prompt_meta_json).toBe(promptMeta)
    expect(first?.updated_at).toBeGreaterThan(0)

    // Stored via parameterized SQL on the canonical table (exact bytes preserved).
    const rawCell = readStepAuditCell(dir, 'turn_p', 1)
    expect(rawCell.prompt_meta_json).toBe(promptMeta)

    // Identical repeat is a true no-op: updated_at is not bumped.
    {
      const db = rawOpen(dir)
      rawRun(db, "UPDATE group_turn_steps SET updated_at = 12345 WHERE turn_id = 'turn_p' AND step_index = 1")
      db.close()
    }
    const same = store.recordStepPromptMeta('turn_p', 1, promptMeta)
    expect(same?.prompt_meta_json).toBe(promptMeta)
    expect(same?.updated_at).toBe(12345)
    expect(readStepAuditCell(dir, 'turn_p', 1).updated_at).toBe(12345)

    // Bad input is rejected and leaves the stored audit metadata untouched.
    expect(() => store.recordStepPromptMeta('turn_p', 1, '{not json')).toThrow(/valid JSON/)
    expect(() => store.recordStepPromptMeta('turn_p', 1, '')).toThrow(/valid JSON/)
    expect(() => store.recordStepPromptMeta('turn_p', 1, 42 as never)).toThrow(/JSON string or null/)
    expect(() => store.recordStepPromptMeta('turn_p', 1, { promptVersion: 2 } as never)).toThrow(/JSON string or null/)
    expect(store.getTurnStep('turn_p', 1)?.prompt_meta_json).toBe(promptMeta)
    expect(readStepAuditCell(dir, 'turn_p', 1).updated_at).toBe(12345)

    // Unknown step -> null (no row created).
    expect(store.recordStepPromptMeta('turn_missing', 1, promptMeta)).toBeNull()
    expect(store.getTurnStep('turn_missing', 1)).toBeNull()

    // A new value overwrites and bumps updated_at.
    const nextMeta = JSON.stringify({ promptVersion: 2, quoted: [], fenceWidth: 4 })
    const replaced = store.recordStepPromptMeta('turn_p', 1, nextMeta)
    expect(replaced?.prompt_meta_json).toBe(nextMeta)
    expect(replaced?.updated_at).not.toBe(12345)
    store.close()

    // Survives restart.
    const reopened = makeStore(dir)
    reopened.init()
    expect(reopened.getTurnStep('turn_p', 1)?.prompt_meta_json).toBe(nextMeta)
    expect(reopened.listTurnSteps('turn_p')[0]?.prompt_meta_json).toBe(nextMeta)

    // null clears the audit cell.
    const cleared = reopened.recordStepPromptMeta('turn_p', 1, null)
    expect(cleared?.prompt_meta_json).toBeNull()
    expect(readStepAuditCell(dir, 'turn_p', 1).prompt_meta_json).toBeNull()
    reopened.close()

    const reopenedAgain = makeStore(dir)
    reopenedAgain.init()
    expect(reopenedAgain.getTurnStep('turn_p', 1)?.prompt_meta_json).toBeNull()
  })

  it('markSteerAnsweredInTurn merges ids idempotently, preserves existing entries and survives restart', () => {
    const dir = makeDir()
    const store = makeStore(dir)
    store.init()
    store.beginTurnStep('turn_s', 1, 'cat_a')

    const first = store.markSteerAnsweredInTurn('turn_s', 'cat_a', 1, [' m1 ', 'm2', 'm1'])
    expect(first?.answered_in_turn_json).toBe(
      JSON.stringify([
        { messageId: 'm1', via: 'steer' },
        { messageId: 'm2', via: 'steer' },
      ])
    )
    expect(readStepAuditCell(dir, 'turn_s', 1).answered_in_turn_json).toBe(first?.answered_in_turn_json)

    // Second merge only appends unseen ids and never overwrites existing entries.
    const second = store.markSteerAnsweredInTurn('turn_s', 'cat_a', 1, ['m2', 'm3'])
    expect(JSON.parse(String(second?.answered_in_turn_json))).toEqual([
      { messageId: 'm1', via: 'steer' },
      { messageId: 'm2', via: 'steer' },
      { messageId: 'm3', via: 'steer' },
    ])

    // Re-submitting only known ids is a true no-op (no write, updated_at preserved).
    {
      const db = rawOpen(dir)
      rawRun(db, "UPDATE group_turn_steps SET updated_at = 54321 WHERE turn_id = 'turn_s' AND step_index = 1")
      db.close()
    }
    const beforeJson = second?.answered_in_turn_json
    const noop = store.markSteerAnsweredInTurn('turn_s', 'cat_a', 1, ['m3', 'm1'])
    expect(noop?.answered_in_turn_json).toBe(beforeJson)
    expect(noop?.updated_at).toBe(54321)
    expect(store.markSteerAnsweredInTurn('turn_s', 'cat_a', 1, [])?.updated_at).toBe(54321)

    // Legacy / foreign entries already in the cell are preserved verbatim (strings, queue entries, unknown objects).
    const legacyEntries = [
      'legacy_plain_id',
      { messageId: 'm_old_queue', via: 'queue' },
      { messageId: 'm1', via: 'steer' },
      { note: 'unknown-shape-entry' },
    ]
    {
      const db = rawOpen(dir)
      rawRun(
        db,
        "UPDATE group_turn_steps SET answered_in_turn_json = ?, updated_at = 111 WHERE turn_id = 'turn_s' AND step_index = 1",
        JSON.stringify(legacyEntries)
      )
      db.close()
    }
    const merged = store.markSteerAnsweredInTurn('turn_s', 'cat_a', 1, ['m1', 'm_old_queue', 'legacy_plain_id', 'm4'])
    expect(JSON.parse(String(merged?.answered_in_turn_json))).toEqual([
      'legacy_plain_id',
      { messageId: 'm_old_queue', via: 'queue' },
      { messageId: 'm1', via: 'steer' },
      { note: 'unknown-shape-entry' },
      { messageId: 'm4', via: 'steer' },
    ])
    expect(merged?.updated_at).not.toBe(111)

    // Wrong cat / missing step: returns null and does not write.
    const beforeWrongCat = readStepAuditCell(dir, 'turn_s', 1)
    expect(store.markSteerAnsweredInTurn('turn_s', 'cat_other', 1, ['m_wrong_cat'])).toBeNull()
    expect(store.markSteerAnsweredInTurn('turn_missing', 'cat_a', 1, ['m_missing'])).toBeNull()
    expect(store.markSteerAnsweredInTurn('turn_s', 'cat_a', 2, ['m_missing_step'])).toBeNull()
    expect(readStepAuditCell(dir, 'turn_s', 1)).toEqual(beforeWrongCat)

    // Invalid message ids / non-array are rejected and do not touch the cell.
    expect(() => store.markSteerAnsweredInTurn('turn_s', 'cat_a', 1, 'm1' as never)).toThrow(/array/)
    expect(() => store.markSteerAnsweredInTurn('turn_s', 'cat_a', 1, [123 as never])).toThrow(/message_id/)
    expect(() => store.markSteerAnsweredInTurn('turn_s', 'cat_a', 1, [''])).toThrow(/message_id/)
    expect(() => store.markSteerAnsweredInTurn('turn_s', 'cat_a', 1, ['bad\0id'])).toThrow(/message_id/)
    expect(readStepAuditCell(dir, 'turn_s', 1)).toEqual(beforeWrongCat)

    // Terminal steps still accept commit-time audit writes (posted step here).
    const posted = store.markStepPosted('turn_s', 1, 'msg_posted_1')
    expect(posted?.state).toBe('posted')
    const afterPosted = store.markSteerAnsweredInTurn('turn_s', 'cat_a', 1, ['m5'])
    expect(JSON.parse(String(afterPosted?.answered_in_turn_json))).toEqual([
      'legacy_plain_id',
      { messageId: 'm_old_queue', via: 'queue' },
      { messageId: 'm1', via: 'steer' },
      { note: 'unknown-shape-entry' },
      { messageId: 'm4', via: 'steer' },
      { messageId: 'm5', via: 'steer' },
    ])
    expect(afterPosted?.state).toBe('posted')
    expect(afterPosted?.posted_message_id).toBe('msg_posted_1')
    store.close()

    // Survives restart.
    const reopened = makeStore(dir)
    reopened.init()
    expect(JSON.parse(String(reopened.getTurnStep('turn_s', 1)?.answered_in_turn_json))).toEqual([
      'legacy_plain_id',
      { messageId: 'm_old_queue', via: 'queue' },
      { messageId: 'm1', via: 'steer' },
      { note: 'unknown-shape-entry' },
      { messageId: 'm4', via: 'steer' },
      { messageId: 'm5', via: 'steer' },
    ])
  })

  it('markSteerAnsweredInTurn refuses to clobber a corrupt cell and merges across two store instances', () => {
    const dir = makeDir()
    const storeA = makeStore(dir)
    storeA.init()
    storeA.beginTurnStep('turn_c', 1, 'cat_a')

    // Corrupt stored cell: explicit error, original bytes preserved.
    for (const corrupt of ['{not-json', '{"messageId":"m1"}', '42', '"m1"']) {
      const db = rawOpen(dir)
      rawRun(
        db,
        "UPDATE group_turn_steps SET answered_in_turn_json = ? WHERE turn_id = 'turn_c' AND step_index = 1",
        corrupt
      )
      db.close()
      let caught: unknown = null
      try {
        storeA.markSteerAnsweredInTurn('turn_c', 'cat_a', 1, ['m_new'])
      } catch (err) {
        caught = err
      }
      expect(caught).toBeInstanceOf(HostMetaError)
      expect((caught as HostMetaError).code).toBe('group_turn_step_answered_corrupt')
      expect(readStepAuditCell(dir, 'turn_c', 1).answered_in_turn_json).toBe(corrupt)
    }

    // Reset to empty and verify two independent store instances do not lose each other's ids.
    {
      const db = rawOpen(dir)
      rawRun(db, "UPDATE group_turn_steps SET answered_in_turn_json = NULL WHERE turn_id = 'turn_c' AND step_index = 1")
      db.close()
    }
    const storeB = makeStore(dir)
    storeB.init()
    storeA.markSteerAnsweredInTurn('turn_c', 'cat_a', 1, ['x1'])
    storeB.markSteerAnsweredInTurn('turn_c', 'cat_a', 1, ['x2', 'x1'])
    storeA.markSteerAnsweredInTurn('turn_c', 'cat_a', 1, ['x3'])
    storeB.close()
    storeA.close()

    const reopened = makeStore(dir)
    reopened.init()
    expect(JSON.parse(String(reopened.getTurnStep('turn_c', 1)?.answered_in_turn_json))).toEqual([
      { messageId: 'x1', via: 'steer' },
      { messageId: 'x2', via: 'steer' },
      { messageId: 'x3', via: 'steer' },
    ])
  })
})

/** Reads cat_meta.permission_mode with a fresh connection (helper for raw persistence assertions). */
function readStepAuditCellCatMode(dir: string, catId: string): unknown {
  const db = rawOpen(dir)
  try {
    return rawGet<{ permission_mode: unknown }>(db, 'SELECT permission_mode FROM cat_meta WHERE cat_id = ?', catId)
      ?.permission_mode
  } finally {
    db.close()
  }
}