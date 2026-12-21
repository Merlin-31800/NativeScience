import { randomUUID } from 'node:crypto'
import { lstat, realpath, access } from 'node:fs/promises'
import { constants } from 'node:fs'
import { posix } from 'node:path'
import type { LibraryService } from '../library/LibraryService'
import type { ProviderConfig } from '../../shared/types'
import {
  paperSchema,
  type PaperRequest,
  type PaperReply,
  type PaperProgress,
  type PaperResults,
  type Snapshot,
  type Identity,
  type Capabilities,
  type Coverage,
  type RequestFor,
  type Part,
} from '../../shared/paperReader'
import { hash, fail, Fault, check, messages, layout, parser, seg } from './common'
import { Journal } from './journal'
import { Parser, Queue } from './scheduler'
import { ColumnLock, freeze, hit, sheet, type ParsedPage, type Sheet } from './selection'
import { answer, whitelist, safeExcerpt, type Sources } from './answer'
import { quad } from './layout'
type Grant = {
  path: string
  entry: string
  owner: string
  stamp: string
  expires: number
}
type Session = Grant & {
  handle: string
  generation: number
  identity: Identity
  pages: number
  extract: boolean
  parser: Parser
  journal: Journal
  snapshots: Map<string, Snapshot>
  layouts: Map<number, Sheet>
  cache: Map<string, ParsedPage>
  copies: Map<string, string>
}
type Task = {
  owner: string
  handle?: string
  generation: number
  revision: string
  controller: AbortController
  committed: boolean
}
export interface Ports {
  library: LibraryService
  root: string
  worker: string
  write: (text: string) => void
  model?: () => Promise<Pick<ProviderConfig, 'activeModelId' | 'activeProviderId'>>
}
const expires = () => Date.now() + 1800000
function capabilities(extract: boolean, configured = false): Capabilities {
  return {
    visionStatus: 'unconfigured',
    modelConfigured: configured,
    model: '无已验证的本机模型',
    vision: '视觉模型未配置',
    structure: extract ? 'native-grid' : 'restricted',
    image: 'view-only',
    local: extract ? 'extractive' : 'restricted',
  }
}
function put<K, T>(map: Map<K, T>, key: K, value: T, count: number) {
  map.delete(key)
  map.set(key, value)
  if (map.size > count) map.delete(map.keys().next().value!)
}
export class PaperService {
  private grants = new Map<string, Grant>()
  private sessions = new Map<string, Session>()
  private tasks = new Map<string, Task>()
  private generation = 0
  readonly queue = new Queue()
  private hits = 0
  readonly diagnostics: {
    hits: number
    cacheBytes: number
    lock?: { waitMs: number; heldMs: number }
    id: string
    op: string
    generation: number
    ms: number
    status: string
    active: number
    waiting: number
    started: number
  }[] = []
  constructor(private ports: Ports) {}
  private drop(s: Session) {
    this.sessions.delete(s.handle)
    for (const t of this.tasks.values())
      if (t.handle === s.handle && !t.committed) t.controller.abort(new Fault('EXPIRED'))
    s.parser.close()
    s.cache.clear()
    s.snapshots.clear()
    s.layouts.clear()
  }
  revoke() {
    for (const t of this.tasks.values()) if (!t.committed) t.controller.abort(new Fault('EXPIRED'))
    for (const s of this.sessions.values()) this.drop(s)
    this.grants.clear()
  }
  sweep() {
    for (const s of this.sessions.values()) if (s.expires < Date.now()) this.drop(s)
    for (const [key, g] of this.grants) if (g.expires < Date.now()) this.grants.delete(key)
  }
  private async inspect(entry: string) {
    try {
      if (
        !/\.pdf$/i.test(entry) ||
        entry.includes('\\') ||
        entry.includes(':') ||
        entry.split('/').some((p) => !p || p.startsWith('.') || /[. ]$/.test(p))
      )
        fail('DENIED')
      const path = await this.ports.library.absolutePath(entry)
      if ((await realpath(path)) !== path) fail('DENIED')
      const info = await lstat(path, { bigint: true })
      if (!info.isFile() || info.nlink !== 1n || info.isSymbolicLink()) fail('DENIED')
      if (info.size > 134217728n) fail('LIMIT')
      await access(path, constants.R_OK)
      return {
        path,
        stamp: [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join('.'),
      }
    } catch (e) {
      if (e instanceof Fault) throw e
      fail('DENIED')
    }
  }
  async invoke(
    input: unknown,
    context: () => string | undefined,
    progress: (p: PaperProgress) => void = () => {},
  ): Promise<PaperReply<keyof PaperResults>> {
    const start = performance.now()
    const parsed = paperSchema.safeParse(input)
    const r = parsed.success ? parsed.data : undefined
    const env = {
      version: 1 as const,
      requestId: r?.requestId ?? '',
      generation: r?.generation ?? 0,
      revision: r?.revision ?? '',
    }
    let status = 'OK',
      timer: ReturnType<typeof setTimeout> | undefined,
      task: Task | undefined
    try {
      if (!r) fail('INVALID')
      const owner = context() || fail('DENIED')
      this.sweep()
      if (r.op === 'cancel') {
        const t = this.tasks.get(r.target)
        if (
          t &&
          (t.owner !== owner ||
            t.generation !== r.generation ||
            t.revision !== r.revision ||
            t.handle !== r.handle)
        )
          fail('DENIED')
        const cancelled = !!t && !t.committed && !t.controller.signal.aborted
        if (cancelled) t!.controller.abort(new Fault('CANCELLED'))
        return { ...env, ok: true, result: { cancelled } }
      }
      if (this.tasks.has(r.requestId)) fail('REPLAY')
      if (this.tasks.size >= 96 && r.op !== 'close') fail('BUSY')
      const controller = new AbortController(),
        signal = controller.signal
      task = {
        owner,
        controller,
        committed: false,
        generation: r.generation,
        revision: r.revision,
        handle: 'handle' in r ? r.handle : undefined,
      }
      this.tasks.set(r.requestId, task)
      timer = setTimeout(
        () => {
          if (!task?.committed) controller.abort(new Fault('TIMEOUT'))
        },
        r.op === 'ask' ? 300000 : 60000,
      )
      const valid = () => {
        check(signal)
        if (context() !== owner) fail('EXPIRED')
      }
      const guard = async (g: Grant) => {
        valid()
        const current = await this.inspect(g.entry)
        valid()
        if (g.expires < Date.now()) fail('EXPIRED')
        if (current.stamp !== g.stamp || current.path !== g.path) fail('CHANGED')
      }
      if (r.op === 'authorize') {
        const info = await this.inspect(r.entry)
        const dir = posix.dirname(r.entry)
        const entries = await this.ports.library.list(dir === '.' ? '' : dir)
        valid()
        if (!entries.some((e) => e.path === r.entry && e.kind === 'file')) fail('DENIED')
        const grant = randomUUID()
        put(this.grants, grant, { ...info, entry: r.entry, owner, expires: Date.now() + 60000 }, 32)
        return { ...env, ok: true, result: { grant } }
      }
      if (r.op === 'open') {
        const grant = this.grants.get(r.grant) ?? fail('EXPIRED')
        if (grant.owner !== owner) fail('DENIED')
        await guard(grant)
        if (this.sessions.size >= 2) fail('BUSY')
        const handle = randomUUID()
        const worker = new Parser(this.ports.worker, {
          kind: 'open',
          path: grant.path,
          stamp: grant.stamp,
          password: r.password,
        })
        try {
          const model = await this.ports.model?.()
          valid()
          const meta = await this.queue.run(handle, 'open', signal, (s) => worker.open(s))
          await guard(grant)
          if (!this.grants.has(r.grant)) fail('EXPIRED')
          if (this.sessions.size >= 2) fail('BUSY')
          const identity: Identity = {
            workspaceId: owner.split(':')[0],
            libraryId: hash(grant.entry),
            sha256: meta.sha256,
            revision: hash([meta.sha256, parser, layout, seg].join(':')),
            layout,
            parser,
            segmenter: seg,
          }
          const generation = ++this.generation
          this.grants.delete(r.grant)
          this.sessions.set(handle, {
            ...grant,
            expires: expires(),
            handle,
            generation,
            identity,
            pages: meta.pages,
            extract: meta.extract,
            parser: worker,
            journal: new Journal(this.ports.root, identity),
            snapshots: new Map(),
            layouts: new Map(),
            cache: new Map(),
            copies: new Map(),
          })
          return {
            ...env,
            ok: true,
            result: {
              ...meta,
              ...identity,
              generation,
              handle,
              capabilities: capabilities(meta.extract, !!model?.activeModelId),
            },
          }
        } catch (e) {
          worker.close()
          throw e
        }
      }
      const session = this.sessions.get(r.handle)
      if (!session && r.op === 'close') return { ...env, ok: true, result: { closed: true } }
      if (!session) fail('EXPIRED')
      if (session.owner !== owner) fail('DENIED')
      if (session.generation !== r.generation || session.identity.revision !== r.revision) fail('EXPIRED')
      if (r.op === 'close') {
        task.committed = true
        this.drop(session)
        return { ...env, ok: true, result: { closed: true } }
      }
      const verify = async () => {
        await guard(session)
        if (!this.sessions.has(session.handle)) fail('EXPIRED')
      }
      await verify()
      session.expires = expires()
      if (!session.extract && r.op !== 'getPage' && r.op !== 'capabilities') fail('DENIED')
      const result = await this.run(session, r, task, verify, (done, total) => {
        valid()
        progress({ ...env, done, total })
      })
      if (!task.committed) await verify()
      return { ...env, ok: true, result }
    } catch (e) {
      const error = e instanceof Fault ? e : new Fault('IO')
      status = error.code
      return {
        ...env,
        ok: false,
        error: {
          code: error.code,
          currentRev: error.currentRev,
          message: error instanceof ColumnLock ? '已锁定起始栏，请开启续栏再选' : messages[error.code],
          retry: !['INVALID', 'DENIED', 'DAMAGED', 'REPAIR', 'VISION_UNAVAILABLE', 'REPLAY'].includes(error.code),
        },
      }
    } finally {
      clearTimeout(timer)
      if (task) this.tasks.delete(env.requestId)
      const session = task?.handle ? this.sessions.get(task.handle) : undefined
      const cacheBytes = [...this.sessions.values()].reduce(
        (sum, s) => sum + [...s.cache.values()].reduce((n, p) => n + p.png.length, 0),
        0,
      )
      this.diagnostics.push({
        hits: this.hits,
        cacheBytes,
        lock:
          session && ['listNotes', 'readHistory', 'saveNote', 'rebind'].includes(r!.op)
            ? { ...session.journal.metrics }
            : undefined,
        id: hash(env.requestId).slice(0, 12),
        op: r?.op ?? 'invalid',
        generation: env.generation,
        ms: performance.now() - start,
        status,
        ...this.queue.stats,
      })
      if (this.diagnostics.length > 256) this.diagnostics.shift()
    }
  }
  private async page(s: Session, page0: number, signal: AbortSignal, scale = 0.5, rotation = 0) {
    if (page0 >= s.pages) fail('BAD_PAGE')
    const key = [page0, scale, rotation].join(':')
    const cached = s.cache.get(key)
    if (cached) {
      this.hits++
      put(s.layouts, page0, sheet(cached), 32)
      return cached
    }
    return this.queue.run(s.handle, key, signal, async (shared) => {
      const page = await s.parser.page({ kind: 'page', page0, scale, rotation }, shared)
      check(shared)
      put(s.layouts, page0, sheet(page), 32)
      put(s.cache, key, page, 4)
      while ([...s.cache.values()].reduce((n, p) => n + p.png.length, 0) > 32000000)
        s.cache.delete(s.cache.keys().next().value!)
      return page
    })
  }
  private async run(
    s: Session,
    r: Exclude<PaperRequest, RequestFor<'authorize' | 'open' | 'close' | 'cancel'>>,
    task: Task,
    guard: () => Promise<void>,
    progress: (done: number, total: number) => void,
  ): Promise<PaperResults[keyof PaperResults]> {
    const signal = task.controller.signal
    const get = (n: number) => s.layouts.get(n) ?? fail('NOT_READY')
    const snap = (id: string) => s.snapshots.get(id) ?? fail('NOT_READY')
    const remember = (snapshot: Snapshot) => {
      put(s.snapshots, snapshot.snapshotId, structuredClone(snapshot), 128)
      return snapshot
    }
    const commit = () => {
      check(signal)
      task.committed = true
    }
    const revalidate = async (snapshot: Snapshot, historical = false) => {
      if (
        (!historical && snapshot.revision !== s.identity.revision) ||
        snapshot.workspaceId !== s.identity.workspaceId ||
        snapshot.libraryId !== s.identity.libraryId ||
        snapshot.sha256 !== s.identity.sha256
      )
        fail('CHANGED')
      const pages = new Map<number, Sheet>()
      for (const f of snapshot.fragments) {
        const p = f.frame.page0
        if (!pages.has(p)) pages.set(p, s.layouts.get(p) ?? sheet(await this.page(s, p, signal)))
      }
      const fresh = freeze(
        s.identity,
        (n) => pages.get(n) ?? fail('AMBIGUOUS'),
        snapshot.parts,
        snapshot.separator,
      )
      if (
        (!historical && JSON.stringify(snapshot.fragments) !== JSON.stringify(fresh.fragments)) ||
        JSON.stringify(snapshot.omissions) !== JSON.stringify(fresh.omissions) ||
        snapshot.joined !== fresh.joined ||
        snapshot.raw !== fresh.raw ||
        snapshot.tsv !== fresh.tsv
      )
        fail('AMBIGUOUS')
      return snapshot
    }
    switch (r.op) {
      case 'capabilities':
        return capabilities(s.extract, !!(await this.ports.model?.())?.activeModelId)
      case 'getPage': {
        const { omissions, ...page } = await this.page(s, r.page0, signal, r.scale, r.rotation)
        return {
          ...page,
          blocks: structuredClone(page.blocks),
          ...(page.omissionLinks ? { omissionLinks: structuredClone(page.omissionLinks) } : {}),
        }
      }
      case 'hit':
        return hit(get(r.page0), r)
      case 'freeze':
        return remember(freeze(s.identity, get, r.parts, r.separator))
      case 'vision': {
        if (r.page0 >= s.pages) fail('BAD_PAGE')
        const region = r.regionSnapshotId ? snap(r.regionSnapshotId) : undefined
        if (
          region &&
          (region.fragments.length !== 1 ||
            region.fragments[0].frame.page0 !== r.page0 ||
            region.fragments[0].source !== 'area')
        )
          fail('INVALID')
        // The project provider ID is not an authorization to transmit images.
        return unavailableVision({
          model: await this.ports.model?.(),
          revision: s.identity.revision,
          sha256: s.identity.sha256,
          page0: r.page0,
          quad: region?.fragments[0].quad ?? quad([0, 0, 1, 1]),
          regionSnapshotId: r.regionSnapshotId,
        })
      }
      case 'copy': {
        const snapshot = snap(r.snapshotId),
          value = r.format === 'tsv' ? snapshot.tsv : snapshot.raw
        if (!value?.trim()) fail('INVALID')
        const fingerprint = r.snapshotId + r.format
        await guard()
        const known = s.copies.get(r.opId)
        if (known && known !== fingerprint) fail('REPLAY')
        if (!known) {
          commit()
          this.ports.write(value)
          put(s.copies, r.opId, fingerprint, 1024)
        }
        return { copied: true }
      }
      case 'saveNote':
      case 'rebind': {
        const current = snap(r.snapshotId)
        if (r.op === 'rebind') await revalidate(current)
        const { noteId, noteRev, previous } = await s.journal.save(r, current, guard, commit)
        return { noteId, noteRev, previous }
      }
      case 'readHistory':
        return s.journal.readHistory(r.previousRevision, r.previousNoteId, async (snapshot) => {
          try {
            await revalidate(snapshot, true)
            return true
          } catch (error) {
            if (
              error instanceof Fault &&
              ['CANCELLED', 'TIMEOUT', 'DENIED', 'CHANGED', 'EXPIRED'].includes(error.code)
            )
              throw error
            return false
          }
        })
      case 'listNotes': {
        const result = await s.journal.list(r.cursor, r.history)
        for (const note of result.notes) await revalidate(note.snapshot)
        for (const note of result.notes) remember(note.snapshot)
        return result
      }
      case 'resolve':
        return structuredClone(await revalidate(snap(r.snapshotId)))
      case 'ask': {
        const coverage: Coverage[] = [],
          sources: Sources = new Map()
        let budget = 24000000
        const ingest = (page: Sheet, part: Part) => {
          const single = freeze(s.identity, () => page, [part], '\n')
          if (!single.raw.trim() || !safeExcerpt(single.fragments[0], page.blocks)) return false
          if ((budget -= JSON.stringify(single).length) <= 0) return
          for (const [key, value] of whitelist([single])) sources.set(key, value)
          return true
        }
        if (r.source === 'document') {
          for (let i = 0; i < s.pages; i++) {
            const c: Coverage = { page0: i, read: [], pending: [] }
            coverage.push(c)
            if (budget <= 0) {
              check(signal)
              c.reason = 'truncated'
            } else
              try {
                await guard()
                const page = s.layouts.get(i) ?? sheet(await this.page(s, i, signal))
                if (page.state === 'blank') c.reason = 'blank'
                if (page.state === 'mixed' || page.state === 'visual') c.reason = 'visual'
                for (const b of page.blocks) {
                  if (!b.text) {
                    // An empty recovered table cell contains no unread text.
                    if (b.cell) {
                      c.read.push(b.blockId)
                      continue
                    }
                    c.pending.push(b.blockId)
                    continue
                  }
                  const accepted =
                    budget > 0 &&
                    ingest(page, {
                      kind: 'block',
                      page0: i,
                      blockId: b.blockId,
                    })
                  if (!accepted) {
                    c.reason = budget <= 0 ? 'truncated' : (c.reason ?? 'partial')
                    c.pending.push(b.blockId)
                  } else c.read.push(b.blockId)
                }
              } catch (e) {
                if (!(e instanceof Fault) || !['BAD_PAGE', 'LIMIT', 'TIMEOUT'].includes(e.code)) throw e
                c.reason = 'failed'
              }
            progress(i + 1, s.pages)
          }
        } else {
          for (const id of new Set(r.source)) {
            const snapshot = snap(id)
            for (const f of snapshot.fragments) {
              const n = f.frame.page0
              const page = s.layouts.get(n) ?? sheet(await this.page(s, n, signal))
              const key = { page0: n, blockId: f.blockId }
              if (!f.text) {
                coverage.push({
                  page0: n,
                  read: [],
                  pending: [f.blockId],
                  reason: 'visual',
                })
                continue
              }
              const b = page.blocks.find((b) => b.blockId === f.blockId) ?? fail('AMBIGUOUS')
              const part: Part =
                f.start === 0 && f.end === b.breaks.length - 1
                  ? { kind: 'block', ...key }
                  : {
                      kind: 'range',
                      from: { ...key, offset: f.start },
                      to: { ...key, offset: f.end },
                      margins: true,
                    }
              const checkText = freeze(s.identity, () => page, [part], '\n')
              if (checkText.raw !== f.text) fail('AMBIGUOUS')
              const accepted = ingest(page, part)
              if (budget <= 0) fail('LIMIT')
              coverage.push(
                accepted
                  ? { page0: n, read: [f.blockId], pending: [] }
                  : {
                      page0: n,
                      read: [],
                      pending: [f.blockId],
                      reason: 'partial',
                    },
              )
            }
          }
        }
        const result = answer(
          s.identity.revision,
          sources,
          r.question,
          r.mode,
          coverage,
          r.source === 'document',
          s.pages,
        )
        for (const c of result.citations) remember(c.snapshot)
        return result
      }
    }
  }
}
function unavailableVision(
  _input: import('../../shared/paperReader').VisionInput & {
    model: Awaited<ReturnType<NonNullable<Ports['model']>>> | undefined
  },
): never {
  fail('VISION_UNAVAILABLE')
}
