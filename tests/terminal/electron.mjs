// node --test tests/terminal/electron.mjs
// Real hidden BrowserWindow + real preload and terminal components, with a disposable workspace.
// No agent, model, external network, existing user profile or application build is involved.
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { buildSync } from 'esbuild'
import { _electron } from 'playwright-core'

test('P4-14/15/16: Electron keyboard, independent PTYs, resize, detach, reload, exit', { timeout: 60000 }, async t => {
  const temp = resolve('.tmp')
  mkdirSync(temp, { recursive: true })
  const dir = mkdtempSync(join(temp, 'terminal-e2e-'))
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 6 }))
  const bundle = (entry, name) => buildSync({
    entryPoints: [entry], bundle: true, packages: 'external', platform: 'node',
    format: name.endsWith('.mjs') ? 'esm' : 'cjs', outfile: join(dir, name)
  })
  bundle('src/main/terminal/shellService.ts', 'shell.mjs')
  bundle('src/preload/index.ts', 'preload.cjs')
  buildSync({
    stdin: {
      loader: 'tsx', resolveDir: process.cwd(), contents: `
        import React from 'react'
        import { createRoot } from 'react-dom/client'
        import '@xterm/xterm/css/xterm.css'
        import { TerminalView } from './src/renderer/src/components/TerminalView'
        const root = createRoot(document.getElementById('root'))
        const render = open => root.render(
          <React.StrictMode>
            <TerminalView workspace={${JSON.stringify(dir)}} isOpen={open} onClose={() => render(false)} />
          </React.StrictMode>
        )
        window.openDrawer = () => render(true)
        render(false)
      `
    },
    bundle: true, jsx: 'automatic', platform: 'browser', outfile: join(dir, 'ui.js')
  })
  writeFileSync(join(dir, 'index.html'), `<!doctype html><link rel="stylesheet" href="ui.css">
    <style>.flex{display:flex}.flex-col{flex-direction:column}.flex-1{flex:1}
      .min-h-0{min-height:0}.h-64{height:270px}.h-full{height:100%}.w-full{width:100%}.overflow-hidden{overflow:hidden}</style>
    <div id="root"></div><script src="ui.js"></script>`)
  writeFileSync(join(dir, 'main.mjs'), `
    import { app, BrowserWindow, ipcMain } from 'electron'
    import { installTerminalBridge } from './shell.mjs'
    import { join } from 'node:path'
    app.disableHardwareAcceleration()
    app.whenReady().then(async () => {
      const win = new BrowserWindow({
        show: false, width: 810, height: 450,
        webPreferences: { preload: join(process.cwd(), 'preload.cjs'), contextIsolation: true, sandbox: false, backgroundThrottling: false }
      })
      app.once('before-quit', installTerminalBridge(ipcMain, () => win.webContents, process.cwd))
      await win.loadFile('index.html')
    })
  `)
  const env = { ...process.env }
  delete env.ELECTRON_RUN_AS_NODE
  const app = await _electron.launch({ cwd: dir, args: [join(dir, 'main.mjs'), '--user-data-dir=' + join(dir, 'profile')], env })
  let finalPid
  try {
    const page = await app.firstWindow()
    page.setDefaultTimeout(7000)
    page.on('pageerror', err => console.error(err))
    await page.waitForFunction(() => !!window.openDrawer)
    const list = () => page.evaluate(path => window.electronAPI.listTerminals(path), dir)
    assert.deepEqual(await list(), [])
    const drawer = page.getByTestId('terminal-drawer')
    const open = async () => {
      await page.evaluate(() => window.openDrawer())
      await page.waitForFunction(() => !!document.querySelector('[data-terminal-id]'))
    }
    await open()
    const [first] = await list()
    const pid = first.pid
    assert.equal(first.attached, true)
    const send = async command => {
      await drawer.locator('textarea').focus()
      await page.keyboard.type(command)
      await page.keyboard.press('Enter')
    }
    const screen = drawer.locator('.xterm-rows')
    const shellColumns = async label => {
      await send('node -p "\'' + label + '-\'+process.stdout.columns"')
      const match = new RegExp(label + '-(\\d+)')
      const row = screen.getByText(match).first()
      await row.waitFor()
      return Number((await row.textContent()).match(match)[1])
    }
    const firstCols = await shellColumns('BEFORE')
    await send(process.platform === 'win32' ? 'set /a 111*321' : 'echo $((111*321))')
    await screen.getByText(/35631/).first().waitFor()
    const width = () => drawer.locator('.xterm-screen').evaluate(e => e.clientWidth)
    const old = await width()
    await app.evaluate(({BrowserWindow}) => BrowserWindow.getAllWindows()[0].setSize(630,450))
    await page.waitForFunction(w => document.querySelector('.xterm-screen').clientWidth < w, old)
    const nextCols = await shellColumns('AFTER')
    assert.ok(nextCols > 1 && nextCols < firstCols)
    await send(process.platform === 'win32' ? 'set /a 111*321' : 'echo $((111*321))')
    await screen.getByText(/35631/).first().waitFor()
    await page.getByTestId('terminal-new').click()
    await page.waitForFunction(id => document.querySelector('[data-terminal-id]')?.dataset.terminalId !== id &&
      !!document.querySelector('[data-terminal-id]'), first.id)
    const second = (await list()).find(item => item.id !== first.id)
    assert.notEqual(second.pid, pid)
    assert.equal(await screen.getByText(/35631/).count(), 0)
    await send('exit 7')
    await page.waitForFunction(() => !!document.querySelector('[data-exit-code="7"]'))
    await drawer.locator('select').selectOption(first.id)
    await screen.getByText(/35631/).first().waitFor()
    await page.getByTestId('terminal-close').click()
    await drawer.waitFor({ state: 'hidden' })
    await page.waitForFunction(async path => (await window.electronAPI.listTerminals(path)).every(item => !item.attached), dir)
    await open()
    await screen.getByText(/35631/).first().waitFor()
    await page.reload()
    await open()
    await screen.getByText(/35631/).first().waitFor()
    assert.equal((await list()).find(item => item.attached).pid, pid)
    await page.getByTestId('terminal-end').click()
    await page.waitForFunction(() => !!document.querySelector('[data-exit-code]'))
    assert.ok((await list()).every(item => item.exitCode !== null))
    console.log('PTYs', pid, second.pid, 'recovered', first.id, 'width', old, await width(), 'cols', firstCols, nextCols)
    await page.getByTestId('terminal-new').click()
    await page.waitForFunction(async path => (await window.electronAPI.listTerminals(path)).some(item => item.attached && item.exitCode === null), dir)
    finalPid = (await list()).find(item => item.attached).pid
  } finally {
    await app.close()
  }
  // Signal 0 checks existence only.
  assert.throws(() => process.kill(finalPid, 0), { code: 'ESRCH' })
})
