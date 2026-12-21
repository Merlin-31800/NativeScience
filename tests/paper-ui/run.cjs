const { app, BrowserWindow, ipcMain, session, clipboard } = require('electron')
const path = require('node:path'),
  fs = require('node:fs'),
  assert = require('node:assert/strict')
const { PDFDocument } = require('pdf-lib')
// Never touch the system clipboard, including on failed isolation assertions.
clipboard.writeText = () => log('clipboard sink')
const delay = (ms) => new Promise((r) => setTimeout(r, ms))
const bench = process.argv.includes('--bench')
const user = path.resolve(process.argv[2] || '')
if (!user.startsWith(path.resolve('.tmp') + path.sep) || fs.existsSync(user)) {
  app.exit(2)
  return
}
fs.mkdirSync(user, { recursive: false })
app.setPath('userData', user)
app.commandLine.appendSwitch('disable-background-networking')
app.commandLine.appendSwitch('force-device-scale-factor', '1')
app.commandLine.appendSwitch('disable-renderer-backgrounding')
app.commandLine.appendSwitch('disable-backgrounding-occluded-windows')
delete process.env.ELECTRON_RENDERER_URL
const build = path.resolve(__dirname, '..'),
  lib = path.join(user, 'library')
const events = [],
  log = (name, data = {}) => {
    events.push({ name, ms: performance.now(), ...data })
    if (!bench || name !== 'paper:v1')
      fs.writeFileSync(path.join(user, 'run.json'), JSON.stringify(events, null, 2))
  }
const fail = (e) => {
  log('failure', { message: String(e), line: e.stack?.split('\n')[1] })
  app.exit(1)
}
process.on('uncaughtException', fail)
process.on('unhandledRejection', fail)
setTimeout(() => fail(Error('timeout')), 180000).unref()
async function fixture() {
  const d = await PDFDocument.create(),
    p = d.addPage([600, 800])
  for (const [x, y, s] of [
    [50, 710, 'LEFT1'],
    [355, 710, 'RIGHT1'],
    [50, 670, 'LEFT2'],
    [355, 670, 'RIGHT2'],
    [60, 550, 'A11'],
    [220, 550, 'B12'],
    [60, 510, 'C21'],
    [220, 510, 'D22'],
  ])
    p.drawText(s, { x, y, size: 18 })
  const line = (x, y, i, j) => p.drawLine({ start: { x, y }, end: { x: i, y: j }, thickness: 1 })
  for (const x of [50, 210, 370]) line(x, 500, x, 580)
  for (const y of [500, 540, 580]) line(50, y, 370, y)
  const second = d.addPage([600, 800])
  if (process.argv.includes('--seed')) second.drawText('A11', { x: 100, y: 690, size: 18 })
  fs.mkdirSync(lib)
  fs.writeFileSync(path.join(lib, 'sample.pdf'), await d.save())
}
async function run() {
  await fixture()
  const control = {}
  await require('./extra.cjs').samples(lib)
  await require('./exercise.cjs').samples(lib)
  const migration = process.argv.includes('--history')
  if (migration) require('./history.cjs').prepare(user, lib)
  const dest = path.join(user, 'renderer')
  fs.cpSync(path.join(build, 'renderer'), dest, { recursive: true })
  const html = path.join(dest, 'index.html')
  const main = path.join(dest, fs.readFileSync(html, 'utf8').match(/src="([^"]+\.js)"/)[1])
  const code = fs.readFileSync(main, 'utf8')
  assert(code.includes('jsxRuntimeExports.jsx(App, {})'))
  // The shipping desktop preload lacks two Word picker/read methods.
  // Test the actual compiled rasterizer with explicit fixture I/O in a disposable copy.
  const word = process.argv.includes('--word')
  const compiled = word
    ? code.replaceAll('window.desktop.', 'window.testWordPorts.') +
      '\nwindow.probeWord={buildBlankDocx,parseDocx,exportImages}'
    : code
  fs.writeFileSync(
    main,
    compiled.replace(
      'jsxRuntimeExports.jsx(App, {})',
      'jsxRuntimeExports.jsx(LibraryView, {onBackToChat:()=>{}})',
    ),
  )
  const asset = path.join(
    dest,
    'assets',
    fs.readdirSync(path.join(dest, 'assets')).find((x) => /^Reader-.*js$/.test(x)),
  )
  const ui = fs.readFileSync(asset, 'utf8')
  assert(ui.includes('const { page, url } = tile;'))
  fs.writeFileSync(
    asset,
    ui.replace(
      'const { page, url } = tile;',
      'reactExports.useLayoutEffect(()=>{window.paintCount=(window.paintCount||0)+1});const { page, url } = tile;',
    ),
  )
  const { registerPaperIPC, registerLibraryIpc, LibraryService } = require('./ipc.cjs')
  let outbound = 0
  session.defaultSession.webRequest.onBeforeRequest((details, cb) => {
    const cancel = !/^(file|data|blob|devtools):/.test(details.url)
    if (cancel) outbound++
    cb({ cancel })
  })
  const win = new BrowserWindow({
    show: false,
    webPreferences: {
      offscreen: !bench,
      sandbox: false,
      contextIsolation: true,
      backgroundThrottling: false,
      preload: path.join(build, 'preload/index.mjs'),
    },
    width: 1440,
    height: 930,
    useContentSize: true,
  })
  win.on('show', () => fail(Error('unexpected visibility')))
  const imported = path.join(user, 'imported.pdf')
  fs.copyFileSync(path.join(lib, 'sample.pdf'), imported)
  const ports = require('electron')
  const pick = async () => ({ canceled: false, filePaths: [imported] })
  const reveal = (file) => {
    assert.equal(path.resolve(file), path.resolve(lib, 'imported.pdf'))
    log('verified reveal path')
  }
  ports.dialog.showOpenDialog = pick
  ports.shell.showItemInFolder = reveal
  assert.equal(ports.dialog.showOpenDialog, pick)
  assert.equal(ports.shell.showItemInFolder, reveal)
  const library = new LibraryService({ rootDir: lib })
  const original = ipcMain.handle.bind(ipcMain)
  ipcMain.handle = (channel, fn) =>
    original(channel, async (e, r) => {
      const start = performance.now()
      if (control.save && r?.op === 'saveNote') {
        control.save = false
        control.opId = r.opId
        log('injected pre-write failure')
        return {
          version: r.version,
          requestId: r.requestId,
          generation: r.generation,
          revision: r.revision,
          ok: false,
          error: { code: 'IO', message: '存储失败，草稿已保留' },
        }
      }
      if (control.opId && r?.op === 'saveNote') {
        assert.equal(control.opId, r.opId)
        delete control.opId
        log('idempotent retry')
      }
      const reply = await fn(e, r)
      log(channel, {
        op: r?.op,
        id: r?.requestId,
        gen: r?.generation,
        layout: reply.result?.layout,
        historyKeys: Object.keys(reply.result?.history?.[0] || {}),
        page: r?.page0,
        scale: r?.scale,
        rotation: r?.rotation,
        mode: r?.mode,
        bytes: reply?.result?.png?.length,
        status: reply.ok ? 'ok' : reply.error?.code,
        duration: performance.now() - start,
      })
      if (control.restrict && r?.op === 'readHistory') {
        delete control.restrict
        log('injected unverified history')
        return { ...reply, result: { status: 'restricted', reason: 'UNVERIFIED' } }
      }
      if (control.expire && r?.op === 'readHistory') {
        delete control.expire
        log('injected expired history')
        return { ...reply, result: { status: 'missing', reason: 'NOT_FOUND' } }
      }
      if (control.fault && control.fault === r?.op) {
        delete control.fault
        return { ...reply, ok: false, error: { code: 'AMBIGUOUS', message: '注入歧义' } }
      }
      if (control.lag && control.lag === r?.op) {
        delete control.lag
        await delay(500)
      }
      return reply
    })
  registerLibraryIpc(() => win, library)
  registerPaperIPC(
    () => win,
    () => 'fixture',
    html,
    { library, worker: path.join(build, 'main/paper-worker.js') },
  )
  const wc = win.webContents
  if (!bench) wc.on('paint', () => {})
  wc.on('preload-error', (_, p, e) => fail(e))
  wc.on('console-message', (_, level, msg) => {
    if (level >= 3) log('console', { msg: msg.slice(0, 180) })
  })
  await win.loadFile(html)
  const js = (s) => wc.executeJavaScript(s)
  async function wait(s) {
    for (let i = 0; i < 200; i++) {
      if (await js('Boolean(' + s + ')')) return
      await delay(40)
    }
    log('state', { sample: await js('document.body.innerText.slice(0,450)') })
    throw Error('waiting for ' + s)
  }
  await js(
    `window.$=s=>document.querySelector(s);window.btn=t=>[...document.querySelectorAll('.pr-root button')].find(e=>e.innerText===t);true`,
  )
  if (migration) {
    await require('./history.cjs').check({ js, wait, log, user, events, control })
    log('finished', { outbound })
    assert.equal(outbound, 0)
    app.exit(0)
    return
  }
  if (word) {
    const b64 = fs.readFileSync(path.join(lib, 'sample.pdf')).toString('base64')
    const result = await js(`(async()=>{
 const {buildBlankDocx,parseDocx,exportImages}=window.probeWord
 const parsed=await parseDocx(await buildBlankDocx())
 const el=document.createElement('div');el.className='pv-page';el.style.width='800px';el.style.height='1000px';document.body.append(el)
 const images=[]
 window.testWordPorts={pickExportImagesTarget:async()=>({pdfPath:'synthetic',dir:'local'}),exportPdf:async()=>({ok:true,path:'synthetic'}),takeExportPdf:async()=>({ok:true,base64:'${b64}'}),writeExportImage:async(d,n,v)=>{images.push({n,png:v.startsWith('iVBOR'),length:v.length});return {ok:true}}}
 const ok=await exportImages({doc:{fileName:'fixture.docx'},setStatus(){}})
 return {parsed:!!parsed,ok,images,picker:typeof window.desktop.pickExportImagesTarget,read:typeof window.desktop.takeExportPdf}
 })()`)
    log('Word', { ...result, outbound })
    assert(result.parsed && result.ok && result.images.length === 2 && result.images.every((x) => x.png))
    assert.equal(outbound, 0)
    app.exit(0)
    return
  }
  const entry = '[data-testid="library-entry-sample.pdf"]'
  await wait("$('" + entry + "')")
  await js("$('" + entry + "').dispatchEvent(new MouseEvent('dblclick',{bubbles:true}))")
  await wait("$('.pr-sheet img')")
  await js("$('.pr-hit').click()")
  await wait("$('.pr-preview pre')?.textContent==='A11'")
  await js("btn('放入 Chat').click()")
  await wait("$('.pr-compose pre')")
  await js("btn('发送').click()")
  await wait("$('.pr-ref')")
  await js("$('.pr-ref').click()")
  await wait("$('.pr-flash')")
  await js("$('.pr-hit').click()")
  await wait("btn('添加笔记')")
  await js("btn('添加笔记').click()")
  await wait("$('textarea[aria-label=笔记正文]')")
  await js(
    `const t=$('textarea[aria-label=笔记正文]');Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(t,'fixture');t.dispatchEvent(new Event('input',{bubbles:true}))`,
  )
  await wait("!btn('保存').disabled")
  await js("btn('保存').click()")
  await wait("$('.pr-history article p')?.innerText==='fixture'")
  assert.equal(outbound, 0)
  assert.equal(win.isVisible(), false)
  log('smoke passed', { outbound, visible: win.isVisible() })
  await js("$('.pr-root header button').click()")
  await wait("!$('.pr-root')")
  await delay(100)
  if (process.argv.includes('--seed')) {
    log('legacy seed', { outbound })
    app.exit(0)
    return
  }
  if (process.argv.includes('--bench')) {
    await require('./extra.cjs').bench({ js, wait, events, log })
    log('finished', { outbound })
    app.exit(0)
    return
  }
  await require('./focus.cjs')({ win, js, wait, log, user })
  if (process.argv.includes('--extra')) {
    await require('./exercise.cjs').exercise({ win, js, wait, events, log, user, control, extraOnly: true })
  } else if (!process.argv.includes('--focus'))
    await require('./exercise.cjs').exercise({ win, js, wait, events, log, user, control })
  log('finished', { outbound })
  assert.equal(outbound, 0)
  assert(!events.some((e) => e.name === 'console'))
  assert(!events.some((e) => e.status === 'INVALID'))
  app.exit(0)
}
app.whenReady().then(run).catch(fail)
