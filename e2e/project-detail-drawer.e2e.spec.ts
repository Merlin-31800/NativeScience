import { test, expect } from '@playwright/test'
import { join } from 'node:path'
import { launchNexus } from './helpers'

test('project cards open the matching detail drawer in the app', async () => {
  const launched = await launchNexus({
    titleForLog: 'project-detail-drawer',
    routes: [
      {
        name: 'inline-project-showcase',
        match: (req) => req.messages.some((message) => message.role === 'user' && message.text.includes('项目列表')),
        respond: {
          content:
            '一、最值得研究的 8 个 GitHub 项目\n\n## 1. 完整 AI 浏览器\n\n<!-- nexus-project-browser -->\n\n点击项目卡片查看详细信息。'
        }
      }
    ]
  })

  try {
    const { win } = launched
    await launched.sendPrompt('请展示项目列表')
    await expect(win.getByTestId('project-card-atlas-browser')).toBeVisible()
    await win.getByTestId('project-card-title-atlas-browser').click()
    await expect(win.getByTestId('project-detail-drawer')).toBeVisible()
    await expect(win.getByTestId('project-detail-title')).toHaveText('ATLAS Browser')
    await expect(win.getByTestId('project-card-atlas-browser').getByText('网页、任务、笔记和书签整合')).toBeVisible()
    await expect(win.getByTestId('project-detail-drawer').getByText('AI Agent 是核心')).toBeVisible()
    await expect(win.getByTestId('project-detail-drawer')).toHaveCSS('opacity', '1')

    await win.screenshot({ path: join(process.cwd(), 'test-results', 'project-detail-drawer-app.png') })
  } finally {
    await launched.cleanup()
  }
})
