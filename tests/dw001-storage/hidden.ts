// Synthetic-only isolated Electron test. Use tests/dw001-storage/build.cjs.
import { app, BrowserWindow, ipcMain, dialog, session } from 'electron'
import fs from 'node:fs'
import { join, resolve } from 'node:path'
import assert from 'node:assert/strict'
import {
  registerDocxIpc,
  validateWritingRequest,
  writingMenuState,
  guardDocxTransition,
} from '../../src/main/docx/docxIpc'
import { runDocsCommandForPath } from '../../src/main/docx/docsBridge'
import { digest } from '../../src/main/docx/atomic-write'
import { spawn } from 'node:child_process'
import JSZip from 'jszip'
import { randomUUID } from 'node:crypto'
import { parseDocx, saveDocx, hashProtectionPassword } from '../../src/packages/docx-engine'
import { encryptDocx, isEncryptedDocx } from '../../src/main/docx/docx-encryption'
const root = resolve(__dirname, 'cases')
fs.mkdirSync(root, { recursive: true })
app.setPath('userData', join(__dirname, 'profile'))
const log = (...data: unknown[]) =>
  fs.appendFileSync(
    join(__dirname, 'trace.jsonl'),
    JSON.stringify(data, (k, v) =>
      ['path', 'grantId', 'docId', 'sessionId'].includes(k) ? undefined : v,
    ) + '\n',
  )
const source = (n: string) =>
  fs.readFileSync(join(process.cwd(), 'tests/dw001-qa/shared', n + '.docx'))
async function run() {
  session.defaultSession.webRequest.onBeforeRequest((d, cb) =>
    cb({ cancel: !d.url.startsWith('file:') && !d.url.startsWith('data:') }),
  )
  let win: BrowserWindow | null = null
  let saves = 0,
    loseReply = false,
    delay = false
  const raw = ipcMain.handle.bind(ipcMain)
  ipcMain.handle = (name, handler) =>
    raw(name, (e, ...args) => {
      if (name.includes('save') || name.includes('recovery')) {
        saves++
        log('ipc', name, saves)
      }
      if (delay && name === 'docs:writing:activate') {
        delay = false
        return Promise.resolve(handler(e, ...args)).then(async (r) => {
          await new Promise((done) => setTimeout(done, 850))
          return r
        })
      }
      if (loseReply && name === 'docs:writing:save') {
        loseReply = false
        return Promise.resolve(handler(e, ...args)).then(() => {
          throw Error('test dropped reply')
        })
      }
      return handler(e, ...args)
    })
  registerDocxIpc(
    () => win,
    () => ({ workspaceId: 'test', root }),
  )
  let target: string | undefined
  const folder = join(root, 'folder')
  fs.mkdirSync(folder)
  // Only user dialog choices are supplied, no UI may become visible.
  Object.assign(dialog, {
    showOpenDialog: async () => ({ filePaths: [folder], canceled: false }),
    showSaveDialog: async () => ({ filePath: target, canceled: !target }),
    showMessageBox: async () => ({ response: 0 }),
  })
  log(
    'listeners',
    ipcMain.listenerCount('docs:mcp-ready'),
    ipcMain.listenerCount('docs:mcp-result'),
  )
  const create = async () => {
    win = new BrowserWindow({
      show: false,
      webPreferences: {
        preload: join(__dirname, 'preload.cjs'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    })
    win.webContents.on('console-message', (_e, level, message) => {
      if (level > 1) log('error', message.slice(0, 200))
    })
    win.webContents.on('ipc-message', (_e, channel) => {
      if (channel.includes('save')) saves++
    })
    await win.loadFile(join(__dirname, 'index.html'))
    return win
  }
  const ev = (method: string, ...args: unknown[]) =>
    win!.webContents.executeJavaScript(
      'window.probe.' + method + '(...' + JSON.stringify(args) + ')',
    )
  const call = async (method: string, ...args: unknown[]) => {
    const r = await ev(method, ...args)
    log(method, r)
    return r
  }
  const f = join(root, 'a.docx')
  const w = await create()
  assert.deepEqual(writingMenuState(w.webContents.id, null), { onDisk: false, readOnly: true })
  assert(!w.isVisible())
  if (fs.existsSync(join(__dirname, 'wr4'))) {
    const path = join(root, 'story.docx')
    const fixture = fs.readFileSync(join(__dirname, '../story.docx'))
    assert.equal(
      digest(fixture),
      '6342957034cd899c45df9927d384d1191556f9b53903c53ba541cf20eb1c044b',
    )
    fs.writeFileSync(path, fixture)
    await call('open', path)
    const initial = await call('count')
    assert.deepEqual(initial.body, ['甲'])
    assert.deepEqual(initial.hf, ['乙'])
    assert.equal(
      await call('story', false, { ...initial.ref, sessionId: 'other' }, 'accept'),
      false,
    )
    assert(await call('story', false, initial.ref, 'accept'))
    const after = await call('count')
    assert(after.dirty && after.ref.sideRevision > initial.ref.sideRevision)
    assert.deepEqual(after.hf, [])
    assert.deepEqual(after.body, ['甲'])
    assert.equal(await call('rollback', 'other'), false)
    assert(await call('rollback', 'turn-test'))
    assert.deepEqual((await call('count')).hf, ['乙'])
    assert(await call('rollback', 'turn-test', true))
    assert.equal(await call('story', true, initial.ref, 'accept'), false)
    assert.deepEqual(fs.readFileSync(path), fixture)
    assert((await call('commit', 'save')).result.ok)
    const xml = async (name: string) =>
      (await JSZip.loadAsync(fs.readFileSync(path), { checkCRC32: true }))
        .file('word/' + name + '.xml')!
        .async('string')
    const hf = await xml('header1'),
      body = await xml('document')
    log('xml', hf, body)
    assert(!hf.includes('<w:ins') && hf.includes('页眉插入') && body.includes('<w:ins'))
    await call('open', path)
    assert.deepEqual((await call('count')).hf, [])
    assert.deepEqual((await call('count')).body, ['甲'])
    fs.writeFileSync(path, fixture)
    await call('open', path)
    assert.equal(await call('story', true, initial.ref, 'accept'), false)
    const both = await call('count')
    assert(await call('story', true, both.ref, 'accept'))
    assert.deepEqual((await call('count')).body, [])
    assert((await call('commit', 'save')).result.ok)
    assert((await call('history', false)).dirty)
    const again = await call('count')
    assert.deepEqual(again.hf, ['乙'])
    assert.deepEqual(again.body, ['甲'])
    assert.equal((await call('history', true)).dirty, false)
    assert.deepEqual((await call('count')).hf, [])
    assert(!(await xml('document')).includes('<w:ins'))
    await call('history', false)
    assert((await call('commit', 'save')).result.ok)
    await call('open', path)
    assert.deepEqual((await call('count')).hf, ['乙'])
    assert.deepEqual((await call('count')).body, ['甲'])
    assert(await call('story', false, (await ev('snap')).ref, 'reject'))
    assert((await call('commit', 'save')).result.ok)
    assert(!(await xml('header1')).includes('页眉插入'))
    assert((await xml('document')).includes('<w:ins'))
    fs.writeFileSync(path, fixture)
    await call('open', path)
    await call('insert')
    assert((await call('commit', 'save')).result.ok)
    assert(await call('story', false, (await ev('snap')).ref, 'accept'))
    assert((await call('commit', 'save')).result.ok)
    assert(!(await xml('header1')).includes('<w:ins'))
    const secret = randomUUID()
    const p = await parseDocx(fixture)
    const protectedBytes = Buffer.from(
      await saveDocx(
        p,
        p.blocks
          .filter((x) => !x.hidden)
          .map((x) => ({ kind: 'original' as const, docxIndex: x.docxIndex! })),
        { writeProtection: await hashProtectionPassword(secret, 500) },
      ),
    )
    const protectedPath = join(root, 'protected.docx')
    fs.writeFileSync(protectedPath, encryptDocx(protectedBytes, secret))
    Object.assign(dialog, {
      showOpenDialog: async () => ({ filePaths: [protectedPath], canceled: false }),
    })
    assert(await call('pickEncrypted', secret))
    assert.equal(await call('unlock', randomUUID()), false)
    assert.equal((await call('commit', 'save')).result.code, 'PROTECTED')
    assert(await call('unlock', secret))
    await call('insert')
    assert((await call('commit', 'auto')).result.ok)
    assert(isEncryptedDocx(fs.readFileSync(protectedPath)))
    log('PASS', process.versions.electron, process.memoryUsage().rss)
    return
  }
  for (const method of ['button', 'ctrl-s']) {
    fs.writeFileSync(f, source('repeat'))
    const start = await call('open', f)
    assert(!start.undo && !start.dirty)
    const edit = await call('edit')
    assert(edit.undo && edit.dirty && edit.markup)
    const valid = await validateWritingRequest(w.webContents.id, await ev('auth'))
    assert(valid.ok)
    if (method === 'button') {
      assert((await call('history', false)).dirty)
      assert.equal((await call('history', false)).dirty, false)
      assert((await call('history', true)).dirty)
      assert((await call('history', true)).markup)
      Object.assign(edit, await ev('snap'))
    }
    const auth = await ev('auth')
    assert.deepEqual(writingMenuState(w.webContents.id, auth), { onDisk: true, readOnly: false })
    assert.equal(writingMenuState(w.webContents.id, { ...auth, grantId: 'invalid' }), null)
    const count = saves
    const requestId = 'read-' + method
    assert(await ev('authorize', requestId, 'ask', 'get_document_context', {}))
    const echo = await runDocsCommandForPath('read_document', f, {
      sessionId: 'demo',
      requestId,
      args: {},
    })
    log('bridge', echo)
    assert.equal((echo as { summary: string }).summary, 'answered')
    const dryId = 'dry-' + method,
      args = { ops: [{ op: 'deleteBlocks', target: { nodeType: 'docParagraph' } }], dryRun: true }
    assert(await ev('authorize', dryId, 'dryRun', 'apply_ops', args))
    const dry = await runDocsCommandForPath('apply_ops', f, {
      sessionId: 'demo',
      requestId: dryId,
      args,
    })
    log('dry', dry)
    assert.equal((dry as { summary: string }).summary, 'planned')
    assert.equal(saves, count)
    assert.deepEqual(await ev('snap'), edit)
    const saved = await call('save', method)
    assert(saved.ok && saved.undo && !saved.dirty && saved.markup)
    assert.deepEqual(saved.sel, edit.sel)
    const disk = fs.readFileSync(f)
    const xml = await (await JSZip.loadAsync(disk, { checkCRC32: true }))
      .file('word/document.xml')!
      .async('string')
    assert(xml.includes('耗时') && xml.includes('反应时间') && /<w:b\b/.test(xml))
    const before = saves,
      changes: string[] = []
    const watcher = fs.watch(root, (_, name) => changes.push(String(name)))
    for (const [redo, dirty, text, bold] of [
      [false, true, edit.text, false],
      [false, true, start.text, false],
      [true, true, edit.text, false],
      [true, false, edit.text, true],
    ]) {
      const state = await call('history', redo)
      assert.equal(state.text, text)
      assert.equal(state.dirty, dirty)
      assert.equal(state.markup, bold)
    }
    await new Promise((r) => setTimeout(r, 80))
    watcher.close()
    assert.deepEqual(fs.readFileSync(f), disk)
    assert.deepEqual(changes, [])
    assert.equal(saves, before)
    log('history', method, digest(disk), changes)
  }
  const reopened = await call('open', f)
  assert(!reopened.undo && reopened.markup)
  await call('insert')
  const race = await call('race')
  assert(race.dirty && race.incomplete && !race.canLeave && race.result.status === 'incomplete')
  assert((await call('save', 'button')).ok)
  const read = async (p: string) =>
    (await JSZip.loadAsync(fs.readFileSync(p), { checkCRC32: true }))
      .file('word/document.xml')!
      .async('string')
  assert((await read(f)).includes('并发'))
  const base = join(root, 'external.docx')
  fs.writeFileSync(base, source('base'))
  fs.utimesSync(base, 1735689600, 1735689600)
  const stamp = fs.statSync(base, { bigint: true }).mtimeNs
  await call('open', base)
  await call('insert')
  fs.writeFileSync(base, source('external'))
  fs.utimesSync(base, 1735689600, 1735689600)
  assert.equal(fs.statSync(base, { bigint: true }).mtimeNs, stamp)
  const automated = await call('commit', 'auto')
  assert(automated.result.status === 'conflict' && automated.dirty)
  assert.deepEqual(fs.readFileSync(base), source('external'))
  const conflict = await call('commit', 'save')
  assert(
    conflict.dirty && conflict.undo && !conflict.canLeave && conflict.result.status === 'conflict',
  )
  assert(!(await validateWritingRequest(w.webContents.id, await ev('auth'))).ok)
  assert.equal(await guardDocxTransition(w), false)
  await call('recovery')
  w.destroy()
  const second = await create()
  await call('open', base)
  assert(await call('restore'))
  assert((await call('snap')).dirty)
  assert.equal((await call('commit', 'save')).result.status, 'conflict')
  target = join(root, 'copy.docx')
  assert((await call('commit', 'saveAs')).result.ok)
  await call('insert')
  assert((await call('commit', 'auto')).result.ok)
  assert.deepEqual(fs.readFileSync(base), source('external'))
  await call('open')
  await call('insert')
  target = undefined
  assert.equal((await call('commit', 'save')).result.status, 'canceled')
  assert.equal(await guardDocxTransition(second), false)
  assert(!second.isDestroyed())
  target = join(root, 'first.docx')
  const closing = guardDocxTransition(second)
  assert.equal(closing, guardDocxTransition(second))
  await new Promise((done) => setTimeout(done, 80))
  await call('insert')
  assert.equal(await closing, false)
  assert((await call('snap')).incomplete)
  assert(!second.isDestroyed())
  assert((await call('commit', 'save')).result.ok)
  const first = target
  assert(!second.isDestroyed())
  await call('insert')
  const beforeFault = fs.readFileSync(first)
  const fsp = require('node:fs/promises')
  const open = fsp.open
  let injected = false
  fsp.open = async (path: string, flags: string, mode: number) => {
    const h = await open(path, flags, mode)
    if (!injected && flags === 'wx' && path.endsWith('.tmp')) {
      injected = true
      h.sync = async () => {
        throw Object.assign(Error('injected'), { code: 'ENOSPC' })
      }
    }
    return h
  }
  const failure = await call('commit', 'save')
  fsp.open = open
  assert(injected && failure.result.code === 'NO_SPACE' && failure.undo && failure.dirty)
  assert.deepEqual(fs.readFileSync(first), beforeFault)
  assert(!fs.readdirSync(root).some((n) => n.endsWith('.tmp')))
  const locker = spawn(
    'powershell.exe',
    [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      "$f=[IO.File]::Open($env:FS_FIXTURE,'Open','ReadWrite','None');[Console]::WriteLine('ready');[Console]::ReadLine();$f.Dispose()",
    ],
    { windowsHide: true, env: { ...process.env, FS_FIXTURE: first } },
  )
  try {
    await new Promise((done) => locker.stdout.once('data', done))
    const locked = await call('commit', 'save')
    assert(locked.result.code === 'FILE_BUSY' && locked.dirty)
  } finally {
    locker.stdin.end('close\n')
    await new Promise((done) => locker.once('close', done))
  }
  assert.deepEqual(fs.readFileSync(first), beforeFault)
  loseReply = true
  assert((await call('commit', 'save')).result.ok)
  assert.notDeepEqual(fs.readFileSync(first), beforeFault)
  delay = true
  const switching = ev('tryOpen', base)
  await new Promise((done) => setTimeout(done, 150))
  const late = await call('insert')
  assert.equal(await switching, false)
  assert.equal((await call('snap')).text, late.text)
  assert((await call('commit', 'save')).result.ok)
  assert.deepEqual(fs.readFileSync(base), source('external'))
  assert.equal((await call('relocate', 'rename', 'copy.docx')).code, 'TARGET_EXISTS')
  const oldHash = digest(fs.readFileSync(first))
  assert((await call('relocate', 'rename', 'renamed.docx')).ok)
  assert(!fs.existsSync(first))
  assert((await call('relocate', 'move')).ok)
  assert(!fs.existsSync(join(root, 'renamed.docx')))
  assert.equal(digest(fs.readFileSync(join(folder, 'renamed.docx'))), oldHash)
  assert(await call('template', base))
  assert.equal((await call('snap')).ref.diskHash, null)
  await call('insert')
  target = join(root, 'from-template.docx')
  assert((await call('commit', 'save')).result.ok)
  assert.deepEqual(fs.readFileSync(base), source('external'))
  assert(await call('view', true))
  assert.equal((await call('commit', 'save')).result.code, 'PROTECTED')
  assert(await call('view', false))
  const media = join(root, 'picture.docx')
  const fixture = await JSZip.loadAsync(source('rich'))
  const png = 'word/media/marker.png'
  const large = Buffer.from(await ev('png', 256), 'base64'),
    small = await ev('png', 8)
  fixture.file(png, large)
  fs.writeFileSync(media, await fixture.generateAsync({ type: 'nodebuffer' }))
  await call('open', media)
  const mediaSource = fs.readFileSync(media)
  const core = 'docProps/core.xml'
  const creator = async () =>
    (
      (await (await JSZip.loadAsync(fs.readFileSync(media))).file(core)?.async('string')) ?? ''
    ).match(/<dc:creator>.*?<\/dc:creator>/)?.[0]
  const author = await creator()
  assert(await call('media', small))
  assert.deepEqual(fs.readFileSync(media), mediaSource)
  assert((await call('commit', 'save')).result.ok)
  const getPng = async () =>
    await (await JSZip.loadAsync(fs.readFileSync(media))).file(png)!.async('nodebuffer')
  assert.deepEqual(await getPng(), Buffer.from(small, 'base64'))
  assert((await call('history', false)).dirty)
  assert((await call('commit', 'save')).result.ok)
  assert.deepEqual(await getPng(), large)
  assert((await call('title', 'DW-001 合成标题')).ok)
  assert.equal(await creator(), author)
  const titleXml = await (await JSZip.loadAsync(fs.readFileSync(media))).file(core)!.async('string')
  assert(titleXml.includes('DW-001 合成标题'))
  assert((await call('title', null)).ok)
  assert.equal(await creator(), author)
  const validEnd = await ev('auth')
  assert.equal(writingMenuState(second.webContents.id, validEnd)?.readOnly, false)
  assert.equal(await ev('teardowns'), 0)
  assert.equal(await ev('legacy', media), 'ok')
  assert.equal((await ev('auth')).ref.sessionId, 'demo')
  assert.equal(await guardDocxTransition(second), true)
  assert.equal(await call('teardowns'), 1)
  assert.deepEqual(writingMenuState(second.webContents.id, null), { onDisk: false, readOnly: true })
  assert.equal(await guardDocxTransition(second), true)
  assert.equal(await ev('teardowns'), 1)
  log('PASS', process.versions.electron, process.memoryUsage().rss)
}
app.on('window-all-closed', () => {})
setTimeout(() => {
  log('timeout')
  app.exit(2)
}, 50000)
app
  .whenReady()
  .then(run)
  .then(() => app.exit(0))
  .catch((e) => {
    log('FAIL', String(e), e.stack)
    app.exit(1)
  })
