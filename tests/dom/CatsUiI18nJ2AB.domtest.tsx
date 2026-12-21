// @vitest-environment happy-dom
/**
 * Batch J2AB (NEW-02) — zh/en locale coverage for the four migrated Cats components:
 * NewCatModal, CatChatMessageRow, CatHandoffModal (+ CatsWorkbench zh empty state lives in
 * CatsWorkbench.domtest.tsx). Ensures hardcoded Chinese / manual isZh branches were replaced by
 * catalog copy and that locale-dependent template/preset data follows the app language.
 */
import React from 'react'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react'
import { I18nProvider } from '../../src/renderer/src/i18n'

const mockCatsApi = vi.hoisted(() => ({
  getModels: vi.fn(),
  listCats: vi.fn(),
  listGroups: vi.fn(),
  getGroupDetail: vi.fn(),
  createWorkspaceBinding: vi.fn(),
  listWorkspaceBindings: vi.fn(),
  prepareWorktree: vi.fn(),
  sendChatMessage: vi.fn(),
  createHandoffItem: vi.fn(),
}))

const mockCatsMetaApi = vi.hoisted(() => ({
  isAvailable: vi.fn(() => false),
  listTemplates: vi.fn(),
  listCatMeta: vi.fn(async () => []),
  getAvatarDataUrl: vi.fn(async () => null),
}))

vi.mock('../../src/renderer/src/services/catsApi', async importOriginal => {
  const actual = await importOriginal<typeof import('../../src/renderer/src/services/catsApi')>()
  return {
    ...actual,
    catsApi: { ...actual.catsApi, ...mockCatsApi },
    catsMetaApi: { ...actual.catsMetaApi, ...mockCatsMetaApi },
  }
})

import { NewCatModal } from '../../src/renderer/src/components/cats/NewCatModal'
import { CatChatMessageRow, type CatChatMessageRowProps } from '../../src/renderer/src/components/cats/CatChatMessageRow'
import { CatHandoffModal } from '../../src/renderer/src/components/cats/CatHandoffModal'
import type { ChatMessageRecord, CatRecord } from '../../src/renderer/src/services/catsApi'

function setLang(lang: 'zh' | 'en'): void {
  localStorage.setItem('nexus_language', lang)
  localStorage.setItem('language', lang)
}

function makeCat(overrides: Partial<CatRecord> = {}): CatRecord {
  return {
    cat_id: 'cat-alpha',
    display_name: 'Alpha Scholar',
    state: 'active',
    soul_sha256: null,
    provider: 'openai',
    provider_account_id: 'default',
    model: 'gpt-5',
    effort: 'medium',
    permission_mode: 'controlled',
    config_version: 1,
    created_at: '2026-12-17T00:00:00Z',
    updated_at: '2026-12-17T00:00:00Z',
    version: 1,
    ...overrides,
  }
}

function makeMessage(overrides: Partial<ChatMessageRecord> = {}): ChatMessageRecord {
  return {
    message_id: 'msg-1',
    cat_id: 'cat-alpha',
    generation: 1,
    role: 'assistant',
    client_message_id: null,
    run_id: null,
    status: 'completed',
    content: 'Hello from the Cat',
    checkpoint_seq: 0,
    created_at: '2026-12-18T00:00:00Z',
    updated_at: '2026-12-18T00:00:00Z',
    ...overrides,
  }
}

function emptyCatalog() {
  return {
    providers: [],
    models: [],
    efforts: ['low', 'medium', 'high', 'max'],
    permission_modes: ['read_only', 'controlled', 'workspace_write'],
    trace: { correlation_id: 'c1' },
  }
}

describe('J2AB Cats components i18n (zh/en)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    localStorage.clear()
    mockCatsApi.getModels.mockResolvedValue(emptyCatalog())
    mockCatsApi.listCats.mockResolvedValue({ items: [makeCat()], count: 1 })
    mockCatsApi.listGroups.mockResolvedValue({
      groups: [{ group_id: 'grp-1', title: 'Research Squad', state: 'active' }],
      count: 1,
    })
    mockCatsApi.getGroupDetail.mockResolvedValue({
      group: { group_id: 'grp-1', title: 'Research Squad', state: 'active' },
      members: [],
      messages: [],
    })
    mockCatsApi.createWorkspaceBinding.mockResolvedValue({ binding: { binding_id: 'b1', cat_id: 'cat-alpha', repo_path: 'D:\\repo', base_ref: null } })
    mockCatsApi.listWorkspaceBindings.mockResolvedValue({
      bindings: [{ binding_id: 'b1', cat_id: 'cat-alpha', repo_path: 'D:\\repo', base_ref: null }],
    })
    mockCatsApi.prepareWorktree.mockResolvedValue({ repoRoot: 'D:\\repo', path: 'D:\\wt\\req-1', branch: 'nexus/req-1' })
    mockCatsApi.sendChatMessage.mockResolvedValue({ run: { run_id: 'run-1' } })
    mockCatsApi.createHandoffItem.mockResolvedValue({ item: { item_uid: 'item-1' } })
  })

  afterEach(() => {
    cleanup()
    localStorage.clear()
  })

  describe('NewCatModal', () => {
    for (const lang of ['zh', 'en'] as const) {
      it(`renders ${
        lang === 'zh' ? 'Chinese' : 'English'
      } copy, fork banner, template menu and catalog data in ${lang}`, async () => {
        setLang(lang)
        render(
          <I18nProvider>
            <NewCatModal
              onClose={vi.fn()}
              onCreated={vi.fn()}
              forkSourceLabel="Alpha Scholar"
              initialPrompt="Prior QC context"
            />
          </I18nProvider>
        )
        const modal = await screen.findByTestId('new-cat-modal')
        const nameInput = screen.getByTestId('new-cat-name') as HTMLInputElement
        const soulInput = screen.getByTestId('new-cat-soul') as HTMLTextAreaElement

        if (lang === 'zh') {
          expect(modal.textContent).toContain('新建 Cat')
          expect(nameInput.placeholder).toBe('名称')
          expect(soulInput.placeholder).toBe('它是谁，负责做什么')
          expect(screen.getAllByLabelText('更换头像').length).toBeGreaterThanOrEqual(1)
          expect(screen.getByText('电脑')).toBeTruthy()
          expect(screen.getByText('智能体')).toBeTruthy()
          expect(screen.getByTestId('new-cat-computer').textContent).toContain('本地 Windows')
          expect(screen.getByTestId('new-cat-template').textContent).toContain('模板')
          expect(screen.getByTestId('new-cat-submit').textContent).toContain('创建')
          expect(screen.getByTestId('new-cat-fork-banner').textContent).toContain('Fork 来源：Cat「Alpha Scholar」')
          expect(screen.getByTestId('new-cat-fork-banner').textContent).toContain(
            '以下对话前文将作为新 Cat 的首条种子消息；创建前可审阅、裁剪或清空。'
          )
          expect(screen.getByText('初始继承上下文 / Seed Context')).toBeTruthy()
          expect((screen.getByTestId('new-cat-fork-prompt') as HTMLTextAreaElement).placeholder).toBe(
            '可编辑或清空继承的上下文…'
          )
          await waitFor(() =>
            expect(modal.textContent).toContain('暂未发现可用模型，可先创建 Cat，稍后再配置模型。')
          )
        } else {
          expect(modal.textContent).toContain('New Cat')
          expect(nameInput.placeholder).toBe('Name')
          expect(soulInput.placeholder).toBe('Who it is and what it does')
          expect(screen.getAllByLabelText('Change avatar').length).toBeGreaterThanOrEqual(1)
          expect(screen.getByText('Computer')).toBeTruthy()
          expect(screen.getByText('Agent')).toBeTruthy()
          expect(screen.getByTestId('new-cat-computer').textContent).toContain('Local Windows')
          expect(screen.getByTestId('new-cat-template').textContent).toContain('Template')
          expect(screen.getByTestId('new-cat-submit').textContent).toContain('Create')
          expect(screen.getByTestId('new-cat-fork-banner').textContent).toContain(
            'Fork source: Cat "Alpha Scholar"'
          )
          expect(screen.getByTestId('new-cat-fork-banner').textContent).toContain(
            'The prior conversation below will seed the new Cat as its first message. Review, trim, or clear it before creating.'
          )
          expect(screen.getByText('Initial Seed Context')).toBeTruthy()
          expect((screen.getByTestId('new-cat-fork-prompt') as HTMLTextAreaElement).placeholder).toBe(
            'Edit or clear the inherited context…'
          )
          await waitFor(() =>
            expect(modal.textContent).toContain(
              'No available models found. You can create the Cat now and configure a model later.'
            )
          )
        }

        // Built-in template + avatar preset data follow the app language (locale-indexed catalog data).
        fireEvent.click(screen.getByTestId('new-cat-template'))
        await screen.findByTestId('new-cat-template-menu')
        fireEvent.click(await screen.findByTestId('new-cat-template-option-research-assistant'))
        expect(nameInput.value).toBe(lang === 'zh' ? '科研文献助手' : 'Research Assistant')
        expect(soulInput.value).toContain(
          lang === 'zh' ? '你是一位严谨的科研助手' : 'You are a rigorous scientific research assistant'
        )

        fireEvent.click(screen.getByTestId('new-cat-avatar-trigger'))
        const presetList = await screen.findByTestId('new-cat-avatar-preset-list')
        const firstPresetButton = presetList.querySelector('button') as HTMLButtonElement
        expect(firstPresetButton.title).toBe(lang === 'zh' ? '星尘猫' : 'Nova Cat')
      })
    }

    it('shows loading and error model-catalog copy in Chinese', async () => {
      setLang('zh')
      mockCatsApi.getModels.mockReturnValueOnce(new Promise(() => undefined))
      const { unmount } = render(
        <I18nProvider>
          <NewCatModal onClose={vi.fn()} onCreated={vi.fn()} />
        </I18nProvider>
      )
      const modal = await screen.findByTestId('new-cat-modal')
      await waitFor(() => expect(modal.textContent).toContain('正在加载可用模型…'))
      unmount()

      mockCatsApi.getModels.mockRejectedValueOnce(new Error('catalog 503'))
      render(
        <I18nProvider>
          <NewCatModal onClose={vi.fn()} onCreated={vi.fn()} />
        </I18nProvider>
      )
      const modal2 = await screen.findByTestId('new-cat-modal')
      await waitFor(() =>
        expect(modal2.textContent).toContain('模型目录不可用，可先创建 Cat，稍后再配置模型。')
      )
    }, 10000)
  })

  describe('CatChatMessageRow', () => {
    function renderRow(lang: 'zh' | 'en') {
      setLang(lang)
      const props: CatChatMessageRowProps = {
        message: makeMessage(),
        fullBleed: true,
        failureDetail: null,
        thinkingExpanded: false,
        branchDisabled: false,
        onToggleThinking: vi.fn(),
        onBranch: vi.fn(),
        onFork: vi.fn(),
      }
      return render(
        <I18nProvider>
          <CatChatMessageRow {...props} />
        </I18nProvider>
      )
    }

    it('uses Chinese branch/fork/copy labels in zh', () => {
      renderRow('zh')
      expect(screen.getByLabelText('从此消息前文创建新普通会话')).toBeTruthy()
      expect(screen.getByTitle('Branch · 新普通会话')).toBeTruthy()
      expect(screen.getByLabelText('交给新 Cat 分支继续')).toBeTruthy()
      expect(screen.getByTitle('Fork · 新 Cat 继续')).toBeTruthy()
      expect(screen.getByTitle('复制消息')).toBeTruthy()
    })

    it('uses English branch/fork/copy labels in en', () => {
      renderRow('en')
      expect(screen.getByLabelText('Branch into a new chat')).toBeTruthy()
      expect(screen.getByTitle('Branch · new chat session')).toBeTruthy()
      expect(screen.getByLabelText('Fork into a new Cat')).toBeTruthy()
      expect(screen.getByTitle('Fork · continue in a new Cat')).toBeTruthy()
      expect(screen.getByTitle('Copy message')).toBeTruthy()
    })
  })

  describe('CatHandoffModal (explicit task from message)', () => {
    function renderModal() {
      return render(
        <I18nProvider>
          <CatHandoffModal
            source={{ catId: 'cat-alpha', messageId: 'm1', messageText: 'Investigate latency' }}
            onClose={vi.fn()}
            onSuccess={vi.fn()}
          />
        </I18nProvider>
      )
    }

    it('renders Chinese titles, field labels, worktree toggle, ledger error and retry button in zh', async () => {
      setLang('zh')
      mockCatsApi.createHandoffItem.mockRejectedValueOnce(new Error('ledger down'))
      renderModal()
      const modal = await screen.findByTestId('cat-handoff-modal')
      await screen.findByTestId('cat-handoff-option-cat-alpha')
      expect(modal.getAttribute('aria-label')).toBe('从消息创建任务')
      expect(modal.textContent).toContain('从消息创建任务')
      expect(modal.textContent).toContain('任务标题')
      expect(modal.textContent).toContain('任务描述')
      expect(modal.textContent).toContain('所有者：群组')
      expect(screen.getByTestId('cat-handoff-confirm').textContent).toContain('创建任务')

      const toggle = await screen.findByTestId('cat-handoff-worktree-toggle')
      expect(toggle.closest('label')?.textContent).toContain('在隔离 Worktree 中执行')

      fireEvent.click(screen.getByTestId('cat-handoff-confirm'))
      const errorBanner = await screen.findByTestId('cat-handoff-error')
      expect(errorBanner.textContent).toBe(
        '消息已发送（Run 已启动），台账创建失败，可点击重试建账：ledger down'
      )
      expect(screen.getByTestId('cat-handoff-confirm').textContent).toContain('重试创建任务')
    })

    it('renders English titles, field labels, worktree toggle and create button in en', async () => {
      setLang('en')
      renderModal()
      const modal = await screen.findByTestId('cat-handoff-modal')
      await screen.findByTestId('cat-handoff-option-cat-alpha')
      expect(modal.getAttribute('aria-label')).toBe('Create task from message')
      expect(modal.textContent).toContain('Create task from message')
      expect(modal.textContent).toContain('Task title')
      expect(modal.textContent).toContain('Task description')
      expect(modal.textContent).toContain('Owner: Group')
      expect(screen.getByTestId('cat-handoff-confirm').textContent).toContain('Create task')

      const toggle = await screen.findByTestId('cat-handoff-worktree-toggle')
      expect(toggle.closest('label')?.textContent).toContain('Run in an isolated worktree')

      mockCatsApi.createHandoffItem.mockRejectedValueOnce(new Error('ledger down'))
      fireEvent.click(screen.getByTestId('cat-handoff-confirm'))
      const errorBanner = await screen.findByTestId('cat-handoff-error')
      expect(errorBanner.textContent).toBe(
        'Message sent (Run started), but the ledger item could not be created. Click retry to create it: ledger down'
      )
      expect(screen.getByTestId('cat-handoff-confirm').textContent).toContain('Retry create task')
    })
  })
})