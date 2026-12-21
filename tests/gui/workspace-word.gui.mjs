// node tests/gui/workspace-word.gui.mjs (after building the desktop application)
import assert from 'node:assert/strict'
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { _electron } from 'playwright-core'
import JSZip from 'jszip'

const tempRoot = resolve('.tmp')
await mkdir(tempRoot, { recursive: true })
const dir = await mkdtemp(join(tempRoot, 'word-layout-'))
const profile = join(dir, 'profile')
const project = join(dir, 'project')
await mkdir(profile)
await mkdir(project)
const launcher = join(dir, 'hidden.mjs')
await writeFile(launcher, `
  import { app } from 'electron'
  app.on('browser-window-created', (_, win) => {
    win.hide()
    win.show = win.focus = win.moveTop = () => {}
    win.webContents.setBackgroundThrottling(false)
  })
  await import(${JSON.stringify(pathToFileURL(resolve('out/main/index.js')).href)})
`)
const env = {
  ...process.env, NEXUS_TEST_USERDATA: profile, NEXUS_CONFIG_DIR: join(profile, '.nexus'), NEXUS_HOST_SMOKE: '1'
}
delete env.ELECTRON_RENDERER_URL
delete env.ELECTRON_RUN_AS_NODE
delete env.NEXUS_HOST_SMOKE_REPORT
let app
let page
async function start() {
  app = await _electron.launch({ args: [launcher], env })
  page = await app.firstWindow()
  page.setDefaultTimeout(15000)
  page.on('pageerror', err => console.error(err.message))
  await page.getByTestId('split-renderer').waitFor()
  await page.getByTestId('workspace-switcher').waitFor()
}
async function stop() {
  if (!app) return
  const instance = app
  app = undefined
  page = undefined
  await instance.close()
}
async function select(name) {
  await page.getByTestId('workspace-switcher').click()
  await page.getByRole('button', { name, exact: true }).click()
  await page.getByTestId('workspace-switcher').filter({ hasText: name }).waitFor()
}
async function expectDocument(path) {
  await page.waitForFunction(path =>
    window.__aidocs?.getFilePath?.() === path &&
    document.querySelectorAll('[data-word-container] [data-word-host="singleton"]').length === 1,
    path)
}

try {
  await start()
  const { filePath } = await app.evaluate(() => globalThis.__nexusHostTestClient.call('test.runtime', {}))
  const docA = join(project, 'A.docx')
  const docB = join(project, 'B.docx')
  await copyFile(filePath, docA)
  await copyFile(filePath, docB)
  await page.evaluate(async ({ project, docA, docB }) => {
    const api = window.electronAPI
    const catalog = await api.workspaceAction({ type: 'project.add', root: project, name: 'Notes' })
    const projectId = catalog.projects.find(p => p.name === 'Notes').id
    for (const [name, path] of [['Draft A', docA], ['Draft B', docB]]) {
      const created = await api.workspaceAction({
        type: 'workspace.create', projectId, name, requestId: name.replace(' ', '-'), isolation: 'local'
      })
      const id = created.workspaces.find(w => w.name === name).id
      const key = 'nexus_workspace_layout:' + JSON.stringify([catalog.hostId, id])
      const pane = (suffix, target) => ({
        kind: 'pane', pane: {
          id: id + suffix, focusedTabId: id + suffix,
          tabs: [{ tabId: id + suffix, target, createdAt: 1 }]
        }
      })
      const layout = {
        focusedPaneId: id + 'doc',
        root: { kind: 'group', group: {
          id: 'root', direction: 'horizontal', sizes: [0.5, 0.5],
          children: [pane('doc', { kind: 'word', path }), pane('empty', { kind: 'new_tab' })]
        } }
      }
      localStorage.setItem(key, JSON.stringify({
        version: 1, state: { version: 1, layout, sizesByGroupId: { root: name === 'Draft A' ? [0.7, 0.3] : [0.6, 0.4] } }
      }))
      if (name === 'Draft A') localStorage.setItem('nexus_workspace_selection:' + catalog.hostId, id)
    }
  }, { project, docA, docB })
  await page.reload()
  await expectDocument(docA)
  const marker = 'Unsaved content in A'
  await page.evaluate(marker => window.__aidocs.editor.commands.insertContent(marker), marker)
  await page.waitForFunction(() => window.__aidocs.hasUnsavedChanges())
  await select('Draft B')
  await page.getByTestId('word-pane').getByRole('alert').waitFor()
  assert.equal(await page.locator('[data-word-container] [data-word-host]').count(), 0)
  await select('Draft A')
  await expectDocument(docA)
  assert.equal(await page.evaluate(marker => window.__aidocs.editor.getText().includes(marker), marker), true)
  await page.evaluate(() => window.__aidocs.save())
  await page.waitForFunction(() => !window.__aidocs.hasUnsavedChanges())
  const xml = async path => (await JSZip.loadAsync(await readFile(path))).file('word/document.xml').async('string')
  assert.ok((await xml(docA)).includes(marker))
  assert.ok(!(await xml(docB)).includes(marker))
  console.log('Saved A, verified both DOCX files')
  await select('Draft B')
  await expectDocument(docB)
  console.log('Restarting the isolated instance on B')
  await stop()
  await start()
  await expectDocument(docB)
  const ratio = () => page.locator('[data-visible-group-child=true]').first().evaluate(el => Number(el.style.flexGrow))
  assert.equal(await ratio(), 0.6)
  await select('Draft A')
  await expectDocument(docA)
  assert.equal(await ratio(), 0.7)
  assert.equal(await page.evaluate(marker => window.__aidocs.editor.getText().includes(marker), marker), true)
  console.log('PASS: real Electron, dirty Word A → protected B → save A → B → restart B → A, DOCX contents and ratios')
} catch (error) {
  console.error(await page?.evaluate(() => ({
    mountError: window.__wordMountError,
    ready: window.__aidocs?.isReady?.(),
    path: window.__aidocs?.getFilePath?.(),
    dirty: window.__aidocs?.hasUnsavedChanges?.(),
    text: document.body.innerText.slice(0, 350)
  })).catch(() => null))
  throw error
} finally {
  await stop()
  if (dirname(dir) === tempRoot) await rm(dir, { recursive: true, force: true, maxRetries: 6 })
}
