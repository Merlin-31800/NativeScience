import { useState } from 'react'
import { beforeEach, describe, it, expect, vi } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { makeCodexProvider, normalizeDesktopConfig } from '@shared/modelSettings'
import { ModelProviderSection } from '../../../../src/renderer/src/components/ModelProviderSection'
import { ModelSelector } from '../../../../src/renderer/src/components/ModelSelector'

const previous = {
  id: 'other',
  name: 'Existing',
  enabled: true,
  baseURL: 'https://example.invalid',
  apiKey: 'fixture',
  apiFormat: 'chat_completions' as const,
  models: [{ id: 'shared', name: 'Previous', enabled: true }],
}
const account = { signedIn: true, models: ['alpha', 'shared', 'alpha'], defaultModel: 'shared' }
const bridge = { codexAccount: vi.fn(), testProviderConnectivity: vi.fn(), switchModel: vi.fn() }
const save = vi.fn()
const select = vi.fn()
function Settings() {
  const [config, setConfig] = useState(
    normalizeDesktopConfig({ providers: [previous], activeProviderId: 'other', activeModelId: 'shared' }),
  )
  return (
    <ModelProviderSection
      config={config}
      status=""
      reload={async () => {}}
      save={async (input) => {
        const next = normalizeDesktopConfig(input)
        save(next)
        setConfig(next)
      }}
    />
  )
}
const click = (name: string) => fireEvent.click(screen.getByRole('button', { name }))
const toggle = () => screen.getByRole('switch', { name: '启用供应商' })

describe('Codex ChatGPT model settings and primary chat', () => {
  beforeEach(() => {
    vi.resetAllMocks()
    bridge.codexAccount.mockResolvedValue(account)
    bridge.switchModel.mockResolvedValue(true)
    Object.defineProperty(window, 'electronAPI', { configurable: true, value: bridge })
  })
  it('loads models only on demand and enables without replacing an existing selection', async () => {
    render(<Settings />)
    expect(bridge.codexAccount).not.toHaveBeenCalled()
    expect(document.querySelector('option[value=codex_app_server]')).toBeNull()
    click(makeCodexProvider().name)
    await screen.findByText('ChatGPT 已登录')
    expect(screen.queryByLabelText('API Key')).toBeNull()
    expect(screen.queryByLabelText('Base URL')).toBeNull()
    expect(screen.getAllByText('alpha')).toHaveLength(1)
    expect(toggle().getAttribute('aria-checked')).toBe('false')
    expect(save).not.toHaveBeenCalled()
    fireEvent.click(toggle())
    await waitFor(() => expect(toggle().hasAttribute('disabled')).toBe(false))
    const saved = save.mock.calls[0][0]
    expect(saved.activeProviderId).toBe('other')
    expect(saved.providers[0]).toEqual(previous)
    expect(saved.providers[1]).toEqual({
      ...makeCodexProvider(),
      enabled: true,
      models: ['shared', 'alpha'].map((id) => ({ id, name: id, enabled: true })),
    })
    click('使用 alpha')
    await waitFor(() => expect(toggle().hasAttribute('disabled')).toBe(false))
    expect(save.mock.calls.at(-1)[0]).toMatchObject({
      activeProviderId: 'codex',
      activeModelId: 'alpha',
      apiKey: '',
      baseURL: '',
    })
    expect(bridge.testProviderConnectivity).not.toHaveBeenCalled()
  })
  it('does not expose raw IPC errors or enable a signed-out account and supports retry', async () => {
    bridge.codexAccount
      .mockRejectedValueOnce(new Error('private raw diagnostic'))
      .mockResolvedValueOnce({ signedIn: false, models: ['bad'] })
    render(<Settings />)
    click(makeCodexProvider().name)
    await screen.findByText(/无法检查/)
    expect(document.body.textContent).not.toContain('private raw diagnostic')
    click('刷新模型')
    await screen.findByText('codex login')
    expect(toggle().hasAttribute('disabled')).toBe(true)
    expect(screen.queryByText('bad')).toBeNull()
    click('刷新模型')
    await screen.findByText('alpha')
    expect(save).not.toHaveBeenCalled()
  })
  it('reports an empty catalog and leaves existing choices untouched on refresh', async () => {
    bridge.codexAccount.mockResolvedValueOnce({ ...account, models: [] })
    render(<Settings />)
    click('添加供应商')
    fireEvent.click(screen.getAllByText(makeCodexProvider().name).at(-1)!)
    await screen.findByText(/暂无可用模型/)
    expect(toggle().hasAttribute('disabled')).toBe(true)
    click('刷新模型')
    await screen.findByText('alpha')
    click('使用 alpha')
    await waitFor(() => expect(toggle().hasAttribute('disabled')).toBe(false))
    bridge.codexAccount.mockResolvedValueOnce({ ...account, models: ['beta'] })
    click('刷新模型')
    await screen.findByText(/当前模型不在/)
    expect(save).toHaveBeenCalledTimes(1)
    expect(screen.queryByText('更新聊天列表')).toBeNull()
    click('使用 beta')
    await waitFor(() => expect(toggle().hasAttribute('disabled')).toBe(false))
    expect(save.mock.calls.at(-1)[0]).toMatchObject({ activeProviderId: 'codex', activeModelId: 'beta' })
  })
  it('routes the selected model with the account id when another provider has the same model', async () => {
    const codex = {
      ...makeCodexProvider(),
      enabled: true,
      models: ['alpha', 'shared'].map((id) => ({ id, name: id, enabled: true })),
    }
    render(
      <ModelSelector
        providers={[previous, codex]}
        currentProviderId="codex"
        currentModelId="alpha"
        onModelChange={select}
      />,
    )
    fireEvent.click(screen.getByTestId('model-selector-trigger'))
    await screen.findByText(codex.name)
    fireEvent.click(screen.getByText('shared'))
    await waitFor(() => expect(select).toHaveBeenCalledWith('shared', 'codex'))
    expect(bridge.switchModel).toHaveBeenCalledWith('shared', 'codex')
  })
})
