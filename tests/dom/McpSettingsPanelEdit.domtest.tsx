// @vitest-environment happy-dom
import React from 'react'
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { render, fireEvent, waitFor, cleanup, screen } from '@testing-library/react'
import { McpSettingsPanel } from '../../src/renderer/src/components/McpSettingsPanel'
import type { McpServersOverview } from '@shared/types'

type Status = McpServersOverview['statuses'][number]

/**
 * P1 回归：编辑已有 MCP Server 时不得因表单空默认值覆盖未展示字段。
 * 覆盖 stdio（args/env/cwd/timeoutMs/alwaysLoad/enabled）、http（headers/timeoutMs）、
 * stdio -> http 类型切换不残留 stdio 字段、以及 server.config 缺失时的优雅降级。
 */
function setupApi(statuses: Status[]) {
  const overview: McpServersOverview = { statuses, diagnostics: [] }
  const listMcpServers = vi.fn(async () => overview)
  const saveMcpServerConfig = vi.fn(async (_input: { name: string; scope: 'project' | 'user'; config: Record<string, unknown> }) => ({ ok: true, applied: [] }))
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: { listMcpServers, saveMcpServerConfig },
  })
  return { listMcpServers, saveMcpServerConfig }
}

function savedPayload(save: ReturnType<typeof vi.fn>) {
  return (save.mock.calls[0] as unknown[])[0] as { name: string; scope: 'project' | 'user'; config: Record<string, unknown> }
}

describe('McpSettingsPanel edit round-trip', () => {
  beforeEach(() => {
    localStorage.setItem('nexus_language', 'zh')
  })
  afterEach(() => {
    cleanup()
    localStorage.removeItem('nexus_language')
    vi.restoreAllMocks()
  })

  it('stdio: 回填 args/env/cwd/timeoutMs/alwaysLoad/enabled，保存不丢字段', async () => {
    const api = setupApi([
      {
        name: 'github',
        scope: 'project',
        type: 'stdio',
        status: 'disabled',
        toolCount: 0,
        config: {
          command: 'npx',
          args: ['-y', '@modelcontextprotocol/server-github'],
          env: { GITHUB_TOKEN: 'ghp_test_123', NODE_ENV: 'production' },
          cwd: 'D:\\work\\mcp-server',
          alwaysLoad: true,
          enabled: false,
          timeoutMs: 30000,
        },
      },
    ])
    render(<McpSettingsPanel />)
    await waitFor(() => expect(screen.getByText('github')).toBeTruthy())

    fireEvent.click(screen.getByTitle('编辑'))

    expect((screen.getByLabelText('命令') as HTMLInputElement).value).toBe('npx')
    expect((screen.getByLabelText('参数（每行一个）') as HTMLTextAreaElement).value).toBe('-y\n@modelcontextprotocol/server-github')
    expect((screen.getByLabelText('环境变量（KEY=VALUE，每行一个）') as HTMLTextAreaElement).value).toBe('GITHUB_TOKEN=ghp_test_123\nNODE_ENV=production')
    expect((screen.getByLabelText('cwd') as HTMLInputElement).value).toBe('D:\\work\\mcp-server')
    expect((screen.getByLabelText('超时（毫秒）') as HTMLInputElement).value).toBe('30000')
    const [alwaysLoad, enabled] = screen.getAllByRole('checkbox') as HTMLInputElement[]
    expect(alwaysLoad.checked).toBe(true)
    expect(enabled.checked).toBe(false)

    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    await waitFor(() => expect(api.saveMcpServerConfig).toHaveBeenCalledTimes(1))

    expect(api.saveMcpServerConfig).toHaveBeenCalledWith({
      name: 'github',
      scope: 'project',
      config: {
        type: 'stdio',
        command: 'npx',
        args: ['-y', '@modelcontextprotocol/server-github'],
        env: { GITHUB_TOKEN: 'ghp_test_123', NODE_ENV: 'production' },
        cwd: 'D:\\work\\mcp-server',
        alwaysLoad: true,
        enabled: false,
        timeoutMs: 30000,
      },
    })
  })

  it('http: 回填 url/headers/timeoutMs/alwaysLoad，保存不丢字段', async () => {
    const headers = { Authorization: 'Bearer secret-token', 'X-Tenant': 'acme' }
    const api = setupApi([
      {
        name: 'remote-docs',
        scope: 'user',
        type: 'http',
        status: 'connected',
        toolCount: 4,
        config: {
          url: 'https://mcp.example.com/mcp',
          headers,
          alwaysLoad: true,
          timeoutMs: 15000,
        },
      },
    ])
    render(<McpSettingsPanel />)
    await waitFor(() => expect(screen.getByText('remote-docs')).toBeTruthy())

    fireEvent.click(screen.getByTitle('编辑'))

    expect((screen.getByLabelText('服务地址 URL') as HTMLInputElement).value).toBe('https://mcp.example.com/mcp')
    expect(JSON.parse((screen.getByLabelText('请求头（JSON）') as HTMLTextAreaElement).value)).toEqual(headers)
    expect((screen.getByLabelText('超时（毫秒）') as HTMLInputElement).value).toBe('15000')
    const [alwaysLoad, enabled] = screen.getAllByRole('checkbox') as HTMLInputElement[]
    expect(alwaysLoad.checked).toBe(true)
    expect(enabled.checked).toBe(true)

    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    await waitFor(() => expect(api.saveMcpServerConfig).toHaveBeenCalledTimes(1))

    expect(api.saveMcpServerConfig).toHaveBeenCalledWith({
      name: 'remote-docs',
      scope: 'user',
      config: {
        type: 'http',
        url: 'https://mcp.example.com/mcp',
        headers,
        alwaysLoad: true,
        timeoutMs: 15000,
      },
    })
  })

  it('stdio -> http：不残留 cwd/command/args/env，公共字段保留', async () => {
    const api = setupApi([
      {
        name: 'local-tools',
        scope: 'project',
        type: 'stdio',
        status: 'connected',
        toolCount: 1,
        config: {
          command: 'node',
          args: ['server.js', '--port', '3100'],
          env: { API_KEY: 'k-1' },
          cwd: '/srv/mcp',
          alwaysLoad: true,
          timeoutMs: 30000,
        },
      },
    ])
    render(<McpSettingsPanel />)
    await waitFor(() => expect(screen.getByText('local-tools')).toBeTruthy())

    fireEvent.click(screen.getByTitle('编辑'))
    expect((screen.getByLabelText('cwd') as HTMLInputElement).value).toBe('/srv/mcp')

    fireEvent.change(screen.getByLabelText('传输类型'), { target: { value: 'http' } })

    // 切换后 stdio 专属输入已从表单移除，状态也被清空
    expect(screen.queryByLabelText('cwd')).toBeNull()
    expect(screen.queryByLabelText('命令')).toBeNull()
    expect(screen.queryByLabelText('参数（每行一个）')).toBeNull()
    expect(screen.queryByLabelText('环境变量（KEY=VALUE，每行一个）')).toBeNull()

    fireEvent.change(screen.getByLabelText('服务地址 URL'), { target: { value: 'https://remote.example.com/mcp' } })
    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    await waitFor(() => expect(api.saveMcpServerConfig).toHaveBeenCalledTimes(1))

    const payload = savedPayload(api.saveMcpServerConfig)
    expect(payload).toEqual({
      name: 'local-tools',
      scope: 'project',
      config: {
        type: 'http',
        url: 'https://remote.example.com/mcp',
        alwaysLoad: true,
        timeoutMs: 30000,
      },
    })
    for (const stdioKey of ['cwd', 'command', 'args', 'env']) {
      expect(payload.config).not.toHaveProperty(stdioKey)
    }
  })

  it('server.config 缺失时优雅降级为空默认值，仍可正常保存', async () => {
    const api = setupApi([
      // 旧版状态源 / 无效配置：概览条目不携带 config
      { name: 'legacy', scope: 'user', type: 'stdio', status: 'connected', toolCount: 2 },
    ])
    render(<McpSettingsPanel />)
    await waitFor(() => expect(screen.getByText('legacy')).toBeTruthy())

    fireEvent.click(screen.getByTitle('编辑'))

    expect((screen.getByLabelText('命令') as HTMLInputElement).value).toBe('')
    expect((screen.getByLabelText('参数（每行一个）') as HTMLTextAreaElement).value).toBe('')
    expect((screen.getByLabelText('环境变量（KEY=VALUE，每行一个）') as HTMLTextAreaElement).value).toBe('')
    expect((screen.getByLabelText('cwd') as HTMLInputElement).value).toBe('')
    expect((screen.getByLabelText('超时（毫秒）') as HTMLInputElement).value).toBe('')
    const [alwaysLoad, enabled] = screen.getAllByRole('checkbox') as HTMLInputElement[]
    expect(alwaysLoad.checked).toBe(false)
    expect(enabled.checked).toBe(true)

    fireEvent.change(screen.getByLabelText('命令'), { target: { value: 'node' } })
    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    await waitFor(() => expect(api.saveMcpServerConfig).toHaveBeenCalledTimes(1))

    expect(api.saveMcpServerConfig).toHaveBeenCalledWith({
      name: 'legacy',
      scope: 'user',
      config: { type: 'stdio', command: 'node' },
    })
  })
})