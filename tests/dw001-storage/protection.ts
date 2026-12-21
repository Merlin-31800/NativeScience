// DW-001. Only synthetic local test packages.
import fs from 'node:fs'
import assert from 'node:assert/strict'
import { join, resolve } from 'node:path'
import { randomUUID as id } from 'node:crypto'
import JSZip from 'jszip'
import {
  hashProtectionPassword,
  parseDocx,
  saveDocx,
  type SaveOptions,
} from '../../src/packages/docx-engine'
import { encryptDocx } from '../../src/main/docx/docx-encryption'
import { DocxStorage } from '../../src/main/docx/storage'
import { digest } from '../../src/main/docx/atomic-write'
const home = resolve('.tmp/dw001-storage-7527048a-wr4')
const root = join(home, id()),
  file = join(root, 'case.docx')
fs.mkdirSync(root)
let workspaceId = 'w',
  picks = 0
const store = new DocxStorage({
  scope: () => ({ root, workspaceId }),
  library: root,
  recovery: join(root, 'rec'),
  owns: (wc) => wc === 1,
  pick: async () => {
    picks++
    return file
  },
  saved: () => {},
})
const req = () => ({ workspaceId, sessionId: 's', requestId: id(), mode: 'pick' as const })
const secret = id()
const edit = async (data: Buffer, fn: (s: string) => string) => {
  const z = await JSZip.loadAsync(data),
    part = 'word/document.xml'
  const xml = await z.file(part)!.async('string'),
    s = fn(xml)
  assert.notEqual(xml, s)
  z.file(part, s)
  return z.generateAsync({ type: 'nodebuffer' })
}
async function config(data: Buffer, o: SaveOptions) {
  const p = await parseDocx(data)
  return Buffer.from(
    await saveDocx(
      p,
      p.blocks
        .filter((b) => !b.hidden && b.docxIndex !== null)
        .map((b) => ({ kind: 'original' as const, docxIndex: b.docxIndex! })),
      o,
    ),
  )
}
async function open(data: Buffer) {
  fs.writeFileSync(file, data)
  const d = await store.open(1, req())
  if (!d.ok) throw Error(d.code)
  const q = { requestId: id(), grantId: d.grantId, ref: d.ref }
  assert((await store.activate(1, { ...q, action: 'activate' })).ok)
  const unlock = (kind: 'modify' | 'restriction', password: string) =>
    store.unlock(1, { ...q, kind, password })
  const write = (b: Buffer) =>
    store.save(1, {
      ...q,
      requestId: id(),
      expectedDiskHash: d.ref.diskHash,
      expectedRevision: 0,
      expectedSideRevision: 0,
      data: Uint8Array.from(b).buffer,
      mode: 'save',
      defaultName: 'save.docx',
    })
  return { unlock, write, readOnly: d.readOnly }
}
async function test() {
  console.log(root.split(/[\\/]/).pop())
  const plain = await edit(fs.readFileSync(join(home, 'story.docx')), (s) =>
    s
      .replace(/<w:ins[^>]*>|<\/w:ins>/g, '')
      .replace(
        '<w:body>',
        '<w:body><w:p><w:pPr><w:sectPr><w:formProt w:val="0"/></w:sectPr></w:pPr><w:r><w:t>开放</w:t></w:r></w:p>',
      )
      .replace(
        '<w:sectPr><w:header',
        '<w:sdt><w:sdtPr><w:id w:val="710"/><w:text/></w:sdtPr><w:sdtContent><w:p><w:r><w:t>填空</w:t></w:r></w:p></w:sdtContent></w:sdt><w:sectPr><w:formProt/><w:header',
      ),
  )
  const encrypted = encryptDocx(plain, secret)
  fs.writeFileSync(file, encrypted)
  const request = req()
  const challenge = async () => {
    const r = await store.open(1, request)
    if (r.ok || !r.challengeId || r.code !== 'NEEDS_PASSWORD') throw Error('missing challenge')
    return { ...request, challengeId: r.challengeId, password: secret }
  }
  const denied = async (p: Parameters<typeof store.open>[1], code: string) => {
    const r = await store.open(1, p)
    assert(!r.ok)
    assert.equal(r.code, code)
    return r.challengeId
  }
  await denied({ ...request, password: secret }, 'GRANT_DENIED')
  const first = await challenge()
  await denied({ ...first, requestId: 'other' }, 'GRANT_DENIED')
  await denied({ ...first, sessionId: 'other' }, 'GRANT_DENIED')
  const second = await denied({ ...first, password: id() }, 'WRONG_PASSWORD')
  assert(second && second !== first.challengeId)
  await denied(first, 'GRANT_DENIED')
  await denied({ ...request, challengeId: second, cancelChallenge: true }, 'CANCELED')
  await denied({ ...first, challengeId: second }, 'GRANT_DENIED')
  const revoked = await challenge()
  await store.open(1, { ...req(), mode: 'new' })
  await denied(revoked, 'GRANT_DENIED')
  const changed = await challenge()
  fs.writeFileSync(file, plain)
  await denied(changed, 'EXTERNAL_MODIFIED')
  fs.writeFileSync(file, encrypted)
  const closed = await challenge()
  store.forget(1)
  await denied(closed, 'GRANT_DENIED')
  const expired = await challenge()
  const outstanding = (
    store as unknown as { offered: Map<number, { expires: number }> }
  ).offered.get(1)!
  outstanding.expires = Date.now() - 1
  await denied(expired, 'GRANT_DENIED')
  const valid = await challenge(),
    count = picks
  const result = await store.open(1, valid)
  assert(result.ok && result.encrypted)
  assert.equal(picks, count)
  assert.deepEqual(Buffer.from(result.data), plain)
  await denied(valid, 'GRANT_DENIED')
  store.forget(1)
  const other = join(home, 'outside.docx')
  store.allowPick(1, other)
  assert.deepEqual(store.recent(1, [file, other, join(root, 'other.txt')]), [file, other])
  workspaceId = 'different'
  assert.deepEqual(store.recent(1, [other]), [])
  workspaceId = 'w'
  assert.deepEqual(store.recent(2, [file]), [])
  console.log('PRO-01 and CMD-003 OK')
  const lock = await hashProtectionPassword(secret, 500)
  const modified = await config(plain, { writeProtection: { recommended: true, ...lock } })
  const m = await open(modified)
  assert(m.readOnly)
  const ordinary = (b: Buffer) => edit(b, (s) => s.replace('正文插入', '普通编辑'))
  assert(!(await m.write(await ordinary(modified))).ok)
  assert(!(await m.unlock('modify', 'test')).ok)
  assert.deepEqual(fs.readFileSync(file), modified)
  const grant = await m.unlock('modify', secret)
  assert('readOnly' in grant && !grant.readOnly)
  const unlocked = await ordinary(modified)
  assert((await m.write(unlocked)).ok)
  const re = await parseDocx(fs.readFileSync(file))
  assert(re.writeProtection?.recommended && re.writeProtection.hash === lock.hash)
  const rec = await config(unlocked, {
    writeProtection: { ...re.writeProtection, recommended: false },
  })
  assert((await parseDocx(rec)).writeProtection?.hash === lock.hash)
  assert((await open(unlocked)).readOnly)
  console.log('PRO-02 and CMD-342 OK')
  for (const mode of ['readOnly', 'trackedChanges', 'comments', 'forms']) {
    const data = await config(plain, { protection: { ...lock, enforced: true, edit: mode } })
    const active = await open(data)
    const bad = await ordinary(data)
    assert(!(await active.write(bad)).ok)
    assert(!(await active.write(plain)).ok)
    assert.deepEqual(fs.readFileSync(file), data)
    const log = async (buffer: Buffer) => {
      const r = await active.write(buffer)
      if (!r.ok) throw Error(mode + ' ' + r.status)
      assert.deepEqual(fs.readFileSync(file), buffer)
      console.log(mode, digest(buffer))
    }
    if (mode === 'readOnly') {
      assert(active.readOnly)
      assert(!(await active.unlock('restriction', 'test')).ok)
      assert((await active.unlock('restriction', secret)).ok)
      const removed = await config(data, { protection: null })
      await log(removed)
      assert(!(await parseDocx(fs.readFileSync(file))).protection?.enforced)
    } else if (mode === 'trackedChanges') {
      const insert = (b: Buffer) =>
        edit(b, (s) =>
          s.replace(
            '</w:t></w:r></w:p><w:sdt>',
            '</w:t></w:r><w:ins w:author="合成" w:id="7"><w:r><w:t>新字</w:t></w:r></w:ins></w:p><w:sdt>',
          ),
        )
      assert(!(await active.write(await insert(bad))).ok)
      await log(await insert(data))
    } else if (mode === 'comments') {
      const annotated = await config(data, {
        comments: [{ id: '2', author: '合成', text: '仅批注' }],
      })
      assert(!(await active.write(await ordinary(annotated))).ok)
      await log(annotated)
      assert.equal((await parseDocx(fs.readFileSync(file))).comments[0].text, '仅批注')
    } else {
      const fill = await edit(data, (s) =>
        s.replace('填空', '合成字段值').replace('开放', '开放正文'),
      )
      assert(!(await active.write(await ordinary(fill))).ok)
      await log(fill)
    }
    if (mode !== 'readOnly')
      assert.equal((await parseDocx(fs.readFileSync(file))).protection?.edit, mode)
  }
  const tl = fs.readFileSync(join(home, 'tracked.docx'))
  const tlAfter = fs.readFileSync(join(home, 'pending-095367d0-21b6-4bfc-8610-e564e4498091.docx'))
  const tracked = await open(tl)
  for (const bad of [
    await edit(tlAfter, (s) => s.replace('<w:r>', '<w:r><w:rPr><w:b/></w:rPr>')),
    await edit(tlAfter, (s) => s.replace('<w:t', '<w:t>混入</w:t><w:t')),
  ]) {
    assert(!(await tracked.write(bad)).ok)
    assert.deepEqual(fs.readFileSync(file), tl)
  }
  assert((await tracked.write(tlAfter)).ok)
  console.log('TL roundtrip', digest(tlAfter))
  const zip = await JSZip.loadAsync(plain)
  zip.file(
    'docProps/core.xml',
    '<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:creator>X1</dc:creator><cp:lastModifiedBy>X2</cp:lastModifiedBy></cp:coreProperties>',
  )
  zip.file(
    'docProps/app.xml',
    '<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties"><Manager>X3</Manager><Company>X4</Company></Properties>',
  )
  zip.file(
    'docProps/custom.xml',
    '<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/custom-properties"><property name="Unrelated">KEEP</property></Properties>',
  )
  zip.file(
    'word/people.xml',
    '<w15:people xmlns:w15="http://schemas.microsoft.com/office/word/2012/wordml"><w15:person w15:author="合成人员"/></w15:people>',
  )
  const meta = await zip.generateAsync({ type: 'nodebuffer' })
  const scrub = await open(meta)
  const scrubbed = await config(meta, {
    removePersonalInfo: true,
    comments: [{ id: '2', author: '合成作者', initials: 'SY', text: '批注' }],
  })
  assert((await scrub.write(scrubbed)).ok)
  const z = await JSZip.loadAsync(fs.readFileSync(file))
  for (const name of ['docProps/app.xml', 'docProps/core.xml'])
    assert(!/X[1234]/.test(await z.file(name)!.async('string')))
  assert((await z.file('docProps/custom.xml')!.async('string')).includes('KEEP'))
  // 0688a850 patch.ts scrubWordprocessingMetadata separately replaces w:author.
  const comments = await z.file('word/comments.xml')!.async('string')
  assert(comments.includes('w:author="Author"') && !comments.includes('合成作者'))
  assert.equal((await parseDocx(fs.readFileSync(file))).comments[0].author, 'Author')
  const revision = await z.file('word/header1.xml')!.async('string')
  const people = await z.file('word/people.xml')!.async('string')
  assert(comments.includes('w:initials="A"'))
  assert(revision.includes('w:author="Author"') && !revision.includes('w:author="乙"'))
  assert(!people.includes('w15:person'))
  console.log(
    'PRO-07 OK',
    JSON.stringify({
      core: await z.file('docProps/core.xml')!.async('string'),
      app: await z.file('docProps/app.xml')!.async('string'),
      custom: await z.file('docProps/custom.xml')!.async('string'),
      comments,
      revision,
      people,
    }),
  )
  console.log('PASS', process.memoryUsage().rss)
}
test().catch((e) => {
  console.error(e)
  process.exitCode = 1
})
