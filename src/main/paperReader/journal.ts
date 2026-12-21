import { open, mkdir, readFile, unlink, readdir, lstat, realpath, rename, type FileHandle } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { randomUUID } from 'node:crypto'
import type { Identity, Note, PaperResults, RequestFor, Snapshot } from '../../shared/paperReader'
import { fail, hash, Fault, omissionMarker } from './common'
import { createLockEngine } from '../automation/lock-primitive/pidLockDir'
const engine = createLockEngine({ ioRetry: 0 })
type Write = RequestFor<'saveNote' | 'rebind'>
type RecordV1 = {
  version: 1
  seq: number
  revision: string
  opId: string
  fingerprint: string
  note: Omit<Note, 'snapshot'>
  snapshotKey: string
  prev: string
}
type Index = {
  notes: Map<string, Note>
  ops: Map<string, { fingerprint: string; note: Note }>
  prev: string
  recovered: boolean
}
const encode = (v: unknown) => JSON.stringify(v)
const noEntry = (e: unknown) => (e as NodeJS.ErrnoException).code === 'ENOENT'
async function safe(path: string, limit: number) {
  const s = await lstat(path).catch((e) => (noEntry(e) ? null : fail('IO')))
  if (s && (!s.isFile() || s.isSymbolicLink() || s.nlink !== 1 || s.size > limit)) fail('REPAIR')
  return !!s
}
async function append(file: FileHandle, data: string) {
  const bytes = Buffer.from(data)
  let offset = 0
  while (offset < bytes.length) {
    const n = (await file.write(bytes, offset, bytes.length - offset)).bytesWritten
    if (!n) fail('IO')
    offset += n
  }
  await file.sync()
}
async function durable(path: string, data: string) {
  const f = await open(path, 'wx', 0o600)
  try {
    await append(f, data)
  } finally {
    await f.close()
  }
}
export class Journal {
  private dir: string
  private base: string
  metrics = { waitMs: 0, heldMs: 0 }
  constructor(
    root: string,
    private identity: Identity,
  ) {
    this.dir = join(root, hash(identity.workspaceId + ':' + identity.libraryId))
    this.base = join(this.dir, identity.revision)
  }
  private async locked<T>(run: () => Promise<T>) {
    const started = performance.now()
    await mkdir(this.dir, { recursive: true, mode: 0o700 })
    if ((await realpath(this.dir)) !== resolve(this.dir)) fail('DENIED')
    const lock = join(this.dir, 'writing.lock')
    const state = await lstat(lock).catch((e) => (noEntry(e) ? null : fail('IO')))
    if (state && (!state.isDirectory() || state.isSymbolicLink())) fail('BUSY')
    const acquiredLock = engine.acquire(lock)
    if (!acquiredLock.ok) fail('BUSY')
    const acquired = performance.now()
    this.metrics.waitMs = acquired - started
    try {
      return await run()
    } finally {
      const released = engine.release(acquiredLock.token)
      this.metrics.heldMs = performance.now() - acquired
      if (released.status !== 'released') fail('REPAIR')
    }
  }
  private async replay(revision: string): Promise<Index> {
    const index: Index = {
      notes: new Map(),
      ops: new Map(),
      prev: '',
      recovered: false,
    }
    const path = join(this.dir, revision + '.jsonl')
    if (!(await safe(path, 16777216))) return index
    const raw = await readFile(path)
    const end = raw.lastIndexOf(10) + 1
    if (end < raw.length) {
      // Repair belongs to the active revision only. Inspection must preserve old bytes.
      if (revision !== this.identity.revision) fail('REPAIR')
      await durable(path + '.tail.' + randomUUID(), raw.subarray(end).toString('base64'))
      const file = await open(path, 'r+')
      try {
        await file.truncate(end)
        await file.sync()
      } finally {
        await file.close()
      }
      index.recovered = true
    }
    let materialized = 0
    for (const line of raw.subarray(0, end).toString().split('\n').slice(0, -1)) {
      try {
        const { event, checksum }: { event: RecordV1; checksum: string } = JSON.parse(line)
        if (
          event.version !== 1 ||
          event.seq > 2048 ||
          typeof event.note.body !== 'string' ||
          event.note.body.length > 16000 ||
          typeof event.note.noteId !== 'string' ||
          !/^[\w.-]{1,128}$/.test(event.note.noteId) ||
          hash(encode(event)) !== checksum ||
          event.prev !== index.prev ||
          event.revision !== revision ||
          event.seq !== index.ops.size + 1 ||
          index.ops.has(event.opId) ||
          !/^[a-f0-9]{64}$/.test(event.snapshotKey)
        )
          fail('REPAIR')
        const filename = join(this.dir, event.snapshotKey + '.snapshot')
        if (!(await safe(filename, 2100000))) fail('REPAIR')
        const bytes = await readFile(filename)
        if ((materialized += bytes.length) > 33554432 || hash(bytes) !== event.snapshotKey) fail('REPAIR')
        const snapshot: Snapshot = JSON.parse(bytes.toString())
        if (
          snapshot.revision !== revision ||
          !/^[a-f0-9]{64}$/.test(snapshot.sha256) ||
          !/^native[0-9]{1,4}$/.test(snapshot.layout) ||
          !/^\d{1,5}\.\d{1,5}\.\d{1,5}$/.test(snapshot.parser) ||
          !/^icu\d{1,4}(?:\.\d{1,4}){0,3}$/.test(snapshot.segmenter) ||
          hash([snapshot.sha256, snapshot.parser, snapshot.layout, snapshot.segmenter].join(':')) !== revision ||
          (revision === this.identity.revision && snapshot.sha256 !== this.identity.sha256) ||
          typeof snapshot.raw !== 'string' ||
          snapshot.raw.length > 67000 ||
          !Array.isArray(snapshot.fragments) ||
          !snapshot.fragments.length ||
          snapshot.fragments.length > 512 ||
          snapshot.fragments.some(
            (f) =>
              !Number.isInteger(f.frame.page0) ||
              f.frame.page0 < 0 ||
              f.frame.page0 >= 2000 ||
              typeof f.text !== 'string' ||
              typeof f.separator !== 'string',
          ) ||
          snapshot.fragments.map((f) => f.separator + f.text).join('') !== snapshot.raw ||
          JSON.stringify(snapshot.omissions ?? []) !==
            JSON.stringify(
              snapshot.fragments.flatMap((f, i) =>
                f.separator === omissionMarker && i > 0 ? [{ beforeFragment: i }] : [],
              ),
            ) ||
          snapshot.libraryId !== this.identity.libraryId ||
          snapshot.workspaceId !== this.identity.workspaceId ||
          event.note.noteRev !== (index.notes.get(event.note.noteId)?.noteRev ?? 0) + 1
        )
          fail('REPAIR')
        const { snapshotId, ...content } = snapshot
        if (
          hash(
            encode([event.note.noteId, event.note.noteRev - 1, event.note.body, content, event.note.previous]),
          ) !== event.fingerprint
        )
          fail('REPAIR')
        const note = { ...event.note, snapshot }
        index.notes.set(note.noteId, note)
        index.ops.set(event.opId, { fingerprint: event.fingerprint, note })
        index.prev = checksum
      } catch {
        fail('REPAIR')
      }
    }
    return index
  }
  async save(r: Write, snapshot: Snapshot, guard: () => Promise<void>, commit: () => void) {
    return this.locked(async () => {
      const index = await this.replay(this.identity.revision)
      const previous = r.op === 'rebind' ? { revision: r.previousRevision, noteId: r.previousNoteId } : undefined
      const { snapshotId, ...content } = snapshot
      const fingerprint = hash(encode([r.noteId, r.expectedNoteRev, r.body, content, previous]))
      const known = index.ops.get(r.opId)
      if (known) {
        if (known.fingerprint !== fingerprint) fail('REPLAY')
        const f = await open(this.base + '.jsonl', 'r+')
        try {
          await f.sync()
        } finally {
          await f.close()
        }
        return known.note
      }
      const current = index.notes.get(r.noteId)?.noteRev ?? 0
      if (current !== r.expectedNoteRev) fail('CONFLICT', current)
      if (previous) {
        if (
          previous.revision === this.identity.revision ||
          r.expectedNoteRev !== 0 ||
          !/^[a-f0-9]{64}$/.test(previous.revision) ||
          !(await this.replay(previous.revision)).notes.has(previous.noteId)
        )
          fail('INVALID')
      }
      const text = encode(snapshot),
        snapshotKey = hash(text),
        path = join(this.dir, snapshotKey + '.snapshot')
      const event: RecordV1 = {
        version: 1,
        seq: index.ops.size + 1,
        revision: this.identity.revision,
        opId: r.opId,
        fingerprint,
        note: {
          noteId: r.noteId,
          noteRev: current + 1,
          body: r.body,
          previous,
        },
        snapshotKey,
        prev: index.prev,
      }
      const line = encode({ event, checksum: hash(encode(event)) }) + '\n'
      const size = (await lstat(this.base + '.jsonl').catch((e) => (noEntry(e) ? null : fail('IO'))))?.size ?? 0
      const total = [...index.ops.values()].reduce(
        (size, e) => size + Buffer.byteLength(encode(e.note.snapshot)),
        Buffer.byteLength(text),
      )
      if (total > 33554432 || size + Buffer.byteLength(line) > 16777216 || event.seq > 2048) fail('LIMIT')
      await guard()
      if (!(await safe(path, 2100000))) {
        const stage = path + '.' + randomUUID() + '.tmp'
        try {
          await durable(stage, text)
          await rename(stage, path)
        } finally {
          await unlink(stage).catch(() => {})
        }
      } else if (hash(await readFile(path)) !== snapshotKey) fail('REPAIR')
      await guard()
      commit()
      const f = await open(this.base + '.jsonl', 'a', 0o600)
      try {
        await append(f, line)
      } finally {
        await f.close()
      }
      return { ...event.note, snapshot }
    })
  }
  private async historical(revision: string) {
    try {
      return await this.replay(revision)
    } catch (error) {
      if (error instanceof Fault && error.code === 'REPAIR') return null
      throw error
    }
  }
  async readHistory(
    revision: string,
    noteId: string,
    visible: (snapshot: Snapshot) => Promise<boolean>,
  ): Promise<PaperResults['readHistory']> {
    if (!/^[a-f0-9]{64}$/.test(revision)) fail('INVALID')
    if (revision === this.identity.revision) return { status: 'restricted', reason: 'CURRENT_REVISION' }
    // Replay under the journal lock. Rendering pages for a historical
    // visibility check must not hold the writer lock.
    const index = await this.locked(() => this.historical(revision))
    if (!index) return { status: 'restricted', reason: 'UNVERIFIED' }
    const note = index.notes.get(noteId)
    if (!note) return { status: 'missing', reason: 'NOT_FOUND' }
    const { sha256, layout, parser, segmenter, raw, fragments } = note.snapshot
    if (sha256 !== this.identity.sha256) return { status: 'restricted', reason: 'DOCUMENT_CHANGED' }
    if (!(await visible(note.snapshot))) return { status: 'restricted', reason: 'UNVERIFIED' }
    return {
      status: 'available',
      trusted: false,
      revision,
      noteId,
      noteRev: note.noteRev,
      body: note.body,
      excerpt: raw,
      pages0: [...new Set(fragments.map((f) => f.frame.page0))],
      layout,
      parser,
      segmenter,
    }
  }
  async list(cursor = 0, history = false): Promise<PaperResults['listNotes']> {
    return this.locked(async () => {
      const index = await this.replay(this.identity.revision)
      const result: PaperResults['listNotes'] = {
        notes: [...index.notes.values()].slice(cursor, cursor + 10),
        history: [],
        recovered: index.recovered,
      }
      if (cursor + 10 < index.notes.size) result.next = cursor + 10
      if (history)
        for (const name of (await readdir(this.dir)).filter((n) => /^[a-f0-9]{64}\.jsonl$/.test(n)).slice(-32)) {
          const revision = name.slice(0, 64)
          if (revision === this.identity.revision) continue
          const prior = await this.historical(revision)
          if (!prior) {
            result.historyIssues ??= []
            result.historyIssues.push({ revision, reason: 'UNVERIFIED' })
            continue
          }
          for (const { noteId, noteRev } of prior.notes.values())
            result.history.push({ revision, noteId, noteRev })
        }
      return result
    })
  }
}
