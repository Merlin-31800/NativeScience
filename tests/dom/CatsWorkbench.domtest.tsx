// @vitest-environment happy-dom
/**
 * Batch O3-Q · CatsWorkbench 当前可达契约测试
 *
 * CatsWorkbench 的旧 7-Tab 工作台已退役，当前真实可达面只有：
 * - catId → 原生全屏 CatHomeChat
 * - groupId → 原生全屏 CatGroupHomeChat
 * - loading / loadError(+Retry) / 零 Cat 极简空态 + NewCatModal
 * - 无显式 target 且存在 Cat 时重定向派发 cats:open-cat-chat
 */
import React from 'react'
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react'
import { I18nProvider } from '../../src/renderer/src/i18n'
import {
  catsApi,
  getCatsSidecarStatus,
  type CatRecord,
} from '../../src/renderer/src/services/catsApi'

vi.mock('../../src/renderer/src/services/catsApi', async importOriginal => {
  const actual = await importOriginal<typeof import('../../src/renderer/src/services/catsApi')>()
  return {
    ...actual,
    catsApi: {
      ...actual.catsApi,
      listCats: vi.fn(),
    },
    getCatsSidecarStatus: vi.fn(),
  }
})

vi.mock('../../src/renderer/src/components/cats/CatHomeChat', () => ({
  CatHomeChat: (props: {
    catId: string
    fullBleed?: boolean
    catDisplayName?: string
    modelLabel?: string
    permissionMode?: string
  }) => (
    <div
      data-testid="cat-home-chat"
      data-cat-id={props.catId}
      data-full-bleed={String(Boolean(props.fullBleed))}
      data-display-name={props.catDisplayName ?? ''}
      data-model-label={props.modelLabel ?? ''}
      data-permission-mode={props.permissionMode ?? ''}
    >
      {props.catDisplayName || props.catId}
    </div>
  ),
}))

vi.mock('../../src/renderer/src/components/cats/CatGroupHomeChat', () => ({
  CatGroupHomeChat: (props: { groupId: string; groupTitle?: string }) => (
    <div
      data-testid="cat-group-home-chat"
      data-group-id={props.groupId}
      data-group-title={props.groupTitle ?? ''}
    >
      {props.groupTitle || props.groupId}
    </div>
  ),
}))

vi.mock('../../src/renderer/src/components/cats/NewCatModal', () => ({
  NewCatModal: (props: {
    availableProjects?: unknown
    onClose: () => void
    onCreated: (cat: { cat_id: string; display_name: string }) => void
  }) => (
    <div
      data-testid="new-cat-modal"
      data-projects={JSON.stringify(props.availableProjects ?? [])}
    >
      <button type="button" data-testid="new-cat-stub-close" onClick={props.onClose}>
        close
      </button>
      <button
        type="button"
        data-testid="new-cat-stub-create"
        onClick={() => props.onCreated({ cat_id: 'cat-new', display_name: 'New Cat' })}
      >
        create
      </button>
    </div>
  ),
}))

import { CatsWorkbench, type CatsNavigationTarget } from '../../src/renderer/src/components/cats'

function makeCat(overrides: Partial<CatRecord> = {}): CatRecord {
  return {
    cat_id: 'cat-alpha',
    display_name: 'CatAlpha',
    state: 'active',
    soul_sha256: null,
    provider: 'anthropic',
    provider_account_id: 'default',
    model: 'sonnet',
    effort: 'high',
    permission_mode: 'controlled',
    config_version: 7,
    created_at: '2026-12-17T00:00:00Z',
    updated_at: '2026-12-17T00:00:00Z',
    version: 1,
    ...overrides,
  }
}

function renderWorkbench(target?: CatsNavigationTarget, availableProjects = [
  { id: 'rna', name: 'RNA Project', path: 'D:\\repo\\rna' },
]) {
  return render(
    <I18nProvider>
      <CatsWorkbench navigationTarget={target} availableProjects={availableProjects} />
    </I18nProvider>
  )
}

describe('CatsWorkbench current reachable contract (O3-M/O3-Q)', () => {
  beforeEach(() => {
    localStorage.clear()
    sessionStorage.clear()
    localStorage.setItem('nexus_language', 'en')
    vi.mocked(catsApi.listCats).mockReset()
    vi.mocked(getCatsSidecarStatus).mockReset()
    vi.mocked(getCatsSidecarStatus).mockResolvedValue({ state: 'ready', port: 8765 })
  })

  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
  })

  it('catId routes directly to native full-screen CatHomeChat and never renders the legacy 7-tab workbench', async () => {
    vi.mocked(catsApi.listCats).mockResolvedValue({
      items: [makeCat({ cat_id: 'cat-beta', display_name: 'Beta Coder', model: 'gpt-5' })],
      count: 1,
    })

    renderWorkbench({ key: 1, view: 'cats', catId: 'cat-beta', tab: 'chat' })

    const wrapper = await screen.findByTestId('cats-fullbleed-chat')
    expect(wrapper).toBeTruthy()
    const chat = screen.getByTestId('cat-home-chat')
    expect(chat.getAttribute('data-cat-id')).toBe('cat-beta')
    expect(chat.getAttribute('data-full-bleed')).toBe('true')
    await waitFor(() => {
      expect(chat.getAttribute('data-display-name')).toBe('Beta Coder')
      expect(chat.getAttribute('data-model-label')).toBe('gpt-5')
      expect(chat.getAttribute('data-permission-mode')).toBe('controlled')
    })
    expect(screen.queryByText('Cats Workbench')).toBeNull()
    expect(screen.queryByTestId('cats-config-version')).toBeNull()
    expect(screen.queryByTestId('cats-tab-config')).toBeNull()
    expect(screen.queryByTestId('cats-tab-chat')).toBeNull()
    expect(screen.queryByTestId('sidebar-view-cats')).toBeNull()
    expect(screen.queryByTestId('cats-item-cat-beta')).toBeNull()
  })

  it('groupId routes directly to native full-screen CatGroupHomeChat', async () => {
    vi.mocked(catsApi.listCats).mockResolvedValue({ items: [], count: 0 })

    renderWorkbench({
      key: 2,
      view: 'groups',
      groupId: 'grp-research',
      title: 'Research Squad',
    })

    const wrapper = await screen.findByTestId('cats-fullbleed-group-chat')
    expect(wrapper).toBeTruthy()
    const group = screen.getByTestId('cat-group-home-chat')
    expect(group.getAttribute('data-group-id')).toBe('grp-research')
    expect(group.getAttribute('data-group-title')).toBe('Research Squad')
    expect(screen.queryByTestId('cat-groups-panel')).toBeNull()
    expect(screen.queryByTestId('group-create-form')).toBeNull()
    expect(screen.queryByTestId('group-relay-mode-bar')).toBeNull()
    expect(screen.queryByTestId('sidebar-view-groups')).toBeNull()
  })

  it('shows a minimal loading state while listCats is pending', async () => {
    let resolveList!: (value: { items: CatRecord[]; count: number }) => void
    vi.mocked(catsApi.listCats).mockReturnValue(
      new Promise(resolve => {
        resolveList = resolve
      })
    )

    renderWorkbench({ key: 3, view: 'cats' })

    const loading = await screen.findByTestId('cats-routing-loading')
    expect(loading.textContent).toContain('Loading cats')
    expect(screen.queryByTestId('cat-home-chat')).toBeNull()
    expect(screen.queryByText('Cats Workbench')).toBeNull()

    resolveList({ items: [makeCat()], count: 1 })
    await waitFor(() => expect(screen.getByTestId('cat-home-chat')).toBeTruthy())
    expect(screen.queryByTestId('cats-routing-loading')).toBeNull()
  })

  it('shows a redacted load error with Retry, then recovers into native chat', async () => {
    vi.mocked(catsApi.listCats)
      .mockRejectedValueOnce(new Error('Cats service unavailable (503) Bearer sk-secret-123456'))
      .mockResolvedValueOnce({ items: [makeCat()], count: 1 })

    renderWorkbench({ key: 4, view: 'cats' })

    const error = await screen.findByTestId('cats-load-error')
    expect(error.textContent).toContain('Cats service unavailable')
    expect(error.textContent).not.toContain('sk-secret-123456')
    expect(error.querySelector('svg')).toBeTruthy()
    const retry = screen.getByTestId('cats-sidecar-retry')
    expect(retry.textContent).toContain('Retry')
    expect(screen.queryByText('Cats Workbench')).toBeNull()

    fireEvent.click(retry)
    await waitFor(() => expect(screen.getByTestId('cat-home-chat')).toBeTruthy())
    expect(screen.queryByTestId('cats-load-error')).toBeNull()
    expect(catsApi.listCats).toHaveBeenCalledTimes(2)
  })

  it('zero-Cat state is minimal, opens NewCatModal, and create dispatches refresh + native chat event', async () => {
    const events: CustomEvent[] = []
    const onOpenChat = (event: Event) => events.push(event as CustomEvent)
    window.addEventListener('cats:open-cat-chat', onOpenChat)
    vi.mocked(catsApi.listCats)
      .mockResolvedValueOnce({ items: [], count: 0 })
      .mockResolvedValueOnce({ items: [makeCat({ cat_id: 'cat-new', display_name: 'New Cat' })], count: 1 })

    try {
      renderWorkbench({ key: 5, view: 'cats' })

      const empty = await screen.findByTestId('cats-empty-state')
      expect(empty.textContent).toContain('No Cats yet')
      expect(screen.queryByText('Cats Workbench')).toBeNull()
      expect(screen.queryByTestId('cats-item-cat-alpha')).toBeNull()
      expect(screen.queryByTestId('cats-sidecar-status')).toBeNull()

      fireEvent.click(screen.getByTestId('cats-empty-new-cat'))
      const modal = await screen.findByTestId('new-cat-modal')
      expect(modal.getAttribute('data-projects')).toContain('RNA Project')

      fireEvent.click(screen.getByTestId('new-cat-stub-create'))
      await waitFor(() => expect(events).toHaveLength(1))
      expect(events[0].detail).toEqual({ catId: 'cat-new', title: 'New Cat' })
      await waitFor(() => expect(catsApi.listCats).toHaveBeenCalledTimes(2))
      await waitFor(() => expect(screen.getByTestId('cat-home-chat')).toBeTruthy())
    } finally {
      window.removeEventListener('cats:open-cat-chat', onOpenChat)
    }
  })

  it('localizes the zero-Cat empty state in zh via useCatsText', async () => {
    localStorage.setItem('nexus_language', 'zh')
    vi.mocked(catsApi.listCats).mockResolvedValue({ items: [], count: 0 })

    renderWorkbench({ key: 51, view: 'cats' })

    const empty = await screen.findByTestId('cats-empty-state')
    expect(empty.textContent).toContain('还没有 Cat')
    expect(empty.textContent).toContain('+ 新建 Cat')
    expect(empty.textContent).not.toContain('No Cats yet')
  })

  it('openNewCat navigation target opens NewCatModal in the zero-Cat state', async () => {
    vi.mocked(catsApi.listCats).mockResolvedValue({ items: [], count: 0 })

    renderWorkbench({ key: 6, view: 'cats', openNewCat: true })

    await screen.findByTestId('cats-empty-state')
    await waitFor(() => expect(screen.getByTestId('new-cat-modal')).toBeTruthy())
    fireEvent.click(screen.getByTestId('new-cat-stub-close'))
    await waitFor(() => expect(screen.queryByTestId('new-cat-modal')).toBeNull())
  })

  it('legacy cats view without explicit target redirects to first active Cat via cats:open-cat-chat', async () => {
    const events: CustomEvent[] = []
    const onOpenChat = (event: Event) => events.push(event as CustomEvent)
    window.addEventListener('cats:open-cat-chat', onOpenChat)
    vi.mocked(catsApi.listCats).mockResolvedValue({
      items: [
        makeCat({ cat_id: 'cat-paused', display_name: 'Paused Cat', state: 'paused' }),
        makeCat({ cat_id: 'cat-active', display_name: 'Active Cat', state: 'active' }),
      ],
      count: 2,
    })

    try {
      renderWorkbench({ key: 7, view: 'cats' })

      await waitFor(() => expect(events).toHaveLength(1))
      expect(events[0].detail).toEqual({ catId: 'cat-active', title: 'Active Cat' })
      // The fallback branch renders native chat for the selected active Cat, not a 7-tab shell.
      const chat = await screen.findByTestId('cat-home-chat')
      expect(chat.getAttribute('data-cat-id')).toBe('cat-active')
      expect(screen.queryByText('Cats Workbench')).toBeNull()
      expect(screen.queryByTestId('cats-config-version')).toBeNull()
    } finally {
      window.removeEventListener('cats:open-cat-chat', onOpenChat)
    }
  })

  it('does not render retired Cats into legacy list and keeps redirect active-only', async () => {
    const events: CustomEvent[] = []
    const onOpenChat = (event: Event) => events.push(event as CustomEvent)
    window.addEventListener('cats:open-cat-chat', onOpenChat)
    vi.mocked(catsApi.listCats).mockResolvedValue({
      items: [makeCat({ cat_id: 'cat-retired', display_name: 'Retired', state: 'retired' })],
      count: 1,
    })

    try {
      renderWorkbench({ key: 8, view: 'cats' })
      await waitFor(() => expect(events).toHaveLength(1))
      expect(events[0].detail).toEqual({ catId: 'cat-retired', title: 'Retired' })
      expect(screen.getByTestId('cat-home-chat').getAttribute('data-cat-id')).toBe('cat-retired')
      expect(screen.queryByTestId('cats-item-cat-retired')).toBeNull()
    } finally {
      window.removeEventListener('cats:open-cat-chat', onOpenChat)
    }
  })
})