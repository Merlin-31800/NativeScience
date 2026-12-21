// @vitest-environment happy-dom
import React from 'react'
import { act, fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { BrowserAgentPane } from '../../src/renderer/src/workspace/pane-content/BrowserAgentPane'

type FrameListener = (frame: { data: string }) => void
type StateListener = (state: any) => void
type EventListener = (event: any) => void

function setup(initialState: any = { status: 'idle' }) {
  const frames = new Set<FrameListener>()
  const states = new Set<StateListener>()
  const events = new Set<EventListener>()
  const cancel = vi.fn(async () => true)
  const input = vi.fn(async () => undefined)
  const resume = vi.fn(async () => ({ runId: 'run-2' }))
  const navigate = vi.fn(async (url: string) => ({ url }))
  const setViewport = vi.fn(async () => undefined)
  const targets = vi.fn(async () => [
    { id: 't1', url: 'https://a.test', title: 'A', active: true },
    { id: 't2', url: 'https://b.test', title: 'B', active: false },
  ])
  const activateTarget = vi.fn(async () => undefined)
  const closeTarget = vi.fn(async () => undefined)
  const newTab = vi.fn(async () => ({ id: 't3' }))
  const listDownloads = vi.fn(async () => [
    { name: 'demo.txt', path: '/tmp/demo.txt', size: 1024, mtime: 1 },
  ])
  const pickUpload = vi.fn(async () => ({ name: 'demo.txt', size: 10 }))
  const openDownloads = vi.fn(async () => '/tmp')
  const setModel = vi.fn(async () => true)

  ;(window as any).electronAPI = {
    browser: {
      start: vi.fn(),
      cancel,
      input,
      state: async () => initialState,
      resume,
      navigate,
      targets,
      activateTarget,
      closeTarget,
      newTab,
      listDownloads,
      pickUpload,
      openDownloads,
      setModel,
      setViewport,
      reload: vi.fn(async () => undefined),
      goBack: vi.fn(async () => undefined),
      goForward: vi.fn(async () => undefined),
      shutdown: vi.fn(),
      onFrame: (callback: FrameListener) => {
        frames.add(callback)
        return () => frames.delete(callback)
      },
      onState: (callback: StateListener) => {
        states.add(callback)
        return () => states.delete(callback)
      },
      onEvent: (callback: EventListener) => {
        events.add(callback)
        return () => events.delete(callback)
      },
      onStarted: () => () => undefined,
    },
  }

  const utils = render(
    <BrowserAgentPane target={{ kind: 'browser_agent' }} active tabId="tab-1" />
  )

  const emitState = (state: any) => {
    for (const callback of states) callback(state)
  }
  const emitFrame = (frame: { data: string }) => {
    for (const callback of frames) callback(frame)
  }

  return {
    ...utils,
    cancel,
    input,
    resume,
    navigate,
    setViewport,
    targets,
    activateTarget,
    closeTarget,
    newTab,
    listDownloads,
    pickUpload,
    openDownloads,
    setModel,
    emitState,
    emitFrame,
  }
}

describe('BrowserAgentPane', () => {
  it('shows the idle state and the read-only footer', () => {
    setup()
    expect(screen.getByTestId('browser-agent-pane')).toBeTruthy()
    expect(screen.getByText(/等待 AI 开始操作/)).toBeTruthy()
    expect(screen.getByText('手动浏览')).toBeTruthy()
  })

  it('renders status/url and enables cancel while running', async () => {
    const { cancel, emitState } = setup()
    act(() => emitState({ status: 'running', url: 'https://example.com', title: 'Example' }))
    expect(screen.getByText('AI 正在操作')).toBeTruthy()
    expect(screen.getByDisplayValue('https://example.com')).toBeTruthy()

    fireEvent.click(screen.getByText('取消'))
    expect(cancel).toHaveBeenCalledTimes(1)
  })

  it('renders a frame and the result evidence', () => {
    const { emitFrame, emitState, input } = setup()
    act(() => emitFrame({ data: 'base64-frame' }))
    const image = screen.getByAltText('AI 浏览器画面')
    fireEvent.mouseDown(image)
    expect(document.activeElement).toBe(screen.getByTestId('browser-viewport'))

    act(() =>
      emitState({
        status: 'completed',
        runId: 'run-12345678',
        result: {
          status: 'completed',
          summary: '价格 399',
          evidence: [{ url: 'https://example.com', quote: '399' }],
        },
      })
    )
    expect(screen.getByText('价格 399')).toBeTruthy()
    expect(screen.getByText(/依据 1/)).toBeTruthy()
    expect(screen.getByText(/https:\/\/example.com/)).toBeTruthy()

    fireEvent.click(image)
    expect(input).toHaveBeenCalled()
  })

  it('shows a startup loader instead of a black about:blank frame', () => {
    const { emitFrame, emitState } = setup()
    act(() => {
      emitFrame({ data: 'base64-frame' })
      emitState({ status: 'starting', url: 'about:blank' })
    })
    expect(screen.getByText(/正在启动浏览器/)).toBeTruthy()
    expect(screen.queryByAltText('AI 浏览器画面')).toBeNull()
  })

  it('shows a handoff banner and resumes after the user acts', () => {
    const { emitState, resume } = setup()
    act(() =>
      emitState({
        status: 'waiting_user',
        handoff: { reason: 'LOGIN_REQUIRED', message: '页面要求登录，请在右侧完成登录后点“继续”。' },
      })
    )
    expect(screen.getAllByText(/页面要求登录/).length).toBeGreaterThan(0)
    fireEvent.click(screen.getByText('继续'))
    expect(resume).toHaveBeenCalledTimes(1)
  })

  it('does not replace a pending handoff page with the home page', async () => {
    const { navigate } = setup({
      status: 'waiting_user',
      url: 'https://login.test/signin',
      handoff: { reason: 'LOGIN_REQUIRED', message: '页面要求登录，请在右侧完成登录后点“继续”。' },
    })
    expect(await screen.findByText(/页面要求登录/)).toBeTruthy()
    expect(navigate).not.toHaveBeenCalled()
  })


  it('locks manual control while an approved plan is executing', () => {
    const { emitFrame, emitState, input } = setup()
    act(() => {
      emitFrame({ data: 'base64-frame' })
      emitState({ status: 'completed', planRunning: true })
    })
    expect(screen.getByText('正在执行已批准计划')).toBeTruthy()
    fireEvent.click(screen.getByAltText('AI 浏览器画面'))
    expect(input).not.toHaveBeenCalled()
  })

  it('shows browser tabs and switches/closes them', async () => {
    const { activateTarget, closeTarget, newTab } = setup()
    expect(await screen.findByTestId('browser-tab-strip')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'B' }))
    expect(activateTarget).toHaveBeenCalledWith('t2')
    fireEvent.click(screen.getByTestId('browser-tab-close-t2'))
    expect(closeTarget).toHaveBeenCalledWith('t2')
    fireEvent.click(screen.getByTestId('browser-new-tab'))
    expect(newTab).toHaveBeenCalled()
  })

  it('opens the downloads panel and uploads through the picker', async () => {
    const { listDownloads, pickUpload } = setup()
    fireEvent.click(screen.getByTestId('browser-downloads-button'))
    expect(await screen.findByTestId('browser-downloads-panel')).toBeTruthy()
    expect(await screen.findByText('demo.txt')).toBeTruthy()
    expect(listDownloads).toHaveBeenCalled()
    fireEvent.click(screen.getByTestId('browser-upload-button'))
    expect(pickUpload).toHaveBeenCalled()
  })
})
