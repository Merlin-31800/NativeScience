import { expect, test } from '@playwright/test'
import { _electron as electron, type ElectronApplication } from 'playwright-core'
import { fileURLToPath } from 'node:url'
import { execFileSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { launchNexus } from './helpers'

// Ignore inherited repository paths and credentials. Inspection commands must not
// refresh the index while the app is validating its version for a pending write.
function fixtureGit(root: string) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)))
  env.GIT_CONFIG_NOSYSTEM = '1'
  env.GIT_CONFIG_GLOBAL = join(root, '.git', 'no-global-config')
  env.GIT_TERMINAL_PROMPT = '0'
  return (...args: string[]) => execFileSync('git', ['--no-optional-locks', ...args], {
    cwd: root, windowsHide: true, encoding: 'utf8', env,
  })
}

test('autosave, reload a review, restore from the index and commit only staged files', async ({}, info) => {
  const file = 'notes/research.ts'
  const report = 'notes/readme.md'
  const local = 'notes/draft.md'
  const source = (cutoff: string) =>
    `const cutoff = ${cutoff}\nexport function significant(p: number) {\n  return p < cutoff\n}\n`
  const head = source('0.1')
  const indexed = source('0.05')
  const edited = source('0.025')
  const results = '# Results\n\nReport the significance threshold.\n'
  const localDraft = 'Keep this local.\n'
  const comment = '请说明调整显著性阈值的依据。'
  const message = 'Document the significance threshold'
  const { app, win, mock, workspaceDir, userDataDir, cleanup } = await launchNexus({
    titleForLog: 'git-edit-flow', routes: [], env: { NEXUS_CONFIG_DIR: '' },
    prepare: root => {
      const git = fixtureGit(root)
      git('init', '--template=', '-q', '-b', 'main')
      git('config', '--local', 'core.hooksPath', '.git/disabled-hooks')
      git('config', '--local', 'user.name', 'Local test')
      git('config', '--local', 'user.email', 'test@example.invalid')
      git('config', '--local', 'commit.gpgSign', 'false')
      git('config', '--local', 'core.autocrlf', 'false')
      writeFileSync(join(root, file), head)
      writeFileSync(join(root, local), 'Draft\n')
      git('add', '.')
      git('commit', '-qm', 'base')
      // HEAD, index and the subsequent autosaved edit must all differ.
      writeFileSync(join(root, file), indexed)
      git('add', '--', file)
      writeFileSync(join(root, report), results)
      writeFileSync(join(root, local), localDraft)
    },
  })

  let restarted: ElectronApplication | undefined
  try {
    const git = fixtureGit(workspaceDir)
    const disk = (path: string) => readFileSync(join(workspaceDir, path), 'utf8')
    // The Electron compositor can change after a renderer reload. Capture the
    // current window directly instead of waiting for a stale CDP surface.
    const capture = async (name: string) => {
      const pixels = await (restarted ?? app).evaluate(async ({ BrowserWindow }) => {
        const image = await BrowserWindow.getAllWindows()[0].webContents.capturePage()
        return image.toPNG().toString('base64')
      })
      expect(pixels.length).toBeGreaterThan(1000)
      writeFileSync(info.outputPath(name), Buffer.from(pixels, 'base64'))
    }
    const openView = async (name: RegExp) => {
      await win.getByTestId('desktop-titlebar').getByRole('button', { name: /^(视图|View)$/ }).click()
      await win.locator('.ns-menu').getByRole('button', { name }).click()
    }
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(1560, 880))
    await openView(/工作区文件|Workspace files/)
    const files = win.getByTestId('source-files')
    await files.getByText('notes', { exact: true }).click()
    await files.getByText('research.ts', { exact: true }).click()
    const editor = files.getByTestId('source-file-editor')
    await expect(editor).toHaveValue(indexed)
    await editor.fill(edited)
    await expect(editor).toBeFocused()
    await expect.poll(() => disk(file)).toBe(edited)
    await expect(files.getByRole('status').filter({ hasText: /^(已保存|Saved)$/ })).toBeVisible()
    const highlight = files.getByTestId('source-file-highlight')
    await expect(highlight.locator('[data-syntax="keyword"]').filter({ hasText: /^const$/ })).toBeVisible()
    await expect(highlight).toContainText('const cutoff = 0.025')
    await capture('autosaved-typescript.png')

    let panel = win.getByTestId('git-changes-panel')
    const row = (area: 'working' | 'staged', name: string) =>
      panel.locator(`[data-testid="git-change-row"][data-area="${area}"]`).filter({ hasText: name })
    let diff = panel.getByTestId('git-diff-view')
    const openEdit = async () => {
      await panel.getByTestId('git-change-mode').selectOption('uncommitted')
      await row('working', 'research.ts').click()
      await expect(diff).toContainText('const cutoff = 0.025')
      await expect(diff).toContainText('const cutoff = 0.05')
    }
    await win.getByTestId('git-changes-tab').click()
    await openEdit()
    await expect(diff.locator('.ns-diff-cell[data-kind="add"] code [data-syntax="keyword"]')
      .filter({ hasText: /^const$/ })).toBeVisible()
    await diff.getByRole('button', { name: /新行 1$|New 1$/ }).click()
    await diff.locator('textarea').fill(comment)
    await diff.getByRole('button', { name: /保存评论|Save comment/ }).click()
    await expect(diff.getByText(comment, { exact: true })).toBeVisible()

    await win.reload({ waitUntil: 'domcontentloaded' })
    await win.locator('.ns-composer textarea:visible').first().waitFor()
    await openView(/Git 变更|Git changes/)
    await openEdit()
    await expect(diff.getByText(comment, { exact: true })).toBeVisible()
    await capture('review-after-reload.png')

    // Exercise an independent process reading the same profile, not only React
    // remounts. The mock endpoint and the real temporary repository stay alive.
    await app.close()
    restarted = await electron.launch({
      args: [fileURLToPath(new URL('../out/main/index.js', import.meta.url))],
      cwd: workspaceDir,
      env: { ...process.env, NEXUS_CONFIG_DIR:'', NEXUS_TEST_USERDATA:userDataDir }
    })
    const second = await restarted.firstWindow()
    await second.locator('.ns-composer textarea:visible').first().waitFor()
    await restarted.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(1560,880))
    await second.getByTestId('desktop-titlebar').getByRole('button',{name:/^(视图|View)$/}).click()
    await second.locator('.ns-menu').getByRole('button',{name:/Git 变更|Git changes/}).click()
    panel = second.getByTestId('git-changes-panel')
    diff = panel.getByTestId('git-diff-view')
    await openEdit()
    await expect(diff.getByText(comment,{exact:true})).toBeVisible()
    await capture('review-cold-start.png')

    const restore = panel.getByTestId('git-restore')
    const confirm = panel.getByTestId('git-confirm')
    await restore.click()
    await panel.getByTestId('git-cancel').click()
    await expect(confirm).toBeHidden()
    expect(disk(file)).toBe(edited)
    expect(git('show', ':' + file)).toBe(indexed)
    await restore.click()
    await expect(confirm).toBeVisible()
    await capture('restore-preview.png')
    await confirm.click()
    await expect.poll(() => disk(file)).toBe(indexed)
    await expect(row('working', 'research.ts')).toHaveCount(0)
    await expect(row('staged', 'research.ts')).toBeVisible()
    expect(git('show', ':' + file)).toBe(indexed)
    expect(git('show', 'HEAD:' + file)).toBe(head)

    await row('working', 'readme.md').click()
    await expect(diff).toContainText('Report the significance threshold.')
    await panel.getByTestId('git-stage').click()
    await expect(row('staged', 'readme.md')).toBeVisible()
    const expectedFiles = [report, file]
    expect(git('diff', '--cached', '--name-only').trim().split(/\r?\n/)).toEqual(expectedFiles)
    await panel.getByTestId('git-commit').click()
    const preview = panel.getByTestId('git-confirm-files')
    for (const path of expectedFiles) await expect(preview).toContainText(path)
    await expect(preview).not.toContainText('draft.md')
    await panel.getByTestId('git-message').fill(message)
    await expect(confirm).toBeEnabled()
    expect(git('log', '-1', '--format=%s').trim()).toBe('base')
    await capture('commit-preview.png')
    await confirm.click()

    await expect.poll(() => git('log', '-1', '--format=%s').trim()).toBe(message)
    await expect(row('staged', 'readme.md')).toHaveCount(0)
    await expect(row('working', 'draft.md')).toBeVisible()
    expect(git('rev-list', '--count', 'HEAD').trim()).toBe('2')
    expect(git('diff-tree', '--no-commit-id', '--name-only', '-r', 'HEAD').trim().split(/\r?\n/)).toEqual(expectedFiles)
    expect(git('show', 'HEAD:' + file)).toBe(indexed)
    expect(git('show', 'HEAD:' + report)).toBe(results)
    expect(git('diff', '--cached', '--name-only')).toBe('')
    expect(git('diff', '--name-only').trim()).toBe(local)
    expect(disk(file)).toBe(indexed)
    expect(disk(report)).toBe(results)
    expect(disk(local)).toBe(localDraft)
    expect(mock.requests.some(req => req.text.includes(comment))).toBe(false)
    await capture('unstaged-after-commit.png')
  } finally {
    if (!win.isClosed()) win.on('dialog', dialog => void dialog.accept())
    await restarted?.close().catch(()=>{})
    await cleanup()
  }
})
