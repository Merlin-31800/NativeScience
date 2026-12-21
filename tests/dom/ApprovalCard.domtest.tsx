// @vitest-environment happy-dom
/**
 * 审批卡交互测试（对应 Codex 风格编号列表改造）：
 * - 默认选中第 1 项（允许），确认即批准
 * - 非法 JSON 参数编辑必须拦截批准（不得发出 onRespond）
 * - 编辑后批准 → onRespond 携带 updatedInput
 * - 未改动参数 → 不发送 updatedInput（不误标 userModified）
 * - 「告诉模型」流程带理由拒绝
 * - 键盘 ↑↓ + Enter 可完成选择与确认
 */
import React from 'react'
import { describe, it, expect, vi } from 'vitest'
import { render, fireEvent, screen } from '@testing-library/react'
import { ApprovalCard } from '../../src/renderer/src/components/ApprovalCard'
import { ApprovalRequest } from '../../src/shared/types'

const baseRequest: ApprovalRequest = {
  id: 'req_1',
  toolCallId: 'call_1',
  toolName: 'run_command',
  arguments: { command: 'echo original' },
  promptMessage: 'Tool "run_command" requires your authorization.',
  timestamp: Date.now(),
}

function setup(request: ApprovalRequest = baseRequest) {
  const onRespond = vi.fn()
  const utils = render(<ApprovalCard request={request} onRespond={onRespond} lang="en" />)
  return { onRespond, ...utils }
}

describe('ApprovalCard — 编号选项与审批', () => {
  it('默认选中「允许」；点确认 → onRespond(true) 且无 updatedInput', () => {
    const { onRespond } = setup()
    fireEvent.click(screen.getByTestId('approval-confirm'))
    expect(onRespond).toHaveBeenCalledTimes(1)
    expect(onRespond).toHaveBeenCalledWith(true, undefined, undefined)
  })

  it('渲染编号列表：允许 / 拒绝 / 告诉模型，并用第一人称描述意图', () => {
    setup()
    expect(screen.getByTestId('approval-option-allow')).toBeTruthy()
    expect(screen.getByTestId('approval-option-deny')).toBeTruthy()
    expect(screen.getByTestId('approval-option-tell')).toBeTruthy()
    // 文案改为第一人称「我」，不再出现 Claude
    expect(screen.getByText('I need to run this command:')).toBeTruthy()
    expect(screen.queryByText(/Claude wants to run command/)).toBeNull()
  })

  it('负向：编辑为非法 JSON → 批准被拦截，显示错误，不触发 onRespond', () => {
    const { onRespond } = setup()
    fireEvent.click(screen.getByText('Edit parameters'))

    const textarea = screen.getByRole('textbox') as HTMLTextAreaElement
    fireEvent.change(textarea, { target: { value: '{broken json' } })
    fireEvent.click(screen.getByTestId('approval-confirm'))

    expect(screen.getByText(/Invalid JSON/)).toBeTruthy()
    expect(onRespond).not.toHaveBeenCalled()
  })

  it('负向：编辑为非对象 JSON（数组/字面量）→ 同样拦截', () => {
    const { onRespond } = setup()
    fireEvent.click(screen.getByText('Edit parameters'))
    const textarea = screen.getByRole('textbox')
    for (const bad of ['[1,2]', '"string"', '42']) {
      fireEvent.change(textarea, { target: { value: bad } })
      fireEvent.click(screen.getByTestId('approval-confirm'))
      expect(onRespond).not.toHaveBeenCalled()
    }
  })

  it('编辑参数并批准 → onRespond 携带修改后的 updatedInput', () => {
    const { onRespond } = setup()
    fireEvent.click(screen.getByText('Edit parameters'))
    const textarea = screen.getByRole('textbox')
    fireEvent.change(textarea, { target: { value: '{"command": "echo edited-by-user"}' } })
    fireEvent.click(screen.getByTestId('approval-confirm'))

    expect(onRespond).toHaveBeenCalledTimes(1)
    const [approved, reason, updatedInput] = onRespond.mock.calls[0]
    expect(approved).toBe(true)
    expect(reason).toBeUndefined()
    expect(updatedInput).toEqual({ command: 'echo edited-by-user' })
  })

  it('打开编辑器但未改动 → 批准不发送 updatedInput（不得误标 userModified）', () => {
    const { onRespond } = setup()
    fireEvent.click(screen.getByText('Edit parameters'))
    fireEvent.click(screen.getByTestId('approval-confirm'))
    expect(onRespond).toHaveBeenCalledWith(true, undefined, undefined)
  })

  it('告诉模型流程：选择该项 → 输入理由 → 确认携带理由拒绝', () => {
    const { onRespond } = setup()
    fireEvent.click(screen.getByTestId('approval-option-tell'))
    const input = screen.getByPlaceholderText(/what should I do instead/)
    fireEvent.change(input, { target: { value: 'Use pnpm instead' } })
    fireEvent.click(screen.getByTestId('approval-confirm'))
    expect(onRespond).toHaveBeenCalledWith(false, 'Use pnpm instead')
  })

  it('拒绝选项：确认后以拒绝响应（无理由）', () => {
    const { onRespond } = setup()
    fireEvent.click(screen.getByTestId('approval-option-deny'))
    fireEvent.click(screen.getByTestId('approval-confirm'))
    expect(onRespond).toHaveBeenCalledWith(false, undefined)
  })

  it('键盘导航：↓ 移到第 2 项（拒绝），Enter 触发拒绝', () => {
    const { onRespond } = setup()
    fireEvent.keyDown(window, { key: 'ArrowDown' })
    fireEvent.keyDown(window, { key: 'Enter' })
    expect(onRespond).toHaveBeenCalledWith(false, undefined)
  })

  it('键盘导航：Esc 忽略（拒绝）', () => {
    const { onRespond } = setup()
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(onRespond).toHaveBeenCalledWith(false)
  })
})

describe('ApprovalCard — 文件变更摘要', () => {
  const writeRequest: ApprovalRequest = {
    ...baseRequest,
    id: 'req_write',
    toolName: 'Write',
    arguments: { file_path: 'todo/src/server.ts', content: 'a\nb\nc' }
  }

  const editRequest: ApprovalRequest = {
    ...baseRequest,
    id: 'req_edit',
    toolName: 'Edit',
    arguments: { file_path: 'todo/src/server.ts', old_string: 'old1\nold2', new_string: 'new1' }
  }

  it('Write：状态行显示扩展名角标、文件名、目录与新增行数', () => {
    setup(writeRequest)
    expect(screen.getByTestId('approval-file-badge').textContent).toBe('TS')
    expect(screen.getByText('server.ts')).toBeTruthy()
    expect(screen.getByText('todo/src/')).toBeTruthy()
    expect(screen.getByTestId('approval-diff-added').textContent).toBe('+3')
    // 新增文件没有删除行
    expect(screen.queryByTestId('approval-diff-removed')).toBeNull()
  })

  it('Edit：分别显示新增与删除行数，并渲染真实 diff 行', () => {
    setup(editRequest)
    expect(screen.getByTestId('approval-diff-added').textContent).toBe('+1')
    expect(screen.getByTestId('approval-diff-removed').textContent).toBe('−2')
    expect(screen.getByText('old1')).toBeTruthy()
    expect(screen.getByText('old2')).toBeTruthy()
    expect(screen.getByText('new1')).toBeTruthy()
  })

  it('点开头的配置文件角标取首段（.env.local → ENV），意图行用文件语义', () => {
    setup({
      ...baseRequest,
      id: 'req_env',
      toolName: 'Write',
      arguments: { file_path: '.env.local', content: 'A=1\nB=2' }
    })
    expect(screen.getByTestId('approval-file-badge').textContent).toBe('ENV')
    expect(screen.getByText('I need to write this file:')).toBeTruthy()
    expect(screen.getByTestId('approval-diff-added').textContent).toBe('+2')
  })

  it('非文件工具（命令）：不显示文件摘要，退回工具名', () => {
    setup()
    expect(screen.queryByTestId('approval-file-badge')).toBeNull()
    expect(screen.queryByTestId('approval-diff-added')).toBeNull()
  })

  it('计划卡：只展示计划，不显示文件变更摘要', () => {
    const planRequest: ApprovalRequest = {
      ...baseRequest,
      id: 'req_plan',
      toolName: 'ExitPlanMode',
      arguments: { plan: '1. 建数据层' }
    }
    setup(planRequest)
    expect(screen.queryByTestId('approval-file-badge')).toBeNull()
    expect(screen.queryByTestId('approval-diff-added')).toBeNull()
    expect(screen.getByText('1. 建数据层')).toBeTruthy()
  })
})
