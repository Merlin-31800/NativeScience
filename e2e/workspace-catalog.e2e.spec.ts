import { expect, test } from '@playwright/test'
import { _electron as electron, type ElectronApplication, type Page } from 'playwright-core'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { SessionRecord } from '../src/shared/types'
import type { WorkspaceAction, WorkspaceRecord } from '../src/shared/workspaceCatalog'
import { launchNexus } from './helpers'

// launchNexus owns the temporary profile and cwd. Keep the same profile during the cold restart.
const env = { NEXUS_CONFIG_DIR: '' }
const launch = () => launchNexus({ titleForLog: 'workspace-catalog', routes: [], env })
const catalog = (win: Page) => win.evaluate(() => window.electronAPI.workspaceCatalog!())
const apply = (win: Page, action: WorkspaceAction) =>
  win.evaluate(input => window.electronAPI.workspaceAction!(input), action)
const activate = (win: Page, id: string | null) => win.evaluate(id => window.electronAPI.activateWorkspace!(id), id)
const list = (win: Page, space: WorkspaceRecord) =>
  win.evaluate(({ path, id }) => window.electronAPI.listSessions!(path, id), space)
const get = (win: Page, id: string) => win.evaluate(id => window.electronAPI.getSession!(id), id)

async function addProject(win: Page, root: string) {
  const result = await apply(win, { type: 'project.add', root, name: '文献研究' })
  const added = result.projects.filter(project => project.root === root && !project.archivedAt)
  expect(added).toHaveLength(1)
  return added[0]
}

async function createChat(win: Page, space: WorkspaceRecord, title: string, content: string) {
  expect(await activate(win, space.id)).toBe(space.path)
  const chat = await win.evaluate(async ({ space, title, content }) => {
    const api = window.electronAPI
    const created = await api.createSession!(title, space.path, space.id)
    await api.appendMessage!(created.id, { id: crypto.randomUUID(), role: 'user', content, timestamp: Date.now() })
    return created
  }, { space, title, content })
  expect(chat).toMatchObject({ workspaceId: space.id, workspacePath: space.path, title })
  return chat
}

test('workspace IPC deduplicates concurrent requests and keeps same-directory chat ownership explicit', async () => {
  const { win, workspaceDir, cleanup } = await launch()
  try {
    const root = join(workspaceDir, 'notes')
    const missing = join(root, 'missing')
    await expect(apply(win, { type: 'project.add', root: missing })).rejects.toThrow(/directory unavailable/i)
    expect(existsSync(missing)).toBe(false)
    const project = await addProject(win, root)
    expect((await addProject(win, root)).id).toBe(project.id)
    expect((await addProject(win, workspaceDir)).id).not.toBe(project.id)
    const request = { type: 'workspace.create', projectId: project.id, requestId: 'first', name: '检索' } as const
    await Promise.all([apply(win, request), apply(win, request)])
    await expect(apply(win, { ...request, name: '重复请求冲突' })).rejects.toThrow(/request conflict/i)
    const result = await apply(win, { ...request, requestId: 'second', name: '分析' })
    const spaces = result.workspaces.filter(space => space.projectId === project.id)
    expect(spaces).toHaveLength(2)
    const [a, b] = spaces
    expect(a.id).not.toBe(b.id)
    expect([a.path, b.path]).toEqual([root, root])
    expect(await list(win, a)).toEqual([])
    expect(await list(win, b)).toEqual([])
    await activate(win, null)
    await expect(win.evaluate(path => window.electronAPI.createSession!('未指定归属', path), root))
      .rejects.toThrow(/choose a workspace/i)

    const chatA = await createChat(win, a, '文献检索', '查找原始文献。')
    const chatB = await createChat(win, b, '数据分析', '检查缺失数据。')
    expect((await list(win, a)).map(s => s.id)).toEqual([chatA.id])
    expect((await list(win, b)).map(s => s.id)).toEqual([chatB.id])
    // On the trusted desktop, direct reads retain the original owner even while B is selected.
    expect(await get(win, chatA.id)).toMatchObject({ workspaceId: a.id, messages: [{ content: '查找原始文献。' }] })
    expect(await get(win, chatB.id)).toMatchObject({ workspaceId: b.id, messages: [{ content: '检查缺失数据。' }] })
    const moved = await apply(win, { type: 'session.move', sessionId: chatA.id, workspaceId: b.id })
    expect(moved.sessionWorkspaces[chatA.id]).toBe(b.id)
    expect(await list(win, a)).toEqual([])
    expect((await list(win, b)).map(s => s.id).sort()).toEqual([chatA.id, chatB.id].sort())
    expect(await get(win, chatA.id)).toMatchObject({ workspaceId: b.id, messages: [{ content: '查找原始文献。' }] })

    const archive = { type: 'project.archive', projectId: project.id, archived: true } as const
    await expect(apply(win, archive)).rejects.toThrow(/archive project workspaces first/i)
    await activate(win, null)
    for (const space of spaces) await apply(win, { type: 'workspace.archive', workspaceId: space.id, archived: true })
    await apply(win, archive)
    expect((await addProject(win, root)).id).not.toBe(project.id)
    expect(await get(win, chatA.id)).toMatchObject({ workspaceId: b.id, messages: [{ content: '查找原始文献。' }] })
  } finally {
    await cleanup()
  }
})

function sidebar(win: Page) {
  const side = win.getByTestId('desktop-sidebar')
  const trigger = side.getByTestId('workspace-switcher')
  const dialog = win.getByRole('dialog')
  const row = (space: WorkspaceRecord) => dialog.locator(`[data-workspace-id="${space.id}"]`)
  const session = (chat: SessionRecord) => side.locator(`.ns-session[data-session-id="${chat.id}"]`)
  async function choose(space: WorkspaceRecord) {
    await row(space).getByRole('button', { name: space.name, exact: true }).click()
    await expect(trigger).toHaveText(space.name)
    await expect.poll(() => win.evaluate(() => window.electronAPI.getCurrentWorkspace())).toBe(space.path)
  }
  async function openChat(chat: SessionRecord, other: SessionRecord, message: string) {
    await expect(session(chat)).toContainText(chat.title)
    await expect(session(other)).toHaveCount(0)
    await session(chat).click()
    await expect(session(chat)).toHaveAttribute('data-current', 'true')
    await expect(win.locator('.ns-user:visible')).toHaveText([message])
  }
  return { trigger, dialog, row, choose, openChat }
}

test('desktop sidebar switches, archives and restores workspaces across a full Electron restart', async ({}, info) => {
  const { app, win, userDataDir, workspaceDir, cleanup } = await launch()
  let restarted: ElectronApplication | undefined
  const capture = (page: Page, name: string) => page.screenshot({ path: info.outputPath(name + '.png'), animations: 'disabled' })
  try {
    const root = join(workspaceDir, 'notes')
    const file = join(root, 'readme.md')
    const original = readFileSync(file, 'utf8')
    const { id: projectId } = await addProject(win, root)
    await apply(win, { type: 'workspace.create', projectId, requestId: 'a', name: '检索方案' })
    const seeded = await apply(win, { type: 'workspace.create', projectId, requestId: 'b', name: '数据复核' })
    const [a, b] = seeded.workspaces.filter(space => space.projectId === projectId)
    const messageA = '整理文献检索词，记录各数据库的检索日期。'
    const messageB = '核对数据表的样本量和缺失值。'
    const chatA = await createChat(win, a, '检索词与数据库', messageA)
    const chatB = await createChat(win, b, '样本量与缺失值', messageB)
    await activate(win, null)
    await win.reload({ waitUntil: 'domcontentloaded' })
    const ui = sidebar(win)
    await ui.trigger.click()
    await expect(ui.row(a)).toBeVisible()
    await expect(ui.row(b)).toBeVisible()
    await capture(win, 'workspace-catalog')
    await ui.dialog.getByRole('searchbox').fill(a.name)
    await expect(ui.row(b)).toHaveCount(0)
    await ui.choose(a)
    await ui.openChat(chatA, chatB, messageA)
    await capture(win, 'workspace-a')
    await ui.trigger.click()
    await ui.choose(b)
    await ui.openChat(chatB, chatA, messageB)
    await capture(win, 'workspace-b')
    await ui.trigger.click()
    await ui.row(a).getByRole('button', { name: '归档 ' + a.name }).click()
    await expect(ui.row(a)).toHaveCount(0)
    await expect(ui.row(b)).toBeVisible()
    const before = await catalog(win)
    const archivedAt = before.workspaces.find(w => w.id === a.id)?.archivedAt
    expect(archivedAt).toBeGreaterThan(0)
    await expect(activate(win, a.id)).rejects.toThrow(/archived/i)
    await app.close()

    restarted = await electron.launch({
      args: [fileURLToPath(new URL('../out/main/index.js', import.meta.url))],
      cwd: workspaceDir,
      env: { ...process.env, ...env, NEXUS_TEST_USERDATA: userDataDir },
    })
    const next = await restarted.firstWindow()
    const restored = sidebar(next)
    await expect(restored.trigger).toHaveText(b.name)
    await restored.openChat(chatB, chatA, messageB)
    const after = await catalog(next)
    expect(after.hostId).toBe(before.hostId)
    expect(after.workspaces.find(w => w.id === a.id)).toMatchObject({ archivedAt, path: root })
    expect(after.sessionWorkspaces).toMatchObject({ [chatA.id]: a.id, [chatB.id]: b.id })
    await restored.trigger.click()
    await expect(restored.row(a)).toHaveCount(0)
    await restored.dialog.getByRole('button', { name: '已归档' }).click()
    await expect(restored.row(a)).toBeVisible()
    await expect(restored.row(b)).toHaveCount(0)
    await capture(next, 'workspace-archived')
    await restored.row(a).getByRole('button', { name: '恢复 ' + a.name }).click()
    await expect(restored.row(a)).toHaveCount(0)
    await restored.dialog.getByRole('button', { name: '使用中' }).click()
    await restored.choose(a)
    await restored.openChat(chatA, chatB, messageA)
    await capture(next, 'workspace-restored')
    expect(readFileSync(file, 'utf8')).toBe(original)
    writeFileSync(info.outputPath('workspace-catalog.json'), JSON.stringify({ before, after, restored: await catalog(next) }, null, 2))
  } finally {
    await restarted?.close()
    await cleanup()
  }
})
