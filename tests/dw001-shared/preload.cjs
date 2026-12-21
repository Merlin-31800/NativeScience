// From the project root, run with Electron in Node mode. No product userData or network.
// Only the main-process replies are controlled here. The preload and IPC are real.
const fs = require('node:fs')
const path = require('node:path')
const assert = require('node:assert/strict')
const { spawnSync } = require('node:child_process')

if (process.env.ELECTRON_RUN_AS_NODE === '1') {
  const base = path.resolve('.tmp')
  fs.mkdirSync(base, { recursive: true })
  const dir = fs.mkdtempSync(path.join(base, 'dw001-shared-bridge-'))
  const preload = path.join(dir, 'index.cjs')
  require('esbuild').buildSync({
    platform: 'node', format: 'cjs', bundle: true, entryPoints: ['src/preload/index.ts'],
    outfile: preload, external: ['electron']
  })
  fs.writeFileSync(path.join(dir, 'local.html'), '<meta http-equiv="Content-Security-Policy" content="default-src &apos;none&apos;">')
  const env = { DW001_BRIDGE_DIR: dir, SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR, PATH: process.env.SystemRoot + '\\System32' }
  for (const key of ['HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'TEMP', 'TMP']) env[key] = dir
  const run = spawnSync(process.execPath, ['--user-data-dir=' + dir, '--disable-background-networking', __filename, dir],
    { env, windowsHide: true, encoding: 'utf8', timeout: 30000 })
  fs.writeFileSync(path.join(dir, 'execution.log'), String(run.stdout) + String(run.stderr))
  console.log(dir, run.status, run.signal, run.error?.message)
  assert.equal(run.status, 0)
  const result = JSON.parse(fs.readFileSync(path.join(dir, 'checks.json')))
  assert.equal(result.pass, true)
  console.log(result)
} else {
  process.on('uncaughtException', err => { console.error(err); process.exit(1) })
  const { app, BrowserWindow, ipcMain, session } = require('electron')
  const dir = process.env.DW001_BRIDGE_DIR
  app.setPath('userData', dir)
  app.setPath('sessionData', dir)
  app.setPath('crashDumps', dir)
  app.disableHardwareAcceleration()
  async function test() {
    await app.whenReady()
    session.defaultSession.webRequest.onBeforeRequest((req, cb) => cb({cancel: !req.url.startsWith('file:')}))
    const win = new BrowserWindow({
      show: false, webPreferences: {preload: path.join(dir, 'index.cjs'), contextIsolation: true, nodeIntegration: false, sandbox: false}
    })
    let shown = false
    win.on('show', () => { shown = true })
    const calls = []
    const writing = ['open', 'save', 'status', 'recovery', 'activate', 'menu', 'model', 'generate', 'cancel', 'relocate', 'unlock', 'bind-session']
    const legacy = ['save', 'save-as', 'save-new', 'save-to', 'set-password', 'password-intent-revision', 'discard-password-intents', 'write-recovery']
    for (const name of [...writing.map(k => 'writing:' + k), ...legacy]) {
      ipcMain.handle('docs:' + name, (evt, ...args) => {
        assert.equal(evt.sender, win.webContents)
        assert.equal(evt.senderFrame, win.webContents.mainFrame)
        calls.push([name, ...args.map(a => a instanceof ArrayBuffer ? [...new Uint8Array(a)] : a)])
        if (name === 'writing:save') return {ok:false,status:'incomplete',dirtyRemaining:true}
        if (name === 'writing:status') throw new Error('OUTCOME_UNKNOWN')
        return name
      })
    }
    await win.loadFile(path.join(dir, 'local.html'))
    const exec = script => win.webContents.executeJavaScript(script)
    const result = await exec(`(async()=>{
      const d = window.desktop, w = d.docxWriting, b = new Uint8Array([1,2,3]).buffer
      const r = {requestId:'r1'}
      const methods = Object.keys(w).sort()
      await window.docsApi.docxWriting.open(r)
      const save = await w.save(r)
      const failed = await w.status(r).then(()=>false, e=>String(e).includes('OUTCOME_UNKNOWN'))
      await w.recovery(r)
      await w.activate(r)
      const denied = await w.authorize(r)
      const tool = await w.approveTool(r)
      for (const action of ['menu','model','generate','cancel','relocate','unlock']) await w[action](r)
      await w.bindSession(r)
      await d.saveDocx('x',b,true)
      await d.saveDocxAs('y',b,'x')
      await d.saveDocxNew('z',b)
      await d.saveDocxTo('q',b,false)
      await d.setDocPassword(null,null)
      await d.docPasswordIntentRevision()
      await d.discardDocPasswordIntents(2)
      await d.writeRecoveryCopy('x',b)
      window.events = []
      const off = d.onCloseCheck(()=>window.events.push('removed'))
      off()
      d.onCloseCheck((...args)=>{window.events.push(args.length);d.reportCloseCheck({dirty:true,autoSave:false})})
      d.onCloseSaveRequest((...args)=>{window.events.push(args.length);if (!window.hold) d.reportCloseSaveResult(save.ok)})
      return {methods,save,failed,denied,tool}
    })()`)
    assert.deepEqual(result.methods, [...writing.slice(0,-1),'bindSession','authorize','approveTool'].sort())
    assert.deepEqual(result.denied, {requestId:'r1',ok:false,code:'GRANT_DENIED'})
    assert.deepEqual(result.tool, result.denied)
    assert.equal(result.failed, true)
    assert.deepEqual(result.save, {ok:false,status:'incomplete',dirtyRemaining:true})
    const b = [1,2,3]
    assert.deepEqual(calls, [...writing.map(k => ['writing:'+k,{requestId:'r1'}]),
      ['save','x',b,true],['save-as','y',b,'x'],['save-new','z',b],['save-to','q',b,false],
      ['set-password',null,null],['password-intent-revision'],['discard-password-intents',2],['write-recovery','x',b]])
    const ask = (channel, response) => new Promise(resolve => {
      ipcMain.once('docs:'+response, (_e, value, id) => { assert.equal(id, channel); resolve(value) })
      win.webContents.send('docs:'+channel, channel)
    })
    assert.deepEqual(await ask('close-check','close-check-result'), {dirty:true,autoSave:false})
    assert.equal(await ask('close-save-request','close-save-result'), false)
    assert.deepEqual(await exec('window.events'), [0,0])
    await exec('window.hold = true')
    const overlapping = new Promise(resolve => {
      ipcMain.once('docs:close-save-result', (_e, value, id) => resolve([value, id]))
    })
    win.webContents.send('docs:close-save-request','old')
    win.webContents.send('docs:close-save-request','new')
    assert.deepEqual(await overlapping, [false, 'new'])
    const late = new Promise(resolve => {
      ipcMain.once('docs:close-save-result', (_e, value, id) => resolve([value, id]))
    })
    await exec('window.desktop.reportCloseSaveResult(true)')
    assert.deepEqual(await late, [true, 'old'])
    assert.deepEqual(await exec('window.events'), [0,0,0])
    assert.equal(shown || win.isVisible(), false)
    win.destroy()
    return {pass:true, electron:process.versions.electron, calls:calls.length, closeReplies:4, shown}
  }
  app.on('window-all-closed', () => {})
  test().then(result => {
    fs.writeFileSync(path.join(dir,'checks.json'), JSON.stringify(result))
    app.exit(0)
  }, err => {
    fs.writeFileSync(path.join(dir,'failure.log'), String(err.stack))
    app.exit(1)
  })
}
