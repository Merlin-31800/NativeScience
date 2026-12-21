// Native Science DW-001 · 2026-12-19. Single broker for the editor, tools and library.
// This module also loads in the Node-only LibraryService. No Electron side effects.
import { randomUUID } from 'node:crypto'
import { commitWindows } from './windows-commit'
import { dirname, basename, join, resolve, isAbsolute } from 'node:path'
import { lstat, mkdir, readdir, unlink } from 'node:fs/promises'
import JSZip from 'jszip'
import { XMLParser, XMLValidator } from 'fast-xml-parser'
import {
  type ParsedDocFull,
  verifyProtectionPassword,
  parseDocx,
  buildBlankDocx,
} from '../../packages/docx-engine'
import {
  assertVersion,
  digest,
  disk,
  fail,
  key,
  parentId,
  replaceVerified,
  version,
  within,
  type Version,
} from './atomic-write'
import {
  renameDocPassword,
  encryptDocx,
  decryptDocx,
  isEncryptedDocx,
  rememberDocPassword,
  snapshotDocPassword,
  commitDocPasswordSave,
  forgetDocPasswords,
  discardDocPasswordIntents,
  docPasswordFor,
  setDocPassword,
} from './docx-encryption'
import type {
  BindSessionRequest,
  BindSessionResult,
  UnlockRequest,
  RelocateRequest,
  DocRequest,
  DocRef,
  ActivateRequest,
  OpenRequest,
  OpenResult,
  RecoveryRequest,
  RecoveryResult,
  SaveRequest,
  SaveResult,
} from '../../shared/docxWriting'

export type Scope = { workspaceId: string; root: string }
interface Host {
  scope: () => Scope
  hasSession?: (id: string) => Promise<boolean>
  library: string
  recovery: string
  owns: (wc: number) => boolean
  directory?: (wc: number) => Promise<string | null>
  relocated?: (source: string, target: string) => void
  pick: (wc: number, name?: string) => Promise<string | null>
  saved: (file: string, source: 'tool' | 'editor') => void
}
type Lease = {
  wc: number
  ref: DocRef
  grantId: string
  path: string | null
  base: Version | null
  encrypted: boolean
  policy: Editorial
  readOnly: boolean
  view: boolean
  expires: number
  unknown: boolean
  recoveryKey: string
  recoveryFloor: number
  paused: boolean
  copyOnly?: boolean
  templatePassword?: string
}
const run = randomUUID()
const active = new Map<number, Lease>()
const pending = new Map<number, Lease>()
const issued = new Map<number, number>()
let seq = 0
let tail = Promise.resolve()
let depth = 0
function serial<T>(fn: () => Promise<T>): Promise<T> {
  depth++
  const next = tail.then(fn).finally(() => {
    depth--
  })
  tail = next.then(
    () => {},
    () => {},
  )
  return next
}
export function storageBusy() {
  return depth > 0
}
const str = (x: unknown): x is string => typeof x === 'string' && x.length > 0 && x.length <= 4096
const num = (x: unknown) => Number.isSafeInteger(x) && (x as number) >= 0
const array = (buf: Buffer) => Uint8Array.from(buf).buffer
function fields(data: object, names: string) {
  if (
    !data ||
    typeof data !== 'object' ||
    Array.isArray(data) ||
    Object.keys(data).some((k) => !names.split(' ').includes(k))
  )
    fail('INVALID_INPUT')
}
function request(q: DocRequest, more = '') {
  fields(q, 'requestId ref grantId ' + more)
  fields(q.ref, 'docId generation revision sideRevision diskHash workspaceId sessionId')
  if (
    !str(q.requestId) ||
    !str(q.grantId) ||
    !str(q.ref.docId) ||
    !num(q.ref.generation) ||
    !num(q.ref.revision) ||
    !num(q.ref.sideRevision) ||
    q.ref.sideRevision > q.ref.revision
  )
    fail('INVALID_INPUT')
}
function docPath(file: string) {
  if (
    !str(file) ||
    !isAbsolute(file) ||
    !/\.docx$/i.test(file) ||
    file.startsWith('\\\\') ||
    file.startsWith('//')
  )
    fail('GRANT_DENIED')
  return resolve(file)
}
export function storageError(err: unknown) {
  const code = (err as NodeJS.ErrnoException)?.code
  if (['EPERM', 'EBUSY', 'EACCES'].includes(code ?? '')) return 'FILE_BUSY'
  if (code === 'ENOSPC') return 'NO_SPACE'
  return code && /^[A-Z]+_[A-Z_]+$|^(PROTECTED|CANCELED)$/.test(code) ? code : 'IO_FAILED'
}
// Keep OS read-only and signed files immutable. A modify-password grant only
// applies to this lease. Editorial restrictions additionally constrain bytes.
type Editorial = {
  modify: ParsedDocFull['writeProtection']
  restriction: ParsedDocFull['protection']
  source?: Buffer
  modifiedUnlocked?: boolean
  restrictionUnlocked?: boolean
}
async function inspectLease(data: Buffer) {
  try {
    const parsed = await parseDocx(Uint8Array.from(data))
    const modify = parsed.writeProtection
    const restriction = parsed.protection?.enforced ? parsed.protection : null
    const signed = data.includes(Buffer.from('_xmlsignatures/'))
    const policy: Editorial = {
      modify,
      restriction,
      source: restriction ? Buffer.from(data) : undefined,
    }
    return { policy, signed }
  } catch {
    fail('CORRUPT_PACKAGE')
  }
}
function restricted(d: Lease) {
  return d.policy.restriction && !d.policy.restrictionUnlocked ? d.policy.restriction.edit : null
}
function denyWrite(d: Lease) {
  const mode = restricted(d)
  return (
    d.view ||
    d.readOnly ||
    !!(d.policy.modify?.hash && !d.policy.modifiedUnlocked) ||
    (!!mode && !['trackedChanges', 'comments', 'forms'].includes(mode))
  )
}
type OrderedXml = { [name: string]: OrderedXml[] | string | Record<string, string> }
const tag = (n: OrderedXml) => Object.keys(n).find((k) => k !== ':@') ?? ''
const children = (n: OrderedXml) => (Array.isArray(n[tag(n)]) ? (n[tag(n)] as OrderedXml[]) : [])
const attr = (n: OrderedXml, key: string) =>
  (n[':@'] as Record<string, string> | undefined)?.['@_' + key]
function xmlTree(xml: string): OrderedXml[] {
  if (/<!DOCTYPE|<!ENTITY/i.test(xml) || XMLValidator.validate(xml) !== true) fail('PROTECTED')
  return new XMLParser({
    preserveOrder: true,
    ignoreAttributes: false,
    ignoreDeclaration: true,
    trimValues: false,
    parseTagValue: false,
    parseAttributeValue: false,
    processEntities: false,
  }).parse(xml)
}
function safeRun(n: OrderedXml, name = 'w:t') {
  return (
    tag(n) === 'w:r' && children(n).every((x) => [name, 'w:rPr', 'w:tab', 'w:br'].includes(tag(x)))
  )
}
function editorialBody(xml: string, mode: string, known: Set<string>, old: boolean) {
  const tree = xmlTree(xml)
  const body = children(tree.find((n) => tag(n) === 'w:document') ?? {}).find(
    (n) => tag(n) === 'w:body',
  )
  if (!body) fail('PROTECTED')
  const open = new Set<OrderedXml>()
  if (mode === 'forms') {
    let batch: OrderedXml[] = []
    for (const node of children(body)) {
      batch.push(node)
      const section =
        tag(node) === 'w:sectPr'
          ? node
          : children(children(node).find((n) => tag(n) === 'w:pPr') ?? {}).find(
              (n) => tag(n) === 'w:sectPr',
            )
      if (!section) continue
      const flag = children(section).find((n) => tag(n) === 'w:formProt')
      if (flag && ['false', '0', 'off'].includes(attr(flag, 'w:val') ?? ''))
        for (const n of batch) open.add(n)
      batch = []
    }
  }
  const fieldIds = new Set<string>()
  function walk(nodes: OrderedXml[], field = false, del = false): unknown[] {
    const out: unknown[] = []
    for (const n of nodes) {
      let name = tag(n)
      if (name === '#text') {
        out.push(n[name])
        continue
      }
      if (mode === 'comments') {
        if ((name === 'w:commentRangeStart' || name === 'w:commentRangeEnd') && !children(n).length)
          continue
        if (
          name === 'w:r' &&
          children(n).some((k) => tag(k) === 'w:commentReference') &&
          children(n).every((x) => ['w:rPr', 'w:commentReference'].includes(tag(x)))
        )
          continue
      }
      if (mode === 'trackedChanges' && (name === 'w:ins' || name === 'w:del')) {
        const key = JSON.stringify(n)
        if (old) known.add(key)
        if (!old && !known.has(key)) {
          if (
            !attr(n, 'w:author') ||
            !attr(n, 'w:id') ||
            !children(n).length ||
            !children(n).every((r) => safeRun(r, name === 'w:del' ? 'w:delText' : 'w:t'))
          )
            fail('PROTECTED')
          if (name === 'w:del') out.push(...walk(children(n), false, true))
          continue
        }
      }
      if (mode === 'forms' && name === 'w:sdt') {
        const pr = children(n).find((x) => tag(x) === 'w:sdtPr')
        const id = pr && children(pr).find((x) => tag(x) === 'w:id')
        const value = id && attr(id, 'w:val')
        if (
          value &&
          pr &&
          children(pr).some((x) => tag(x) === 'w:text') &&
          !children(pr).some((x) => tag(x) === 'w:lock')
        ) {
          if (fieldIds.has(value)) fail('PROTECTED')
          fieldIds.add(value)
          const content = children(n).find((x) => tag(x) === 'w:sdtContent')
          if (content) open.add(content)
        }
      }
      if (del && name === 'w:delText') name = 'w:t'
      const attrs = { ...((n[':@'] as Record<string, string>) ?? {}) }
      if (name === 'w:t') delete attrs['@_xml:space']
      const editable = field || open.has(n)
      const parts =
        editable && name === 'w:t' && children(n).every((x) => tag(x) === '#text')
          ? ['field']
          : walk(children(n), editable, del)
      out.push([name, attrs, parts])
    }
    // A comment or deletion may split a run without changing its formatting.
    // Keep flattened deletion runs as raw siblings until the enclosing paragraph.
    if (mode !== 'forms' && !del) {
      const result: unknown[] = []
      for (const entry of out) {
        if (!Array.isArray(entry) || entry[0] !== 'w:r') {
          result.push(entry)
          continue
        }
        const text = entry[2].filter((x: unknown) => Array.isArray(x) && x[0] === 'w:t')
        const others = entry[2].filter((x: unknown) => !Array.isArray(x) || x[0] !== 'w:t')
        if (
          text.length === 0 ||
          others.some((x: unknown) => !Array.isArray(x) || x[0] !== 'w:rPr')
        ) {
          result.push(entry)
          continue
        }
        const key = JSON.stringify([entry[1], others, text[0][1]])
        const value = text.map((x: unknown[][]) => x[2].join('')).join('')
        const prev = result[result.length - 1]
        if (Array.isArray(prev) && prev[0] === 'text-run' && prev[1] === key) prev[2] += value
        else result.push(['text-run', key, value])
      }
      return result
    }
    return out
  }
  return JSON.stringify(walk(tree))
}
function withoutCommentLinks(xml: string, path: string) {
  const tree = xmlTree(xml)
  const root = tree.find(
    (n) => tag(n) === (path === '[Content_Types].xml' ? 'Types' : 'Relationships'),
  )
  if (!root) fail('PROTECTED')
  root[tag(root)] = children(root).filter((x) => {
    if (tag(x) === 'Override')
      return !/^\/word\/comments(Extended)?\.xml$/.test(attr(x, 'PartName') ?? '')
    if (tag(x) === 'Relationship')
      return (
        !!attr(x, 'TargetMode') ||
        !/^comments(Extended)?\.xml$/.test(attr(x, 'Target') ?? '') ||
        !/\/comments(Extended)?$/.test(attr(x, 'Type') ?? '')
      )
    return true
  })
  return JSON.stringify(tree)
}
async function verifyRestricted(d: Lease, plain: Buffer) {
  const mode = restricted(d)
  if (!mode) return
  const previous = d.policy.source
  if (!previous || denyWrite(d)) fail('PROTECTED')
  const [a, b] = await Promise.all([JSZip.loadAsync(previous), JSZip.loadAsync(plain)])
  const known = new Set<string>()
  for (const name of new Set([...Object.keys(a.files), ...Object.keys(b.files)])) {
    if (name.endsWith('/')) continue
    if (mode === 'comments' && /^word\/comments(Extended)?\.xml$/.test(name)) continue
    const x = a.file(name),
      y = b.file(name)
    if (!x || !y) fail('PROTECTED')
    const [before, after] = await Promise.all([x.async('nodebuffer'), y.async('nodebuffer')])
    if (before.equals(after)) continue
    if (name === 'word/document.xml') {
      if (
        editorialBody(before.toString(), mode, known, true) ===
        editorialBody(after.toString(), mode, known, false)
      )
        continue
    } else if (
      mode === 'comments' &&
      (name === 'word/_rels/document.xml.rels' || name === '[Content_Types].xml')
    ) {
      if (
        withoutCommentLinks(before.toString(), name) === withoutCommentLinks(after.toString(), name)
      )
        continue
    }
    fail('PROTECTED')
  }
}
async function inspect(data: Buffer) {
  const { signed, policy } = await inspectLease(data)
  return !!(signed || policy.modify?.hash || policy.restriction)
}
async function protect(plain: Buffer, password: string | null) {
  if (!password) return plain
  const cipher = encryptDocx(plain, password)
  if (!isEncryptedDocx(cipher) || !(await decryptDocx(cipher, password)).equals(plain))
    fail('ENCRYPTION_REQUIRED')
  return cipher
}
export function ownerForPath(file: string) {
  const canonical = key(file)
  return [...active.values(), ...pending.values()].find((v) => v.path && key(v.path) === canonical)
}
function noOwner(file: string, except?: Lease) {
  for (const v of [...active.values(), ...pending.values()]) {
    if (v !== except && v.path && key(v.path) === key(file)) fail('LIVE_DOCUMENT')
  }
}
export function createDocxExclusive(filePath: string, bytes: Uint8Array, workspaceRoot: string) {
  const file = docPath(filePath),
    data = Buffer.from(bytes)
  if (!within(workspaceRoot, file)) fail('GRANT_DENIED')
  return serial(async () => {
    noOwner(file)
    const parent = await parentId(file)
    await inspect(data)
    await replaceVerified(file, data, null, parent, () => noOwner(file))
  })
}
type Ticket = {
  requestId: string
  cancelled?: boolean
  committing?: boolean
  file: string
  parent: string
  base: Version | null
  scope: Scope
  sessionId: string
  until: number
  epoch: number
}
type Receipt = {
  ref: DocRef
  wc: number
  grantId: string
  docId: string
  signature: string
  result: Promise<SaveResult>
}
export class DocxStorage {
  private tickets = new Map<string, Ticket>()
  private receipts = new Map<string, Receipt>()
  private picks = new Map<number, Set<string>>()
  private offered = new Map<
    number,
    {
      id: string
      generation: number
      expires: number
      base: Version
      path: string
      original: OpenRequest
      scope: Scope
      legacy: boolean
    }
  >()
  private activeWrites = new Set<number>()
  private prepared = new Map<
    number,
    {
      source: Lease
      root: string
      request: BindSessionRequest
      next: DocRef
      grantId: string
    }
  >()
  private opening = new Map<number, number>()
  private epoch = 0
  // If the old editor changed while activation crossed IPC, a release bearing
  // the same nonce can put the previous lease back before any subsequent write.
  private swapping = new Map<
    number,
    {
      nonce: string
      previous: Lease
      grant: string
      bound?: DocRef
    }
  >()
  constructor(private host: Host) {}
  get(wc: number) {
    return active.get(wc)
  }
  menu(wc: number, q: DocRequest | null) {
    try {
      this.scope(wc)
      if (this.busy(wc) || storageBusy() || this.opening.has(wc)) return null
      if (q === null)
        return active.has(wc) || pending.has(wc) ? null : { onDisk: false, readOnly: true }
      request(q)
      const d = this.verify(wc, q)
      return { onDisk: !!d.path, readOnly: denyWrite(d) }
    } catch {
      return null
    }
  }
  busy(wc: number) {
    return this.activeWrites.has(wc)
  }
  forget(wc: number) {
    this.prepared.delete(wc)
    this.swapping.delete(wc)
    this.opening.delete(wc)
    issued.delete(wc)
    pending.delete(wc)
    active.delete(wc)
    this.picks.delete(wc)
    this.offered.delete(wc)
    for (const [k, v] of this.receipts) if (v.wc === wc) this.receipts.delete(k)
    forgetDocPasswords(wc)
    this.epoch++
  }
  private scope(wc: number) {
    const scope = this.host.scope()
    if (
      !this.host.owns(wc) ||
      !str(scope.root) ||
      !str(scope.workspaceId) ||
      !isAbsolute(scope.root)
    )
      fail('GRANT_DENIED')
    return scope
  }
  recent(wc: number, paths: string[]): string[] {
    try {
      const scope = this.scope(wc)
      return paths
        .filter((file) => {
          try {
            const path = docPath(file)
            return (
              within(scope.root, path) ||
              this.picks
                .get(wc)
                ?.has(JSON.stringify([scope.workspaceId, key(scope.root), key(path)]))
            )
          } catch {
            return false
          }
        })
        .slice(0, 10)
    } catch {
      return []
    }
  }
  allowPick(wc: number, file: string) {
    const scope = this.scope(wc)
    const picks = this.picks.get(wc) ?? new Set<string>()
    picks.add(JSON.stringify([scope.workspaceId, key(scope.root), key(docPath(file))]))
    this.picks.set(wc, picks)
  }
  private permit(wc: number, file: string) {
    const scope = this.scope(wc)
    if (
      !within(scope.root, file) &&
      !within(this.host.library, file) &&
      !this.picks.get(wc)?.has(JSON.stringify([scope.workspaceId, key(scope.root), key(file)]))
    )
      fail('GRANT_DENIED')
  }
  private verify(wc: number, q: DocRequest, write = false, doc = active.get(wc)) {
    if (
      !doc ||
      doc.wc !== wc ||
      doc.expires < Date.now() ||
      doc.grantId !== q.grantId ||
      doc.ref.workspaceId !== this.scope(wc).workspaceId
    )
      fail('GRANT_DENIED')
    const r = doc.ref,
      f = q.ref
    if (
      f.docId !== r.docId ||
      f.generation !== r.generation ||
      f.workspaceId !== r.workspaceId ||
      f.sessionId !== r.sessionId
    )
      fail('WRONG_DOCUMENT')
    if (f.diskHash !== r.diskHash || f.revision < r.revision || f.sideRevision < r.sideRevision)
      fail('STALE_REVISION')
    if (doc.unknown) fail('OUTCOME_UNKNOWN')
    if (write && denyWrite(doc)) fail('PROTECTED')
    if (doc.path) this.permit(wc, doc.path)
    return doc
  }
  private async fresh(doc: Lease) {
    if (!doc.path) return
    const now = await disk(doc.path)
    assertVersion(doc.base, now)
    if (now?.readOnly && !doc.readOnly) fail('PROTECTED')
  }
  async open(wc: number, q: OpenRequest, legacy = false): Promise<OpenResult> {
    let opening: number | undefined
    try {
      fields(
        q,
        'requestId workspaceId sessionId mode path grantId challengeId password cancelChallenge',
      )
      const scope = this.scope(wc)
      if (
        !str(q.requestId) ||
        !['new', 'path', 'pick', 'reopen', 'template'].includes(q.mode) ||
        (q.sessionId !== null && !str(q.sessionId)) ||
        (q.workspaceId !== scope.workspaceId && q.workspaceId !== 'current')
      )
        fail('GRANT_DENIED')
      const { challengeId, password, cancelChallenge, ...original } = q
      const offer = this.offered.get(wc)
      if (challengeId !== undefined) {
        if (
          !offer ||
          offer.id !== challengeId ||
          offer.legacy !== legacy ||
          offer.expires <= Date.now() ||
          issued.get(wc) !== offer.generation ||
          scope.workspaceId !== offer.scope.workspaceId ||
          key(scope.root) !== key(offer.scope.root) ||
          (['requestId', 'sessionId', 'workspaceId', 'mode', 'path', 'grantId'] as const).some(
            (k) => offer.original[k] !== original[k],
          )
        )
          fail('GRANT_DENIED')
        this.offered.delete(wc)
        if (cancelChallenge === true && password === undefined) fail('CANCELED')
        if (cancelChallenge !== undefined || !str(password)) fail('INVALID_INPUT')
      } else if (password !== undefined || cancelChallenge !== undefined) fail('GRANT_DENIED')
      else this.offered.delete(wc)
      const generation = ++seq
      this.prepared.delete(wc)
      opening = generation
      this.opening.set(wc, generation)
      issued.set(wc, generation)
      let path: string | null = null
      const template = q.mode === 'template'
      if (challengeId !== undefined) path = offer!.path
      else if (q.mode === 'pick' || (template && !q.path)) {
        path = await this.host.pick(wc)
        if (!path) fail('CANCELED')
        this.allowPick(wc, path)
      } else if (q.mode !== 'new') path = docPath(q.path ?? '')
      if (path) this.permit(wc, path)
      return await serial(async () => {
        if (issued.get(wc) !== generation || this.scope(wc).workspaceId !== scope.workspaceId)
          fail('WRONG_DOCUMENT')
        if (
          path &&
          [...active.values()].some((x) => x.wc !== wc && x.path && key(x.path) === key(path!))
        )
          fail('LIVE_DOCUMENT')
        const src = path ? await disk(path) : null
        if (challengeId !== undefined) assertVersion(offer!.base, src)
        if (path && !src) fail('FILE_NOT_FOUND')
        const encrypted = !!src && isEncryptedDocx(src.bytes)
        const pwd = password ?? docPasswordFor(wc, path)
        const data = src
          ? encrypted
            ? pwd
              ? await decryptDocx(src.bytes, pwd).catch(() => null)
              : null
            : src.bytes
          : Buffer.from(await buildBlankDocx({ eastAsiaFont: '宋体' }))
        if (!data) {
          if (
            !path ||
            !src ||
            issued.get(wc) !== generation ||
            this.scope(wc).workspaceId !== scope.workspaceId
          )
            fail('WRONG_DOCUMENT')
          const id = randomUUID()
          this.offered.set(wc, {
            id,
            original,
            legacy,
            generation,
            path,
            base: version(src),
            scope: { ...scope },
            expires: Date.now() + 120000,
          })
          return {
            ok: false as const,
            code: pwd ? 'WRONG_PASSWORD' : 'NEEDS_PASSWORD',
            challengeId: id,
          }
        }
        if (encrypted && path && src) assertVersion(version(src), await disk(path))
        const { policy, signed } = await inspectLease(data)
        const readOnly = signed || !!src?.readOnly
        if (this.scope(wc).workspaceId !== scope.workspaceId || issued.get(wc) !== generation)
          fail('WRONG_DOCUMENT')
        const destination = template ? null : path
        const ref: DocRef = {
          docId: randomUUID(),
          workspaceId: scope.workspaceId,
          sessionId: q.sessionId,
          generation,
          revision: 0,
          sideRevision: 0,
          diskHash: template ? null : (src?.hash ?? null),
        }
        const doc: Lease = {
          wc,
          ref,
          grantId: randomUUID(),
          path: destination,
          templatePassword: template && encrypted ? (pwd ?? undefined) : undefined,
          base: src && !template ? version(src) : null,
          encrypted,
          readOnly,
          policy,
          view: false,
          unknown: false,
          paused: false,
          expires: Date.now() + 86400000,
          recoveryKey: ref.docId,
          recoveryFloor: -1,
        }
        if (path && encrypted) rememberDocPassword(wc, path, pwd)
        pending.set(wc, doc)
        this.epoch++
        return {
          ok: true as const,
          ref: { ...ref },
          grantId: doc.grantId,
          path: destination,
          name: destination ? basename(destination) : '未命名.docx',
          data: array(data),
          encrypted,
          recovered: false,
          readOnly: denyWrite(doc),
        }
      })
    } catch (e) {
      return { ok: false, code: storageError(e) }
    } finally {
      if (this.opening.get(wc) === opening) this.opening.delete(wc)
    }
  }
  async unlock(wc: number, q: UnlockRequest) {
    try {
      request(q, 'kind password')
      if (
        !['modify', 'restriction'].includes(q.kind) ||
        typeof q.password !== 'string' ||
        q.password.length > 4096
      )
        fail('INVALID_INPUT')
      return await serial(async () => {
        const d = this.verify(wc, q)
        if (this.busy(wc) || d.readOnly || d.view) fail('PROTECTED')
        const lock = q.kind === 'modify' ? d.policy.modify : d.policy.restriction
        if (!lock || (q.kind === 'modify' && !lock.hash)) fail('PROTECTED')
        if (!(await verifyProtectionPassword(q.password, lock))) fail('WRONG_PASSWORD')
        await this.fresh(d)
        if (this.verify(wc, q) !== d || d.view || this.busy(wc)) fail('STALE_REVISION')
        if (q.kind === 'modify') d.policy.modifiedUnlocked = true
        else d.policy.restrictionUnlocked = true
        d.ref = { ...q.ref }
        return { ok: true, readOnly: denyWrite(d) }
      })
    } catch (e) {
      return { ok: false, code: storageError(e) }
    }
  }
  passwordPath(wc: number) {
    return this.offered.get(wc)?.path
  }
  async legacyPassword(wc: number, path: string, password: string): Promise<OpenResult> {
    const offer = this.offered.get(wc)
    if (!offer?.legacy || !str(password) || path !== offer.path)
      return { ok: false, code: 'GRANT_DENIED' }
    return this.open(wc, { ...offer.original, password, challengeId: offer.id }, true)
  }
  // The draft never leaves its editor. A proposal has no authority until the
  // same sender activates the exact nonce and both checks still succeed.
  private async bindingSource(wc: number, q: BindSessionRequest, root: string) {
    const check = () => {
      const d = this.verify(wc, q)
      if (d.ref.sessionId !== null || key(this.scope(wc).root) !== root) fail('WRONG_DOCUMENT')
      if (d.expires <= Date.now()) fail('GRANT_DENIED')
      if (this.busy(wc) || this.opening.has(wc)) fail('FILE_BUSY')
      return d
    }
    const doc = check()
    if ((await this.host.hasSession?.(q.sessionId)) !== true) fail('NO_SESSION')
    await this.fresh(doc)
    if (check() !== doc) fail('WRONG_DOCUMENT')
    return doc
  }
  async bindSession(wc: number, q: BindSessionRequest): Promise<BindSessionResult> {
    try {
      request(q, 'sessionId')
      if (!str(q.sessionId) || q.sessionId.trim() !== q.sessionId || !this.host.hasSession)
        fail('NO_SESSION')
      const root = key(this.scope(wc).root)
      const issuedBefore = issued.get(wc)
      return await serial(async () => {
        const source = await this.bindingSource(wc, q, root)
        if (issuedBefore !== issued.get(wc) || this.verify(wc, q) !== source) fail('WRONG_DOCUMENT')
        const next = { ...q.ref, generation: ++seq, sessionId: q.sessionId }
        const grantId = randomUUID()
        this.prepared.set(wc, {
          source,
          root,
          request: { ...q, ref: { ...q.ref } },
          next,
          grantId,
        })
        return { ok: true as const, ref: { ...next }, grantId, expiresAt: source.expires }
      })
    } catch (e) {
      return { ok: false, code: storageError(e) }
    }
  }
  async activate(
    wc: number,
    q: ActivateRequest,
  ): Promise<{
    ok: boolean
    code?: string
    rebound?: boolean
  }> {
    try {
      request(q, 'action')
      // Revoke immediately. A writer awaiting I/O must see the new mode at
      // its final check even though the writer owns the serial queue.
      if (q.action === 'view') {
        const doc = this.verify(wc, q)
        doc.view = true
        doc.ref = { ...q.ref }
        return { ok: true }
      }
      return await serial(async () => {
        const opening = q.action === 'activate'
        const proposal = this.prepared.get(wc)
        if (proposal && proposal.grantId === q.grantId) {
          const { request: original, source, next, root, grantId } = proposal
          if (
            q.requestId !== original.requestId ||
            (Object.keys(next) as (keyof DocRef)[]).some((k) => q.ref[k] !== next[k])
          )
            fail('WRONG_DOCUMENT')
          if (q.action === 'release') {
            this.prepared.delete(wc)
            return { ok: true }
          }
          if (!opening) fail('GRANT_DENIED')
          const previous = await this.bindingSource(wc, original, root)
          if (
            previous !== source ||
            this.prepared.get(wc) !== proposal ||
            this.verify(wc, original) !== previous ||
            this.busy(wc)
          )
            fail('WRONG_DOCUMENT')
          this.prepared.delete(wc)
          pending.delete(wc)
          this.offered.delete(wc)
          issued.set(wc, next.generation)
          this.swapping.set(wc, { nonce: q.requestId, previous, grant: grantId, bound: next })
          active.set(wc, { ...previous, policy: { ...previous.policy }, ref: next, grantId })
          this.epoch++
          return { ok: true, rebound: true }
        }
        const candidate = opening ? pending.get(wc) : active.get(wc)
        if (!candidate) fail('WRONG_DOCUMENT')
        const swap = this.swapping.get(wc)
        // The workspace can change while the activation reply is in flight.
        // Only undo the exact, unused handoff. Restoring a pointer does not
        // confer any access: every subsequent operation still verifies scope.
        if (q.action === 'release' && swap?.bound && swap.nonce === q.requestId) {
          const bound = swap.bound
          if (
            !this.host.owns(wc) ||
            this.busy(wc) ||
            candidate.ref !== bound ||
            swap.grant !== q.grantId ||
            candidate.grantId !== q.grantId ||
            (Object.keys(bound) as (keyof DocRef)[]).some((k) => q.ref[k] !== bound[k])
          )
            fail('WRONG_DOCUMENT')
          active.set(wc, swap.previous)
          this.swapping.delete(wc)
          this.epoch++
          return { ok: true }
        }
        const doc = this.verify(wc, q, false, candidate)
        if (opening || q.action === 'validate' || q.action === 'edit') await this.fresh(doc)
        this.verify(wc, q, false, candidate)
        if (opening) {
          if (pending.get(wc) !== doc || this.busy(wc)) fail('FILE_BUSY')
          this.prepared.delete(wc)
          const previous = active.get(wc)
          if (previous) this.swapping.set(wc, { nonce: q.requestId, previous, grant: doc.grantId })
          discardDocPasswordIntents(wc)
          if (doc.templatePassword) {
            setDocPassword(wc, null, doc.templatePassword)
            delete doc.templatePassword
          }
          active.set(wc, doc)
          pending.delete(wc)
          this.epoch++
        } else if (q.action === 'release') {
          if (swap && swap.nonce === q.requestId && swap.grant === doc.grantId) {
            active.set(wc, swap.previous)
            this.swapping.delete(wc)
            this.epoch++
          } else this.forget(wc)
        } else if (q.action === 'edit') {
          if (doc.readOnly) fail('PROTECTED')
          doc.view = false
        } else if (q.action === 'validate') {
          if (denyWrite(doc)) fail('PROTECTED')
        } else fail('INVALID_INPUT')
        doc.ref = { ...q.ref }
        return { ok: true }
      })
    } catch (e) {
      return { ok: false, code: storageError(e) }
    }
  }
  setPassword(wc: number, file: string | null, password: string | null) {
    const d = active.get(wc)
    if (
      !d ||
      d.path !== file ||
      denyWrite(d) ||
      restricted(d) ||
      this.scope(wc).workspaceId !== d.ref.workspaceId ||
      (password !== null && !str(password)) ||
      (d.encrypted && !password)
    )
      return { ok: false }
    setDocPassword(wc, file, password)
    return { ok: true }
  }

  private error(q: DocRequest, code: string): SaveResult {
    const status =
      code === 'CANCELED'
        ? 'canceled'
        : code === 'OUTCOME_UNKNOWN'
          ? 'unknown'
          : ['EXTERNAL_MODIFIED', 'TARGET_EXISTS', 'STALE_REVISION'].includes(code)
            ? 'conflict'
            : 'failed'
    return {
      status,
      ok: false,
      code,
      ref: q?.ref,
      dirtyRemaining: true,
      retryable: ['IO_FAILED', 'FILE_BUSY', 'NO_SPACE'].includes(code),
    }
  }
  async status(wc: number, q: DocRequest): Promise<SaveResult> {
    try {
      request(q)
      this.scope(wc)
      const record = this.receipts.get(wc + ':' + q.requestId)
      if (
        !record ||
        record.ref.generation !== q.ref.generation ||
        record.ref.sessionId !== q.ref.sessionId ||
        record.ref.workspaceId !== q.ref.workspaceId ||
        record.ref.revision !== q.ref.revision ||
        record.ref.sideRevision !== q.ref.sideRevision ||
        record.ref.diskHash !== q.ref.diskHash ||
        record.grantId !== q.grantId ||
        record.docId !== q.ref.docId ||
        active.get(wc)?.ref.docId !== record.docId
      )
        fail('OUTCOME_UNKNOWN')
      const result = await record.result
      if ('commit' in result) {
        const doc = active.get(wc)
        if (
          !doc ||
          doc.grantId !== result.commit.grantId ||
          doc.ref.workspaceId !== this.scope(wc).workspaceId ||
          doc.ref.sessionId !== q.ref.sessionId
        )
          fail('OUTCOME_UNKNOWN')
        await this.fresh(doc)
      }
      return result
    } catch (e) {
      return this.error(q, storageError(e))
    }
  }
  async save(wc: number, input: SaveRequest): Promise<SaveResult> {
    try {
      request(
        input,
        'mode expectedRevision expectedSideRevision expectedDiskHash defaultName data targetGrant targetBase overwrite',
      )
      if (
        !(input.data instanceof ArrayBuffer) ||
        !['save', 'saveNew', 'saveAs', 'saveTo', 'auto'].includes(input.mode) ||
        !str(input.defaultName) ||
        input.expectedRevision !== input.ref.revision ||
        input.expectedSideRevision !== input.ref.sideRevision ||
        input.expectedDiskHash !== input.ref.diskHash ||
        (input.overwrite !== undefined && typeof input.overwrite !== 'boolean')
      )
        fail('INVALID_INPUT')
      const plain = Buffer.from(new Uint8Array(input.data))
      const q = { ...input, ref: { ...input.ref } }
      const id = wc + ':' + q.requestId
      const signature = digest(JSON.stringify({ ...q, data: digest(plain) }))
      const previous = this.receipts.get(id)
      if (previous) {
        if (signature !== previous.signature) fail('IDEMPOTENCY_MISMATCH')
        return this.status(wc, { requestId: q.requestId, grantId: q.grantId, ref: q.ref })
      }
      const owner = this.verify(wc, q, true)
      if (this.busy(wc)) fail('FILE_BUSY')
      this.activeWrites.add(wc)
      const start = Date.now()
      const result = serial(() => this.commit(wc, q, plain))
        .catch((err) => {
          const code = storageError(err)
          if (code === 'OUTCOME_UNKNOWN') owner.unknown = true
          if (code === 'EXTERNAL_MODIFIED') owner.paused = true
          return this.error(q, code)
        })
        .finally(() => this.activeWrites.delete(wc))
      this.receipts.set(id, {
        wc,
        ref: { ...q.ref },
        grantId: q.grantId,
        docId: q.ref.docId,
        signature,
        result,
      })
      while (this.receipts.size > 512) this.receipts.delete(this.receipts.keys().next().value!)
      const outcome = await result
      console.info('[docx]', {
        op: 'save',
        id: digest(id).slice(0, 12),
        status: outcome.status,
        code: 'code' in outcome ? outcome.code : undefined,
        elapsedMs: Date.now() - start,
        depth,
      })
      return outcome
    } catch (e) {
      return this.error(input, storageError(e))
    }
  }
  private async commit(wc: number, q: SaveRequest, plain: Buffer): Promise<SaveResult> {
    const d = this.verify(wc, q, true)
    const pwd = snapshotDocPassword(wc, d.path)
    if (d.encrypted && !pwd.password) fail('ENCRYPTION_REQUIRED')
    if (q.mode === 'auto' && (!d.path || d.paused))
      fail(d.paused ? 'EXTERNAL_MODIFIED' : 'GRANT_DENIED')
    if (q.mode === 'saveNew' && d.path) fail('WRONG_DOCUMENT')
    let file = d.path
    const dialog = q.mode === 'saveAs' || !file
    if (q.mode === 'saveTo') {
      // A path string from a model cannot authorize a new destination.
      if (
        !file ||
        q.targetGrant !== d.grantId ||
        !q.overwrite ||
        !q.targetBase ||
        q.targetBase === 'absent' ||
        q.targetBase.fileId !== d.base?.fileId ||
        q.targetBase.hash !== d.base.hash
      )
        fail('GRANT_DENIED')
    } else if (
      q.targetGrant !== undefined ||
      q.targetBase !== undefined ||
      q.overwrite !== undefined
    )
      fail('INVALID_INPUT')
    const { policy, signed } = await inspectLease(plain)
    await verifyRestricted(d, plain)
    if (policy.modify?.hash) policy.modifiedUnlocked = true
    if (dialog) {
      const chosen = await this.host.pick(wc, basename(q.defaultName))
      if (!chosen) fail('CANCELED')
      file = docPath(chosen)
      this.allowPick(wc, file)
    }
    if (!file) fail('GRANT_DENIED')
    const target = file
    const same = !!d.path && key(d.path) === key(target)
    if (same && d.copyOnly) fail('EXTERNAL_MODIFIED')
    const guard = () => {
      if (this.verify(wc, q, true) !== d) fail('WRONG_DOCUMENT')
      if (snapshotDocPassword(wc, d.path).intentRevision !== pwd.intentRevision)
        fail('STALE_REVISION')
      this.permit(wc, target)
      noOwner(target, d)
    }
    guard()
    const parent = await parentId(target)
    const targetDisk = await disk(target)
    if (same) assertVersion(d.base, targetDisk)
    else if (targetDisk) {
      if (q.mode === 'saveNew') fail('TARGET_EXISTS')
      if (
        targetDisk.readOnly ||
        isEncryptedDocx(targetDisk.bytes) ||
        (await inspect(targetDisk.bytes))
      )
        fail('PROTECTED')
    }
    const cipher = await protect(plain, pwd.password)
    // A user-chosen fresh copy is the escape hatch after an external change.
    if (same || targetDisk) await this.fresh(d)
    guard()
    const diskBase = targetDisk ? version(targetDisk) : null
    const v = await replaceVerified(target, cipher, diskBase, parent, guard)
    const incomplete = commitDocPasswordSave(wc, pwd, target)
    const ref = { ...q.ref, diskHash: v.hash }
    const grantId = randomUUID()
    const commit = {
      committedRevision: ref.revision,
      committedSideRevision: ref.sideRevision,
      diskHash: v.hash,
      targetId: v.fileId,
      path: target,
      grantId,
    }
    const oldKey = this.prefix(d) + d.recoveryKey
    Object.assign(d, {
      ref,
      grantId,
      path: target,
      base: v,
      encrypted: !!pwd.password,
      readOnly: signed,
      policy,
      paused: false,
      copyOnly: false,
      recoveryFloor: ref.revision,
    })
    if (!incomplete) await this.removeRecovery(oldKey).catch(() => {})
    try {
      this.host.saved(target, 'editor')
    } catch {}
    return incomplete
      ? { status: 'incomplete', ok: false, ref, commit, dirtyRemaining: true }
      : { status: 'saved', ok: true, ref, commit, dirtyRemaining: false }
  }
  private prefix(d: Lease) {
    return (
      digest(JSON.stringify([d.ref.workspaceId, d.ref.sessionId, d.path ? key(d.path) : null])) +
      '-'
    )
  }
  private async removeRecovery(name: string) {
    const path = join(this.host.recovery, name + '.recover')
    if (await disk(path)) await unlink(path)
  }
  async recovery(wc: number, q: RecoveryRequest): Promise<RecoveryResult> {
    try {
      request(q, 'action data')
      return await serial(async () => {
        const d = this.verify(wc, q, q.action === 'write')
        const prefix = this.prefix(d)
        const dir = this.host.recovery
        let name = prefix + d.recoveryKey
        if (q.action === 'write') {
          if (!(q.data instanceof ArrayBuffer) || q.ref.revision <= d.recoveryFloor)
            fail('STALE_REVISION')
          const plain = Buffer.from(new Uint8Array(q.data))
          await inspect(plain)
          await verifyRestricted(d, plain)
          const secret = docPasswordFor(wc, d.path) ?? snapshotDocPassword(wc, d.path).password
          if (d.encrypted && !secret) fail('ENCRYPTION_REQUIRED')
          const payload = await protect(plain, secret)
          const header =
            JSON.stringify({
              run,
              updatedAt: Date.now(),
              base: d.ref.diskHash,
              generation: d.ref.generation,
              revision: q.ref.revision,
              hash: digest(payload),
              encrypted: !!secret,
            }) + '\n'
          await mkdir(dir, { recursive: true, mode: 0o700 })
          const path = join(dir, name + '.recover')
          const current = await disk(path)
          await replaceVerified(
            path,
            Buffer.concat([Buffer.from(header), payload]),
            current ? version(current) : null,
            await parentId(path),
            () => {
              this.verify(wc, q, true)
              if (
                secret !== (docPasswordFor(wc, d.path) ?? snapshotDocPassword(wc, d.path).password)
              )
                fail('STALE_REVISION')
            },
          )
          d.ref = { ...q.ref }
          return { ok: true }
        }
        if (!['check', 'restore', 'discard'].includes(q.action) || q.data !== undefined)
          fail('INVALID_INPUT')
        const entries = await readdir(dir).catch((e) =>
          e.code === 'ENOENT' ? [] : Promise.reject(e),
        )
        const matches = entries.filter(
          (f) => f.startsWith(prefix) && /^[a-f0-9-]+\.recover$/.test(f),
        )
        // Prefer this draft. After a restart, use the newest completed file,
        // never the order of random document identifiers returned by readdir.
        if (matches.length > 1) {
          const timestamps = new Map<string, number>()
          for (const entry of matches)
            timestamps.set(entry, (await lstat(join(dir, entry))).mtimeMs)
          matches.sort(
            (a, b) =>
              Number(b === name + '.recover') - Number(a === name + '.recover') ||
              timestamps.get(b)! - timestamps.get(a)!,
          )
        }
        for (const entry of matches) {
          const copy = await disk(join(dir, entry))
          if (!copy) continue
          const split = copy.bytes.indexOf(10)
          if (split < 1 || split > 2048) fail('CORRUPT_PACKAGE')
          const meta = JSON.parse(copy.bytes.subarray(0, split).toString())
          if (meta.run === run && entry !== name + '.recover' && !d.path) continue
          const payload = copy.bytes.subarray(split + 1)
          if (meta.hash !== digest(payload) || !!meta.encrypted !== isEncryptedDocx(payload))
            fail('CORRUPT_PACKAGE')
          const conflict =
            meta.base !== d.ref.diskHash || (!!d.path && (await disk(d.path))?.hash !== meta.base)
          this.verify(wc, q)
          if (q.action === 'discard') {
            await this.removeRecovery(entry.slice(0, -8))
            d.recoveryFloor = q.ref.revision
            return { ok: true, available: false }
          }
          if (q.action === 'check')
            return { ok: true, available: true, updatedAt: meta.updatedAt, conflict }
          if (d.encrypted && !meta.encrypted) fail('ENCRYPTION_REQUIRED')
          const secret = docPasswordFor(wc, d.path) ?? snapshotDocPassword(wc, d.path).password
          if (meta.encrypted && !secret) fail('NEEDS_PASSWORD')
          const plain = meta.encrypted ? await decryptDocx(payload, secret!) : payload
          await inspect(plain)
          await verifyRestricted(d, plain)
          this.verify(wc, q, true)
          d.recoveryKey = entry.slice(prefix.length, -8)
          if (conflict) {
            d.paused = true
            d.copyOnly = true
          }
          return {
            ok: true,
            available: true,
            updatedAt: meta.updatedAt,
            conflict,
            data: array(plain),
          }
        }
        if (q.action === 'discard') d.recoveryFloor = q.ref.revision
        return { ok: true, available: false }
      })
    } catch (e) {
      return { ok: false, code: storageError(e) }
    }
  }
  async relocate(wc: number, q: RelocateRequest): Promise<SaveResult> {
    try {
      request(q, 'action name')
      if (!['rename', 'move'].includes(q.action) || this.busy(wc)) fail('INVALID_INPUT')
      const owner = this.verify(wc, q, true)
      const id = wc + ':' + q.requestId
      const signature = digest(JSON.stringify(q))
      if (this.receipts.has(id)) fail('IDEMPOTENCY_MISMATCH')
      this.activeWrites.add(wc)
      const result = serial(async (): Promise<SaveResult> => {
        const d = this.verify(wc, q, true)
        const src = d.path,
          base = d.base
        if (
          !src ||
          !base ||
          restricted(d) ||
          d.copyOnly ||
          d.paused ||
          snapshotDocPassword(wc, src).intentRevision !== null
        )
          fail('GRANT_DENIED')
        const name = q.action === 'rename' ? q.name : basename(src)
        if (
          !str(name) ||
          name !== basename(name) ||
          /[\\/:*?"<>|]/.test(name) ||
          !/\.docx$/i.test(name)
        )
          fail('INVALID_INPUT')
        const folder = q.action === 'rename' ? dirname(src) : await this.host.directory?.(wc)
        if (!folder) fail('CANCELED')
        const dst = docPath(join(folder, name))
        if (key(dst) === key(src)) fail('TARGET_EXISTS')
        const parent = await parentId(dst)
        if (await disk(dst)) fail('TARGET_EXISTS')
        const guard = () => {
          if (
            this.verify(wc, q, true) !== d ||
            snapshotDocPassword(wc, src).intentRevision !== null
          )
            fail('STALE_REVISION')
          noOwner(dst)
        }
        guard()
        await this.fresh(d)
        if (process.platform !== 'win32') fail('UNSAFE_REPLACEMENT')
        await commitWindows(
          { dir: dirname(dst), parent, tmp: src, tmpId: base.fileId, hash: base.hash, target: dst },
          guard,
        )
        const landed = await disk(dst).catch(() => null)
        if (
          !landed ||
          landed.parent !== parent ||
          landed.fileId !== base.fileId ||
          landed.hash !== base.hash
        )
          fail('OUTCOME_UNKNOWN')
        renameDocPassword(wc, src, dst)
        this.allowPick(wc, dst)
        const grantId = randomUUID(),
          ref = { ...q.ref }
        Object.assign(d, { path: dst, base: version(landed), ref, grantId })
        try {
          this.host.relocated?.(src, dst)
        } catch {}
        return {
          status: 'saved',
          ok: true,
          dirtyRemaining: false,
          ref,
          commit: {
            path: dst,
            diskHash: base.hash,
            targetId: base.fileId,
            grantId,
            committedRevision: ref.revision,
            committedSideRevision: ref.sideRevision,
          },
        }
      })
        .catch((e) => {
          const code = storageError(e)
          if (code === 'OUTCOME_UNKNOWN') owner.unknown = true
          return this.error(q, code)
        })
        .finally(() => this.activeWrites.delete(wc))
      this.receipts.set(id, {
        wc,
        ref: { ...q.ref },
        grantId: q.grantId,
        docId: q.ref.docId,
        signature,
        result,
      })
      return await result
    } catch (e) {
      return this.error(q, storageError(e))
    }
  }
  async exportCopy(wc: number, name: string, data: ArrayBuffer) {
    const d = active.get(wc)
    if (!d || !(data instanceof ArrayBuffer) || !str(name)) fail('GRANT_DENIED')
    const q = { grantId: d.grantId, ref: { ...d.ref }, requestId: randomUUID() }
    return serial(async () => {
      this.verify(wc, q, true)
      const pwd = snapshotDocPassword(wc, d.path)
      if (d.encrypted && !pwd.password) fail('ENCRYPTION_REQUIRED')
      const plain = Buffer.from(new Uint8Array(data))
      await inspect(plain)
      await verifyRestricted(d, plain)
      const target = await this.host.pick(wc, basename(name))
      if (!target) fail('CANCELED')
      const file = docPath(target)
      const guard = () => {
        this.verify(wc, q, true)
        noOwner(file)
        if (snapshotDocPassword(wc, d.path).intentRevision !== pwd.intentRevision)
          fail('STALE_REVISION')
      }
      guard()
      await this.fresh(d)
      await replaceVerified(
        file,
        await protect(plain, pwd.password),
        null,
        await parentId(file),
        guard,
      )
      return { ok: true, path: file }
    })
  }
  cancelTool(path: string, sessionId: string, requestId: string) {
    const candidates = [...this.tickets.values()].filter(
      (t) =>
        key(t.file) === key(docPath(path)) &&
        t.sessionId === sessionId &&
        t.requestId === requestId &&
        t.epoch === this.epoch &&
        t.scope.workspaceId === this.host.scope().workspaceId,
    )
    if (candidates.length !== 1 || candidates[0].committing) fail('GRANT_DENIED')
    candidates[0].cancelled = true
    return { ok: true }
  }
  async tool(command: string, path: string, payload: unknown) {
    const file = docPath(path)
    const q = payload as {
      mode: string
      workspaceRoot: string
      sessionId: string
      requestId: string
      token: string
      data: Uint8Array
    }
    if (!q || !str(q.sessionId)) fail('NO_SESSION')
    const epoch = this.epoch
    const scope = this.host.scope()
    const guard = () => {
      noOwner(file)
      const now = this.host.scope()
      if (
        this.epoch !== epoch ||
        !str(scope.workspaceId) ||
        !isAbsolute(scope.root) ||
        now.workspaceId !== scope.workspaceId ||
        key(now.root) !== key(scope.root) ||
        !within(scope.root, file)
      )
        fail('GRANT_DENIED')
    }
    guard()
    return serial(async () => {
      guard()
      if (command === 'storage.begin') {
        fields(q, 'workspaceRoot sessionId requestId mode')
        if (
          !str(q.requestId) ||
          !['read', 'write', 'create'].includes(q.mode) ||
          !str(q.workspaceRoot) ||
          key(q.workspaceRoot) !== key(scope.root)
        )
          fail('GRANT_DENIED')
        const parent = await parentId(file),
          src = await disk(file)
        if (q.mode === 'create' && src) fail('TARGET_EXISTS')
        if (!src && q.mode !== 'create') fail('FILE_NOT_FOUND')
        if (src) {
          if (isEncryptedDocx(src.bytes)) fail('ENCRYPTION_REQUIRED')
          const protectedDoc = await inspect(src.bytes)
          if (q.mode !== 'read' && (src.readOnly || protectedDoc)) fail('PROTECTED')
        }
        guard()
        const token = randomUUID()
        if (q.mode !== 'read') {
          while (this.tickets.size >= 128) this.tickets.delete(this.tickets.keys().next().value!)
          this.tickets.set(token, {
            requestId: q.requestId,
            file,
            parent,
            base: src ? version(src) : null,
            scope,
            sessionId: q.sessionId,
            until: Date.now() + 120000,
            epoch,
          })
        }
        return { token, data: src ? Uint8Array.from(src.bytes) : null }
      }
      fields(q, 'sessionId requestId token data')
      const ticket = this.tickets.get(q.token)
      if (
        command !== 'storage.commit' ||
        !ticket ||
        ticket.requestId !== q.requestId ||
        ticket.epoch !== epoch ||
        ticket.file !== file ||
        ticket.scope.workspaceId !== scope.workspaceId ||
        ticket.sessionId !== q.sessionId ||
        ticket.until < Date.now() ||
        !(q.data instanceof Uint8Array)
      )
        fail('GRANT_DENIED')
      try {
        const data = Buffer.from(q.data)
        const check = () => {
          guard()
          if (ticket.cancelled) fail('CANCELED')
          if (ticket.until < Date.now()) fail('GRANT_DENIED')
        }
        check()
        await inspect(data)
        await replaceVerified(file, data, ticket.base, ticket.parent, check, () => {
          ticket.committing = true
        })
      } finally {
        this.tickets.delete(q.token)
      }
      try {
        this.host.saved(file, 'tool')
      } catch {}
      return { ok: true, path: file }
    })
  }
}
