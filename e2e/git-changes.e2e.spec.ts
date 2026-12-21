import { expect, test } from '@playwright/test'
import { execFileSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { launchNexus } from './helpers'

// Use only the throwaway directory created by launchNexus, never a developer checkout.
test('inspect real changes, review a line, append to a draft, and locate the source without sending', async ({}, info) => {
  const file = 'notes/research.ts'
  const source = 'export function mean(total: number, count: number) {\n  return count ? total / count : 0\n}\n'
  const { app,win,mock,workspaceDir,cleanup } = await launchNexus({
    titleForLog:'git-changes', routes:[],
    prepare: root => {
      const git = (...args:string[]) => execFileSync('git',['-c','user.name=Local test','-c','user.email=test@example.invalid',
        '-c','core.hooksPath=NUL','-c','commit.gpgSign=false','-c','core.autocrlf=false',...args],{cwd:root,windowsHide:true})
      git('init','-q','-b','main')
      writeFileSync(join(root,file),source.replace('count ? total / count : 0','total / count'))
      git('add','.')
      git('commit','-qm','base')
      git('switch','-qc','analysis')
      writeFileSync(join(root,'notes/readme.md'),'# Results\n')
      git('add','notes/readme.md')
      git('commit','-qm','results')
      writeFileSync(join(root,file),source)
      writeFileSync(join(root,'columns.txt'),'group, value\n')
    }
  })
  try {
    await app.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()[0].setContentSize(1560,880))
    const composer = win.locator('.ns-composer textarea:visible').first()
    await composer.fill('保留这段草稿')
    await win.getByTestId('desktop-titlebar').getByRole('button',{name:/^(视图|View)$/}).click()
    await win.locator('.ns-menu').getByRole('button',{name:/Git 变更|Git changes/}).click()
    const pane = win.getByTestId('git-changes-panel')
    const mode = pane.getByTestId('git-change-mode')
    const row = (name:string) => pane.getByTestId('git-change-row').filter({hasText:name})
    await expect(mode).toHaveValue('all')
    await mode.selectOption('base')
    await expect(row('readme.md')).toBeVisible()
    await expect(row('research.ts')).toHaveCount(0)
    await mode.selectOption('all')
    await expect(row('research.ts')).toBeVisible()
    await expect(row('columns.txt')).toBeVisible()
    await expect(row('readme.md')).toBeVisible()
    await win.screenshot({path:info.outputPath('changes.png')})
    await mode.selectOption('base')
    const base = pane.getByTestId('git-base-input')
    await base.fill('missing-ref')
    await base.press('Enter')
    await expect(pane.getByRole('alert')).toBeVisible()
    await base.fill('main')
    await base.press('Enter')
    await expect(row('readme.md')).toBeVisible()
    await mode.selectOption('uncommitted')
    await expect(row('readme.md')).toHaveCount(0)
    await row('research.ts').click()
    const diff = pane.getByTestId('git-diff-view')
    await expect(diff).toContainText('return count ? total / count : 0')
    await diff.getByRole('button',{name:/新行 2$|New 2$/}).click()
    await diff.locator('textarea').fill('空样本是否应抛出异常？')
    await diff.getByRole('button',{name:/保存评论|Save comment/}).click()
    await diff.getByRole('button',{name:/加入聊天|Add to chat/}).click()
    await expect(composer).toHaveValue(/保留这段草稿[\s\S]*notes\/research.ts[\s\S]*空样本/)
    expect(mock.requests.some(r=>r.text.includes('空样本'))).toBe(false)
    await expect.poll(()=>composer.evaluate(el=>el.clientHeight%23),{timeout:2000}).toBe(0)
    await win.screenshot({path:info.outputPath('review.png')})
    await win.locator('button[title="最大化侧边栏"]').click()
    await diff.getByRole('button',{name:/双栏对比|Split view/}).click()
    await expect(diff.getByRole('button',{name:/双栏对比|Split view/})).toHaveAttribute('aria-pressed','true')
    await expect(win.locator('button[title="还原侧边栏宽度"]')).toBeInViewport({ratio:1,timeout:1500})
    await expect(diff).toBeInViewport({ratio:.99,timeout:1500})
    await win.screenshot({path:info.outputPath('split-diff.png'), animations:'disabled'})
    await win.locator('button[title="还原侧边栏宽度"]').click()
    await diff.getByRole('button',{name:/在源码中定位 2$|Open source line 2$/}).click()
    const editor = win.getByTestId('source-file-editor')
    await expect(editor).toHaveValue(source)
    await expect.poll(()=>editor.evaluate((el:HTMLTextAreaElement)=>el.value.slice(0,el.selectionStart).split('\n').length)).toBe(2)
    await win.screenshot({path:info.outputPath('source-line.png')})
    expect(readFileSync(join(workspaceDir,file),'utf8')).toBe(source)
    await win.getByTestId('git-changes-tab').click()
    await expect(diff).toContainText('空样本')
    await app.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()[0].setContentSize(900,680))
    await expect(diff.getByRole('button',{name:/单栏显示|Unified view/})).toHaveAttribute('aria-pressed','true')
    await expect(win.locator('button[title="最大化侧边栏"]')).toBeInViewport({ratio:1})
    const unclippedComposer = async () => win.evaluate(()=>{
      const send = document.querySelector('.ns-chat .ns-send')!.getBoundingClientRect()
      const right = document.querySelector('.ns-aux')!.getBoundingClientRect()
      return send.right <= right.left && send.width > 0
    })
    await expect.poll(unclippedComposer,{timeout:1500}).toBe(true)
    await win.screenshot({path:info.outputPath('narrow-diff.png'), animations:'disabled'})
    await win.locator('button[title="收起侧边栏"]').click()
    await expect(win.getByTestId('desktop-sidebar')).toBeVisible()
    await expect(composer).toHaveValue(/保留这段草稿[\s\S]*空样本/)
  } finally { await cleanup() }
})
