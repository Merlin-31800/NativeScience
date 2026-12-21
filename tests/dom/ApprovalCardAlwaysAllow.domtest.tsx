// @vitest-environment happy-dom
import React from 'react'
import { describe, it, expect, vi } from 'vitest'
import { render, fireEvent, screen } from '@testing-library/react'
import { ApprovalCard } from '../../src/renderer/src/components/ApprovalCard'
import { ApprovalRequest } from '../../src/shared/types'

/**
 * G1 always-allow UI 链路（2026-11-04 ZCode 对齐）：
 * 命令审批卡新增「本会话总是允许」(approved-for-session) 与
 * 「总是允许 <前缀>」(approved-execpolicy-amendment + rulePrefix)；
 * 后端 decision 消费由 tests/codexPermissions.test.ts HITL 集成测试覆盖。
 */

function cmdRequest(extra: Partial<ApprovalRequest> = {}): ApprovalRequest {
  return {
    id: 'req_cmd',
    toolCallId: 'call_cmd',
    toolName: 'run_command',
    arguments: { command: 'git status' },
    promptMessage: 'Tool "run_command" requires your authorization.',
    timestamp: Date.now(),
    availableDecisions: ['approved', 'approved-for-session', 'denied'],
    suggestedPrefix: ['git', 'status'],
    prefixBanned: false,
    ...extra,
  }
}

describe('ApprovalCard — always-allow 选项（G1 UI 链路）', () => {
  it('命令卡展示两个「总是允许」选项，点击携带 decision/rulePrefix', () => {
    const onRespond = vi.fn()
    render(<ApprovalCard request={cmdRequest()} onRespond={onRespond} lang="zh" />)
    expect(screen.getByTestId('approval-option-allowSession')).toBeDefined()
    expect(screen.getByTestId('approval-option-allowAlways')).toBeDefined()

    fireEvent.click(screen.getByTestId('approval-option-allowSession'))
    expect(onRespond).toHaveBeenCalledWith(true, undefined, undefined, 'approved-for-session')

    fireEvent.click(screen.getByTestId('approval-option-allowAlways'))
    expect(onRespond).toHaveBeenLastCalledWith(
      true, undefined, undefined, 'approved-execpolicy-amendment', ['git', 'status']
    )
  })

  it('prefixBanned（过宽前缀）不展示持久化选项，仅保留会话级', () => {
    render(
      <ApprovalCard
        request={cmdRequest({ suggestedPrefix: ['node'], prefixBanned: true })}
        onRespond={vi.fn()}
        lang="zh"
      />
    )
    expect(screen.getByTestId('approval-option-allowSession')).toBeDefined()
    expect(screen.queryByTestId('approval-option-allowAlways')).toBeNull()
  })

  it('缺省 availableDecisions/suggestedPrefix 的旧事件不渲染新选项（向后兼容）', () => {
    const legacy: ApprovalRequest = {
      id: 'req_legacy',
      toolCallId: 'call_legacy',
      toolName: 'run_command',
      arguments: { command: 'npm test' },
      promptMessage: '',
      timestamp: Date.now(),
    }
    render(<ApprovalCard request={legacy} onRespond={vi.fn()} lang="zh" />)
    expect(screen.queryByTestId('approval-option-allowSession')).toBeNull()
    expect(screen.queryByTestId('approval-option-allowAlways')).toBeNull()
  })

  it('非命令工具（Write）不展示两个选项', () => {
    const writeReq: ApprovalRequest = {
      ...cmdRequest(),
      toolName: 'Write',
      arguments: { filePath: 'a.ts' },
    }
    render(<ApprovalCard request={writeReq} onRespond={vi.fn()} lang="zh" />)
    expect(screen.queryByTestId('approval-option-allowSession')).toBeNull()
    expect(screen.queryByTestId('approval-option-allowAlways')).toBeNull()
  })
})
