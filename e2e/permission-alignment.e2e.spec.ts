/**
 * 权限对齐验收（de84882 三缺口修复的真窗验收）：
 * - G3 ask 档只读免提示：git status 不弹卡直接执行
 * - G1 always-allow 全链路：审批卡出现「本会话总是允许」/「总是允许 <前缀> 开头」，
 *   会话批准按精确命令缓存（同命令免再问、他命令仍问、不落盘）；
 *   amendment 落盘 <ws>/.nexus/rules/default.rules（同前缀新命令免问）
 * - G2 guarded 档：模式菜单四档可选；良性命令免问直跑；危险命令（rm -f）
 *   弹单次确认卡（bypass 现状是硬拒，guarded 改为询问）且放行后真实执行
 * 运行：npm run build && npx playwright test --config e2e/playwright.config.ts -g permission
 */
import { expect, test } from '@playwright/test'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { launchNexus } from './helpers'
import type { MockRoute, RecordedRequest } from './mock-llm-server'

const lastUserText = (req: RecordedRequest): string =>
  [...req.messages].reverse().find((m) => m.role === 'user')?.text ?? ''

/** 同一 marker 的两轮：最后一条消息是 tool 结果 → 收尾；否则下发 Bash 命令。
 *  不能用 hasToolResult（历史里的旧工具消息会永久为真）。 */
function cmdRoute(marker: string, command: string, done: string): MockRoute {
  return {
    name: marker,
    match: (req) => lastUserText(req).includes(marker),
    respond: (req) => {
      const last = req.messages[req.messages.length - 1]
      return last?.role === 'tool'
        ? { content: `完成：${done}` }
        : { toolCalls: [{ name: 'Bash', arguments: { command } }] }
    }
  }
}

const CARD = '[data-testid="agent-permission-card"]'

test('permission alignment: G3 readonly skip + G1 always-allow + G2 guarded', async () => {
  // Windows 默认 powershell 方言，rm -f 在 PS 里是歧义参数（-Filter/-Force）会报错；
  // 用应用自带的 shell 覆盖切 git-bash，全用例统一 POSIX 方言（相对路径，避开 A-2 限制）。
  // 放 test 体内：模块顶层会泄漏到同 worker 的其他 spec
  process.env.NEXUS_BASH_SHELL = 'bash.exe'
  const { win, mock, workspaceDir, sendPrompt, cleanup } = await launchNexus({
    titleForLog: 'permission-alignment',
    routes: [
      // 会话标题生成请求（16 字简短标题）→ 纯文本，避免被命令路由误喂 tool_call
      { name: 'title', match: (req) => req.text.includes('简短标题'), respond: { content: '权限对齐验收' } },
      cmdRoute('GITSTATUS', 'git status', 'GITSTATUS-DONE'),
      cmdRoute('ECHO-ONE', 'echo alpha-echo > a.txt', 'ALPHA-DONE'),
      cmdRoute('ECHO-SAME', 'echo alpha-echo > a.txt', 'ALPHA2-DONE'),
      cmdRoute('ECHO-TWO', 'echo beta-echo > b.txt', 'BETA-DONE'),
      cmdRoute('ECHO-RULE', 'echo beta-echo >> c.txt', 'BETA2-DONE'),
      cmdRoute('GUARD-OK', 'echo guard-ok > g.txt', 'GUARD-DONE'),
      cmdRoute('RM-FORCE', 'rm -f old-guard.txt', 'RM-DONE')
    ]
  })
  // guarded 危险命令的删除对象（真实执行后应消失）
  const oldGuard = join(workspaceDir, 'old-guard.txt')
  writeFileSync(oldGuard, 'to-be-deleted\n', 'utf-8')
  const rulesFile = join(workspaceDir, '.nexus', 'rules', 'default.rules')

  try {
    // 默认 ask 档：胶囊显示 Ask
    await expect(win.locator('[data-testid="permission-mode-selector"]')).toHaveText(/Ask/)

    // ── G3：ask 档 git status（只读白名单）不弹卡，直接执行 ──
    await sendPrompt('请执行 GITSTATUS：查看 git 状态')
    await win.getByText('GITSTATUS-DONE').waitFor({ state: 'visible', timeout: 30_000 })
    await expect(win.locator(CARD)).toHaveCount(0)
    expect(mock.requests.some((r) => r.hasToolResult)).toBe(true)

    // ── G1：ask 档 echo 写文件仍弹卡，卡上有两个新选项 ──
    await sendPrompt('请执行 ECHO-ONE：写入 a.txt')
    const card = win.locator(CARD)
    await card.waitFor({ state: 'visible', timeout: 15_000 })
    await expect(win.locator('[data-testid="approval-option-allowSession"]')).toBeVisible()
    const alwaysBtn = win.locator('[data-testid="approval-option-allowAlways"]')
    await expect(alwaysBtn).toBeVisible()
    // 「本会话总是允许」：执行，但不得落盘
    await win.locator('[data-testid="approval-option-allowSession"]').click()
    await win.getByText('ALPHA-DONE').waitFor({ state: 'visible', timeout: 30_000 })
    expect(existsSync(join(workspaceDir, 'a.txt'))).toBe(true)
    expect(existsSync(rulesFile)).toBe(false)

    // 会话批准按精确命令缓存：完全相同的命令不再弹卡
    await sendPrompt('请再执行 ECHO-SAME：还是那条 echo 命令')
    await win.getByText('ALPHA2-DONE').waitFor({ state: 'visible', timeout: 30_000 })
    await expect(win.locator(CARD)).toHaveCount(0)

    // 换一条命令仍要问；这次点「总是允许 echo beta-echo 开头」→ 落盘 rules
    await sendPrompt('请执行 ECHO-TWO：写入 b.txt')
    await card.waitFor({ state: 'visible', timeout: 15_000 })
    await alwaysBtn.click()
    await win.getByText('BETA-DONE').waitFor({ state: 'visible', timeout: 30_000 })
    expect(existsSync(join(workspaceDir, 'b.txt'))).toBe(true)
    const rulesRaw = readFileSync(rulesFile, 'utf-8')
    expect(rulesRaw).toContain('["echo","beta-echo"]')
    expect(rulesRaw).toContain('"decision":"allow"')

    // 同前缀新命令（重定向目标不同）按规则免问
    await sendPrompt('请执行 ECHO-RULE：追加写入 c.txt')
    await win.getByText('BETA2-DONE').waitFor({ state: 'visible', timeout: 30_000 })
    await expect(win.locator(CARD)).toHaveCount(0)
    expect(existsSync(join(workspaceDir, 'c.txt'))).toBe(true)

    // ── G2：切到 guarded 档（菜单四档含「守卫执行」）──
    await win.locator('[data-testid="permission-mode-selector"]').click()
    await win.getByRole('button', { name: /守卫执行/ }).first().click()
    await expect(win.locator('[data-testid="permission-mode-selector"]')).toHaveText(/Guarded/)

    // guarded 良性命令免问直跑（bypass 语义）
    await sendPrompt('请执行 GUARD-OK：写入 g.txt')
    await win.getByText('GUARD-DONE').waitFor({ state: 'visible', timeout: 30_000 })
    await expect(win.locator(CARD)).toHaveCount(0)
    expect(existsSync(join(workspaceDir, 'g.txt'))).toBe(true)

    // guarded 危险命令（rm -f）：弹单次确认卡（不再是硬拒），放行后真实删除
    await sendPrompt('请执行 RM-FORCE：删除 old-guard.txt')
    await card.waitFor({ state: 'visible', timeout: 15_000 })
    await win.locator('[data-testid="approval-option-allow"]').click()
    await win.getByText('RM-DONE').waitFor({ state: 'visible', timeout: 30_000 })
    expect(existsSync(oldGuard)).toBe(false)
  } finally {
    await cleanup()
  }
})
