// @vitest-environment happy-dom
/** AskUserQuestion 卡片：选项、多选、分页和 answers 回填。 */
import React from 'react'
import { describe, it, expect, vi } from 'vitest'
import { render, fireEvent, screen } from '@testing-library/react'
import { ApprovalCard } from '../../src/renderer/src/components/ApprovalCard'
import { ApprovalRequest } from '../../src/shared/types'

const askRequest: ApprovalRequest = {
  id: 'req_ask',
  toolCallId: 'call_ask',
  toolName: 'AskUserQuestion',
  arguments: {
    questions: [
      {
        question: 'Which database should we use?',
        header: 'Database',
        options: [
          { label: 'SQLite', description: 'embedded' },
          { label: 'Postgres', description: 'server' },
        ],
      },
    ],
  },
  promptMessage: 'Tool "AskUserQuestion" requires your authorization.',
  timestamp: Date.now(),
}

const explicitOtherRequest: ApprovalRequest = {
  ...askRequest,
  arguments: {
    questions: [
      {
        question: 'Which database should we use?',
        header: 'Database',
        options: [{ label: 'SQLite' }, { label: '其他' }],
      },
    ],
  },
}

const twoQuestionRequest: ApprovalRequest = {
  ...askRequest,
  arguments: {
    questions: [
      {
        question: 'Which database should we use?',
        header: 'Database',
        options: [{ label: 'SQLite' }, { label: 'Postgres' }],
      },
      {
        question: 'Which language for the server?',
        header: 'Language',
        options: [{ label: 'TypeScript' }, { label: 'Go' }],
      },
    ],
  },
}

const multiSelectRequest: ApprovalRequest = {
  ...askRequest,
  arguments: {
    questions: [
      {
        question: 'Which runtimes should we support?',
        header: 'Runtimes',
        multiSelect: true,
        options: [{ label: 'Node.js' }, { label: 'Bun' }, { label: 'Deno' }],
      },
    ],
  },
}

function renderCard(request: ApprovalRequest = askRequest) {
  const onRespond = vi.fn()
  render(<ApprovalCard request={request} onRespond={onRespond} lang="en" />)
  return { onRespond }
}

describe('ApprovalCard — AskUserQuestion 选项与 answers 回填', () => {
  it('渲染参考图中的问题区、分页、选项和底部操作；未作答时主按钮禁用', () => {
    renderCard()
    expect(screen.getByText('Which database should we use?')).toBeTruthy()
    expect(screen.getByText('1 / 1')).toBeTruthy()
    expect(screen.getAllByTestId('approval-option-choice')).toHaveLength(2)
    expect(screen.getAllByTestId('approval-single-radio')).toHaveLength(3)
    expect(screen.getByPlaceholderText('Type your answer…')).toBeTruthy()
    expect(screen.getByText('Skip')).toBeTruthy()
    expect(screen.getByText('Submit')).toBeTruthy()
    expect((screen.getByTestId('approval-confirm') as HTMLButtonElement).disabled).toBe(true)
    expect(screen.getByText('Input needed')).toBeTruthy()
  })

  it('选择选项后提交，并携带完整原参数和 answers', () => {
    const { onRespond } = renderCard()
    fireEvent.click(screen.getByText('Postgres'))
    fireEvent.click(screen.getByTestId('approval-selected-summary'))
    expect((screen.getByTestId('approval-confirm') as HTMLButtonElement).disabled).toBe(false)
    fireEvent.click(screen.getByTestId('approval-confirm'))
    const [approved, , updatedInput] = onRespond.mock.calls[0]
    expect(approved).toBe(true)
    expect((updatedInput as any).questions).toEqual(askRequest.arguments.questions)
    expect((updatedInput as any).answers).toEqual({ 'Which database should we use?': 'Postgres' })
  })

  it('单选后切换为 597x84 摘要卡，点击摘要可重新编辑', () => {
    renderCard()
    fireEvent.click(screen.getByText('Postgres'))
    expect(screen.getByTestId('approval-selected-summary')).toBeTruthy()
    expect(screen.queryByTestId('approval-option-choice')).toBeNull()
    fireEvent.click(screen.getByTestId('approval-selected-summary'))
    expect(screen.getAllByTestId('approval-option-choice')).toHaveLength(2)
  })

  it('显式提供“其他”时不重复添加自定义输入选项', () => {
    renderCard(explicitOtherRequest)
    expect(screen.getAllByTestId('approval-option-choice')).toHaveLength(2)
    expect(screen.queryByTestId('approval-option-custom')).toBeNull()
    expect(screen.getByText('其他')).toBeTruthy()
  })

  it('multiSelect 使用复选框并把多个选择合并到 answers 字符串', () => {
    const { onRespond } = renderCard(multiSelectRequest)
    expect(screen.getAllByTestId('approval-multi-checkbox')).toHaveLength(4)

    fireEvent.click(screen.getByText('Node.js'))
    fireEvent.click(screen.getByText('Deno'))
    fireEvent.click(screen.getByText('Node.js'))
    expect((screen.getByTestId('approval-confirm') as HTMLButtonElement).disabled).toBe(false)
    fireEvent.click(screen.getByTestId('approval-confirm'))

    const [, , updatedInput] = onRespond.mock.calls[0]
    expect((updatedInput as any).answers).toEqual({
      'Which runtimes should we support?': 'Deno',
    })
  })

  it('自定义回答输入即可提交，并作为该题答案', () => {
    const { onRespond } = renderCard()
    fireEvent.change(screen.getByPlaceholderText('Type your answer…'), { target: { value: 'DuckDB' } })
    fireEvent.click(screen.getByTestId('approval-confirm'))
    const [, , updatedInput] = onRespond.mock.calls[0]
    expect((updatedInput as any).answers).toEqual({ 'Which database should we use?': 'DuckDB' })
  })

  it('自定义回答覆盖已选选项（以最后一次输入为准）', () => {
    const { onRespond } = renderCard()
    fireEvent.click(screen.getByText('SQLite'))
    fireEvent.click(screen.getByTestId('approval-selected-summary'))
    fireEvent.change(screen.getByPlaceholderText('Type your answer…'), { target: { value: 'DuckDB' } })
    fireEvent.click(screen.getByTestId('approval-confirm'))
    const [, , updatedInput] = onRespond.mock.calls[0]
    expect((updatedInput as any).answers).toEqual({ 'Which database should we use?': 'DuckDB' })
  })

  it('多问题分页：底部下一步切换后，最后一页提交合并答案', () => {
    const { onRespond } = renderCard(twoQuestionRequest)
    expect(screen.getByText('1 / 2')).toBeTruthy()
    fireEvent.click(screen.getByText('SQLite'))
    fireEvent.click(screen.getByTestId('approval-next-page'))
    expect(screen.getByText('2 / 2')).toBeTruthy()
    expect(screen.getByText('Which language for the server?')).toBeTruthy()
    fireEvent.click(screen.getByText('Go'))
    fireEvent.click(screen.getByTestId('approval-selected-summary'))
    fireEvent.click(screen.getByTestId('approval-confirm'))
    const [, , updatedInput] = onRespond.mock.calls[0]
    expect((updatedInput as any).answers).toEqual({
      'Which database should we use?': 'SQLite',
      'Which language for the server?': 'Go',
    })
  })

  it('单问题显示 1 / 1，前后箭头均禁用', () => {
    renderCard()
    expect(screen.getByText('1 / 1')).toBeTruthy()
    expect((screen.getByTestId('approval-prev-page') as HTMLButtonElement).disabled).toBe(true)
    expect((screen.getByTestId('approval-next-page') as HTMLButtonElement).disabled).toBe(true)
  })
})
