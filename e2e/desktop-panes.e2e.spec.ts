import { expect, test } from '@playwright/test'
import { copyFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { launchNexus } from './helpers'

test('desktop grid: two files, four targets, resize, maximize, side chat and six panes', async () => {
  const { win, app, cleanup, sendPrompt } = await launchNexus({
    titleForLog: 'desktop-panes',
    prepare: (root) => {
      writeFileSync(
        join(root, '观测计划.md'),
        '# 月面观测计划\n\n## 观测目标\n记录月面明暗交界线附近的阴影，比较平原和高地的地形。\n\n## 当晚安排\n- 18:30　架设望远镜\n- 19:00　拍摄月面全景\n- 19:20　拍摄特写\n- 20:00　整理照片与曝光记录'
      )
      writeFileSync(join(root, '曝光记录.csv'), '编号,快门,ISO\n001,1/125,200\n002,1/250,200\n003,1/500,200')
      copyFileSync('docs/pane-preview/side.png', join(root, '侧栏按钮.png'))
    },
    routes: [
      { name: 'title', match: (r) => r.text.includes('简短标题'), respond: { content: '月面观测计划' } },
      {
        name: 'reply',
        match: () => true,
        respond: {
          content:
            '建议先拍摄月面全景，再沿明暗交界线拍摄特写。\n\n可以对照 **观测计划** 与 **曝光记录**，记录每张照片的快门和感光度。'
        }
      }
    ]
  })
  const id = (s: string) => win.getByTestId(s)
  const frames = win.locator('.ns-grid-frame:visible')
  const shot = async (n: string) =>
    win.screenshot({ path: 'docs/pane-preview/actual-' + n + '.png', animations: 'disabled' })
  const geometry = () =>
    frames.evaluateAll((els) =>
      els.map((el) => {
        const r = el.getBoundingClientRect()
        return [el.getAttribute('data-testid'), r.x, r.y, r.width, r.height]
      })
    )
  const zoom = async (esc = false) => {
    const before = await geometry()
    await id('pane-zoom').click()
    await expect(frames).toHaveCount(1)
    expect((await frames.first().boundingBox())!.width).toBeGreaterThan(1400)
    if (esc) await win.keyboard.press('Escape')
    else await id('pane-zoom').click()
    expect(await geometry()).toEqual(before)
  }
  const drag = async (source: number, dest: number, dir: string, abort = false) => {
    const handle = frames.nth(source).locator('[data-selected=true]')
    const start = (await handle.boundingBox())!,
      target = (await frames.nth(dest).boundingBox())!
    const x = target.x + target.width * (dir === 'left' ? 0.08 : dir === 'right' ? 0.92 : 0.5)
    const y = target.y + target.height * (dir === 'top' ? 0.12 : dir === 'bottom' ? 0.9 : 0.5)
    await win.mouse.move(start.x + 17, start.y + 13)
    await win.mouse.down()
    await win.mouse.move(x, y, { steps: 18 })
    await win.mouse.move(x + 1, y + 1)
    await expect(win.locator('[data-position="' + dir + '"]')).toBeVisible({ timeout: 2500 })
    if (abort) {
      await shot('preview')
      await win.keyboard.press('Escape')
    }
    await win.mouse.up()
    await expect(win.locator('[data-position]')).toHaveCount(0)
  }
  try {
    win.setDefaultTimeout(6000)
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(1460, 870))
    const input = win.locator('[data-content=chat]:visible textarea').first()
    await sendPrompt('我想一边聊天，一边对照月面观测计划和曝光记录。')
    await expect(win.getByText(/建议先拍摄月面全景/).first()).toBeVisible({ timeout: 12000 })
    await input.fill('保留我的观测草稿')
    await expect(id('desktop-right')).toHaveAttribute('aria-expanded', 'false')
    await id('desktop-right').click()
    await expect(id('desktop-right')).toHaveAttribute('aria-expanded', 'true')
    await expect(id('pane-zoom')).toBeVisible()
    await id('new-tab-card-files').click()
    await win.getByText('观测计划.md', { exact: true }).first().click()
    await expect(id('source-file-editor')).toHaveValue(/月面观测计划/)
    await id('source-file-preview').click()
    await shot('two')
    await id('desktop-right').click()
    await expect(id('desktop-right')).toHaveCount(0)
    await shot('three')
    await id('new-tab-card-files').click()
    await win.locator('.source-files-list:visible').getByText('曝光记录.csv', { exact: true }).click()
    await expect(win.locator('[data-selected-file="曝光记录.csv"] textarea')).toHaveValue(/001,1/)
    await shot('files')
    await id('pane-zoom').click()
    await shot('full')
    await id('pane-zoom').click()
    const bar = (await id('resize-handle').first().boundingBox())!
    await win.mouse.move(bar.x + 0.5, bar.y + 120)
    await win.mouse.down()
    await win.mouse.move(bar.x + 40, bar.y + 120, { steps: 7 })
    await win.mouse.up()
    expect(Math.abs((await id('resize-handle').first().boundingBox())!.x - bar.x)).toBeGreaterThan(30)
    await zoom(true)
    await drag(2, 1, 'bottom', true)
    await expect(frames).toHaveCount(3)
    await drag(2, 1, 'bottom')
    await expect(id('desktop-right')).toHaveAttribute('aria-expanded', 'true')
    await zoom()
    await drag(2, 1, 'top')
    await drag(1, 2, 'right')
    await drag(2, 1, 'left')
    await drag(1, 2, 'center')
    await expect(frames).toHaveCount(2)
    await expect(id('source-file-editor').last()).toHaveValue(/001,1/)
    await drag(1, 1, 'right')
    await expect(frames).toHaveCount(3)
    await frames.nth(2).getByTestId('side-new-tab').click()
    await id('new-tab-card-chat').click()
    const editors = win.locator('[data-content=chat]:visible textarea')
    await expect(editors).toHaveCount(2)
    await editors.last().fill('独立的侧边草稿')
    await drag(2, 0, 'bottom')
    await expect(editors.last()).toHaveValue('独立的侧边草稿')
    await drag(2, 2, 'bottom')
    await drag(4, 4, 'bottom')
    await expect(frames).toHaveCount(6)
    await expect(id('desktop-right')).toHaveCount(0)
    await expect(input).toHaveValue('保留我的观测草稿')
    await id('new-tab-card-images').first().click()
    await win.locator('.source-files-list:visible').getByText('侧栏按钮.png', { exact: true }).click()
    await expect(id('source-image-fit')).toBeVisible()
    await id('new-tab-card-terminal').click()
    await expect(win.locator('[data-content=terminal]:visible')).toBeVisible()
    await shot('six')
    await zoom(true)
    await input.click()
    await zoom()
    await expect(input).toHaveValue('保留我的观测草稿')
    await expect(frames.first().locator('[data-testid^="tab-"]')).toHaveCount(0)
    await win.locator('.ns-new:visible').first().click()
    await expect(id('main-conversation-title')).toHaveText('新聊天')
    await expect(editors.first()).toHaveValue('独立的侧边草稿')
    await win.locator('.ns-session:visible').filter({ hasText: '月面观测计划' }).first().click()
    await expect(frames).toHaveCount(6)
    await expect(input).toHaveValue('保留我的观测草稿')
    await expect(editors.last()).toHaveValue('独立的侧边草稿')
    await win.keyboard.press('Control+Backslash')
    await win.keyboard.press('Control+Shift+Backslash')
    await expect(frames).toHaveCount(6)
  } catch (e) {
    await win.screenshot({ path: '.tmp/panes-error.png' })
    throw e
  } finally {
    await cleanup()
  }
})
