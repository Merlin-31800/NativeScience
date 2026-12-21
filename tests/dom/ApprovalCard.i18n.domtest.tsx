// @vitest-environment happy-dom
import React from 'react'
import { describe, it, expect, vi } from 'vitest'
import { render, fireEvent, screen } from '@testing-library/react'
import { ApprovalCard } from '../../src/renderer/src/components/ApprovalCard'
import { ApprovalRequest } from '../../src/shared/types'

const cmdRequest: ApprovalRequest = {
  id: 'req_cmd',
  toolCallId: 'call_cmd',
  toolName: 'run_command',
  arguments: { command: 'npm test' },
  promptMessage: 'Tool "run_command" requires your authorization.',
  timestamp: Date.now(),
}

const askRequest: ApprovalRequest = {
  id: 'req_ask',
  toolCallId: 'call_ask',
  toolName: 'AskUserQuestion',
  arguments: {
    questions: [
      {
        question: '请选择数据库类型？',
        header: '数据库',
        options: [
          { label: 'SQLite', description: '轻量嵌入式' },
          { label: 'Postgres', description: '生产服务端' },
        ],
      },
    ],
  },
  promptMessage: 'Tool "AskUserQuestion" requires your authorization.',
  timestamp: Date.now(),
}

const planRequest: ApprovalRequest = {
  id: 'req_plan',
  toolCallId: 'call_plan',
  toolName: 'ExitPlanMode',
  arguments: { plan: '1. 建立数据层\n2. 实现接口' },
  promptMessage: '',
  timestamp: Date.now(),
}

describe('ApprovalCard — 多语言 i18n 渲染测试', () => {
  it('中文 (zh) 环境下命令卡片完整渲染中文界面（第一人称为「我」）', () => {
    const onRespond = vi.fn()
    render(<ApprovalCard request={cmdRequest} onRespond={onRespond} lang="zh" />)

    // 类型标签与第一人称意图
    expect(screen.getByText('需要权限')).toBeTruthy()
    expect(screen.getByText('我需要运行以下命令：')).toBeTruthy()

    // 选项与操作
    expect(screen.getByText('允许')).toBeTruthy()
    expect(screen.getByText('仅允许这一次')).toBeTruthy()
    expect(screen.getByText('编辑参数')).toBeTruthy()
    expect(screen.getByText('确认')).toBeTruthy()

    // 键盘提示与安全声明
    expect(screen.getByText('使用 Tab / 上下键选择，回车或空格选中')).toBeTruthy()
    expect(screen.getByText('未经授权，我不会执行任何命令或绕过安全检查。')).toBeTruthy()

    // 不再出现 Claude 品牌文案
    expect(screen.queryByText(/Claude/)).toBeNull()

    fireEvent.click(screen.getByTestId('approval-confirm'))
    expect(onRespond).toHaveBeenCalledWith(true, undefined, undefined)
  })

  it('中文 (zh) 环境下「告诉模型」流程渲染中文输入与提交', () => {
    const onRespond = vi.fn()
    render(<ApprovalCard request={cmdRequest} onRespond={onRespond} lang="zh" />)

    fireEvent.click(screen.getByTestId('approval-option-tell'))
    const input = screen.getByPlaceholderText('可选反馈：接下来应该怎么做？')
    expect(input).toBeTruthy()
    fireEvent.change(input, { target: { value: '换个目录再试' } })
    fireEvent.click(screen.getByTestId('approval-confirm'))

    expect(onRespond).toHaveBeenCalledWith(false, '换个目录再试')
  })

  it('中文 (zh) 环境下问答卡片选项与提交按钮 i18n', () => {
    const onRespond = vi.fn()
    render(<ApprovalCard request={askRequest} onRespond={onRespond} lang="zh" />)

    expect(screen.queryByText('需要回答')).toBeNull()
    expect(screen.queryByText('需要您的输入')).toBeNull()
    fireEvent.click(screen.getByText('SQLite'))
    expect(screen.queryByTestId('approval-selected-summary')).toBeNull()
    expect(screen.getByText('提交')).toBeTruthy()

    fireEvent.click(screen.getByText('提交'))
    expect(onRespond).toHaveBeenCalledWith(true, undefined, {
      ...askRequest.arguments,
      answers: { '请选择数据库类型？': 'SQLite' },
    })
  })

  it('中文 (zh) 环境下计划卡片显示「实施计划」类型与批准选项', () => {
    const onRespond = vi.fn()
    render(<ApprovalCard request={planRequest} onRespond={onRespond} lang="zh" />)

    expect(screen.getByText('实施计划')).toBeTruthy()
    expect(screen.getByText('我需要你确认这份实施计划：')).toBeTruthy()
    expect(screen.getByText('退出计划模式并开始实施')).toBeTruthy()
    fireEvent.click(screen.getByTestId('approval-confirm'))
    expect(onRespond).toHaveBeenCalledWith(true, undefined, undefined)
  })

  it('英文 (en) 显式传递时渲染纯英文界面', () => {
    const onRespond = vi.fn()
    render(<ApprovalCard request={cmdRequest} onRespond={onRespond} lang="en" />)

    expect(screen.getByText('Permission required')).toBeTruthy()
    expect(screen.getByText('I need to run this command:')).toBeTruthy()
    expect(screen.getByText('Allow')).toBeTruthy()
    expect(screen.getByText('Edit parameters')).toBeTruthy()
    expect(screen.getByText('Confirm')).toBeTruthy()
    expect(
      screen.getByText('Without your approval I will not run commands or bypass safety checks.')
    ).toBeTruthy()
  })
})
