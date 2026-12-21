import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  CATS_APPROVAL_STORE_VERSION,
  CatsApprovalStore,
  CatsApprovalStoreError,
  sanitizeStoredApproval,
  type CatsStoredApproval,
} from '../../src/main/cats/CatsApprovalStore'

/** 测试产物只落 D 盘：优先 TEMP（运行时已设 D:\Temp），否则显式 D:\Temp，最后才 os.tmpdir()。 */
function resolveTestTempBase(): string {
  const envTemp = process.env.TEMP
  if (envTemp && /^[Dd]:[\\/]/.test(envTemp)) return envTemp
  if (fs.existsSync('D:\\Temp')) return 'D:\\Temp'
  return os.tmpdir()
}

function makeEntry(overrides: Partial<CatsStoredApproval> = {}): CatsStoredApproval {
  return {
    approval_id: overrides.approval_id ?? `approval_${randomUUID()}`,
    run_id: 'run-1',
    cat_id: 'cat-1',
    tool_call_id: 'call-1',
    tool_name: 'write_file',
    normalized_args_hash: 'hash-1',
    workspace_path: 'D:\\Temp\\workspace',
    permission_mode: 'controlled',
    args_preview: 'path=a.txt (1 bytes)',
    created_at: 1_000,
    expires_at: 121_000,
    status: 'pending',
    ...overrides,
  }
}

describe('CatsApprovalStore persistence (B4 asks/approval store)', () => {
  let tempRoot: string
  let storeDir: string
  let storePath: string

  const tmpLeftovers = (): string[] =>
    fs.existsSync(storeDir)
      ? fs.readdirSync(storeDir).filter(name => name.endsWith('.tmp'))
      : []

  const readFileJson = (): { version: number; entries: CatsStoredApproval[] } =>
    JSON.parse(fs.readFileSync(storePath, 'utf8')) as {
      version: number
      entries: CatsStoredApproval[]
    }

  beforeEach(() => {
    tempRoot = fs.mkdtempSync(path.join(resolveTestTempBase(), 'cats-approval-persist-'))
    storeDir = path.join(tempRoot, 'cats')
    storePath = path.join(storeDir, 'asks.json')
  })

  afterEach(() => {
    fs.rmSync(tempRoot, { recursive: true, force: true })
  })

  it('atomically persists schema {version:1, entries:[...]}, auto-creates directories, and round-trips across instances', () => {
    const store = new CatsApprovalStore(storePath)
    expect(store.filePath).toBe(path.resolve(storePath))
    expect(store.listAll()).toEqual([])
    expect(fs.existsSync(storeDir)).toBe(false)

    const entry = makeEntry({
      approval_id: 'approval_roundtrip',
      tool_args: { questions: [{ question: 'Continue?', options: [{ label: 'Yes' }] }] },
    })
    store.put(entry)

    expect(fs.existsSync(storePath)).toBe(true)
    expect(tmpLeftovers()).toEqual([])
    const raw = readFileJson()
    expect(raw.version).toBe(CATS_APPROVAL_STORE_VERSION)
    expect(Array.isArray(raw.entries)).toBe(true)
    expect(raw.entries).toHaveLength(1)
    expect(raw.entries[0]).toEqual(entry)

    const reloaded = new CatsApprovalStore(storePath)
    expect(reloaded.listAll()).toEqual([entry])
    expect(reloaded.get('approval_roundtrip')).toEqual(entry)
    expect(reloaded.listPending()).toEqual([entry])
  })

  it('persists cancelled status/cancel_reason round-trip and keeps legacy rejected+cancel_run unchanged on load', () => {
    const store = new CatsApprovalStore(storePath)
    const cancelled = makeEntry({
      approval_id: 'approval_cancelled_user',
      status: 'cancelled',
      resolved_at: 2_000,
      resolved_by: 'user',
      cancel_reason: 'user',
    })
    const runCancelled = makeEntry({
      approval_id: 'approval_cancelled_run',
      run_id: 'run-cancel',
      status: 'cancelled',
      resolved_at: 2_100,
      resolved_by: 'cancel_run',
      cancel_reason: 'run_cancelled',
    })
    const legacy = makeEntry({
      approval_id: 'approval_legacy_rejected_cancel_run',
      run_id: 'run-old',
      status: 'rejected',
      resolved_at: 1_500,
      resolved_by: 'cancel_run',
    }) as CatsStoredApproval & { unknown_field?: string }
    legacy.unknown_field = 'stripped'
    store.put(cancelled)
    store.put(runCancelled)
    store.put(legacy)

    const rawBeforeReload = fs.readFileSync(storePath, 'utf8')
    const reloaded = new CatsApprovalStore(storePath)
    expect(fs.readFileSync(storePath, 'utf8')).toBe(rawBeforeReload)
    expect(reloaded.listPending()).toEqual([])
    expect(reloaded.get('approval_cancelled_user')).toEqual(cancelled)
    expect(reloaded.get('approval_cancelled_run')).toEqual(runCancelled)
    expect(reloaded.get('approval_legacy_rejected_cancel_run')).toEqual({
      ...legacy,
      unknown_field: undefined,
    })
    // 旧记录不改写磁盘：仍保持 rejected + resolved_by='cancel_run'，由展示层映射为已取消（运行时取消）。
    const onDisk = readFileJson()
    const rawLegacy = onDisk.entries.find(
      entry => entry.approval_id === 'approval_legacy_rejected_cancel_run'
    )
    expect(rawLegacy).toMatchObject({ status: 'rejected', resolved_by: 'cancel_run' })
    expect(rawLegacy).not.toHaveProperty('status', 'cancelled')
    expect(rawLegacy).not.toHaveProperty('cancel_reason')
  })

  it('drops unknown cancel_reason values while sanitizing stored entries', () => {
    fs.mkdirSync(storeDir, { recursive: true })
    const valid = makeEntry({
      approval_id: 'approval_cancel_valid',
      status: 'cancelled',
      resolved_at: 2_000,
      resolved_by: 'user',
      cancel_reason: 'interrupted',
    })
    const bogusReason = {
      ...makeEntry({
        approval_id: 'approval_cancel_bogus',
        status: 'cancelled',
        resolved_at: 2_000,
        resolved_by: 'user',
      }),
      cancel_reason: 'made_up_reason',
    }
    fs.writeFileSync(
      storePath,
      JSON.stringify({ version: CATS_APPROVAL_STORE_VERSION, entries: [valid, bogusReason] }),
      'utf8'
    )
    const loaded = new CatsApprovalStore(storePath)
    expect(loaded.get('approval_cancel_valid')?.cancel_reason).toBe('interrupted')
    expect(loaded.get('approval_cancel_bogus')?.status).toBe('cancelled')
    expect(loaded.get('approval_cancel_bogus')?.cancel_reason).toBeUndefined()
    expect(loaded.listPending()).toEqual([])
  })

  it('put is idempotent by approval_id (upsert, no duplicates) and isolates caller-owned objects', () => {
    const store = new CatsApprovalStore(storePath)
    const toolArgs = { questions: [{ question: 'Ship?', options: [{ label: 'Yes' }] }] }
    const first = makeEntry({ approval_id: 'approval_same', tool_args: toolArgs, created_at: 100 })
    store.put(first)
    store.put(first)
    first.tool_args!.questions = []
    expect(store.listAll()).toHaveLength(1)
    expect(store.get('approval_same')?.tool_args).toEqual({
      questions: [{ question: 'Ship?', options: [{ label: 'Yes' }] }],
    })

    const replaced = store.put(makeEntry({ approval_id: 'approval_same', created_at: 200 }))
    expect(replaced.created_at).toBe(200)
    expect(store.listAll()).toHaveLength(1)
    expect(store.get('approval_same')?.created_at).toBe(200)
    expect(readFileJson().entries).toHaveLength(1)

    const listed = store.listAll()
    listed[0].status = 'approved'
    expect(store.get('approval_same')?.status).toBe('pending')

    expect(() => store.put({ ...makeEntry(), approval_id: '' })).toThrow(CatsApprovalStoreError)
    expect(() =>
      store.put({ ...makeEntry(), status: 'bogus' as unknown as CatsStoredApproval['status'] })
    ).toThrow(CatsApprovalStoreError)
    expect(store.listAll()).toHaveLength(1)
  })

  it('falls back to an empty store and backs up corrupt JSON as .corrupt without crashing', () => {
    fs.mkdirSync(storeDir, { recursive: true })
    const corruptContent = '{ not valid json !!!'
    fs.writeFileSync(storePath, corruptContent, 'utf8')
    const warnings: string[] = []
    const store = new CatsApprovalStore(storePath, {
      onWarning: message => warnings.push(message),
    })
    expect(store.listAll()).toEqual([])
    expect(store.listPending()).toEqual([])
    expect(warnings.length).toBeGreaterThan(0)
    expect(fs.readFileSync(`${storePath}.corrupt`, 'utf8')).toBe(corruptContent)

    // 坏文件之后仍可正常写入并恢复服务。
    const entry = makeEntry({ approval_id: 'approval_after_corrupt' })
    store.put(entry)
    expect(readFileJson()).toEqual({ version: 1, entries: [entry] })
    expect(new CatsApprovalStore(storePath).get('approval_after_corrupt')).toEqual(entry)
  })

  it('treats unexpected schema/version as corrupt (backup + empty) and drops only invalid entries', () => {
    fs.mkdirSync(storeDir, { recursive: true })

    fs.writeFileSync(storePath, JSON.stringify({ version: 2, entries: [] }), 'utf8')
    const wrongVersion = new CatsApprovalStore(storePath)
    expect(wrongVersion.listAll()).toEqual([])
    expect(fs.existsSync(`${storePath}.corrupt`)).toBe(true)

    fs.writeFileSync(storePath, JSON.stringify({ version: 1, entries: 'nope' }), 'utf8')
    const badEntriesShape = new CatsApprovalStore(storePath)
    expect(badEntriesShape.listAll()).toEqual([])

    fs.writeFileSync(storePath, JSON.stringify([]), 'utf8')
    const notObject = new CatsApprovalStore(storePath)
    expect(notObject.listAll()).toEqual([])

    const valid = makeEntry({ approval_id: 'approval_valid' })
    const mixed = {
      version: 1,
      entries: [
        valid,
        { approval_id: 'approval_partial' },
        'garbage',
        { ...makeEntry({ approval_id: 'approval_bad_status' }), status: 'weird' },
        { ...makeEntry({ approval_id: 'approval_bad_time' }), expires_at: 'soon' },
        { ...makeEntry({ approval_id: 'approval_extra' }), unknown_field: 'stripped' },
      ],
    }
    fs.writeFileSync(storePath, JSON.stringify(mixed), 'utf8')
    const warnings: string[] = []
    const mixedStore = new CatsApprovalStore(storePath, {
      onWarning: message => warnings.push(message),
    })
    expect(mixedStore.listAll().map(e => e.approval_id)).toEqual([
      'approval_valid',
      'approval_extra',
    ])
    expect((mixedStore.get('approval_extra') as unknown as Record<string, unknown>).unknown_field).toBeUndefined()
    expect(warnings.some(w => w.includes('dropped'))).toBe(true)
  })

  it('returns empty for a missing file and throws (leaving memory unchanged) when the target path is unwritable', () => {
    const missing = new CatsApprovalStore(path.join(tempRoot, 'does', 'not', 'exist', 'asks.json'))
    expect(missing.listAll()).toEqual([])
    expect(missing.filePath).toBe(path.resolve(tempRoot, 'does', 'not', 'exist', 'asks.json'))

    const blocker = path.join(tempRoot, 'blocker-file')
    fs.writeFileSync(blocker, 'x', 'utf8')
    const blocked = new CatsApprovalStore(path.join(blocker, 'asks.json'))
    expect(blocked.listAll()).toEqual([])
    expect(() => blocked.put(makeEntry({ approval_id: 'approval_blocked' }))).toThrow(
      CatsApprovalStoreError
    )
    expect(blocked.listAll()).toEqual([])
  })

  it('keeps memory and previous disk content intact when the atomic rename fails, and cleans up tmp files', () => {
    const store = new CatsApprovalStore(storePath)
    const first = makeEntry({ approval_id: 'approval_first' })
    store.put(first)
    const before = fs.readFileSync(storePath, 'utf8')

    // 在原文件路径放一个同名目录，迫使 rename(tmp -> asks.json) 失败。
    fs.rmSync(storePath, { force: true })
    fs.mkdirSync(storePath)

    const second = makeEntry({ approval_id: 'approval_second' })
    let caught: unknown
    try {
      store.put(second)
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(CatsApprovalStoreError)
    expect((caught as CatsApprovalStoreError).code).toBe('approval_store_write_failed')
    expect(store.listAll()).toEqual([first])
    expect(tmpLeftovers()).toEqual([])
    expect(fs.statSync(storePath).isDirectory()).toBe(true)

    // 移除阻塞目录后恢复写入：原条目与新条目一起原子落盘，内容等价于 before 的合法 JSON 结构。
    fs.rmSync(storePath, { recursive: true, force: true })
    store.put(second)
    expect(JSON.parse(before).entries).toEqual([first])
    expect(readFileJson().entries).toEqual([first, second])
    expect(tmpLeftovers()).toEqual([])
  })

  it('updates and removes entries with persistence, clone isolation and rollback on invalid patches', () => {
    const store = new CatsApprovalStore(storePath)
    const entry = makeEntry({ approval_id: 'approval_u1' })
    store.put(entry)

    const updated = store.update('approval_u1', {
      status: 'rejected',
      resolved_at: 2_000,
      resolved_by: 'user',
    })
    expect(updated).toMatchObject({
      approval_id: 'approval_u1',
      status: 'rejected',
      resolved_at: 2_000,
      resolved_by: 'user',
      created_at: entry.created_at,
    })
    expect(readFileJson().entries[0]).toMatchObject({ status: 'rejected', resolved_at: 2_000 })
    updated!.status = 'approved'
    expect(store.get('approval_u1')?.status).toBe('rejected')

    // approval_id 不可通过 patch 改写。
    const immutable = store.update('approval_u1', {
      approval_id: 'approval_hijack',
      expired_reason: 'timeout',
    } as Partial<CatsStoredApproval>)
    expect(immutable?.approval_id).toBe('approval_u1')
    expect(immutable?.expired_reason).toBe('timeout')
    expect(store.get('approval_hijack')).toBeNull()

    // 不存在的 id：返回 null 且不写盘。
    const rawBefore = fs.readFileSync(storePath, 'utf8')
    expect(store.update('approval_missing', { status: 'approved' })).toBeNull()
    expect(fs.readFileSync(storePath, 'utf8')).toBe(rawBefore)

    // 非法 patch：抛错且内存/磁盘均不变。
    expect(() =>
      store.update('approval_u1', { status: 'not-a-status' as unknown as CatsStoredApproval['status'] })
    ).toThrow(CatsApprovalStoreError)
    expect(store.get('approval_u1')?.status).toBe('rejected')
    expect(fs.readFileSync(storePath, 'utf8')).toBe(rawBefore)

    expect(store.remove('approval_missing')).toBe(false)
    expect(store.remove('approval_u1')).toBe(true)
    expect(store.get('approval_u1')).toBeNull()
    expect(store.listAll()).toEqual([])
    expect(readFileJson().entries).toEqual([])
    expect(store.remove('approval_u1')).toBe(false)
  })

  it('prunes terminal entries older than the retention window and stale pending entries, but never active ones', () => {
    const store = new CatsApprovalStore(storePath)
    const now = 10_000_000
    const maxAgeMs = 1_000_000
    const cutoff = now - maxAgeMs

    const entries: CatsStoredApproval[] = [
      makeEntry({ approval_id: 'pending_active', status: 'pending', expires_at: now + 10_000 }),
      makeEntry({ approval_id: 'pending_stale', status: 'pending', expires_at: cutoff - 1 }),
      makeEntry({ approval_id: 'pending_boundary', status: 'pending', expires_at: cutoff }),
      makeEntry({ approval_id: 'approved_old', status: 'approved', resolved_at: cutoff - 5 }),
      makeEntry({ approval_id: 'approved_recent', status: 'approved', resolved_at: cutoff + 5 }),
      makeEntry({ approval_id: 'rejected_old', status: 'rejected', resolved_at: cutoff - 1 }),
      makeEntry({ approval_id: 'expired_old', status: 'expired', resolved_at: cutoff - 1 }),
      makeEntry({
        approval_id: 'cancelled_old',
        status: 'cancelled',
        resolved_at: cutoff - 1,
        resolved_by: 'user',
        cancel_reason: 'user',
      }),
      makeEntry({
        approval_id: 'cancelled_recent',
        status: 'cancelled',
        resolved_at: cutoff + 5,
        resolved_by: 'run',
        cancel_reason: 'run_cancelled',
      }),
      makeEntry({
        approval_id: 'consumed_delivered_recent',
        status: 'consumed',
        resolved_at: cutoff - 100,
        consumed_at: cutoff + 10,
      }),
      makeEntry({
        approval_id: 'consumed_old',
        status: 'consumed',
        resolved_at: cutoff - 100,
        consumed_at: cutoff - 100,
      }),
      makeEntry({
        approval_id: 'expired_legacy_no_resolved_at',
        status: 'expired',
        expires_at: cutoff - 1,
      }),
    ]
    for (const entry of entries) store.put(entry)

    const removed = store.prune(now, maxAgeMs)
    expect(removed).toBe(8)
    expect(store.listAll().map(e => e.approval_id)).toEqual([
      'pending_active',
      'approved_recent',
      'cancelled_recent',
      'consumed_delivered_recent',
    ])
    expect(readFileJson().entries.map(e => e.approval_id)).toEqual([
      'pending_active',
      'approved_recent',
      'cancelled_recent',
      'consumed_delivered_recent',
    ])
    expect(store.listPending().map(e => e.approval_id)).toEqual(['pending_active'])

    // 幂等：无可清理项时不写盘、返回 0。
    const rawAfterFirstPrune = fs.readFileSync(storePath, 'utf8')
    expect(store.prune(now, maxAgeMs)).toBe(0)
    expect(fs.readFileSync(storePath, 'utf8')).toBe(rawAfterFirstPrune)

    expect(() => store.prune(Number.NaN, maxAgeMs)).toThrow(CatsApprovalStoreError)
    expect(() => store.prune(now, -1)).toThrow(CatsApprovalStoreError)
  })

  it('handles concurrent puts from interleaved async callers without losing entries or corrupting the file', async () => {
    const store = new CatsApprovalStore(storePath)
    const workers = Array.from({ length: 8 }, (_worker, w) =>
      (async () => {
        for (let i = 0; i < 10; i += 1) {
          await new Promise<void>(resolve => setTimeout(resolve, 0))
          store.put(
            makeEntry({
              approval_id: `approval_w${w}_${i}`,
              run_id: `run-${w}`,
              created_at: 10_000 + w * 100 + i,
            })
          )
        }
      })()
    )
    await Promise.all(workers)

    const all = store.listAll()
    expect(all).toHaveLength(80)
    expect(new Set(all.map(e => e.approval_id)).size).toBe(80)
    const onDisk = readFileJson()
    expect(onDisk.version).toBe(1)
    expect(onDisk.entries).toHaveLength(80)
    expect(new Set(onDisk.entries.map(e => e.approval_id)).size).toBe(80)
    expect(tmpLeftovers()).toEqual([])
    expect(new CatsApprovalStore(storePath).listAll()).toHaveLength(80)

    // 同一 id 并发写：幂等覆盖，最终只保留一条。
    await Promise.all(
      Array.from({ length: 20 }, (_unused, i) =>
        Promise.resolve().then(() =>
          store.put(makeEntry({ approval_id: 'approval_shared', created_at: 5_000 + i }))
        )
      )
    )
    expect(store.listAll().filter(e => e.approval_id === 'approval_shared')).toHaveLength(1)
    expect(store.get('approval_shared')?.created_at).toBe(5_019)
    expect(readFileJson().entries).toHaveLength(81)
  })

  it('supports an in-memory store (no file path) without touching disk', () => {
    const store = new CatsApprovalStore(null)
    expect(store.filePath).toBeNull()
    const entry = makeEntry({ approval_id: 'approval_mem' })
    expect(store.put(entry).approval_id).toBe('approval_mem')
    expect(store.listAll()).toEqual([entry])
    expect(store.update('approval_mem', { status: 'approved', resolved_at: 2_000 })?.status).toBe(
      'approved'
    )
    expect(store.prune(999_999_999, 0)).toBe(1)
    expect(store.listAll()).toEqual([])
    expect(tmpLeftovers()).toEqual([])
  })

  it('P0D WP4: sanitizeStoredApproval keeps valid session_id/acts_for/requested_mode and strips invalid ones without dropping the entry', () => {
    const store = new CatsApprovalStore(storePath)
    const entry = makeEntry({
      approval_id: 'approval_wp4_meta',
      session_id: 'cats:cat-1:2:group:g1',
      acts_for: 'member:m1',
      requested_mode: 'full-access',
    })
    store.put(entry)
    expect(store.get('approval_wp4_meta')).toEqual(entry)
    expect(readFileJson().entries[0]).toEqual(entry)

    // Valid variants.
    for (const [acts_for, requested_mode] of [
      ['owner', 'ask'],
      ['anyone', 'accept-edits'],
      ['member:unknown', 'auto'],
      ['member:u-123', 'controlled'],
    ] as const) {
      const rounded = sanitizeStoredApproval({
        ...makeEntry(),
        acts_for,
        requested_mode,
        session_id: 'cats:cat-1:1',
      }) as CatsStoredApproval & Record<string, unknown>
      expect(rounded.acts_for).toBe(acts_for)
      expect(rounded.requested_mode).toBe(requested_mode)
      expect(rounded.session_id).toBe('cats:cat-1:1')
    }

    // Invalid optional values are stripped, yet the entry itself survives (backward/forward compatible).
    const invalidRaw = {
      ...makeEntry({ approval_id: 'approval_wp4_invalid_meta' }),
      session_id: 'bad\u0000session',
      acts_for: 'owner ',
      requested_mode: 'full access!',
    }
    const sanitized = sanitizeStoredApproval(invalidRaw) as (CatsStoredApproval & Record<string, unknown>) | null
    expect(sanitized).not.toBeNull()
    expect(sanitized!.approval_id).toBe('approval_wp4_invalid_meta')
    expect(sanitized!.session_id).toBeUndefined()
    expect(sanitized!.acts_for).toBeUndefined()
    expect(sanitized!.requested_mode).toBeUndefined()
    expect(sanitized).not.toHaveProperty('session_id')
    expect(sanitized).not.toHaveProperty('acts_for')
    expect(sanitized).not.toHaveProperty('requested_mode')

    for (const bad of [
      { acts_for: 'admin' },
      { acts_for: 'member:' },
      { acts_for: `member:${'m'.repeat(129)}` },
      { acts_for: 'member:has space' },
      { acts_for: 42 },
      { acts_for: '' },
      { session_id: '' },
      { session_id: '   ' },
      { session_id: 's'.repeat(201) },
      { session_id: ['x'] },
      { requested_mode: '' },
      { requested_mode: 7 },
      { requested_mode: 'full-access;rm -rf' },
    ]) {
      const out = sanitizeStoredApproval({ ...makeEntry(), ...bad }) as Record<string, unknown> | null
      expect(out, JSON.stringify(bad)).not.toBeNull()
      for (const key of ['session_id', 'acts_for', 'requested_mode']) {
        if (key in bad) expect(out, `${key}:${JSON.stringify(bad)}`).not.toHaveProperty(key)
      }
    }
  })

  it('P0D WP4: loads legacy approval files without the new optional fields unchanged and never rewrites them on load', () => {
    fs.mkdirSync(storeDir, { recursive: true })
    const legacyPending = makeEntry({
      approval_id: 'approval_legacy_pending',
      status: 'pending',
      created_at: 1_000,
      expires_at: 121_000,
    })
    const legacyApproved = makeEntry({
      approval_id: 'approval_legacy_approved',
      status: 'approved',
      resolved_at: 2_000,
      resolved_by: 'user',
    })
    const legacyExpired = makeEntry({
      approval_id: 'approval_legacy_expired',
      status: 'expired',
      resolved_at: 2_100,
      resolved_by: 'restart',
      expired_reason: 'interrupted',
    })
    const legacyConsumed = makeEntry({
      approval_id: 'approval_legacy_consumed',
      status: 'consumed',
      resolved_at: 2_000,
      resolved_by: 'user',
      consumed_at: 2_050,
    })
    const legacyFile = {
      version: 1,
      entries: [legacyPending, legacyApproved, legacyExpired, legacyConsumed],
    }
    const rawBefore = JSON.stringify(legacyFile, null, 2)
    fs.writeFileSync(storePath, rawBefore, 'utf8')

    const loaded = new CatsApprovalStore(storePath)
    expect(fs.readFileSync(storePath, 'utf8')).toBe(rawBefore)
    expect(loaded.listAll()).toEqual([legacyPending, legacyApproved, legacyExpired, legacyConsumed])
    for (const entry of loaded.listAll()) {
      expect(entry).not.toHaveProperty('session_id')
      expect(entry).not.toHaveProperty('acts_for')
      expect(entry).not.toHaveProperty('requested_mode')
    }
    expect(loaded.listPending().map(e => e.approval_id)).toEqual(['approval_legacy_pending'])

    // New entries with optional fields round-trip alongside legacy entries.
    const modern = makeEntry({
      approval_id: 'approval_modern',
      session_id: 'cats:cat-1:2',
      acts_for: 'owner',
      requested_mode: 'full-access',
    })
    loaded.put(modern)
    const reloaded = new CatsApprovalStore(storePath)
    expect(reloaded.get('approval_modern')).toEqual(modern)
    expect(reloaded.get('approval_legacy_pending')).toEqual(legacyPending)
    expect(reloaded.get('approval_legacy_consumed')).toEqual(legacyConsumed)
  })
})