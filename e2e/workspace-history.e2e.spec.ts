import { expect, test } from '@playwright/test'
import { existsSync, renameSync } from 'node:fs'
import { join } from 'node:path'
import type {} from '../src/shared/types'
import { launchNexus } from './helpers'

test('a missing workspace keeps saved chats readable without allowing a new turn', async ({}, info) => {
  const question = '请记录这次文献筛选的纳入条件。'
  const answer = '纳入原始研究，排除综述和重复发表的文献。'
  const blocked = '请继续上次的文献筛选。'
  const { win, workspaceDir, sendPrompt, mock, cleanup } = await launchNexus({
    titleForLog: 'workspace-history',
    env: { NEXUS_CONFIG_DIR: '' },
    routes: [
      { name: 'screening', match: req => req.text.includes(question), respond: { content: answer } },
      { name: 'availability', match: req => req.text === 'ping', respond: { content: 'ok' } },
    ],
  })
  try {
    const root = join(workspaceDir, 'notes')
    const { space, chat, sibling } = await win.evaluate(async root => {
      const api = window.electronAPI
      const added = await api.workspaceAction!({ type: 'project.add', root, name: '文献综述' })
      const projectId = added.projects.find(p => p.root === root)!.id
      const create = async (name: string, requestId: string) => {
        const result = await api.workspaceAction!({ type: 'workspace.create', projectId, name, requestId })
        return result.workspaces.find(w => w.requestId === requestId)!
      }
      const space = await create('文献筛选', 'screening')
      const other = await create('质量评估', 'assessment')
      const chat = await api.createSession!('纳入与排除条件', root, space.id)
      const sibling = await api.createSession!('质量评价表', root, other.id)
      return { space, chat, sibling }
    }, root)
    await win.reload({ waitUntil: 'domcontentloaded' })
    const sidebar = win.getByTestId('desktop-sidebar')
    const trigger = sidebar.getByTestId('workspace-switcher')
    const row = sidebar.locator(`.ns-session[data-session-id="${chat.id}"]`)
    const current = () => win.evaluate(() => window.electronAPI.getCurrentWorkspace())
    const saved = () => win.evaluate(id => window.electronAPI.getSession!(id), chat.id)
    const capture = (file: string) => win.screenshot({ path: info.outputPath(file), animations: 'disabled' })

    await row.click()
    await expect(trigger).toHaveText(space.name)
    await expect(row).toHaveAttribute('data-current', 'true')
    await expect.poll(current).toBe(root)
    await sendPrompt(question)
    await expect(win.locator('.ns-timeline:visible')).toContainText(answer)
    await expect.poll(saved).toMatchObject({
      workspaceId: space.id, runtime: { status: 'idle' },
      messages: [{ role: 'user', content: question }, { role: 'assistant', content: answer }],
    })
    const before = await saved()
    await capture('workspace-active.png')

    const picker = win.getByRole('dialog', { name: '项目与工作区' })
    await trigger.click()
    await picker.getByRole('button', { name: '全部会话' }).click()
    await expect(trigger).toHaveText('全部会话')
    await expect.poll(current).toBe(workspaceDir)
    // Both paths belong to the disposable launchNexus fixture. Leave the saved profile intact.
    renameSync(root, join(workspaceDir, 'notes-relocated'))
    await trigger.click()
    const workspace = picker.locator(`[data-workspace-id="${space.id}"]`)
    await workspace.hover()
    await workspace.getByRole('button', { name: '查看会话记录 ' + space.name }).click()
    const history = win.getByRole('dialog', { name: '查看会话记录' })
    await expect(history.getByText('只读', { exact: true })).toBeVisible()
    await expect(history.getByRole('button', { name: chat.title })).toBeVisible()
    await expect(history.getByText(sibling.title)).toHaveCount(0)
    await capture('workspace-history-list.png')
    await history.getByRole('button', { name: chat.title }).click()
    const transcript = history.getByRole('region', { name: chat.title })
    await expect(transcript.getByRole('article')).toHaveText(['你' + question, '助手' + answer])
    await expect(history.locator('textarea, input, [contenteditable=true], .ns-composer')).toHaveCount(0)
    await expect(history.getByRole('button', { name: /发送|重试|继续/ })).toHaveCount(0)
    await capture('workspace-history-readonly.png')
    await history.getByRole('button', { name: '关闭' }).click()

    // A direct sidebar selection also falls back to history. Check the host rejects submission
    // independently of the dialog's controls, without changing the original transcript.
    await row.click()
    await expect(transcript).toContainText(answer)
    await expect.poll(current).toBe(workspaceDir)
    await expect(win.evaluate(({ blocked, root, id }) => window.electronAPI.sendMessage(blocked, root, id),
      { blocked, root, id: chat.id })).rejects.toThrow(/workspace directory unavailable/i)
    expect(mock.requests.some(req => req.text.includes(blocked))).toBe(false)
    expect((await saved())?.messages).toEqual(before?.messages)
    expect(existsSync(root)).toBe(false)
  } finally {
    await cleanup()
  }
})
