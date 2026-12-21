// @vitest-environment happy-dom
/**
 * P2-3:
 * 1) AgentHostClient.isStopping + listSessionsGuarded (session:list shutdown race)
 * 2) App.tsx startup lazy workspace resolution + single listSessions(folder) per boot round
 */
import React from 'react'
import { EventEmitter } from 'node:events'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, cleanup, waitFor } from '@testing-library/react'

// —— Stub App's heavy child surfaces so the startup effect can be exercised in happy-dom ——
vi.mock('../../src/renderer/src/components/DesktopTitlebar', () => ({ DesktopTitlebar: () => null }))
vi.mock('../../src/renderer/src/components/BrowserDock', () => ({ BrowserDock: () => null }))
vi.mock('../../src/renderer/src/components/Sidebar', () => ({ Sidebar: () => null }))
vi.mock('../../src/renderer/src/components/TerminalView', () => ({ TerminalView: () => null }))
vi.mock('../../src/renderer/src/components/SettingsModal', () => ({ SettingsModal: () => null }))
vi.mock('../../src/renderer/src/components/ArtifactsModal', () => ({ ArtifactsModal: () => null }))
vi.mock('../../src/renderer/src/components/ArtifactsGalleryView', () => ({ ArtifactsGalleryView: () => null }))
vi.mock('../../src/renderer/src/components/ScheduledTasksView', () => ({ ScheduledTasksView: () => null }))
vi.mock('../../src/renderer/src/components/SubagentsView', () => ({ SubagentsView: () => null }))
vi.mock('../../src/renderer/src/components/WordWorkbenchView', () => ({ WordWorkbenchView: () => null }))
vi.mock('../../src/renderer/src/components/LibraryView', () => ({ LibraryView: () => null }))
vi.mock('../../src/renderer/src/components/cats', () => ({ CatsWorkbench: () => null }))
vi.mock('../../src/renderer/src/components/RightAuxiliaryBar', () => ({ RightAuxiliaryBar: () => null }))
vi.mock('../../src/renderer/src/components/ArtifactCanvas', () => ({ ArtifactCanvas: () => null }))
vi.mock('../../src/renderer/src/components/word/components/toast', () => ({ ToastHost: () => null }))
vi.mock('../../src/renderer/src/components/word/components/toast-bus', () => ({ showToast: vi.fn() }))
vi.mock('../../src/renderer/src/workspace/SplitRenderer', () => ({ SplitRenderer: () => null }))
vi.mock('../../src/renderer/src/workspace/pane-content', () => ({ registerBuiltinTabs: vi.fn() }))
vi.mock('../../src/renderer/src/workspace/WorkspaceDnd', () => ({
  WorkspaceDnd: ({ children }: { children?: React.ReactNode }) => children ?? null,
  SidebarDropZone: ({ children }: { children?: React.ReactNode }) => children ?? null,
}))
vi.mock('../../src/renderer/src/utils/perfProbe', () => ({
  installFrameProbe: vi.fn(() => ({})),
  uninstallFrameProbe: vi.fn(),
}))

import {
  AgentHostClient,
  listSessionsGuarded,
  type HostFork,
} from '../../src/main/host/AgentHostClient'
import type { HostInit } from '../../src/shared/agentHostProtocol'
import type { UtilityProcess } from 'electron'
import type { WorkspaceCatalog } from '../../src/shared/workspaceCatalog'
import App from '../../src/renderer/src/App'
import { useLayoutStore } from '../../src/renderer/src/workspace/layout-store'
import { useWorkspaceCatalog } from '../../src/renderer/src/stores/workspaceCatalog'

// ---------------------------------------------------------------------------
// 1) session:list shutdown race
// ---------------------------------------------------------------------------

type FakeResponse = { result?: unknown } | { error: { code: string; message: string } }

class FakeHostChild extends EventEmitter {
  killed = false
  posted: any[] = []
  constructor(private responder: (message: any) => FakeResponse | undefined) {
    super()
    setImmediate(() => this.emit('spawn'))
  }
  postMessage(message: any): void {
    this.posted.push(message)
    if (message?.type !== 'request') return
    const response = this.responder(message)
    if (!response) return
    queueMicrotask(() => {
      this.emit('message', {
        type: 'response',
        hostEpoch: message.hostEpoch,
        requestId: message.requestId,
        ...response,
      })
    })
  }
  kill(): void {
    this.killed = true
  }
}

function makeClient(forkHost: HostFork) {
  const init: HostInit = { sessionDir: 'x', indexDir: 'x', workspaceRoot: 'x', providerConfig: {} as any }
  return new AgentHostClient('agent-host.js', init, () => {}, forkHost)
}

async function waitForPosted(child: FakeHostChild, method: string): Promise<void> {
  await waitFor(() => {
    expect(child.posted.some(m => m?.type === 'request' && m.method === method)).toBe(true)
  })
}

describe('P2-3 AgentHostClient shutdown guard (session:list)', () => {
  it('(a) returns [] without touching the host once shutdown() has started (isStopping() === true)', async () => {
    const child = new FakeHostChild(message => {
      if (message.method === 'init') return { result: { ready: true } }
      if (message.method === 'desktop.snapshot') return { result: { ok: true } }
      if (message.method === 'shutdown') return { result: { ok: true } }
      return undefined
    })
    const client = makeClient(() => child as unknown as UtilityProcess)
    await client.ensureStarted()
    expect(client.isStopping()).toBe(false)

    const shutdownPromise = client.shutdown()
    expect(client.isStopping()).toBe(true)

    const sessions = await listSessionsGuarded(client, 'D:\\repo', 'ws-1')
    expect(sessions).toEqual([])
    expect(child.posted.some(m => m.method === 'session.list')).toBe(false)

    await shutdownPromise
    expect(child.killed).toBe(true)
  })

  it('(b) returns [] when an in-flight session:list is rejected by exit during shutdown', async () => {
    const child = new FakeHostChild(message => {
      if (message.method === 'init') return { result: { ready: true } }
      if (message.method === 'desktop.snapshot') return { result: { ok: true } }
      // session.list and shutdown stay pending until the host exits
      return undefined
    })
    const client = makeClient(() => child as unknown as UtilityProcess)
    await client.ensureStarted()

    const listPromise = listSessionsGuarded(client, 'D:\\repo')
    await waitForPosted(child, 'session.list')
    expect(client.isStopping()).toBe(false)

    const shutdownPromise = client.shutdown()
    expect(client.isStopping()).toBe(true)
    // Attach handler immediately: shutdown's own pending call is rejected by the same exit.
    const shutdownOutcome = shutdownPromise.catch(err => err)
    await waitForPosted(child, 'shutdown')
    child.emit('exit', 0)

    await expect(listPromise).resolves.toEqual([])
    const shutdownError = await shutdownOutcome
    expect(shutdownError).toBeInstanceOf(Error)
    expect((shutdownError as Error).message).toBe('Agent Host exited (0)')
  })

  it('(c) rethrows real runtime errors while the supervisor is not stopping', async () => {
    const child = new FakeHostChild(message => {
      if (message.method === 'init') return { result: { ready: true } }
      if (message.method === 'desktop.snapshot') return { result: { ok: true } }
      if (message.method === 'session.list') {
        return { error: { code: 'HOST_ERROR', message: 'session.list failed: storage offline' } }
      }
      return undefined
    })
    const client = makeClient(() => child as unknown as UtilityProcess)
    await client.ensureStarted()
    expect(client.isStopping()).toBe(false)

    await expect(listSessionsGuarded(client, 'D:\\repo')).rejects.toThrow('session.list failed: storage offline')
    await client.forceStop()
  })

  it('silently returns [] when the error explicitly reports the supervisor is shutting down', async () => {
    const fakeHost = {
      isStopping: () => false,
      ensureStarted: async () => {
        throw new Error('Agent Host supervisor is shutting down')
      },
      call: vi.fn(),
    }
    await expect(listSessionsGuarded(fakeHost as any, 'D:\\repo')).resolves.toEqual([])
    expect(fakeHost.call).not.toHaveBeenCalled()
  })
})

// ---------------------------------------------------------------------------
// 2) App.tsx startup lazy init
// ---------------------------------------------------------------------------

const REQUESTS_CATALOG: WorkspaceCatalog = {
  hostId: 'host-1',
  projects: [
    { id: 'proj-1', root: 'D:\\repo', name: 'Repo', projectKey: 'repo-key', createdAt: 1 },
  ],
  workspaces: [
    { id: 'ws-1', projectId: 'proj-1', path: 'D:\\repo', name: 'Repo', createdAt: 1, isolation: 'local' },
  ],
  sessionWorkspaces: {},
}

function makeStartupApi(overrides: Record<string, unknown> = {}) {
  return {
    workspaceCatalog: vi.fn().mockResolvedValue(REQUESTS_CATALOG),
    getCurrentWorkspace: vi.fn().mockResolvedValue('D:\\default-ws'),
    activateWorkspace: vi.fn().mockResolvedValue('D:\\repo'),
    listSessions: vi.fn().mockResolvedValue([{ id: 'sess-1', title: 'Existing', messageCount: 2 }]),
    createSession: vi.fn().mockResolvedValue({ id: 'sess-new' }),
    readWorkspaceFiles: vi.fn().mockResolvedValue([]),
    getProviderConfig: vi.fn().mockResolvedValue(null),
    setPermissionMode: vi.fn(),
    ...overrides,
  }
}

const FRESH_LAYOUT = JSON.parse(JSON.stringify(useLayoutStore.getState().layout))

describe('P2-3 App.tsx startup lazy workspace/session initialization', () => {
  beforeEach(() => {
    localStorage.clear()
    useLayoutStore.setState({
      hydrated: true,
      workspaceId: null,
      layout: JSON.parse(JSON.stringify(FRESH_LAYOUT)),
      layoutKey: 'nexus_workspace_layout',
    })
    useWorkspaceCatalog.setState({ catalog: null, activeWorkspaceId: null, refreshFailed: false })
  })

  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
  })

  it('restored active workspace hit: never calls getCurrentWorkspace, activates restored and lists its sessions once', async () => {
    localStorage.setItem('nexus_workspace_selection:host-1', 'ws-1')
    const api = makeStartupApi({
      activateWorkspace: vi.fn().mockResolvedValue('D:\\repo'),
      listSessions: vi.fn().mockResolvedValue([{ id: 'sess-restored', title: 'Restored', messageCount: 3 }]),
    })
    ;(window as any).electronAPI = api

    render(<App />)

    await waitFor(() => expect(api.activateWorkspace).toHaveBeenCalledWith('ws-1'))
    await waitFor(() =>
      expect(api.listSessions).toHaveBeenCalledWith('D:\\repo', 'ws-1')
    )
    // Give any (incorrect) eager default-workspace request a chance to run before asserting.
    await new Promise(resolve => setTimeout(resolve, 30))

    expect(api.getCurrentWorkspace).toHaveBeenCalledTimes(0)
    expect(api.activateWorkspace).toHaveBeenCalledTimes(1)
    expect(api.listSessions).toHaveBeenCalledTimes(1)
    expect(api.listSessions).toHaveBeenCalledWith('D:\\repo', 'ws-1')
  })

  it('default path with no active workspace: calls getCurrentWorkspace lazily and listSessions(folder) at most once', async () => {
    // No persisted selection → workspaceCatalog receive() leaves activeWorkspaceId null.
    const api = makeStartupApi({
      getCurrentWorkspace: vi.fn().mockResolvedValue('D:\\default-ws'),
      listSessions: vi.fn().mockResolvedValue([{ id: 'sess-1', title: 'Existing', messageCount: 2 }]),
    })
    ;(window as any).electronAPI = api

    render(<App />)

    await waitFor(() => expect(api.getCurrentWorkspace).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(api.listSessions).toHaveBeenCalledWith('D:\\default-ws'))
    // Allow the landing-page step (which used to issue a second listSessions) to finish.
    await new Promise(resolve => setTimeout(resolve, 30))

    expect(api.activateWorkspace).not.toHaveBeenCalled()
    expect(api.listSessions).toHaveBeenCalledTimes(1)
    expect(api.listSessions).toHaveBeenCalledWith('D:\\default-ws')
  })

  it('default path when no sessions exist: reuses the created blank session without a second listSessions', async () => {
    const api = makeStartupApi({
      getCurrentWorkspace: vi.fn().mockResolvedValue('D:\\default-ws'),
      listSessions: vi.fn().mockResolvedValue([]),
      createSession: vi.fn().mockResolvedValue({ id: 'sess-blank' }),
    })
    ;(window as any).electronAPI = api

    render(<App />)

    await waitFor(() => expect(api.createSession).toHaveBeenCalledWith('New Conversation', 'D:\\default-ws'))
    await new Promise(resolve => setTimeout(resolve, 30))

    expect(api.listSessions).toHaveBeenCalledTimes(1)
    expect(api.listSessions).toHaveBeenCalledWith('D:\\default-ws')
  })
})