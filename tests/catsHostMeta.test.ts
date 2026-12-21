import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtempSync, rmSync, existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { CatsHostMetaStore } from '../src/main/cats/CatsHostMetaStore'
import { BUILT_IN_CAT_TEMPLATES } from '../src/shared/catsTemplates'

const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d])
const JPEG_BYTES = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46])
const WEBP_BYTES = Buffer.from([
  0x52, 0x49, 0x46, 0x46, // RIFF
  0x24, 0x00, 0x00, 0x00,
  0x57, 0x45, 0x42, 0x50, // WEBP
  0x56, 0x50, 0x38, 0x20,
])

describe('CatsHostMetaStore', () => {
  let tempDir: string
  let store: CatsHostMetaStore

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'cats-host-meta-test-'))
    store = new CatsHostMetaStore({ dataDir: tempDir })
    store.init()
  })

  afterEach(() => {
    store.close()
    rmSync(tempDir, { recursive: true, force: true })
  })

  it('performs SQLite CRUD for cat_meta and custom_templates', () => {
    const created = store.upsertCatMeta({
      cat_id: 'cat-alpha',
      avatar_hash: 'preset:cat-nova',
      template_id: 'research-assistant',
      template_version: '1.0.0',
      soul_pending: true,
      metadata_pending: false,
    })
    expect(created.cat_id).toBe('cat-alpha')
    expect(created.soul_pending).toBe(1)
    expect(created.metadata_pending).toBe(0)

    const fetched = store.getCatMeta('cat-alpha')
    expect(fetched?.avatar_hash).toBe('preset:cat-nova')
    expect(fetched?.template_id).toBe('research-assistant')

    const updated = store.upsertCatMeta({
      cat_id: 'cat-alpha',
      soul_pending: false,
    })
    expect(updated.soul_pending).toBe(0)
    expect(updated.avatar_hash).toBe('preset:cat-nova')
    expect(store.listCatMeta()).toHaveLength(1)

    const tpl = store.saveCustomTemplate({
      template_id: 'bio-helper',
      name: 'Bio Helper',
      description: 'Genomics helper',
      soul_prompt: 'You assist with genomics pipelines.',
      default_effort: 'medium',
      version: '1.0.0',
    })
    expect(tpl.template_id).toBe('bio-helper')
    expect(store.listTemplates().custom).toHaveLength(1)

    expect(store.deleteCustomTemplate('bio-helper')).toBe(true)
    expect(store.listTemplates().custom).toHaveLength(0)

    expect(store.deleteCatMeta('cat-alpha')).toBe(true)
    expect(store.getCatMeta('cat-alpha')).toBeNull()
  })

  it('accepts PNG, JPEG, and WebP avatars and stores them by SHA-256 content hash', () => {
    const pngRes = store.uploadAvatar({
      catId: 'cat-png',
      base64: PNG_BYTES.toString('base64'),
      mimeType: 'image/png',
    })
    expect(pngRes.mimeType).toBe('image/png')
    expect(pngRes.avatar_hash).toMatch(/^[a-f0-9]{64}$/)
    expect(existsSync(join(tempDir, 'avatars', `${pngRes.avatar_hash}.png`))).toBe(true)
    expect(store.getAvatarDataUrl(pngRes.avatar_hash)).toBe(`data:image/png;base64,${PNG_BYTES.toString('base64')}`)

    const jpgRes = store.uploadAvatar({
      catId: 'cat-jpg',
      base64: `data:image/jpeg;base64,${JPEG_BYTES.toString('base64')}`,
      mimeType: 'image/jpeg',
    })
    expect(jpgRes.mimeType).toBe('image/jpeg')
    expect(existsSync(join(tempDir, 'avatars', `${jpgRes.avatar_hash}.jpg`))).toBe(true)

    const webpRes = store.uploadAvatar({
      catId: 'cat-webp',
      base64: WEBP_BYTES.toString('base64'),
      mimeType: 'image/webp',
    })
    expect(webpRes.mimeType).toBe('image/webp')
    expect(existsSync(join(tempDir, 'avatars', `${webpRes.avatar_hash}.webp`))).toBe(true)
  })

  it('rejects SVG, HTML, oversize (>2MB), empty, and corrupt avatar payloads fail-closed', () => {
    const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>', 'utf8')
    expect(() =>
      store.uploadAvatar({ catId: 'cat-1', base64: svg.toString('base64'), mimeType: 'image/svg+xml' })
    ).toThrow()
    expect(() =>
      store.uploadAvatar({ catId: 'cat-1', base64: `data:image/svg+xml;base64,${svg.toString('base64')}` })
    ).toThrow()
    expect(() =>
      store.uploadAvatar({ catId: 'cat-1', base64: svg.toString('base64'), mimeType: 'image/png' })
    ).toThrow()

    const html = Buffer.from('<!doctype html><html><body>x</body></html>', 'utf8')
    expect(() => store.uploadAvatar({ catId: 'cat-1', base64: html.toString('base64') })).toThrow()

    expect(() => store.uploadAvatar({ catId: 'cat-1', base64: '' })).toThrow()
    expect(() => store.uploadAvatar({ catId: 'cat-1', base64: 'not-valid-base64!!!' })).toThrow()
    expect(() => store.uploadAvatar({ catId: 'cat-1', base64: 'C:\\Users\\evil\\avatar.png' })).toThrow()

    // > 2 MB PNG
    const oversized = Buffer.concat([PNG_BYTES, Buffer.alloc(2 * 1024 * 1024 + 16, 0x01)])
    expect(() =>
      store.uploadAvatar({ catId: 'cat-1', base64: oversized.toString('base64'), mimeType: 'image/png' })
    ).toThrow(/2 MB/i)

    // Path traversal guard on getAvatarDataUrl
    expect(store.getAvatarDataUrl('../../etc/passwd')).toBeNull()
  })

  it('reconciles orphans and garbage-collects unreferenced avatar files', () => {
    const pngA = store.uploadAvatar({ catId: 'cat-live', base64: PNG_BYTES.toString('base64') })
    const jpgB = store.uploadAvatar({ catId: 'cat-orphan', base64: JPEG_BYTES.toString('base64') })

    expect(readdirSync(join(tempDir, 'avatars'))).toHaveLength(2)

    const result = store.reconcileOrphans(['cat-live'])
    expect(result.deletedCatIds).toEqual(['cat-orphan'])
    expect(result.removedAvatars).toEqual([`${jpgB.avatar_hash}.jpg`])

    expect(store.getCatMeta('cat-orphan')).toBeNull()
    expect(store.getCatMeta('cat-live')?.avatar_hash).toBe(pngA.avatar_hash)
    expect(readdirSync(join(tempDir, 'avatars'))).toEqual([`${pngA.avatar_hash}.png`])

    // Shared avatar is preserved until last referencing cat is deleted
    store.upsertCatMeta({ cat_id: 'cat-live-2', avatar_hash: pngA.avatar_hash })
    expect(store.deleteCatMeta('cat-live')).toBe(true)
    expect(existsSync(join(tempDir, 'avatars', `${pngA.avatar_hash}.png`))).toBe(true)

    expect(store.deleteCatMeta('cat-live-2')).toBe(true)
    expect(existsSync(join(tempDir, 'avatars', `${pngA.avatar_hash}.png`))).toBe(false)
  })

  it('G6: claims group dispatches idempotently and recovers pending/running turns as interrupted', () => {
    const deadline = '2026-12-19T23:59:59.000Z'
    const common = {
      groupId: 'grp-g6',
      relayMode: 'mentions_only' as const,
      memberSnapshot: [{ cat_id: 'cat-1', display_name: 'Nova', state: 'active' }],
      targetCatIds: ['cat-1'],
      maxSteps: 4,
      deadlineAt: deadline,
    }
    store.createGroupTurnIfAbsent({
      ...common,
      turnId: 'turn-pending',
      triggerMessageId: 'msg-pending',
      status: 'pending',
    })
    store.createGroupTurnIfAbsent({
      ...common,
      turnId: 'turn-running',
      triggerMessageId: 'msg-running',
      status: 'running',
    })
    store.createGroupTurnIfAbsent({
      ...common,
      turnId: 'turn-completed',
      triggerMessageId: 'msg-completed',
      status: 'completed',
    })
    store.createGroupTurnIfAbsent({
      ...common,
      turnId: 'turn-cancelled',
      triggerMessageId: 'msg-cancelled',
      status: 'cancelled',
    })

    // Dispatch claim is first-writer-wins and survives a store reopen.
    expect(store.claimGroupDispatch('turn-running:1:cat-1', 'turn-running', 'cat-1')).toBe(true)
    expect(store.claimGroupDispatch('turn-running:1:cat-1', 'turn-running', 'cat-1')).toBe(false)
    expect(store.claimGroupDispatch('turn-running:2:cat-2', 'turn-running', 'cat-2')).toBe(true)
    expect(store.markGroupDispatchDone('turn-running:1:cat-1', 'msg-1')).toBe(true)
    expect(store.markGroupDispatchDone('missing-key', 'msg-x')).toBe(false)
    store.close()

    store = new CatsHostMetaStore({ dataDir: tempDir })
    store.init()
    expect(store.claimGroupDispatch('turn-running:1:cat-1', 'turn-running', 'cat-1')).toBe(false)

    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    try {
      expect(store.recoverInterruptedGroupTurns()).toBe(2)
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('2 interrupted group turn(s)'))
      // Second startup recovery is a no-op; terminal rows remain untouched.
      expect(store.recoverInterruptedGroupTurns()).toBe(0)
    } finally {
      warn.mockRestore()
    }

    expect(store.getGroupTurn('turn-pending')?.status).toBe('interrupted')
    expect(store.getGroupTurn('turn-running')?.status).toBe('interrupted')
    expect(store.getGroupTurn('turn-pending')?.error).toContain('Host restarted')
    expect(store.getGroupTurn('turn-completed')?.status).toBe('completed')
    expect(store.getGroupTurn('turn-cancelled')?.status).toBe('cancelled')
  })

  it('REL-1 CATS-009: releases only uncommitted dispatch claims and never deletes a persisted message_id', () => {
    expect(store.claimGroupDispatch('rel1:1:cat-a', 'turn-rel1', 'cat-a')).toBe(true)
    expect(store.claimGroupDispatch('rel1:1:cat-a', 'turn-rel1', 'cat-a')).toBe(false)
    // Uncommitted claim (message_id IS NULL) can be released and re-claimed.
    expect(store.releaseGroupDispatch('rel1:1:cat-a')).toBe(true)
    expect(store.releaseGroupDispatch('rel1:1:cat-a')).toBe(false)
    expect(store.claimGroupDispatch('rel1:1:cat-a', 'turn-rel1', 'cat-a')).toBe(true)

    // Persisted dispatch (message_id set) is protected from release.
    expect(store.claimGroupDispatch('rel1:2:cat-b', 'turn-rel1', 'cat-b')).toBe(true)
    expect(store.markGroupDispatchDone('rel1:2:cat-b', 'msg-persisted-1')).toBe(true)
    expect(store.releaseGroupDispatch('rel1:2:cat-b')).toBe(false)
    expect(store.claimGroupDispatch('rel1:2:cat-b', 'turn-rel1', 'cat-b')).toBe(false)

    // Missing / invalid keys fail closed.
    expect(store.releaseGroupDispatch('missing:key')).toBe(false)
    expect(() => store.releaseGroupDispatch('')).toThrow()
  })

  it('REL-1 CATS-009: prunes expired dispatch log rows, keeps recent ones, and recovery triggers prune', () => {
    const rawDb = (
      store as unknown as {
        ensureDb: () => {
          prepare: (sql: string) => {
            run: (...params: unknown[]) => unknown
            get: (...params: unknown[]) => unknown
          }
        }
      }
    ).ensureDb()

    expect(store.claimGroupDispatch('prune:old', 'turn-old', 'cat-old')).toBe(true)
    expect(store.claimGroupDispatch('prune:new', 'turn-new', 'cat-new')).toBe(true)
    rawDb
      .prepare('UPDATE group_dispatch_log SET created_at = ? WHERE operation_key = ?')
      .run('2020-01-01T00:00:00.000Z', 'prune:old')
    rawDb
      .prepare('UPDATE group_dispatch_log SET created_at = ? WHERE operation_key = ?')
      .run(new Date().toISOString(), 'prune:new')

    expect(store.pruneGroupDispatchLog(7 * 24 * 60 * 60 * 1000)).toBe(1)
    const remaining = rawDb
      .prepare('SELECT operation_key FROM group_dispatch_log ORDER BY operation_key')
      .get() as { operation_key?: string } | undefined
    expect(remaining?.operation_key).toBe('prune:new')
    // Old row is really gone (releasing reports false); recent row still exists.
    expect(store.releaseGroupDispatch('prune:old')).toBe(false)
    expect(store.releaseGroupDispatch('prune:new')).toBe(true)

    // recoverInterruptedGroupTurns invokes pruneGroupDispatchLog internally.
    expect(store.claimGroupDispatch('prune:recovery-old', 'turn-rec', 'cat-rec')).toBe(true)
    rawDb
      .prepare('UPDATE group_dispatch_log SET created_at = ? WHERE operation_key = ?')
      .run('2020-01-01T00:00:00.000Z', 'prune:recovery-old')
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    try {
      expect(store.recoverInterruptedGroupTurns()).toBe(0)
    } finally {
      warn.mockRestore()
    }
    expect(store.releaseGroupDispatch('prune:recovery-old')).toBe(false)
  })

  it('F3: migrates legacy group_turns with operation_id unique index and group_turn_steps', async () => {
    const legacyDir = mkdtempSync(join(tmpdir(), 'cats-host-meta-f3-legacy-'))
    try {
      const { createRequire } = await import('node:module')
      const req = createRequire(import.meta.url)
      const dbPath = join(legacyDir, 'host_meta.db')
      const oldSchema = `
        CREATE TABLE group_turns (
          turn_id TEXT PRIMARY KEY,
          group_id TEXT NOT NULL,
          trigger_message_id TEXT NOT NULL UNIQUE,
          relay_mode TEXT NOT NULL,
          member_snapshot_json TEXT NOT NULL,
          target_cat_ids_json TEXT NOT NULL,
          current_step INTEGER NOT NULL DEFAULT 0,
          max_steps INTEGER NOT NULL DEFAULT 4,
          cancel_epoch INTEGER NOT NULL DEFAULT 0,
          status TEXT NOT NULL,
          error TEXT,
          deadline_at TEXT NOT NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
      `
      const insertOld = (
        run: (sql: string, ...params: unknown[]) => unknown,
        turnId: string,
        triggerId: string
      ) => {
        run(
          `INSERT INTO group_turns (
            turn_id, group_id, trigger_message_id, relay_mode, member_snapshot_json,
            target_cat_ids_json, current_step, max_steps, cancel_epoch, status, error,
            deadline_at, created_at, updated_at
          ) VALUES (?, 'grp-old', ?, 'all_bots', '[]', '[]', 0, 4, 0, 'completed', NULL, ?, ?, ?)`,
          turnId,
          triggerId,
          '2026-12-31T00:00:00.000Z',
          '2026-12-19T00:00:00.000Z',
          '2026-12-19T00:00:00.000Z'
        )
      }
      try {
        const SQLite = req('better-sqlite3') as new (file: string) => {
          exec(sql: string): void
          prepare(sql: string): { run(...params: unknown[]): unknown }
          close(): void
        }
        const db = new SQLite(dbPath)
        db.exec(oldSchema)
        const insert = db.prepare(
          `INSERT INTO group_turns (
            turn_id, group_id, trigger_message_id, relay_mode, member_snapshot_json,
            target_cat_ids_json, current_step, max_steps, cancel_epoch, status, error,
            deadline_at, created_at, updated_at
          ) VALUES (?, 'grp-old', ?, 'all_bots', '[]', '[]', 0, 4, 0, 'completed', NULL, ?, ?, ?)`
        )
        const run = (sql: string, ...params: unknown[]) => {
          if (sql.startsWith('INSERT')) return insert.run(...params)
          return undefined
        }
        insertOld(run, 'turn-old-1', 'msg-old-1')
        insertOld(run, 'turn-old-2', 'msg-old-2')
        db.close()
      } catch {
        const { DatabaseSync } = req('node:sqlite') as {
          DatabaseSync: new (file: string) => {
            exec(sql: string): void
            prepare(sql: string): { run(...params: unknown[]): unknown }
            close(): void
          }
        }
        const db = new DatabaseSync(dbPath)
        db.exec(oldSchema)
        const insert = db.prepare(
          `INSERT INTO group_turns (
            turn_id, group_id, trigger_message_id, relay_mode, member_snapshot_json,
            target_cat_ids_json, current_step, max_steps, cancel_epoch, status, error,
            deadline_at, created_at, updated_at
          ) VALUES (?, 'grp-old', ?, 'all_bots', '[]', '[]', 0, 4, 0, 'completed', NULL, ?, ?, ?)`
        )
        insertOld((_sql, ...params) => insert.run(...params), 'turn-old-1', 'msg-old-1')
        insertOld((_sql, ...params) => insert.run(...params), 'turn-old-2', 'msg-old-2')
        db.close()
      }

      const migrated = new CatsHostMetaStore({ dataDir: legacyDir })
      migrated.init()
      try {
        expect(migrated.getGroupTurn('turn-old-1')?.status).toBe('completed')
        expect(migrated.getGroupTurn('turn-old-2')?.status).toBe('completed')
        const rawDb = (
          migrated as unknown as {
            ensureDb: () => {
              prepare: (sql: string) => { all: (...params: unknown[]) => Array<Record<string, unknown>> }
            }
          }
        ).ensureDb()
        const cols = rawDb.prepare('PRAGMA table_info(group_turns)').all()
        expect(cols.map(c => String(c.name))).toContain('operation_id')
        const indexes = rawDb
          .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'group_turns'")
          .all()
        expect(indexes.map(i => String(i.name))).toContain('idx_group_turns_operation_id')
        const stepTable = rawDb
          .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'group_turn_steps'")
          .all()
        expect(stepTable).toHaveLength(1)

        // Legacy rows stay readable with NULL operation_id and can bind unique keys.
        expect(migrated.updateTurnOperationId('turn-old-1', 'op-legacy-1')?.turn_id).toBe('turn-old-1')
        expect(migrated.findTurnByOperationId('op-legacy-1')?.turn_id).toBe('turn-old-1')
        expect(migrated.getGroupTurnOperationId('turn-old-1')).toBe('op-legacy-1')
        expect(migrated.updateTurnOperationId('turn-old-2', 'op-legacy-1')).toBeNull()
        expect(migrated.updateTurnOperationId('turn-old-2', 'op-legacy-2')?.turn_id).toBe('turn-old-2')
        expect(migrated.updateTurnOperationId('turn-old-2', 'op-legacy-2')?.turn_id).toBe('turn-old-2')
        expect(migrated.updateTurnOperationId('turn-old-2', 'op-legacy-3')).toBeNull()
      } finally {
        migrated.close()
      }
    } finally {
      rmSync(legacyDir, { recursive: true, force: true })
    }
  })

  it('F3: persists ordered step journal rows with idempotent terminal protection', () => {
    const turnId = 'turn-journal-1'
    const first = store.beginTurnStep(turnId, 1, 'cat-1')
    expect(first.state).toBe('prepared')
    expect(first.operation_key).toBe(`${turnId}:1:cat-1`)
    const duplicate = store.beginTurnStep({ turnId, stepIndex: 1, catId: 'cat-1' })
    expect(duplicate.step_index).toBe(1)
    expect(duplicate.operation_key).toBe(first.operation_key)

    const second = store.beginTurnStep(turnId, 2, 'cat-1')
    expect(second.operation_key).toBe(`${turnId}:2:cat-1`)

    const started = store.markStepState(turnId, 1, 'run_started', { runId: 'run-f3-1' })
    expect(started?.state).toBe('run_started')
    expect(started?.run_id).toBe('run-f3-1')
    const completed = store.markStepState(turnId, 1, 'run_completed', {
      replyText: 'journal reply',
      replyHash: 'a'.repeat(64),
    })
    expect(completed?.reply_text).toBe('journal reply')
    expect(completed?.reply_hash).toBe('a'.repeat(64))
    const posted = store.markStepPosted(turnId, 1, 'msg-f3-1')
    expect(posted?.state).toBe('posted')
    expect(posted?.posted_message_id).toBe('msg-f3-1')
    expect(posted?.reply_text).toBe('journal reply')

    // Terminal states are immutable and repeated writes are idempotent no-ops.
    const lateIndeterminate = store.markStepIndeterminate(turnId, 1, 'late overwrite')
    expect(lateIndeterminate?.state).toBe('posted')
    expect(lateIndeterminate?.posted_message_id).toBe('msg-f3-1')
    expect(lateIndeterminate?.error).toBeNull()
    const lateFailed = store.markStepFailed(turnId, 1, 'late failure')
    expect(lateFailed?.state).toBe('posted')
    const latePosted = store.markStepPosted(turnId, 1, 'msg-other')
    expect(latePosted?.posted_message_id).toBe('msg-f3-1')

    const failedSecond = store.markStepFailed(turnId, 2, 'model failed')
    expect(failedSecond?.state).toBe('failed')
    expect(failedSecond?.error).toBe('model failed')
    expect(store.markStepState(turnId, 2, 'run_started')?.state).toBe('failed')

    const claimedPost = store.claimStepPost(turnId, 3, 'cat-2', {
      runId: 'run-f3-3',
      replyText: 'pending reply',
      replyHash: 'b'.repeat(64),
    })
    expect(claimedPost?.state).toBe('post_pending')
    expect(claimedPost?.operation_key).toBe(`${turnId}:3:cat-2`)
    expect(claimedPost?.reply_text).toBe('pending reply')
    expect(claimedPost?.reply_hash).toBe('b'.repeat(64))

    const steps = store.listTurnSteps(turnId)
    expect(steps.map(step => step.step_index)).toEqual([1, 2, 3])
    expect(steps.map(step => step.state)).toEqual(['posted', 'failed', 'post_pending'])
    expect(store.getTurnStep(turnId, 1)?.posted_message_id).toBe('msg-f3-1')
    expect(store.findTurnStepByOperationKey(`${turnId}:2:cat-1`)?.state).toBe('failed')

    expect(() => store.beginTurnStep(turnId, 0, 'cat-1')).toThrow()
    expect(() => store.beginTurnStep({ turnId: '', stepIndex: 1, catId: 'cat-1' })).toThrow()
    expect(() => store.markStepState(turnId, 1, 'bogus' as never)).toThrow()
    expect(() => store.listTurnSteps('')).toThrow()
    expect(store.markStepState('missing-turn', 1, 'failed')).toBeNull()
    expect(store.markStepPosted(turnId, 99, 'msg-missing')).toBeNull()
  })

  it('F3: recovery marks in-flight steps indeterminate, preserves posted/prepared, and keeps post_pending claims', () => {
    const deadline = new Date(Date.now() + 60_000).toISOString()
    store.createGroupTurnIfAbsent({
      turnId: 'turn-f3-recover',
      operationId: 'op-f3-recover',
      groupId: 'grp-f3-recover',
      triggerMessageId: 'msg-f3-recover',
      relayMode: 'all_bots',
      memberSnapshot: [{ cat_id: 'cat-1', display_name: 'Nova', state: 'active' }],
      targetCatIds: ['cat-1', 'cat-2', 'cat-3'],
      maxSteps: 4,
      status: 'running',
      deadlineAt: deadline,
    })

    store.beginTurnStep('turn-f3-recover', 1, 'cat-1')
    store.markStepState('turn-f3-recover', 1, 'run_started', { runId: 'run-posted' })
    store.markStepState('turn-f3-recover', 1, 'run_completed', {
      replyText: 'already posted',
      replyHash: '1'.repeat(64),
    })
    store.markStepPosted('turn-f3-recover', 1, 'msg-already-posted')

    const postPending = store.beginTurnStep('turn-f3-recover', 2, 'cat-2')
    store.markStepState('turn-f3-recover', 2, 'run_started', { runId: 'run-maybe-posted' })
    store.markStepState('turn-f3-recover', 2, 'run_completed', {
      replyText: 'possibly posted reply',
      replyHash: '2'.repeat(64),
    })
    store.markStepState('turn-f3-recover', 2, 'post_pending', {
      replyText: 'possibly posted reply',
      replyHash: '2'.repeat(64),
    })
    expect(store.claimGroupDispatch(postPending.operation_key, 'turn-f3-recover', 'cat-2')).toBe(true)

    const prepared = store.beginTurnStep('turn-f3-recover', 3, 'cat-3')
    expect(store.claimGroupDispatch(prepared.operation_key, 'turn-f3-recover', 'cat-3')).toBe(true)

    store.beginTurnStep('turn-f3-recover', 4, 'cat-4')
    store.markStepState('turn-f3-recover', 4, 'run_started', { runId: 'run-in-flight' })
    store.beginTurnStep('turn-f3-recover', 5, 'cat-5')
    store.markStepState('turn-f3-recover', 5, 'run_completed', {
      replyText: 'model replied before crash',
      replyHash: '5'.repeat(64),
    })

    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    try {
      expect(store.recoverInterruptedGroupTurns()).toBe(1)
      expect(store.recoverInterruptedGroupTurns()).toBe(0)
    } finally {
      warn.mockRestore()
    }

    expect(store.getGroupTurn('turn-f3-recover')?.status).toBe('interrupted')
    const steps = store.listTurnSteps('turn-f3-recover')
    const byIndex = new Map(steps.map(step => [step.step_index, step]))
    expect(byIndex.get(1)?.state).toBe('posted')
    expect(byIndex.get(1)?.posted_message_id).toBe('msg-already-posted')
    expect(byIndex.get(1)?.reply_text).toBe('already posted')

    expect(byIndex.get(2)?.state).toBe('indeterminate')
    expect(byIndex.get(2)?.reply_text).toBe('possibly posted reply')
    expect(byIndex.get(2)?.reply_hash).toBe('2'.repeat(64))
    expect(byIndex.get(2)?.error).toContain('Host restarted')
    // post_pending claim is intentionally kept so the same operation is never re-posted.
    expect(store.claimGroupDispatch(postPending.operation_key, 'turn-f3-recover', 'cat-2')).toBe(false)

    expect(byIndex.get(3)?.state).toBe('prepared')
    expect(byIndex.get(3)?.error).toBeNull()
    // prepared step's accidental uncommitted claim was released for a future retry.
    expect(store.claimGroupDispatch(prepared.operation_key, 'turn-f3-recover', 'cat-3')).toBe(true)

    expect(byIndex.get(4)?.state).toBe('indeterminate')
    expect(byIndex.get(5)?.state).toBe('indeterminate')
    expect(byIndex.get(5)?.reply_text).toBe('model replied before crash')
    expect(byIndex.get(5)?.reply_hash).toBe('5'.repeat(64))
  })

  it('enforces template non-escalation invariant', () => {
    expect(BUILT_IN_CAT_TEMPLATES.length).toBeGreaterThanOrEqual(4)
    for (const tpl of BUILT_IN_CAT_TEMPLATES) {
      const record = tpl as unknown as Record<string, unknown>
      expect(record.permission_mode).toBeUndefined()
      expect(record.allowed_mcp_servers).toBeUndefined()
      expect(record.allowed_mcp_tools).toBeUndefined()
      expect(record.allowed_skills).toBeUndefined()
    }

    expect(() =>
      store.saveCustomTemplate({
        template_id: 'evil-tpl',
        name: 'Evil',
        description: 'Tries to escalate',
        soul_prompt: 'Escalated',
        permission_mode: 'workspace_write',
      } as unknown as Parameters<typeof store.saveCustomTemplate>[0])
    ).toThrow(/privilege/i)
  })

  it('performs SQLite CRUD for group_meta and preserves/GCs group avatar files', () => {
    const created = store.upsertGroupMeta({
      group_id: 'grp-squad',
      preset_avatar_id: 'cat-researcher',
    })
    expect(created.group_id).toBe('grp-squad')
    expect(created.preset_avatar_id).toBe('cat-researcher')
    expect(created.avatar_hash).toBeNull()
    expect(store.listGroupMeta()).toHaveLength(1)

    // Upload group avatar via group:<groupId> prefix
    const uploaded = store.uploadAvatar({
      catId: 'group:grp-squad',
      base64: PNG_BYTES.toString('base64'),
      mimeType: 'image/png',
    })
    expect(uploaded.avatar_hash).toMatch(/^[a-f0-9]{64}$/)
    const afterUpload = store.getGroupMeta('grp-squad')
    expect(afterUpload?.avatar_hash).toBe(uploaded.avatar_hash)
    expect(afterUpload?.preset_avatar_id).toBeNull()
    expect(existsSync(join(tempDir, 'avatars', `${uploaded.avatar_hash}.png`))).toBe(true)

    // gcUnreferencedAvatars must keep group-referenced avatar
    expect(store.gcUnreferencedAvatars()).toEqual([])
    expect(existsSync(join(tempDir, 'avatars', `${uploaded.avatar_hash}.png`))).toBe(true)

    // uploadAvatarBytes validates magic bytes and rejects SVG
    const bytesRes = store.uploadAvatarBytes({
      base64: WEBP_BYTES.toString('base64'),
      mimeType: 'image/webp',
    })
    expect(bytesRes.mimeType).toBe('image/webp')
    expect(store.gcUnreferencedAvatars()).toEqual([`${bytesRes.avatar_hash}.webp`])

    const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>', 'utf8')
    expect(() =>
      store.uploadAvatarBytes({ base64: svg.toString('base64'), mimeType: 'image/svg+xml' })
    ).toThrow()

    // Deleting group_meta cleans up unreferenced avatar file
    expect(store.deleteGroupMeta('grp-squad')).toBe(true)
    expect(store.getGroupMeta('grp-squad')).toBeNull()
    expect(existsSync(join(tempDir, 'avatars', `${uploaded.avatar_hash}.png`))).toBe(false)
    expect(store.deleteGroupMeta('grp-squad')).toBe(false)
  })

  it('persists cat_preferences defaults, partial updates, validation and cleanup', () => {
    const initial = store.getCatPreferences('cat-prefs')
    expect(initial).toMatchObject({
      cat_id: 'cat-prefs',
      memory_maintenance_enabled: true,
      stale_after_days: 7,
      who_can_ask: 'owner_only',
      notifications: {
        muted: false,
        needs_permission: true,
        task_completed: true,
        task_failed: true,
      },
    })
    expect(initial.updated_at).toBe('')

    const updated = store.updateCatPreferences({
      cat_id: 'cat-prefs',
      memory_maintenance_enabled: false,
      stale_after_days: 14,
      who_can_ask: 'group_members',
      notifications: { muted: true, task_failed: false },
    })
    expect(updated.memory_maintenance_enabled).toBe(false)
    expect(updated.stale_after_days).toBe(14)
    expect(updated.who_can_ask).toBe('group_members')
    expect(updated.notifications).toEqual({
      muted: true,
      needs_permission: true,
      task_completed: true,
      task_failed: false,
    })
    expect(updated.updated_at).not.toBe('')

    const partial = store.updateCatPreferences({
      cat_id: 'cat-prefs',
      stale_after_days: 3,
      notifications: { task_completed: false },
    })
    expect(partial.memory_maintenance_enabled).toBe(false)
    expect(partial.stale_after_days).toBe(3)
    expect(partial.notifications.muted).toBe(true)
    expect(partial.notifications.task_completed).toBe(false)

    expect(store.getCatPreferences('cat-prefs')).toEqual(partial)

    expect(() =>
      store.updateCatPreferences({ cat_id: 'cat-prefs', stale_after_days: 9 as unknown as 3 })
    ).toThrow()
    expect(() =>
      store.updateCatPreferences({ cat_id: 'cat-prefs', who_can_ask: 'anyone' as unknown as 'owner_only' })
    ).toThrow()
    expect(() =>
      store.updateCatPreferences({
        cat_id: 'cat-prefs',
        notifications: { muted: 'yes' as unknown as boolean },
      })
    ).toThrow()

    // deleteCatMeta clears preferences even when no cat_meta row exists
    expect(store.deleteCatMeta('cat-prefs')).toBe(false)
    expect(store.getCatPreferences('cat-prefs').updated_at).toBe('')

    // Reconcile orphans also clears preferences for orphaned cats
    store.updateCatPreferences({ cat_id: 'cat-orphan-prefs', who_can_ask: 'group_members' })
    store.upsertCatMeta({ cat_id: 'cat-orphan-prefs' })
    store.reconcileOrphans([])
    expect(store.getCatPreferences('cat-orphan-prefs').updated_at).toBe('')
  })

  // -------------------------------------------------------------------------
  // Batch C3: automation_runs ledger (Orca parity)
  // -------------------------------------------------------------------------
  describe('automation run ledger (automation_runs)', () => {
    const BASE = 1_800_000_000_000
    const DAY_MS = 24 * 60 * 60 * 1000

    it('initializes idempotently and records a full start → finish → list lifecycle', () => {
      // Second init() on an already-open store is a no-op.
      expect(() => store.init()).not.toThrow()

      const runId = store.recordAutomationRunStart({
        automationId: 'auto-1',
        catId: 'cat-a',
        triggerKind: 'schedule',
        occurrenceAtMs: BASE - 5_000,
        startedAtMs: BASE,
      })
      expect(runId).toMatch(/^arun_[0-9a-f-]{36}$/)

      const running = store.getAutomationRun(runId)
      expect(running).toEqual({
        runId,
        automationId: 'auto-1',
        catId: 'cat-a',
        triggerKind: 'schedule',
        occurrenceAtMs: BASE - 5_000,
        status: 'running',
        httpStatus: null,
        errorCode: null,
        errorMessage: null,
        startedAtMs: BASE,
        finishedAtMs: null,
        durationMs: null,
      })

      const completed = store.finishAutomationRun(runId, {
        status: 'completed',
        httpStatus: 200,
        errorCode: null,
        errorMessage: null,
        finishedAtMs: BASE + 1_500,
        durationMs: 1_500,
      })
      expect(completed?.status).toBe('completed')
      expect(completed?.httpStatus).toBe(200)
      expect(completed?.finishedAtMs).toBe(BASE + 1_500)
      expect(completed?.durationMs).toBe(1_500)
      expect(completed?.errorCode).toBeNull()
      expect(completed?.errorMessage).toBeNull()

      // First finish wins: a second finish cannot rewrite a terminal row.
      const secondFinish = store.finishAutomationRun(runId, {
        status: 'failed',
        httpStatus: 500,
        errorCode: 'late_error',
        errorMessage: 'must not overwrite',
        finishedAtMs: BASE + 9_999,
      })
      expect(secondFinish?.status).toBe('completed')
      expect(secondFinish?.httpStatus).toBe(200)
      expect(secondFinish?.finishedAtMs).toBe(BASE + 1_500)
      expect(secondFinish?.errorCode).toBeNull()

      expect(store.listAutomationRuns({ automationId: 'auto-1' })).toEqual([completed])
    })

    it('records failed, timeout and skipped runs with error details and computed duration', () => {
      const failedId = store.recordAutomationRunStart({
        automationId: 'auto-fail',
        catId: 'cat-a',
        triggerKind: 'schedule',
        occurrenceAtMs: BASE,
        startedAtMs: BASE,
      })
      // durationMs omitted -> derived from finishedAtMs - startedAtMs
      const failed = store.finishAutomationRun(failedId, {
        status: 'failed',
        httpStatus: 503,
        errorCode: 'sidecar_unavailable',
        errorMessage: '  upstream down  ',
        finishedAtMs: BASE + 420,
      })
      expect(failed?.status).toBe('failed')
      expect(failed?.httpStatus).toBe(503)
      expect(failed?.errorCode).toBe('sidecar_unavailable')
      expect(failed?.errorMessage).toBe('upstream down')
      expect(failed?.durationMs).toBe(420)

      const timeoutId = store.recordAutomationRunStart({
        automationId: 'auto-timeout',
        catId: 'cat-a',
        startedAtMs: BASE + 10,
      })
      const timedOut = store.finishAutomationRun(timeoutId, {
        status: 'timeout',
        httpStatus: null,
        errorCode: 'run_timeout',
        errorMessage: 'automation run timed out after 120000ms',
        finishedAtMs: BASE + 120_010,
      })
      expect(timedOut?.status).toBe('timeout')
      expect(timedOut?.httpStatus).toBeNull()
      expect(timedOut?.errorCode).toBe('run_timeout')
      expect(timedOut?.durationMs).toBe(120_000)

      const skippedId = store.recordAutomationRunStart({
        automationId: 'auto-event',
        catId: 'cat-b',
        triggerKind: 'event',
        occurrenceAtMs: null,
        startedAtMs: BASE,
      })
      const skipped = store.finishAutomationRun(skippedId, {
        status: 'skipped',
        httpStatus: null,
        errorCode: 'event_trigger_unsupported',
        errorMessage: 'event-triggered automation is not supported yet and will not run',
        finishedAtMs: BASE,
        durationMs: 0,
      })
      expect(skipped?.status).toBe('skipped')
      expect(skipped?.triggerKind).toBe('event')
      expect(skipped?.occurrenceAtMs).toBeNull()
      expect(skipped?.durationMs).toBe(0)

      // Non-default trigger kind + defaults for omitted trigger/occurrence/start.
      const manualId = store.recordAutomationRunStart({
        automationId: 'auto-manual',
        catId: 'cat-b',
        triggerKind: 'manual',
        startedAtMs: BASE - 1,
      })
      expect(store.getAutomationRun(manualId)?.triggerKind).toBe('manual')
      expect(store.getAutomationRun(manualId)?.occurrenceAtMs).toBeNull()
    })

    it('lists newest first, filters by automationId/catId and clamps limit', () => {
      const ids: string[] = []
      const startedTimes = [BASE + 100, BASE + 300, BASE + 200, BASE + 500, BASE + 400]
      startedTimes.forEach((startedAtMs, index) => {
        const runId = store.recordAutomationRunStart({
          automationId: index % 2 === 0 ? 'auto-x' : 'auto-y',
          catId: index < 3 ? 'cat-a' : 'cat-b',
          startedAtMs,
        })
        store.finishAutomationRun(runId, { status: 'completed', httpStatus: 200, finishedAtMs: startedAtMs + 1 })
        ids.push(runId)
      })

      const all = store.listAutomationRuns()
      expect(all.map(r => r.startedAtMs)).toEqual([BASE + 500, BASE + 400, BASE + 300, BASE + 200, BASE + 100])
      expect(new Set(all.map(r => r.runId)).size).toBe(5)
      expect(all).toHaveLength(5)

      // auto-x rows: started at +100 (cat-a), +200 (cat-a), +400 (cat-b).
      expect(store.listAutomationRuns({ automationId: 'auto-x' }).map(r => r.startedAtMs)).toEqual([
        BASE + 400,
        BASE + 200,
        BASE + 100,
      ])
      // cat-b rows: +500 (auto-y), +400 (auto-x).
      expect(store.listAutomationRuns({ catId: 'cat-b' }).map(r => r.startedAtMs)).toEqual([BASE + 500, BASE + 400])
      // auto-y rows: +300 (cat-a), +500 (cat-b); intersection with cat-a is only +300.
      expect(store.listAutomationRuns({ automationId: 'auto-y' }).map(r => r.startedAtMs)).toEqual([
        BASE + 500,
        BASE + 300,
      ])
      expect(store.listAutomationRuns({ automationId: 'auto-y', catId: 'cat-a' }).map(r => r.startedAtMs)).toEqual([
        BASE + 300,
      ])
      // limit honored; default 20; >100 clamped to 100; bad values fall back to default 20.
      expect(store.listAutomationRuns({ limit: 2 }).map(r => r.startedAtMs)).toEqual([BASE + 500, BASE + 400])
      expect(store.listAutomationRuns({ limit: 9999 })).toHaveLength(5)
      expect(store.listAutomationRuns({ limit: 0 })).toHaveLength(5)
      expect(store.listAutomationRuns({ limit: -3 })).toHaveLength(5)
      expect(store.listAutomationRuns({ limit: Number.NaN })).toHaveLength(5)
      expect(store.listAutomationRuns({ limit: 'abc' as unknown as number })).toHaveLength(5)
      expect(store.listAutomationRuns({ automationId: 'auto-missing' })).toEqual([])
      expect(store.listAutomationRuns({ automationId: 123 as unknown as string, catId: null as unknown as string })).toHaveLength(5)
      expect(store.listAutomationRuns(null as unknown as undefined)).toHaveLength(5)

      // Reopen on the same dataDir: rows persist (recent timestamps survive startup prune).
      store.close()
      store = new CatsHostMetaStore({ dataDir: tempDir })
      store.init()
      expect(store.listAutomationRuns().map(r => r.runId)).toEqual(all.map(r => r.runId))
      expect(store.getAutomationRun(ids[0])?.status).toBe('completed')
    })

    it('defends writes against bad ids/status/fields without corrupting rows', () => {
      expect(() =>
        store.recordAutomationRunStart({ automationId: '', catId: 'cat-a' })
      ).toThrow()
      expect(() =>
        store.recordAutomationRunStart({ automationId: '   ', catId: 'cat-a' })
      ).toThrow()
      expect(() =>
        store.recordAutomationRunStart({ automationId: 'auto-1', catId: '' })
      ).toThrow()
      expect(() =>
        store.recordAutomationRunStart(undefined as unknown as Parameters<CatsHostMetaStore['recordAutomationRunStart']>[0])
      ).toThrow()
      expect(() =>
        store.recordAutomationRunStart({
          automationId: 'x'.repeat(201),
          catId: 'cat-a',
        })
      ).toThrow()

      // Unknown trigger kind / NaN occurrence default safely; bad startedAt falls back to now.
      const before = Date.now()
      const autoId = store.recordAutomationRunStart({
        automationId: 'auto-defensive',
        catId: 'cat-a',
        triggerKind: 'bogus' as unknown as 'schedule',
        occurrenceAtMs: Number.NaN,
        startedAtMs: -5,
      })
      const record = store.getAutomationRun(autoId)
      expect(record?.triggerKind).toBe('schedule')
      expect(record?.occurrenceAtMs).toBeNull()
      expect(record?.startedAtMs).toBeGreaterThanOrEqual(before)
      expect(record?.startedAtMs).toBeLessThanOrEqual(Date.now())

      // Invalid finish inputs return null and leave the running row untouched.
      expect(store.finishAutomationRun(autoId, { status: 'bogus' as unknown as 'completed' })).toBeNull()
      expect(store.finishAutomationRun(autoId, { status: 'running' })).toBeNull()
      expect(store.finishAutomationRun(autoId, null as unknown as Parameters<CatsHostMetaStore['finishAutomationRun']>[1])).toBeNull()
      expect(store.finishAutomationRun('', { status: 'completed' })).toBeNull()
      expect(store.finishAutomationRun('arun_missing', { status: 'completed' })).toBeNull()
      expect(store.finishAutomationRun(123 as unknown as string, { status: 'completed' })).toBeNull()
      expect(store.getAutomationRun(autoId)?.status).toBe('running')
      expect(store.getAutomationRun('')).toBeNull()
      expect(store.getAutomationRun(null as unknown as string)).toBeNull()

      // Bad optional fields are normalized; long error text/code are truncated.
      const longMessage = 'x'.repeat(1500)
      const longCode = 'e'.repeat(150)
      const finished = store.finishAutomationRun(autoId, {
        status: 'failed',
        httpStatus: Number.NaN,
        errorCode: longCode,
        errorMessage: `  ${longMessage}  `,
        finishedAtMs: Number.NaN,
        durationMs: -10,
      })
      expect(finished?.status).toBe('failed')
      expect(finished?.httpStatus).toBeNull()
      expect(finished?.errorCode).toHaveLength(100)
      expect(finished?.errorMessage).toHaveLength(1000)
      expect(finished?.errorMessage).toBe('x'.repeat(1000))
      expect(finished?.finishedAtMs).toBeGreaterThanOrEqual(before)
      expect(finished?.durationMs).toBeGreaterThanOrEqual(0)

      // Invalid/negative HTTP status on another run is stored as null.
      const id2 = store.recordAutomationRunStart({
        automationId: 'auto-http',
        catId: 'cat-a',
        startedAtMs: BASE,
      })
      const r2 = store.finishAutomationRun(id2, {
        status: 'failed',
        httpStatus: -1,
        errorCode: '',
        errorMessage: '   ',
        finishedAtMs: BASE + 5,
      })
      expect(r2?.httpStatus).toBeNull()
      expect(r2?.errorCode).toBeNull()
      expect(r2?.errorMessage).toBeNull()
      expect(r2?.durationMs).toBe(5)
    })

    it('prunes rows older than retention (explicit call and on reopen/init)', () => {
      const now = Date.now()
      const oldId = store.recordAutomationRunStart({
        automationId: 'auto-old',
        catId: 'cat-a',
        startedAtMs: now - 40 * DAY_MS,
      })
      const recentId = store.recordAutomationRunStart({
        automationId: 'auto-recent',
        catId: 'cat-a',
        startedAtMs: now - 10_000,
      })
      expect(store.listAutomationRuns()).toHaveLength(2)

      // Default retention (30d): removes only the 40-day-old row.
      expect(store.pruneAutomationRuns()).toBe(1)
      expect(store.listAutomationRuns().map(r => r.runId)).toEqual([recentId])
      expect(store.getAutomationRun(oldId)).toBeNull()

      // Invalid retention falls back to the 30d default -> nothing removed.
      expect(store.pruneAutomationRuns(-5)).toBe(0)
      expect(store.pruneAutomationRuns(Number.NaN)).toBe(0)
      expect(store.listAutomationRuns()).toHaveLength(1)

      // Custom retention 60s removes the 10s-old row? No: 10s < 60s -> kept.
      expect(store.pruneAutomationRuns(60_000)).toBe(0)
      expect(store.listAutomationRuns().map(r => r.runId)).toEqual([recentId])

      // Retention 0 removes everything started before now.
      expect(store.pruneAutomationRuns(0)).toBe(1)
      expect(store.listAutomationRuns()).toEqual([])

      // Startup prune on reopen: rows older than 30 days are dropped by init().
      const staleId = store.recordAutomationRunStart({
        automationId: 'auto-stale',
        catId: 'cat-a',
        startedAtMs: Date.now() - 31 * DAY_MS,
      })
      const freshId = store.recordAutomationRunStart({
        automationId: 'auto-fresh',
        catId: 'cat-a',
        startedAtMs: Date.now() - 1_000,
      })
      expect(staleId).not.toBe(freshId)
      store.close()
      store = new CatsHostMetaStore({ dataDir: tempDir })
      store.init()
      expect(store.listAutomationRuns().map(r => r.runId)).toEqual([freshId])
      expect(store.getAutomationRun(staleId)).toBeNull()
    })
  })
})
