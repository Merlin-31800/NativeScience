// Real Electron renderer acceptance. Usage: node scripts/test-agent-host-gui.mjs [packaged.exe] [evidence-name]
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { spawn, execFile } from 'node:child_process'
import { createServer } from 'node:net'
import { _electron as electron, chromium } from 'playwright-core'
import JSZip from 'jszip'

const root = path.resolve(import.meta.dirname, '..')
const require = createRequire(import.meta.url)
const dir = await mkdtemp(path.join(tmpdir(), 'nexus-host-gui-'))
const name = process.argv[3] || (process.argv[2] ? 'gui-packaged' : 'gui-development')
assert.match(name, /^[a-z0-9-]+$/i)
const evidence = path.join(root, 'docs/agent-host/evidence')
await mkdir(evidence, { recursive: true })
const env = { ...process.env, NEXUS_TEST_USERDATA: dir, NEXUS_CONFIG_DIR: path.join(dir, '.nexus'), NEXUS_HOST_SMOKE: '1' }
delete env.NEXUS_HOST_SMOKE_REPORT
delete env.ELECTRON_RUN_AS_NODE
delete env.ELECTRON_RENDERER_URL
let app, page
let log = ''
const result = { passed: false, isolatedUserData: dir, executable: process.argv[2] || require('electron'), checks: {} }
async function freePort() {
  const server = createServer()
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  await new Promise(resolve => server.close(resolve))
  return port
}
async function endpoint(port, pathname) {
  const until = Date.now() + 30000
  let last
  while (Date.now() < until) {
    try { return await (await fetch(`http://127.0.0.1:${port}/${pathname}`, { signal: AbortSignal.timeout(500) })).json() }
    catch (error) { last = error; await new Promise(resolve => setTimeout(resolve, 100)) }
  }
  throw new Error(`Portable debugger endpoint ${port}/${pathname} did not become ready: ${last}`)
}
// NSIS portable launchers do not forward inspector stdout to Playwright.
// Launch the real portable executable and attach to its extracted Electron
// process over fixed local ports, using CDP for the visible renderer and the
// Node inspector for the same Main RPC test client as _electron.evaluate.
async function launchPortable() {
  const mainPort = await freePort(), rendererPort = await freePort()
  const child = spawn(result.executable, [`--inspect=${mainPort}`, `--remote-debugging-port=${rendererPort}`], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
  child.stdout.on('data', data => { log += String(data) })
  child.stderr.on('data', data => { log += String(data) })
  let browser, socket
  try {
    const mainEndpoint = (await endpoint(mainPort, 'json/list'))[0].webSocketDebuggerUrl
    socket = new WebSocket(mainEndpoint)
    await new Promise((resolve, reject) => { socket.addEventListener('open', resolve, { once: true }); socket.addEventListener('error', reject, { once: true }) })
    let seq = 0
    const pending = new Map()
    socket.addEventListener('message', event => {
      const response = JSON.parse(event.data)
      const item = pending.get(response.id)
      if (!item) return
      clearTimeout(item.timer); pending.delete(response.id)
      const exception = response.result?.exceptionDetails
      if (response.error || exception) item.reject(new Error(response.error?.message || exception.exception?.description || exception.text))
      else item.resolve(response.result?.result?.value)
    })
    socket.addEventListener('close', () => { for (const item of pending.values()) { clearTimeout(item.timer); item.reject(new Error('Portable inspector closed')) }; pending.clear() })
    const evaluate = (fn, arg) => new Promise((resolve, reject) => {
      const id = ++seq
      const timer = setTimeout(() => { pending.delete(id); reject(new Error('Portable Main evaluation timed out')) }, 30000)
      pending.set(id, { resolve, reject, timer })
      socket.send(JSON.stringify({ id, method: 'Runtime.evaluate', params: {
        expression: `(${fn.toString()})({ app: { exit: code => process.exit(code) } }, ${JSON.stringify(arg) ?? 'undefined'})`,
        awaitPromise: true, returnByValue: true,
      } }))
    })
    await endpoint(rendererPort, 'json/version')
    browser = await chromium.connectOverCDP(`http://127.0.0.1:${rendererPort}`)
    result.launchMode = 'portable-wrapper-inspector-cdp'
    return {
      evaluate, process: () => child,
      firstWindow: async () => {
        const context = browser.contexts()[0]
        return context.pages()[0] ?? await context.waitForEvent('page', { timeout: 30000 })
      },
      close: async () => { socket.close(); await browser.close(); if (child.exitCode === null) await new Promise(resolve => execFile('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true }, () => resolve())) },
    }
  } catch (error) {
    socket?.close(); await browser?.close().catch(() => {})
    await new Promise(resolve => execFile('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true }, () => resolve()))
    throw error
  }
}
const deadline = setTimeout(() => {
  log += '\nGUI acceptance deadline exceeded\n'
  void app?.evaluate(({ app }) => app.exit(2)).catch(() => {})
  process.exitCode = 1
}, 120000)
try {
  const portable = process.argv[2] && /NEXUS-AGENT\s+\d.*\.exe$/i.test(path.basename(result.executable))
  app = portable ? await launchPortable() : await electron.launch({ executablePath: result.executable, args: process.argv[2] ? [] : [path.join(root, 'out/main/index.js')], cwd: root, env, timeout: 30000 })
  if (!portable) {
    app.process().stdout.on('data', data => { log += String(data) })
    app.process().stderr.on('data', data => { log += String(data) })
  }
  page = await app.firstWindow()
  page.on('pageerror', error => { log += `\nRenderer error: ${error.stack || error}\n` })
  await page.waitForSelector('[data-testid="split-renderer"]', { timeout: 30000 })
  const call = (method, params) => app.evaluate((_electron, { method, params }) => globalThis.__nexusHostTestClient.call(method, params), { method, params })
  const mainPid = await app.evaluate(() => process.pid)
  const health = await call('health', {})
  assert.notEqual(health.pid, mainPid, 'Agent Host must be a separate process')
  result.mainPid = mainPid
  result.hostPid = health.pid
  const fixture = await call('test.runtime', {})
  result.documentPath = fixture.filePath
  const docCommand = (command, payload = {}, docPath = fixture.filePath) => call('test.document', { command, payload, docPath })
  await assert.rejects(docCommand('read_document'), /NO_EDITOR|NO_LIVE_EDITOR_FOR_PATH|not ready|no document editor|No visible/i)
  result.checks.unmountedRendererRejected = true
  await page.locator('[data-testid^="pane-menu-"]').first().click()
  await page.getByTestId('menu-split-right').click()
  await page.getByTestId('new-tab-card-word').click()
  await page.waitForFunction(() => typeof window.__aidocs?.openPath === 'function')
  // Wait for initial blank document creation to finish before opening another file.
  await page.waitForFunction(() => window.__aidocs.getFilePath() === null)
  // The production editor openPath uses desktop.openDocxPath -> docs:open-path.
  // Await it once; loading the same document twice would create an unrelated race.
  await page.evaluate(filePath => window.__aidocs.openPath(filePath), fixture.filePath)
  await page.waitForFunction(() => [...document.querySelectorAll('.ProseMirror')].some(el => el.textContent?.includes('Host smoke')), undefined, { timeout: 30000 })
  let before
  for (let attempt = 0; attempt < 40; attempt++) {
    try { before = await docCommand('read_document'); break }
    catch (error) { if (!/NO_LIVE_EDITOR_FOR_PATH|NO_EDITOR/.test(String(error))) throw error; await new Promise(resolve => setTimeout(resolve, 100)) }
  }
  assert.ok(before, 'Visible renderer must register its path with Main')
  assert.match(before.text, /Host smoke/)
  const marker = 'Visible renderer Host RPC saved successfully'
  const inserted = await docCommand('insert_content', { html: `<p>${marker}</p>`, afterBlockIndex: 1 })
  assert.equal(inserted.mutated, true)
  await page.waitForFunction(marker => [...document.querySelectorAll('.ProseMirror')].some(el => el.textContent?.includes(marker)), marker)
  const saved = await docCommand('save_document', { path: fixture.filePath, overwrite: true })
  assert.equal(saved.ok, true)
  const after = await docCommand('read_document')
  assert.ok(after.text.includes(marker))
  const zip = await JSZip.loadAsync(await readFile(fixture.filePath))
  const xml = await zip.file('word/document.xml').async('string')
  assert.ok(xml.includes(marker), 'Saved DOCX XML must contain the visible mutation')
  assert.equal(xml.split(marker).length - 1, 1, 'Mutation must be saved once')
  await assert.rejects(docCommand('insert_content', { html: '<p>Must not apply</p>' }, path.join(dir, 'different.docx')), /PATH_MISMATCH|NO_LIVE_EDITOR_FOR_PATH|path_mismatch|not.*open|not.*match/i)
  assert.ok(!(await docCommand('read_document')).text.includes('Must not apply'))
  result.checks.liveRendererEdited = true
  result.checks.diskSaveConfirmed = true
  result.checks.mutationAppearsOnce = true
  result.checks.wrongPathRejected = true
  log += `\nWord GUI Host RPC and physical DOCX save passed (Main ${mainPid}, Host ${health.pid})\n`
  console.log('Word GUI Host RPC and physical DOCX save passed')
  await page.screenshot({ path: path.join(evidence, `${name}-word.png`) })

  // Actual renderer -> preload -> Main -> Host memory API, then the settings UI.
  const memory = await page.evaluate(async cwd => {
    const projects = await window.electronAPI.memoryProjects(cwd)
    const project = projects.find(value => value.isCurrent)
    if (!project) throw new Error('Missing current memory project')
    const first = await window.electronAPI.memoryWrite({ projectId: project.id, path: 'gui-smoke.md', content: '---\nname: GUI integration\ndescription: renderer memory bridge\ntype: project\n---\nInitial memory.' })
    return { project, first }
  }, dir)
  await page.getByRole('button', { name: 'Settings', exact: true }).click()
  await page.getByRole('button', { name: '记忆', exact: true }).click()
  const settings = page.getByTestId('memory-settings')
  await settings.getByRole('button', { name: 'gui-smoke.md', exact: false }).click()
  await settings.getByRole('button', { name: '编辑原文', exact: true }).click()
  const editor = settings.getByRole('textbox', { name: '记忆文件原文' })
  await editor.fill('Memory saved through the real renderer UI.')
  await settings.getByRole('button', { name: '保存', exact: true }).click()
  await settings.getByText('已保存', { exact: false }).waitFor()
  const committed = await page.evaluate(({ projectId }) => window.electronAPI.memoryRead(projectId, 'gui-smoke.md'), { projectId: memory.project.id })
  assert.equal(committed.content, 'Memory saved through the real renderer UI.')
  assert.equal(await readFile(path.join(memory.project.memoryDir, 'gui-smoke.md'), 'utf8'), committed.content)
  result.checks.memoryUiSaved = true
  // External file edit after the UI read must return 409 and preserve the draft.
  await editor.fill('Unsaved draft survives external conflict.')
  await writeFile(path.join(memory.project.memoryDir, 'gui-smoke.md'), 'External edit with a different length.')
  await settings.getByRole('button', { name: '保存', exact: true }).click()
  await settings.getByRole('alert').filter({ hasText: '草稿已保留' }).waitFor()
  assert.equal(await editor.inputValue(), 'Unsaved draft survives external conflict.')
  const conflictStatus = await page.evaluate(async ({ projectId, previous }) => {
    try { await window.electronAPI.memoryWrite({ projectId, path: 'gui-smoke.md', content: 'stale retry', expectedUpdatedAt: previous.updatedAt, expectedBytes: previous.bytes }); return 0 }
    catch (error) { return error.status ?? Number(error.message.match(/NEXUS_MEMORY_STATUS:(\d+)/)?.[1]) }
  }, { projectId: memory.project.id, previous: committed })
  assert.equal(conflictStatus, 409)
  assert.equal(await readFile(path.join(memory.project.memoryDir, 'gui-smoke.md'), 'utf8'), 'External edit with a different length.')
  result.checks.memoryUiSaved = true
  result.checks.memoryConflict409 = true
  result.checks.memoryConflictRetainsDraft = true
  log += '\nMemory GUI save, conflict 409 and retained draft passed\n'
  console.log('Memory GUI save, conflict 409 and retained draft passed')
  await page.screenshot({ path: path.join(evidence, `${name}-memory.png`) })
  result.passed = true
  await rm(path.join(evidence, `${name}-failure.png`), { force: true })
} catch (error) {
  result.error = String(error)
  result.stack = error.stack
  result.rendererDocument = await page?.evaluate(() => ({ path: window.__aidocs?.getFilePath?.(), text: [...document.querySelectorAll('.ProseMirror')].map(el => el.textContent) })).catch(() => null)
  await page?.screenshot({ path: path.join(evidence, `${name}-failure.png`) }).catch(() => {})
  process.exitCode = 1
} finally {
  // beforeunload intentionally protects a conflicted draft. Exit the isolated
  // test instance explicitly; lifecycle shutdown has its separate Host smoke.
  page?.on('dialog', dialog => { void dialog.accept().catch(() => {}) })
  await app?.evaluate(({ app }) => app.exit(0)).catch(() => {})
  await app?.close().catch(error => { log += `\nClose: ${error}\n` })
  clearTimeout(deadline)
  await writeFile(path.join(evidence, `${name}.json`), JSON.stringify(result, null, 2))
  await writeFile(path.join(evidence, `${name}.log`), log)
  console.log(JSON.stringify(result, null, 2))
}
