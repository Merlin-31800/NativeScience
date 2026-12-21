import { expect, test } from '@playwright/test'
import { readFileSync, writeFileSync, renameSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { launchNexus } from './helpers'

test('desktop workspace files open, preview, Ctrl+S, external conflict and exclusive save as', async () => {
  const { win, workspaceDir, cleanup } = await launchNexus({
    titleForLog:'source-files', routes: [],
    prepare: root => {
      writeFileSync(join(root, 'notes', 'readme.md'), '# Research notes\r\n\r\nInitial notes.\r\n')
      writeFileSync(join(root, 'notes', 'large.txt'), 'x'.repeat(1024 * 1024 + 1))
    }
  })
  const file = join(workspaceDir, 'notes', 'readme.md')
  try {
    await win.getByTestId('desktop-titlebar').getByRole('button',{name:/^(视图|View)$/}).click()
    const menu = win.locator('.ns-menu')
    const entry = menu.getByRole('button',{name:/工作区文件|Workspace files/})
    await entry.click()
    const panel = win.getByTestId('source-files')
    await expect(panel).toBeVisible()
    await expect(panel.getByText('notes',{exact:true})).toBeVisible({ timeout: 10000 })
    await panel.getByText('notes',{exact:true}).click()
    const first = join(workspaceDir,'notes','new.txt')
    const second = join(workspaceDir,'notes','renamed.txt')
    await expect(panel.getByText('readme.md')).toBeVisible()
    writeFileSync(first,'created')
    await expect(panel.getByText('new.txt')).toBeVisible()
    renameSync(first, second)
    await expect(panel.getByText('renamed.txt')).toBeVisible()
    rmSync(second)
    await expect(panel.getByText('renamed.txt')).toHaveCount(0)
    await panel.getByText('large.txt').click()
    const editor = panel.getByTestId('source-file-editor')
    await expect(editor).toBeVisible()
    await expect(editor).not.toBeEditable()
    if (!await panel.getByRole('searchbox').isVisible()) await panel.getByTestId('toggle-file-tree').click()
    await panel.getByRole('searchbox').fill('readme')
    await panel.getByText('readme.md',{exact:true}).click()
    await expect(editor).toBeEditable()
    await panel.getByTestId('source-file-preview').click()
    await expect(panel.frameLocator('iframe').locator('h1')).toHaveText('Research notes')
    await win.screenshot({path:'test-results/source-file-preview.png'})
    await panel.getByRole('button',{name:/^(源码|Source)$/}).click()
    await editor.fill('# Research notes\n\nFirst edit.')
    await editor.press('Control+s')
    await expect.poll(()=>readFileSync(file,'utf8')).toBe('# Research notes\r\n\r\nFirst edit.')
    await expect(editor).toBeEditable()
    await editor.fill('# Research notes\n\nLocal draft.')
    writeFileSync(file,'# Research notes\r\n\r\nChanged externally.')
    await editor.press('Control+s')
    await expect(panel.locator('pre')).toContainText('Changed externally.')
    await expect(editor).toHaveValue('# Research notes\n\nLocal draft.')
    await win.screenshot({path:'test-results/source-file-conflict.png'})
    await panel.getByRole('button',{name:/^(另存为|Save as)$/}).click()
    await panel.getByRole('button',{name:/^(保存副本|Save a copy)$/}).click()
    await expect(panel.getByRole('status')).toHaveText(/^(已保存|Saved)$/)
    expect(readFileSync(join(workspaceDir,'notes','readme-copy.md'),'utf8')).toBe('# Research notes\r\n\r\nLocal draft.')
    expect(readFileSync(file,'utf8')).toBe('# Research notes\r\n\r\nChanged externally.')
  } finally {
    win.on('dialog',dialog=>void dialog.accept())
    await cleanup()
  }
})
