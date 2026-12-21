// @vitest-environment happy-dom
import { expect, it, vi } from 'vitest'
import { ipcRenderer } from 'electron'
import '../../src/preload/index'

vi.mock('electron', () => ({ ipcRenderer: { invoke: vi.fn() }, webFrame: {}, contextBridge: {} }))

it.each(['A', null, undefined])('forwards the submission scope %s through the desktop bridge', async workspaceId => {
  const attachments = [{ id: 'image', type: 'image' as const, name: 'screenshot.png' }]
  await window.electronAPI.sendMessage('prompt', 'C:/research', 'chat-a', 'display', attachments, workspaceId)
  expect(ipcRenderer.invoke).toHaveBeenLastCalledWith('agent:send-message', 'prompt', 'C:/research', 'chat-a', 'display', attachments, workspaceId)
})
