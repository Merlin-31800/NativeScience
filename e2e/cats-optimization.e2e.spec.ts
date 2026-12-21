/**
 * Cats Optimization & Native Alignment E2E (real Electron + scripted Mock LLM).
 *
 * Covers:
 * 1. Cats AskUserQuestion Card + Left-Click Text Selection
 * 2. CatHomeChat ModelSelector Native Alignment & Isolation
 * 3. Group Chat first-class Sidebar entry, CatGroupHomeChat full-screen native timeline & @mention relay
 * 4. MCP Settings Edit Round-Trip (stdio prefill + stdio -> http switch)
 * 5. Fork Prefill & Clean Shutdown
 */
import { expect, test } from '@playwright/test'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { launchNexus } from './helpers'
import type { RecordedRequest } from './mock-llm-server'

const SCREENSHOT_DIR = 'D:\\Temp\\e2e_cats_screenshots'

const lastUserText = (req: RecordedRequest): string =>
  [...req.messages].reverse().find((m) => m.role === 'user')?.text ?? ''

// Batch REL-2: group relay prompts now embed the 24KB room context window after
// the current instruction, which can mention markers from earlier probes. Mock
// rules must inspect the current instruction only, not historical room context.
const currentGroupInstruction = (req: RecordedRequest): string => {
  const text = lastUserText(req)
  const marker = '\n\nRecent group context:'
  const idx = text.indexOf(marker)
  return idx >= 0 ? text.slice(0, idx) : text
}

// Filled at runtime from the sidebar test id after CatBeta is created.
let betaCatId = ''

test('Cats optimization: AskUserQuestion, ModelSelector isolation, Group mentions_only, MCP round-trip, Fork & clean shutdown', async () => {
  mkdirSync(SCREENSHOT_DIR, { recursive: true })

  const pageErrors: string[] = []
  const consoleErrors: string[] = []

  const { app, win, mock, workspaceDir, cleanup } = await launchNexus({
    titleForLog: 'cats-optimization',
    env: {
      CATS_HOST_SCRIPT: join(dirname(fileURLToPath(import.meta.url)), '..', 'sidecar', 'cats_host.py'),
    },
    prepare: (_wsDir, userDataDir) => {
      const cfgPath = join(userDataDir, 'agent-config.json')
      const cfg = JSON.parse(readFileSync(cfgPath, 'utf-8'))
      cfg.providers[0].models = [
        {
          id: 'e2e-mock-model',
          name: 'E2E Mock Model',
          enabled: true,
          supportedReasoningEfforts: ['low', 'medium', 'high'],
        },
        {
          id: 'e2e-mock-model-2',
          name: 'E2E Mock Model 2',
          enabled: true,
          supportedReasoningEfforts: ['low', 'medium', 'high'],
        },
      ]
      writeFileSync(cfgPath, JSON.stringify(cfg, null, 2), 'utf-8')
      // Batch O3-B: seed a small Orca-like Cat home so the read-only file tree
      // and lazy directory expansion can be exercised against the real sidecar.
      const memoryRoot = join(userDataDir, 'cats', 'memory')
      mkdirSync(join(memoryRoot, 'memory'), { recursive: true })
      mkdirSync(join(memoryRoot, 'skills', 'research'), { recursive: true })
      mkdirSync(join(memoryRoot, '.claude'), { recursive: true })
      writeFileSync(
        join(memoryRoot, 'SOUL.md'),
        '# SOUL\n\nYou are CatAlpha. Keep sidebar file preview read-only.\n',
        'utf-8'
      )
      const seedMemoryLine = (factId: string, text: string) =>
        `- ${JSON.stringify({
          expires_at: null,
          fact_id: factId,
          source_ref: 'e2e-seed',
          supersedes: null,
          text,
          trust_level: 'owner',
          version: 1,
        })}\n`
      writeFileSync(join(memoryRoot, 'MEMORY.md'), seedMemoryLine('mem_000000000001', 'E2E seeded memory'), 'utf-8')
      writeFileSync(join(memoryRoot, 'AGENTS.md'), '# AGENTS\n\n- Read files safely\n', 'utf-8')
      writeFileSync(join(memoryRoot, 'CLAUDE.md'), '# CLAUDE\n\n- Native Science E2E\n', 'utf-8')
      writeFileSync(join(memoryRoot, 'bot.json'), JSON.stringify({ name: 'CatAlpha' }, null, 2), 'utf-8')
      writeFileSync(
        join(memoryRoot, 'memory', 'project-notes.md'),
        seedMemoryLine('mem_000000000002', 'Lazy expand this folder in the file tree.'),
        'utf-8'
      )
      writeFileSync(
        join(memoryRoot, 'skills', 'research', 'SKILL.md'),
        '# Research skill\n\n- Nested skill file.\n',
        'utf-8'
      )
      writeFileSync(
        join(memoryRoot, '.claude', 'settings.json'),
        JSON.stringify({ readOnlyPreview: true }, null, 2),
        'utf-8'
      )
    },
    routes: [
      {
        name: 'title',
        match: (req) => req.text.includes('简短标题'),
        respond: { content: '测试会话' },
      },
      {
        name: 'ask-user-probe',
        match: (req) => lastUserText(req).includes('ASK-USER-PROBE'),
        respond: (req) =>
          req.hasToolResult
            ? { content: `已完成选择：${req.lastToolText}` }
            : {
                toolCalls: [
                  {
                    name: 'AskUserQuestion',
                    arguments: {
                      questions: [
                        {
                          question: 'Which environment should we target?',
                          header: 'Env',
                          options: [
                            { label: 'Staging', description: 'Test environment' },
                            { label: 'Production', description: 'Live environment' },
                          ],
                          multiSelect: false,
                        },
                      ],
                    },
                  },
                ],
              },
      },
      {
        name: 'relay-mention-probe',
        match: (req) => currentGroupInstruction(req).includes('RELAY-MENTION-PROBE'),
        respond: {
          thinking: 'Checking the group mention and preparing a concise acknowledgement.',
          content: 'RELAY-ACK-FROM-BETA',
        },
      },
      {
        name: 'g1-broadcast-probe',
        match: (req) => currentGroupInstruction(req).includes('G1-BROADCAST-PROBE'),
        respond: (req) => {
          const prompt = lastUserText(req)
          const cat = prompt.match(/Respond concisely as ([A-Za-z0-9_-]+)/)?.[1] ?? 'Unknown'
          return { content: `BROADCAST-ACK-FROM-${cat}` }
        },
      },
      {
        name: 'g1-chain-probe',
        match: (req) => currentGroupInstruction(req).includes('G1-CHAIN-PROBE'),
        respond: (req) => {
          const prompt = lastUserText(req)
          if (prompt.includes('Respond concisely as CatBeta')) {
            return { content: 'CHAIN-BETA-FINAL: multi-hop collaboration complete' }
          }
          if (prompt.includes('Respond concisely as CatGamma')) {
            return { content: 'CHAIN-GAMMA-UNEXPECTED' }
          }
          return { content: 'CHAIN-ALPHA-HANDOFF: passing this to @CatBeta now' }
        },
      },
      {
        name: 'mail-alpha-initial',
        match: (req) => lastUserText(req).includes('MAIL-PROBE-ASK-BETA'),
        respond: (req) =>
          req.hasToolResult
            ? { content: 'MAIL-ALPHA-DISPATCHED' }
            : {
                toolCalls: [
                  {
                    name: 'ask_cat',
                    arguments: {
                      to_cat_id: betaCatId,
                      subject: 'E2E Mail Subject',
                      body: 'MAIL-E2E-QUESTION-PAYLOAD',
                    },
                  },
                ],
              },
      },
      {
        name: 'mail-beta-wake',
        match: (req) =>
          lastUserText(req).includes('[Cat Mail (question)') &&
          lastUserText(req).includes('MAIL-E2E-QUESTION-PAYLOAD'),
        respond: (req) => {
          if (req.hasToolResult) return { content: 'MAIL-BETA-REPLIED' }
          const mailId = lastUserText(req).match(/mail_id=([^ |\]]+)/)?.[1] ?? ''
          return {
            toolCalls: [
              {
                name: 'reply_cat',
                arguments: {
                  mail_id: mailId,
                  body: 'MAIL-E2E-ANSWER-FROM-BETA',
                },
              },
            ],
          }
        },
      },
      {
        name: 'mail-alpha-wake',
        match: (req) =>
          lastUserText(req).includes('[Cat Mail Reply') &&
          lastUserText(req).includes('MAIL-E2E-ANSWER-FROM-BETA'),
        respond: { content: 'MAIL-ALPHA-FINAL-ACK' },
      },
      {
        name: 'default',
        match: () => true,
        respond: { content: 'E2E-DEFAULT-OK' },
      },
    ],
  })

  win.on('pageerror', (err) => pageErrors.push(String(err?.message ?? err)))
  win.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(msg.text())
  })

  let closedCleanly = false
  try {
    // ── Scenario 1: Cats AskUserQuestion Card + Left-Click Text Selection ──
    await win.getByTestId('sidebar-bots-add').click()
    await win.getByTestId('sidebar-bots-menu-new-cat').click()
    await win.getByTestId('new-cat-modal').waitFor({ state: 'visible', timeout: 15_000 })
    await win.getByTestId('new-cat-name').fill('CatAlpha')
    await win.getByTestId('new-cat-submit').click()

    const homeChat = win.getByTestId('cat-home-chat').last()
    await homeChat.waitFor({ state: 'visible', timeout: 30_000 })

    const catInput = homeChat.locator('textarea:visible').first()
    await catInput.fill('ASK-USER-PROBE')
    await catInput.press('Enter')

    const approvalCard = homeChat.getByTestId('agent-permission-card')
    await approvalCard.waitFor({ state: 'visible', timeout: 30_000 })
    await expect(win.getByTestId('cats-needs-you-panel')).toHaveCount(0)
    await expect(win.getByTestId('cats-needs-you-inbox')).toBeVisible({ timeout: 15_000 })
    await expect(win.getByTestId('cats-needs-you-count')).toHaveText('1')
    await expect(homeChat.locator('textarea:visible')).toHaveCount(0)

    await win.screenshot({ path: join(SCREENSHOT_DIR, 'ask-user-question-card.png') })

    const stagingOption = approvalCard.getByTestId('approval-option-choice').filter({ hasText: 'Staging' })
    await stagingOption.click()
    await expect(homeChat.getByTestId('approval-selected-summary')).toHaveCount(0)
    await expect(stagingOption).toHaveAttribute('aria-selected', 'true')
    await approvalCard.getByTestId('approval-confirm').click()
    await expect(approvalCard).toHaveCount(0, { timeout: 15_000 })
    await expect(win.getByTestId('cats-needs-you-inbox')).toHaveCount(0, { timeout: 15_000 })
    await expect(homeChat.locator('textarea:visible').first()).toBeVisible({ timeout: 15_000 })

    const assistantMsg = homeChat.locator('[data-role="assistant"]').filter({ hasText: 'Staging' }).last()
    await assistantMsg.waitFor({ state: 'visible', timeout: 30_000 })
    await assistantMsg.locator('.ns-response-tools').waitFor({ state: 'visible', timeout: 30_000 })

    const selectionStyles = await assistantMsg.evaluate((el) => {
      const bodyEl = el.querySelector('.select-text') as HTMLElement | null
      const toolsEl = el.querySelector('.ns-response-tools') as HTMLElement | null
      return {
        bodyUserSelect: bodyEl ? getComputedStyle(bodyEl).userSelect : null,
        toolsUserSelect: toolsEl ? getComputedStyle(toolsEl).userSelect : null,
      }
    })
    expect(selectionStyles.bodyUserSelect).toBe('text')
    expect(selectionStyles.toolsUserSelect).toBe('none')

    // ── Scenario 2: CatHomeChat ModelSelector Native Alignment & Isolation ──
    await homeChat.getByTestId('model-selector-trigger').click()
    const modelMenu = homeChat.getByTestId('model-selector-menu')
    await modelMenu.waitFor({ state: 'visible', timeout: 10_000 })

    for (const label of ['跟随', '快速', '标准', '深入']) {
      await expect(modelMenu).toContainText(label)
    }
    await expect(modelMenu).toContainText('E2E Mock LLM')
    await expect(modelMenu).toContainText('chat completions')

    await win.screenshot({ path: join(SCREENSHOT_DIR, 'model-selector-open.png') })

    await modelMenu.getByRole('button', { name: /E2E Mock Model 2/ }).click()
    await expect(homeChat.getByTestId('model-selector-trigger')).toContainText('E2E Mock Model 2')

    const globalCfg = await win.evaluate(async () => await window.electronAPI?.getProviderConfig?.())
    expect(globalCfg?.activeModelId).toBe('e2e-mock-model')

    // ── Scenario 2b: Batch O1 Cat right sidebar (Ctrl+L + 4 tabs + Orca settings) ──
    const sidebarToggle = win.getByTestId('cats-sidebar-toggle')
    await expect(sidebarToggle).toBeVisible()
    await expect(sidebarToggle).toHaveAttribute('title', '切换右侧边栏 (Ctrl+L)')
    await expect(sidebarToggle).toHaveAttribute('aria-label', '切换右侧边栏 (Ctrl+L)')

    await win.keyboard.press('Control+L')
    const catSidebar = win.getByTestId('cat-right-sidebar')
    await expect(catSidebar).toBeVisible({ timeout: 10_000 })
    await expect(catSidebar.getByTestId('cat-sidebar-name')).toContainText('CatAlpha')
    await expect(catSidebar.getByTestId('cat-sidebar-tab-home')).toBeVisible()
    await expect(catSidebar.getByTestId('cat-sidebar-tab-tools')).toBeVisible()
    await expect(catSidebar.getByTestId('cat-sidebar-tab-chat')).toBeVisible()
    await expect(catSidebar.getByTestId('cat-sidebar-tab-files')).toBeVisible()
    // Batch O3-I: Orca-aligned light pill tab, no duplicate top-bar gear, minimal home.
    await expect(catSidebar.getByTestId('cat-sidebar-tab-home')).toHaveClass(/bg-neutral-200\/70/)
    await expect(catSidebar.getByTestId('cat-sidebar-settings')).toHaveCount(0)
    await expect(catSidebar.getByTestId('cat-sidebar-home-settings')).toBeVisible()
    await expect(catSidebar.getByTestId('cat-sidebar-id')).toHaveCount(0)
    await expect(catSidebar.getByTestId('cat-sidebar-state')).toHaveAttribute('data-state', 'active')
    await expect(catSidebar.getByTestId('cat-sidebar-summary')).toHaveCount(0)
    await expect(catSidebar.getByTestId('cat-sidebar-recent-message')).toHaveCount(0)
    await expect(catSidebar.getByText('基本信息')).toHaveCount(0)
    await expect(catSidebar.getByTestId('cat-home-automation-memory')).toBeVisible()
    await expect(catSidebar.getByTestId('cat-home-automation-memory')).toContainText('整理记忆')
    await expect(catSidebar.getByTestId('cat-home-automation-memory')).not.toContainText('内置')
    await expect(catSidebar.getByTestId('cat-home-automation-memory-toggle')).toHaveCount(0)
    await expect(catSidebar.getByTestId('cat-home-automation-memory-run')).toHaveCount(0)
    await expect(catSidebar.getByTestId('cat-items-empty')).toContainText('还没有事项', { timeout: 15_000 })
    await expect(catSidebar.getByTestId('cat-items-empty')).toContainText(
      '当 CatAlpha 为你接手任务时，会在这里显示它正在做什么，以及需要你做什么'
    )
    await win.screenshot({ path: join(SCREENSHOT_DIR, 'o3i-cat-sidebar-home-orca-1to1.png') })
    await win.screenshot({ path: join(SCREENSHOT_DIR, 'cat-right-sidebar-home.png') })

    // Batch O3-J: sidebar identity header consumes cats:live-action (running tool preview) and falls back.
    const alphaIdRaw = await win
      .locator('[data-testid^="sidebar-bot-cat-"]')
      .filter({ hasText: 'CatAlpha' })
      .first()
      .getAttribute('data-testid')
    expect(alphaIdRaw).toMatch(/^sidebar-bot-cat-/)
    const alphaIdForLive = alphaIdRaw!.replace('sidebar-bot-cat-', '')
    const recentLine = catSidebar.getByTestId('cat-sidebar-recent-line')
    await win.evaluate(
      ({ catId }) => {
        window.dispatchEvent(
          new CustomEvent('cats:live-action', {
            detail: { catId, actionText: 'execute: gh api repos/nexus/cats' },
          })
        )
      },
      { catId: alphaIdForLive }
    )
    await expect(recentLine).toHaveText('execute: gh api repos/nexus/cats')
    await expect(recentLine).toHaveAttribute('data-live-action', 'true')
    await win.screenshot({ path: join(SCREENSHOT_DIR, 'o3j-cat-sidebar-live-action.png') })
    await win.evaluate(() => {
      window.dispatchEvent(
        new CustomEvent('cats:live-action', {
          detail: { catId: 'another-cat', actionText: 'read: secret.txt' },
        })
      )
    })
    await expect(recentLine).toHaveText('execute: gh api repos/nexus/cats')
    await win.evaluate(
      ({ catId }) => {
        window.dispatchEvent(
          new CustomEvent('cats:live-action', {
            detail: { catId, actionText: null },
          })
        )
      },
      { catId: alphaIdForLive }
    )
    await expect(recentLine).toHaveAttribute('data-live-action', 'false')
    await expect(recentLine).not.toContainText('execute:')

    // O2-Wire / O3-I: built-in automation row is minimal; pause/resume lives in the "..." menu.
    await catSidebar.getByTestId('cat-home-automation-memory-menu').click()
    await expect(catSidebar.getByTestId('cat-home-automation-memory-pause-resume')).toHaveText('暂停')
    await expect(catSidebar.getByTestId('cat-home-automation-memory-settings')).toContainText('整理记忆设置')
    await catSidebar.getByTestId('cat-home-automation-memory-pause-resume').click()
    await expect(catSidebar.getByTestId('cat-home-automation-memory')).toHaveAttribute(
      'data-enabled',
      'false',
      { timeout: 10_000 }
    )
    await catSidebar.getByTestId('cat-home-automation-memory-menu').click()
    await expect(catSidebar.getByTestId('cat-home-automation-memory-pause-resume')).toHaveText('恢复')
    await catSidebar.getByTestId('cat-home-automation-memory-pause-resume').click()
    await expect(catSidebar.getByTestId('cat-home-automation-memory')).toHaveAttribute(
      'data-enabled',
      'true',
      { timeout: 10_000 }
    )
    await win.screenshot({ path: join(SCREENSHOT_DIR, 'o2-cat-sidebar-automations.png') })

    // Batch G2: built-in memory automation menu converges to pause/resume + settings,
    // opening the 3-level `<Cat> / 设置 / 记忆维护` view.
    await catSidebar.getByTestId('cat-home-automation-memory-menu').click()
    await expect(catSidebar.getByTestId('cat-home-automation-memory-pause-resume')).toBeVisible()
    await expect(catSidebar.getByTestId('cat-home-automation-memory-settings')).toContainText('整理记忆设置')
    await catSidebar.getByTestId('cat-home-automation-memory-settings').click()
    await expect(catSidebar.getByTestId('cat-memory-maintenance-view')).toBeVisible({ timeout: 10_000 })
    const memoryBreadcrumb = catSidebar.getByTestId('cat-settings-breadcrumb')
    await expect(memoryBreadcrumb).toContainText('CatAlpha')
    await expect(memoryBreadcrumb).toContainText('设置')
    await expect(catSidebar.getByTestId('cat-settings-breadcrumb-current')).toHaveText('记忆维护')
    await expect(catSidebar.getByTestId('cat-memory-maintenance-view')).toContainText('有新聊天时整理记忆。')
    await expect(catSidebar.getByTestId('cat-memory-schedule-section')).toContainText('使用电脑时钟。')
    await expect(catSidebar.getByTestId('cat-memory-frequency')).toHaveValue('daily')
    await expect(catSidebar.getByTestId('cat-memory-time')).toBeVisible()
    await expect(catSidebar.getByTestId('cat-memory-last-run-section')).toContainText('上次整理')
    await catSidebar.getByTestId('cat-memory-time').selectOption('9:00')
    await expect(win.locator('.app-toast')).toContainText('记忆维护计划已保存', {
      timeout: 15_000,
    })
    await expect(catSidebar.getByTestId('cat-sidebar-notice')).toHaveCount(0)
    await expect(catSidebar.getByTestId('cat-memory-schedule-expr')).toContainText('0 9 * * *')
    await win.screenshot({ path: join(SCREENSHOT_DIR, 'g2-memory-maintenance-settings.png') })
    await catSidebar.getByTestId('cat-settings-breadcrumb-home').click()
    await expect(catSidebar.getByTestId('cat-sidebar-automations')).toBeVisible({ timeout: 10_000 })

await catSidebar.getByTestId('cat-sidebar-tab-tools').click()
    await expect(catSidebar.getByTestId('cat-sidebar-tools')).toBeVisible({ timeout: 20_000 })
    await expect(catSidebar.getByTestId('cat-sidebar-connectors')).toBeVisible()
    // O3-K: tools tab is slimmed to connectors only; workspace/tool policy moved to settings.
    await expect(catSidebar.getByTestId('cat-tool-policy-panel')).toHaveCount(0)
    await expect(catSidebar.getByTestId('cat-sidebar-workspace-permissions')).toHaveCount(0)
    await expect(catSidebar.getByTestId('cat-connector-row-feishu')).toBeVisible()
    await expect(catSidebar.getByTestId('cat-connector-row-qq_mail')).toBeVisible()
    await expect(catSidebar.getByTestId('cat-connector-add')).toHaveCount(0)
    await expect(catSidebar.getByTestId('cat-connector-status-feishu')).toContainText('未连接')
    await expect(catSidebar.getByTestId('cat-connector-status-qq_mail')).toContainText('未连接')
    await win.screenshot({ path: join(SCREENSHOT_DIR, 'o3k-cat-sidebar-connectors-clean.png') })

    // O3-K: Feishu 4-step onboarding modal (step 1 screenshot, then manual fallback without network).
    await catSidebar.getByTestId('cat-connector-row-feishu').click()
    const feishuModal = catSidebar.getByTestId('feishu-onboarding-modal')
    await expect(feishuModal).toBeVisible()
    // O3-L: modal is centered instead of a right-edge drawer.
    await expect(feishuModal).toHaveClass(/items-center/)
    await expect(feishuModal).toHaveClass(/justify-center/)
    await expect(catSidebar.getByTestId('feishu-onboarding-step1')).toContainText('飞书（中国大陆）')
    await expect(catSidebar.getByTestId('feishu-region-lark')).toBeVisible()
    await win.screenshot({ path: join(SCREENSHOT_DIR, 'o3l-feishu-onboarding-centered.png') })
    await win.screenshot({ path: join(SCREENSHOT_DIR, 'o3k-feishu-onboarding-step1.png') })
    await catSidebar.getByTestId('feishu-manual-mode').click()
    await expect(catSidebar.getByTestId('feishu-onboarding-step4')).toBeVisible()
    await catSidebar.getByTestId('cat-connector-label').fill('E2E 飞书通知')
    await catSidebar
      .getByTestId('cat-connector-webhook-url')
      .fill('https://open.feishu.cn/open-apis/bot/v2/hook/e2e-token-123456')
    await catSidebar.getByTestId('cat-connector-app-id').fill('cli_0123456789abcdef')
    await catSidebar.getByTestId('cat-connector-app-secret').fill('secret-e2e-9876')
    await catSidebar.getByTestId('cat-connector-save').click()
    await expect(catSidebar.getByTestId('feishu-onboarding-step3')).toBeVisible({ timeout: 15_000 })
    await win.screenshot({ path: join(SCREENSHOT_DIR, 'o3k-feishu-onboarding-step3.png') })
    await catSidebar.getByTestId('feishu-step3-done').click()
    const feishuDetail = catSidebar.locator('[data-testid^="cat-connector-conn-"]').first()
    await expect(feishuDetail).toBeVisible({ timeout: 15_000 })
    await expect(feishuDetail).toContainText('E2E 飞书通知')
    await expect(feishuDetail).toContainText('***3456')
    await expect(feishuDetail).toContainText('***9876')
    await expect(feishuDetail).not.toContainText('e2e-token-123456')
    await expect(feishuDetail).not.toContainText('secret-e2e-9876')
    // O3-K: Feishu detail whitelist section: owner row + add/remove member through PATCH.
    await expect(catSidebar.getByTestId('cat-connector-whitelist')).toContainText('谁可以提问')
    await expect(catSidebar.getByTestId('cat-connector-owner')).toBeVisible()
    await catSidebar.getByTestId('cat-connector-add-member').click()
    await expect(catSidebar.getByTestId('cat-connector-member-form')).toBeVisible()
    await catSidebar.getByTestId('cat-connector-member-id').fill('ou_e2e_member')
    await catSidebar.getByTestId('cat-connector-member-name').fill('E2E 成员')
    await catSidebar.getByTestId('cat-connector-member-submit').click()
    await expect(catSidebar.getByTestId('cat-connector-member-person-ou_e2e_member')).toContainText(
      'E2E 成员',
      { timeout: 15_000 }
    )
    await win.screenshot({ path: join(SCREENSHOT_DIR, 'o3k-feishu-connector-detail.png') })
    await catSidebar.getByTestId('cat-connector-remove-member-person-ou_e2e_member').click()
    await expect(catSidebar.getByTestId('cat-connector-member-person-ou_e2e_member')).toHaveCount(0, {
      timeout: 15_000,
    })

    // O3-K: back to clean list (Feishu now connected), then QQ Mail detail flow.
    await catSidebar.getByTestId('cat-connector-detail-back').click()
    await expect(catSidebar.getByTestId('cat-connector-status-feishu')).toContainText('已连接', {
      timeout: 15_000,
    })

    await catSidebar.getByTestId('cat-connector-row-qq_mail').click()
    await expect(catSidebar.getByTestId('cat-connector-form')).toBeVisible()
    await catSidebar.getByTestId('cat-connector-label').fill('E2E QQ 邮箱')
    await catSidebar.getByTestId('cat-connector-email').fill('e2e-owner@qq.com')
    await catSidebar.getByTestId('cat-connector-auth-code').fill('auth-e2e-4321')
    await catSidebar.getByTestId('cat-connector-save').click()
    const qqDetail = catSidebar.locator('[data-testid^="cat-connector-conn-"]').first()
    await expect(qqDetail).toBeVisible({ timeout: 15_000 })
    await expect(qqDetail).toContainText('E2E QQ 邮箱')
    await expect(qqDetail).toContainText('***4321')
    await expect(qqDetail).not.toContainText('auth-e2e-4321')
    await catSidebar.getByTestId('cat-connector-detail-back').click()
    await expect(catSidebar.getByTestId('cat-connector-status-qq_mail')).toContainText('已连接')
    await expect(catSidebar.getByTestId('cat-connector-status-feishu')).toContainText('已连接')
    await win.screenshot({ path: join(SCREENSHOT_DIR, 'o2-cat-sidebar-connectors.png') })
    await win.screenshot({ path: join(SCREENSHOT_DIR, 'o1-cat-sidebar-tools.png') })
    await catSidebar.getByTestId('cat-sidebar-tab-chat').click()
    await expect(catSidebar.getByTestId('cat-sidebar-session-list')).toBeVisible()
    await expect(catSidebar.getByTestId('cat-sidebar-new-session')).toBeVisible()
    const chatSearch = catSidebar.getByTestId('cat-sidebar-chat-search')
    await expect(chatSearch).toHaveAttribute('placeholder', '搜索聊天和工作者')
    await expect(chatSearch).toHaveClass(/rounded-full/)
    await expect(chatSearch).toHaveClass(/border-transparent/)
    const pinnedHomeChat = catSidebar.getByTestId('cat-sidebar-chat-home-row')
    await expect(pinnedHomeChat).toBeVisible()
    await expect(pinnedHomeChat).not.toHaveClass(/rounded-xl/)
    await expect(pinnedHomeChat).toContainText('主聊天')
    await expect(pinnedHomeChat).toContainText('Home Chat')
    await expect(catSidebar.getByTestId('cat-sidebar-chat-hint')).toContainText(
      '这里只显示该 Cat 的 Home Chat 历次会话；群聊与飞书连接器消息不在此列出，QQ 与自动化任务消息仍可能出现在 Home Chat 会话中并计入预览和数量。'
    )
    await expect(catSidebar.getByTestId('cat-sidebar-sessions-toggle')).toBeVisible()
    await win.screenshot({ path: join(SCREENSHOT_DIR, 'o3l-cat-sidebar-chat-orca-1to1.png') })
    await chatSearch.fill('')
    await pinnedHomeChat.click()
    await expect(win.locator('[data-testid="cat-home-chat"]:visible').last()).toBeVisible({ timeout: 10_000 })
    await expect(pinnedHomeChat).toBeVisible()
    await chatSearch.fill('主聊天')
    await expect(pinnedHomeChat).toBeVisible()
    await expect(catSidebar.getByTestId('cat-sidebar-chat-no-match')).toHaveCount(0)
    await win.screenshot({ path: join(SCREENSHOT_DIR, 'o3b-cat-sidebar-chat-search.png') })
    await chatSearch.fill('__no_such_chat__')
    await expect(catSidebar.getByTestId('cat-sidebar-chat-no-match')).toContainText('无匹配会话')
    await chatSearch.fill('')
    await expect(catSidebar.getByTestId('cat-sidebar-session-list')).toBeVisible()

    await catSidebar.getByTestId('cat-sidebar-tab-files').click()
    await expect(catSidebar.getByTestId('cat-sidebar-files-tree')).toBeVisible({ timeout: 20_000 })
    await expect(catSidebar.getByTestId('cat-file-node-file-SOUL.md')).toBeVisible()
    await expect(catSidebar.getByTestId('cat-file-node-dir-memory')).toBeVisible()
    await expect(catSidebar.getByTestId('cat-home-activity-panel')).toHaveCount(0)
    await catSidebar.getByTestId('cat-file-node-dir-memory').click()
    await expect(
      catSidebar.getByTestId('cat-file-node-file-memory/project-notes.md')
    ).toBeVisible()
    await win.screenshot({ path: join(SCREENSHOT_DIR, 'o3b-cat-sidebar-files-tree.png') })
    await catSidebar.getByTestId('cat-file-node-file-SOUL.md').click()
    await expect(catSidebar.getByTestId('cat-file-preview-panel')).toBeVisible()
    await expect(catSidebar.getByTestId('cat-file-preview-content')).toContainText(
      'You are CatAlpha'
    )
    await catSidebar.getByTestId('cat-file-open-soul-edit').click()
    await expect(catSidebar.getByTestId('cat-file-preview-panel')).toHaveCount(0)
    await expect(catSidebar.getByTestId('cat-home-activity-panel')).toBeVisible({
      timeout: 20_000,
    })

    await catSidebar.getByTestId('cat-sidebar-tab-home').click()
    await expect(catSidebar.getByTestId('cat-sidebar-home-settings')).toBeVisible({ timeout: 10_000 })
    await catSidebar.getByTestId('cat-sidebar-home-settings').click()
    const o1Breadcrumb = catSidebar.getByTestId('cat-settings-breadcrumb')
    await expect(o1Breadcrumb).toContainText('设置')
    await expect(o1Breadcrumb).toContainText('Orca 设置')
    await expect(catSidebar.getByTestId('cat-settings-access')).toContainText('已配置 2 个')
    await expect(catSidebar.getByTestId('cat-settings-memory-maintenance')).toHaveAttribute('role', 'switch')
    await expect(catSidebar.getByTestId('cat-settings-memory-maintenance')).toHaveAttribute('aria-checked', 'true')
    // Batch O3-D: dirty-state save buttons start disabled/secondary; editing enables only that section.
    await expect(catSidebar.getByTestId('cat-settings-save-general')).toBeDisabled()
    await expect(catSidebar.getByTestId('cat-settings-save-model')).toBeDisabled()
    await expect(catSidebar.getByTestId('cat-settings-save-permission')).toBeDisabled()
    await catSidebar.getByTestId('cat-settings-display-name').fill('CatAlpha O3D')
    await expect(catSidebar.getByTestId('cat-settings-save-general')).toBeEnabled()
    await expect(catSidebar.getByTestId('cat-settings-save-model')).toBeDisabled()
    await win.screenshot({ path: join(SCREENSHOT_DIR, 'o3d-cat-settings-switches.png') })
    await catSidebar.getByTestId('cat-settings-display-name').fill('CatAlpha')
    await expect(catSidebar.getByTestId('cat-settings-save-general')).toBeDisabled()
    for (const groupId of [
      'cat-settings-general',
      'cat-settings-model',
      'cat-settings-behavior',
      'cat-settings-workspace',
      'cat-settings-advanced',
      'cat-settings-updates',
      'cat-settings-soul-memory',
    ]) {
      await expect(catSidebar.getByTestId(groupId)).toBeVisible()
    }
    // O3-K: advanced tools/MCP collapsed section at the bottom of settings.
    await expect(catSidebar.getByTestId('cat-settings-advanced-tools')).toBeVisible()
    await expect(catSidebar.getByTestId('cat-settings-advanced-tools-body')).toHaveCount(0)
    await catSidebar.getByTestId('cat-settings-advanced-tools-toggle').click()
    await expect(catSidebar.getByTestId('cat-settings-advanced-tools-body')).toBeVisible()
    await expect(catSidebar.getByTestId('cat-sidebar-workspace-permissions')).toBeVisible()
    await expect(catSidebar.getByTestId('cat-tool-policy-panel')).toBeVisible({ timeout: 15_000 })
    await catSidebar.getByTestId('cat-settings-advanced-tools-toggle').click()
    await expect(catSidebar.getByTestId('cat-settings-advanced-tools-body')).toHaveCount(0)
    await catSidebar.getByTestId('cat-settings-stale-days').selectOption('14')
    await expect(win.locator('.app-toast')).toContainText('行为偏好已保存', { timeout: 10_000 })
    await expect(catSidebar.getByTestId('cat-sidebar-notice')).toHaveCount(0)
    await win.screenshot({ path: join(SCREENSHOT_DIR, 'cat-right-sidebar-settings.png') })

    await catSidebar.getByTestId('cat-settings-open-soul').click()
    await expect(catSidebar.getByTestId('cat-sidebar-files')).toBeVisible()
    await expect(catSidebar.getByTestId('cat-home-activity-panel')).toBeVisible()

    await win.keyboard.press('Control+L')
    await expect(catSidebar).toHaveCount(0)

    // ── Scenario 2c: Batch O3-M Cat 设置... → full-screen main chat + right sidebar `< Cat / 设置` ──
    const o3mAlphaRow = win
      .locator('[data-testid^="sidebar-bot-cat-"]')
      .filter({ hasText: 'CatAlpha' })
      .first()
    await o3mAlphaRow.click({ button: 'right' })
    await expect(win.getByTestId('sidebar-bot-context-menu')).toBeVisible()
    await expect(win.getByTestId('bot-ctx-settings')).toContainText('Cat 设置...')
    await win.getByTestId('bot-ctx-settings').click()
    const o3mSidebar = win.getByTestId('cat-right-sidebar')
    await expect(o3mSidebar).toBeVisible({ timeout: 15_000 })
    await expect(o3mSidebar.getByTestId('cat-right-sidebar-settings')).toBeVisible({
      timeout: 15_000,
    })
    await expect(o3mSidebar.getByTestId('cat-settings-breadcrumb')).toContainText('CatAlpha')
    await expect(o3mSidebar.getByTestId('cat-settings-breadcrumb-current')).toHaveText('设置')
    await expect(win.getByTestId('cat-home-chat').first()).toBeVisible()
    await expect(win.getByText('Cats Workbench')).toHaveCount(0)
    await expect(win.getByTestId('cats-config-version')).toHaveCount(0)
    await expect(win.getByTestId('cat-groups-panel')).toHaveCount(0)
    await win.screenshot({ path: join(SCREENSHOT_DIR, 'o3m-cat-settings-via-sidebar.png') })
    await win.keyboard.press('Control+L')
    await expect(win.getByTestId('cat-right-sidebar')).toHaveCount(0)

    // ── Scenario 5 (Part A): Fork Prefill in CatHomeChat ──
    await assistantMsg.locator('button[title*="Fork"]').click()
    const forkModal = win.getByTestId('new-cat-modal')
    await forkModal.waitFor({ state: 'visible', timeout: 15_000 })
    await expect(forkModal.getByTestId('new-cat-name')).toHaveValue('CatAlpha (Fork)')
    await expect(forkModal.getByTestId('new-cat-fork-banner')).toBeVisible()
    await forkModal.getByTestId('new-cat-close').click()
    await forkModal.waitFor({ state: 'hidden', timeout: 10_000 })

    // ── Scenario 3: Group Chat first-class Sidebar entry + CatGroupHomeChat @mention relay ──
    await win.getByTestId('sidebar-bots-add').click()
    await win.getByTestId('sidebar-bots-menu-new-cat').click()
    await win.getByTestId('new-cat-modal').waitFor({ state: 'visible', timeout: 15_000 })
    await win.getByTestId('new-cat-name').fill('CatBeta')
    await win.getByTestId('new-cat-submit').click()
    await win.getByTestId('cat-home-chat').last().waitFor({ state: 'visible', timeout: 30_000 })

    // Batch G1: third member for broadcast / multi-hop collaboration E2E.
    await win.getByTestId('sidebar-bots-add').click()
    await win.getByTestId('sidebar-bots-menu-new-cat').click()
    await win.getByTestId('new-cat-modal').waitFor({ state: 'visible', timeout: 15_000 })
    await win.getByTestId('new-cat-name').fill('CatGamma')
    await win.getByTestId('new-cat-submit').click()
    await win.getByTestId('cat-home-chat').last().waitFor({ state: 'visible', timeout: 30_000 })

    // ── Scenario 3c: Cat <-> Cat async mailbox (ask_cat -> wake CatBeta -> reply_cat -> wake CatAlpha) ──
    const catRows = win.locator('[data-testid^="sidebar-bot-cat-"]')
    const betaRow = catRows.filter({ hasText: 'CatBeta' }).first()
    const betaTestId = await betaRow.getAttribute('data-testid')
    expect(betaTestId).toMatch(/^sidebar-bot-cat-/)
    betaCatId = betaTestId!.replace('sidebar-bot-cat-', '')
    const alphaRow = catRows.filter({ hasText: 'CatAlpha' }).first()
    const alphaTestId = await alphaRow.getAttribute('data-testid')
    expect(alphaTestId).toMatch(/^sidebar-bot-cat-/)

    await alphaRow.locator('button').filter({ hasText: 'CatAlpha' }).first().click()
    const mailChat = win.locator('[data-testid="cat-home-chat"]:visible').last()
    await mailChat.waitFor({ state: 'visible', timeout: 15_000 })
    const mailInput = mailChat.locator('textarea:visible').first()
    await mailInput.fill('MAIL-PROBE-ASK-BETA')
    await mailInput.press('Enter')

    // CatAlpha calls ask_cat, CatBeta is woken, calls reply_cat, and CatAlpha is woken again with the reply.
    await expect(mailChat.getByText('MAIL-ALPHA-DISPATCHED', { exact: false })).toBeVisible({ timeout: 60_000 })
    await expect(mailChat.getByText('MAIL-ALPHA-FINAL-ACK', { exact: false })).toBeVisible({ timeout: 60_000 })

    await betaRow.locator('button').filter({ hasText: 'CatBeta' }).first().click()
    const betaChat = win.locator('[data-testid="cat-home-chat"]:visible').last()
    await betaChat.waitFor({ state: 'visible', timeout: 15_000 })
    await expect(betaChat.getByText('MAIL-BETA-REPLIED', { exact: false })).toBeVisible({ timeout: 60_000 })
    await win.screenshot({ path: join(SCREENSHOT_DIR, 'cat-mail-wake-loop.png') })

    // Build group via Sidebar "+" -> "New Group" menu -> NewGroupModal
    await win.getByTestId('sidebar-bots-add').click()
    await win.getByTestId('sidebar-bots-menu-new-group').click()

    const groupModal = win.getByTestId('new-group-modal')
    await groupModal.waitFor({ state: 'visible', timeout: 10_000 })
    await expect(groupModal.getByTestId('new-group-relay-mode')).toHaveCount(0)
    await expect(groupModal.getByTestId('new-group-max-steps')).toHaveCount(0)
    await groupModal.getByTestId('new-group-name').fill('RelayTestGroup')

    const memberCheckboxes = groupModal.locator('input[data-testid^="new-group-member-"]')
    const memberCount = await memberCheckboxes.count()
    expect(memberCount).toBeGreaterThanOrEqual(3)
    await memberCheckboxes.nth(0).check()
    await memberCheckboxes.nth(1).check()
    await memberCheckboxes.nth(2).check()
    await win.screenshot({ path: join(SCREENSHOT_DIR, 'new-group-modal.png') })
    await groupModal.getByTestId('new-group-submit').click()

    // Creating a group opens CatGroupHomeChat full-screen in a native cat_group_chat tab.
    const groupChat = win.getByTestId('cat-group-home-chat').last()
    await groupChat.waitFor({ state: 'visible', timeout: 15_000 })
    await expect(groupChat).toHaveAttribute('data-loaded', 'true', { timeout: 15_000 })
    await expect(groupChat).toHaveAttribute('data-cats-loaded', 'true', { timeout: 15_000 })

    // The group is now a first-class entry under Sidebar Cats; clicking it opens the full-screen group chat.
    const sidebarGroupRow = win.getByTestId('sidebar-cat-group-grp-relaytestgroup')
    await expect(sidebarGroupRow).toBeVisible({ timeout: 15_000 })
    await sidebarGroupRow.click()
    await expect(groupChat).toBeVisible({ timeout: 15_000 })
    await win.screenshot({ path: join(SCREENSHOT_DIR, 'sidebar-group-entry.png') })

    // Group chat is not a Cat chat session: no right-sidebar toggle and Ctrl+L must not render a panel.
    await expect(win.getByTestId('cats-sidebar-toggle')).toHaveCount(0)
    await expect(win.getByTestId('cat-right-sidebar')).toHaveCount(0)
    await win.keyboard.press('Control+L')
    await expect(win.getByTestId('cat-right-sidebar')).toHaveCount(0)

    // Batch G3: composer stays visible + Orca reply-target menu / hidden model selector.
    const groupInput = groupChat.locator('textarea:visible').first()
    await expect(groupInput).toHaveAttribute('placeholder', '给群组发消息，@ 提及 Cat')
    await expect(groupChat.getByTestId('model-selector-trigger')).toHaveCount(0)
    const replyTargetTrigger = groupChat.getByTestId('group-reply-target-trigger')
    await expect(replyTargetTrigger).toContainText('回复：所有 Cats')
    await replyTargetTrigger.click()
    const replyTargetMenu = groupChat.getByTestId('group-reply-target-menu')
    await expect(replyTargetMenu).toContainText('谁来回复你的消息')
    await expect(groupChat.getByTestId('group-reply-target-all')).toHaveAttribute('aria-checked', 'true')
    expect(await groupChat.locator('[data-testid^="group-reply-target-cat-"]').count()).toBeGreaterThanOrEqual(3)
    await win.screenshot({ path: join(SCREENSHOT_DIR, 'g3-group-reply-target-menu.png') })
    await groupChat.getByTestId('group-reply-target-mentions-only').click()
    await expect(replyTargetTrigger).toContainText('仅在被提及时')

    // Mention CatBeta through the composer mention popup and wait for the relayed reply in ChatTimeline.
    await groupInput.fill('@CatBeta')
    const mentionItem = groupChat.getByTestId('mention-session').filter({ hasText: 'CatBeta' }).first()
    await expect(mentionItem).toBeVisible({ timeout: 10_000 })
    await expect(mentionItem).toHaveAttribute('aria-selected', 'true')
    await expect(mentionItem.locator('[data-testid^="mention-avatar-"]')).toBeVisible()
    await groupInput.press('Tab')
    await expect(groupInput).toHaveValue('@CatBeta ')
    await groupInput.type('RELAY-MENTION-PROBE please respond')
    await groupInput.press('Enter')

    await expect
      .poll(() => mock.requests.some((r) => r.text.includes('RELAY-MENTION-PROBE')), { timeout: 30_000 })
      .toBe(true)
    await expect(groupChat).toContainText('RELAY-ACK-FROM-BETA', { timeout: 30_000 })
    await expect(groupChat.getByTestId('message-author-name').filter({ hasText: 'CatBeta' }).first()).toBeVisible()
    await win.screenshot({ path: join(SCREENSHOT_DIR, 'group-home-chat-mention-reply.png') })

    // Batch G1 ①: no-@ message broadcasts to every active member; human message stays a user bubble.
    await expect(groupChat.getByTestId('group-turn-step')).toHaveCount(0)
    await groupInput.fill('G1-BROADCAST-PROBE what are your workspaces?')
    await groupInput.press('Enter')
    const broadcastUserBubble = groupChat.locator('[data-role="user"]').filter({ hasText: 'G1-BROADCAST-PROBE' }).last()
    await expect(broadcastUserBubble).toBeVisible({ timeout: 10_000 })
    await expect(broadcastUserBubble.getByTestId('message-author-name')).toHaveCount(0)
    await expect(groupChat).toContainText('BROADCAST-ACK-FROM-CatAlpha', { timeout: 60_000 })
    await expect(groupChat).toContainText('BROADCAST-ACK-FROM-CatBeta', { timeout: 60_000 })
    await expect(groupChat).toContainText('BROADCAST-ACK-FROM-CatGamma', { timeout: 60_000 })
    await expect(groupChat.getByTestId('message-author-name').filter({ hasText: 'CatAlpha' }).first()).toBeVisible()

    // Batch G1 ②: @CatAlpha starts a chain; CatAlpha's reply @CatBeta auto-relays without another user mention.
    // G3: explicitly choose 仅在被提及时 so only @CatAlpha is woken.
    await replyTargetTrigger.click()
    await groupChat.getByTestId('group-reply-target-mentions-only').click()
    await expect(replyTargetTrigger).toContainText('仅在被提及时')
    await groupInput.fill('@CatAlpha')
    const alphaMentionItem = groupChat.getByTestId('mention-session').filter({ hasText: 'CatAlpha' }).first()
    await expect(alphaMentionItem).toBeVisible({ timeout: 10_000 })
    await alphaMentionItem.click()
    await groupInput.type('G1-CHAIN-PROBE start release chain')
    await groupInput.press('Enter')
    await expect(groupChat).toContainText('CHAIN-ALPHA-HANDOFF', { timeout: 60_000 })
    await expect(groupChat).toContainText('CHAIN-BETA-FINAL', { timeout: 60_000 })
    await expect(groupChat).not.toContainText('CHAIN-GAMMA-UNEXPECTED')
    await expect(
      groupChat.locator('[data-role="user"]').filter({ hasText: 'G1-CHAIN-PROBE' }).last().getByTestId('message-author-name')
    ).toHaveCount(0)
    await expect(groupChat.getByTestId('chat-reply-button').first()).toBeVisible()
    // G3: with many messages in the scroll area, the composer must stay inside the visible viewport.
    const composerBox = await groupInput.boundingBox()
    const viewportSize = await win.evaluate(() => ({
      width: window.innerWidth,
      height: window.innerHeight,
    }))
    expect(composerBox).not.toBeNull()
    expect(viewportSize.width).toBeGreaterThan(0)
    expect(viewportSize.height).toBeGreaterThan(0)
    expect(composerBox!.x).toBeGreaterThanOrEqual(0)
    expect(composerBox!.y).toBeGreaterThanOrEqual(0)
    expect(composerBox!.x + composerBox!.width).toBeLessThanOrEqual(viewportSize.width + 1)
    expect(composerBox!.y + composerBox!.height).toBeLessThanOrEqual(viewportSize.height + 1)
    await expect(groupChat.getByTestId('group-reply-target-trigger')).toBeVisible()
    // Batch O3-C: worked-time toggle expands the real host trace inline (thinking/tool process).
    const relayReplyRow = groupChat
      .locator('[data-role="assistant"]')
      .filter({ hasText: 'RELAY-ACK-FROM-BETA' })
      .first()
    const workedToggle = relayReplyRow.getByTestId('message-worked-toggle')
    await expect(workedToggle).toBeVisible({ timeout: 20_000 })
    await workedToggle.click()
    await expect(workedToggle).toHaveAttribute('aria-expanded', 'true')
    const processPanel = groupChat.getByTestId('message-process-panel')
    await expect(processPanel).toBeVisible({ timeout: 10_000 })
    await expect(processPanel).not.toContainText('执行过程加载失败')
    await expect(groupChat.getByTestId('message-timestamp').first()).toBeVisible()
    await win.screenshot({ path: join(SCREENSHOT_DIR, 'o3c-group-chat-worked-expand.png') })
    await win.screenshot({ path: join(SCREENSHOT_DIR, 'group-home-chat-orca-1to1.png') })

    // Batch G2: Sidebar Cat preview aggregates `<group> · <latest group reply>` when newer than main chat.
    const betaPreview = win.getByTestId(`sidebar-bot-preview-${betaCatId}`)
    await expect(betaPreview).toContainText('RelayTestGroup · CHAIN-BETA-FINAL', { timeout: 20_000 })
    await win.screenshot({ path: join(SCREENSHOT_DIR, 'g2-sidebar-group-aggregation.png') })

    // ── Scenario 3b: Explicit Handoff from message -> Work Ledger tracking & explicit completion ──
    await groupChat.getByTestId('chat-handoff-button').last().click()
    const handoffModal = win.getByTestId('cat-handoff-modal')
    await handoffModal.waitFor({ state: 'visible', timeout: 10_000 })
    await handoffModal.getByTestId('cat-handoff-title').fill('E2E Handoff Task')
    await handoffModal.getByTestId('cat-handoff-message').fill('Verify explicit handoff ledger persistence')
    const alphaOption = handoffModal.locator('[data-testid^="cat-handoff-option-"]').filter({ hasText: 'CatAlpha' }).first()
    await alphaOption.click()
    await handoffModal.getByTestId('cat-handoff-confirm').click()
    await expect(handoffModal).toHaveCount(0, { timeout: 15_000 })

    // O3-M: explicit handoff ledger now lives in the Cat main chat right sidebar (legacy Cats workbench retired).
    await win.getByTestId(`sidebar-bot-cat-chat-${alphaIdForLive}`).click()
    await expect(win.locator('[data-testid="cat-home-chat"]:visible').first()).toBeVisible({
      timeout: 15_000,
    })
    await win.keyboard.press('Control+L')
    const handoffCatSidebar = win.getByTestId('cat-right-sidebar')
    await expect(handoffCatSidebar).toBeVisible({ timeout: 10_000 })
    const itemsPanel = handoffCatSidebar.getByTestId('cat-items-panel')
    await itemsPanel.waitFor({ state: 'visible', timeout: 15_000 })
    const handoffRow = itemsPanel.locator('[data-handoff-item-row="true"]').filter({ hasText: 'E2E Handoff Task' }).first()
    await handoffRow.waitFor({ state: 'visible', timeout: 15_000 })
    await expect(handoffRow).toContainText('Verify explicit handoff ledger persistence')
    await expect(handoffRow).toContainText('CatAlpha')
    await expect(handoffRow).toContainText('group:grp-relaytestgroup')
    await expect(handoffRow.locator('[data-testid^="cat-item-run-"]')).toContainText(/run/i)
    await expect(handoffRow).toContainText('E2E-DEFAULT-OK', { timeout: 30_000 })
    await win.screenshot({ path: join(SCREENSHOT_DIR, 'explicit-handoff-ledger.png') })
    await handoffRow.locator('[data-testid^="cat-item-complete-"]').click()
    await expect(handoffRow).toHaveAttribute('data-state', 'done', { timeout: 15_000 })
    await expect(handoffRow).not.toContainText('Run completed (awaiting confirmation)')
    await win.keyboard.press('Control+L')
    await expect(win.getByTestId('cat-right-sidebar')).toHaveCount(0)

    // ── Batch O3-H: Sidebar real Pause/Resume + two-step Delete Cat confirmation ──
    await win.getByTestId('sidebar-bots-add').click()
    await win.getByTestId('sidebar-bots-menu-new-cat').click()
    await win.getByTestId('new-cat-modal').waitFor({ state: 'visible', timeout: 15_000 })
    // Batch O3-O: Orca 1:1 minimal New Cat modal (hero avatar + name, two-column, capsule bind, minimal footer).
    const o3oNewCatModal = win.getByTestId('new-cat-modal')
    await expect(o3oNewCatModal).toContainText('新建 Cat')
    await expect(win.getByTestId('new-cat-name')).toHaveAttribute('placeholder', '名称')
    await expect(win.getByTestId('new-cat-soul')).toHaveAttribute('placeholder', '它是谁，负责做什么')
    await expect(win.getByTestId('new-cat-computer')).toContainText('本地 Windows')
    await expect(win.getByTestId('new-cat-bind-toggle')).toContainText('关联到项目')
    await expect(win.getByTestId('new-cat-avatar-preset-list')).toHaveCount(0)
    await expect(win.getByTestId('new-cat-id')).toHaveCount(0)
    await win.screenshot({ path: join(SCREENSHOT_DIR, 'o3o-new-cat-modal-orca-1to1.png') })
    await win.getByTestId('new-cat-name').fill('CatTempDelete')
    await win.getByTestId('new-cat-submit').click()
    await win.getByTestId('cat-home-chat').last().waitFor({ state: 'visible', timeout: 30_000 })

    const tempRow = win.locator('[data-testid^="sidebar-bot-cat-"]').filter({ hasText: 'CatTempDelete' }).first()
    await expect(tempRow).toBeVisible({ timeout: 15_000 })
    const tempTestId = await tempRow.getAttribute('data-testid')
    expect(tempTestId).toMatch(/^sidebar-bot-cat-/)
    const tempCatId = tempTestId!.replace('sidebar-bot-cat-', '')

    // Pause -> status indicator -> Resume -> indicator clears
    await tempRow.click({ button: 'right' })
    await expect(win.getByTestId('bot-ctx-toggle-pause')).toContainText(/暂停 Cat|Pause bot/)
    await win.getByTestId('bot-ctx-toggle-pause').click()
    await expect(win.getByTestId(`sidebar-bot-paused-${tempCatId}`)).toBeVisible({ timeout: 15_000 })

    await tempRow.click({ button: 'right' })
    await expect(win.getByTestId('bot-ctx-toggle-pause')).toContainText(/恢复 Cat|Resume bot/)
    await win.getByTestId('bot-ctx-toggle-pause').click()
    await expect(win.getByTestId(`sidebar-bot-paused-${tempCatId}`)).toHaveCount(0, { timeout: 15_000 })

    // Delete opens an explicit confirmation; Cancel leaves Cat untouched.
    await tempRow.click({ button: 'right' })
    await win.getByTestId('bot-ctx-delete').click()
    const deleteConfirm = win.getByTestId('sidebar-cat-delete-confirm')
    await expect(deleteConfirm).toBeVisible({ timeout: 10_000 })
    await expect(deleteConfirm).toContainText('CatTempDelete')
    await win.screenshot({ path: join(SCREENSHOT_DIR, 'o3h-sidebar-cat-delete-confirm.png') })
    await win.getByTestId('sidebar-cat-delete-cancel').click()
    await expect(deleteConfirm).toHaveCount(0)
    await expect(tempRow).toBeVisible()

    // Confirm -> real deleteCat removes Sidebar row and backend Cat completely.
    await tempRow.click({ button: 'right' })
    await win.getByTestId('bot-ctx-delete').click()
    await win.getByTestId('sidebar-cat-confirm-delete').click()
    await expect(win.locator(`[data-testid="sidebar-bot-cat-${tempCatId}"]`)).toHaveCount(0, { timeout: 15_000 })
    await expect(win.getByTestId('sidebar-cat-delete-confirm')).toHaveCount(0)

    // Sidecar delete is a soft retire: the Cat record must exist in state "retired"
    // (not still "active"), and Sidebar must have removed the row locally.
    const backendAfterDelete = await win.evaluate(async (catId) => {
      const bridge = window.electronAPI?.cats
      if (!bridge) return { ok: false, reason: 'no bridge' }
      const list = await bridge.request({ method: 'GET', path: '/api/cats' })
      const get = await bridge.request({ method: 'GET', path: `/api/cats/${encodeURIComponent(catId)}` })
      const items = ((list.data as { items?: Array<{ cat_id?: string; state?: string }> } | undefined)?.items ?? [])
      const item = items.find(entry => entry.cat_id === catId)
      const getData = get.data as { state?: string; cat?: { state?: string } } | undefined
      return {
        ok: true,
        listStatus: list.status,
        matching: items.filter(entry => entry.cat_id === catId).length,
        listState: item?.state ?? null,
        getStatus: get.status,
        getState: getData?.cat?.state ?? getData?.state ?? null,
      }
    }, tempCatId)
    expect(backendAfterDelete).toMatchObject({
      ok: true,
      listStatus: 200,
      matching: 1,
      listState: 'retired',
      getStatus: 200,
      getState: 'retired',
    })

    // ── Scenario 4: MCP Settings Edit Round-Trip ──
    await win.getByTestId('desktop-settings').click()
    const settingsPanel = win.getByTestId('desktop-settings-panel')
    await settingsPanel.waitFor({ state: 'visible', timeout: 10_000 })

    await settingsPanel.getByRole('button', { name: /MCP/i }).click()
    await settingsPanel.getByRole('button', { name: /添加|Add/i }).click()

    await settingsPanel.getByPlaceholder('github', { exact: true }).fill('e2e-mcp-test')
    await settingsPanel.getByPlaceholder('npx -y @modelcontextprotocol/server-github', { exact: true }).fill('node')
    await settingsPanel.getByLabel('cwd', { exact: true }).fill(workspaceDir)
    await settingsPanel.getByLabel(/^(参数|Args)/i).fill('-e\nconsole.log("hi")')
    await settingsPanel.getByLabel(/^(环境变量|Env)/i).fill('MCP_E2E_ENV=ok123')
    await settingsPanel.getByPlaceholder('30000', { exact: true }).fill('15000')
    await settingsPanel.getByRole('button', { name: /^(保存|Save)$/ }).click()

    await settingsPanel.getByText('e2e-mcp-test').waitFor({ state: 'visible', timeout: 15_000 })
    await settingsPanel.getByTitle(/^(编辑|Edit)$/).first().click()

    await expect(settingsPanel.getByPlaceholder('npx -y @modelcontextprotocol/server-github', { exact: true })).toHaveValue('node')
    await expect(settingsPanel.getByLabel('cwd', { exact: true })).toHaveValue(workspaceDir)
    await expect(settingsPanel.getByLabel(/^(参数|Args)/i)).toHaveValue('-e\nconsole.log("hi")')
    await expect(settingsPanel.getByLabel(/^(环境变量|Env)/i)).toHaveValue('MCP_E2E_ENV=ok123')
    await expect(settingsPanel.getByPlaceholder('30000', { exact: true })).toHaveValue('15000')

    await win.screenshot({ path: join(SCREENSHOT_DIR, 'mcp-edit-modal.png') })

    // Switch stdio -> http cleanly
    const transportSelect = settingsPanel.getByLabel(/^(传输类型|Transport)$/i)
    await transportSelect.selectOption('http')
    await expect(settingsPanel.getByLabel('cwd')).toHaveCount(0)
    await settingsPanel.getByPlaceholder('https://mcp.example.com/mcp').fill('http://127.0.0.1:19999/mcp')
    await settingsPanel.getByRole('button', { name: /^(保存|Save)$/ }).click()

    await settingsPanel.getByText('e2e-mcp-test').waitFor({ state: 'visible', timeout: 15_000 })
    await settingsPanel.getByTitle(/^(编辑|Edit)$/).first().click()
    await expect(transportSelect).toHaveValue('http')
    await expect(settingsPanel.getByPlaceholder('https://mcp.example.com/mcp')).toHaveValue('http://127.0.0.1:19999/mcp')

    // ── Scenario 5 (Part B): Clean Shutdown ──
    await app.close()
    closedCleanly = true

    const sessionListErrors = [...pageErrors, ...consoleErrors].filter((e) => e.includes('session:list'))
    expect(sessionListErrors).toEqual([])
    expect(pageErrors).toEqual([])
  } finally {
    await cleanup()
  }
})
