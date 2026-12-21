// @vitest-environment happy-dom
// Component contract only. Real pointer geometry and the worker are checked in the isolated Electron run.
import React from 'react'
import { afterEach, expect, test, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import Reader from '../../src/renderer/src/components/paperReader/Reader'
import type { PaperRequest, Part } from '../../src/shared/paperReader'

vi.mock('../../src/renderer/src/components/paperReader/Viewport', () => ({
  default: ({ select }: { select: (parts: Part[]) => void }) => (
    <button
      onClick={() =>
        select([
          {
            kind: 'range',
            from: { page0: 6, blockId: 'b', offset: 5 },
            to: { page0: 6, blockId: 'a', offset: 0 },
            continueColumns: false,
          },
        ])
      }
    >
      选取测试片段
    </button>
  ),
}))

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

test('show the frozen marker exactly once, keep the explicit attachment and reject discontinuous evidence', async () => {
  const text = 'North〔中间内容已省略〕South'
  const identity = { revision: 'r', sha256: 'sha', libraryId: 'lib', workspaceId: 'ws' }
  const fragments = ['North', 'South'].map((word, i) => ({
    text: word,
    source: 'native',
    blockId: i ? 'b' : 'a',
    frame: { page0: 6 },
  }))
  const snapshot = {
    ...identity,
    snapshotId: 'cut',
    raw: text,
    joined: text,
    fragments,
    omissions: [{ beforeFragment: 1 }],
  }
  const calls: PaperRequest[] = []
  let fail = false
  let verified = false
  const sources = fragments.map((f, i) => ({
    ...identity,
    snapshotId: 'fragment' + i,
    raw: f.text,
    fragments: [f],
  }))
  const invoke = async (r: PaperRequest) => {
    calls.push(r)
    if (r.op === 'freeze' && fail)
      return { ...r, ok: false, error: { code: 'AMBIGUOUS', message: '未知原因' } }
    if (r.op === 'resolve')
      return { ...r, ok: true, result: sources.find((s) => s.snapshotId === r.snapshotId) }
    const results = {
      authorize: { grant: 'local' },
      open: { ...identity, generation: 1, handle: 'h', extract: true, capabilities: {} },
      getPage: {},
      freeze: snapshot,
      copy: {},
      close: {},
      ask: {
        coverage: [{ page0: 6, read: ['a', 'b'], pending: [] }],
        facts: verified
          ? fragments.map((f, i) => ({ text: f.text, kind: 'quote', references: [2 - i] }))
          : [{ text, kind: 'quote', references: [1] }],
        citations: verified
          ? [1, 0].map((index, i) => ({ number: i + 1, snapshot: sources[index] }))
          : [{ number: 1, snapshot }],
      },
    }
    return { ...r, ok: true, result: results[r.op as keyof typeof results] }
  }
  vi.stubGlobal('electronAPI', { paperReader: { invoke, onProgress: () => () => {} } })
  const entry: React.ComponentProps<typeof Reader>['entry'] = {
    name: 'demo.pdf',
    path: 'demo.pdf',
    kind: 'file' as const,
    ext: 'pdf',
    bytes: 1,
    updatedAt: '',
    createdAt: '',
  }
  const { container } = render(<Reader entry={entry} close={() => {}} />)
  const select = await screen.findByText('选取测试片段')
  const preview = () => container.querySelector('.pr-preview pre')?.textContent
  fireEvent.click(select)
  await waitFor(() => expect(preview()).toBe(text))
  expect(container.querySelector('.pr-preview')?.textContent).toContain('省略标记不属于原文')
  fireEvent.click(screen.getByText('复制'))
  await screen.findByText('已复制')
  expect(calls.find((r) => r.op === 'copy')).toMatchObject({ snapshotId: 'cut', format: 'raw' })
  fireEvent.click(screen.getByText('放入 Chat'))
  const attached = () => container.querySelector('.pr-compose pre')?.textContent
  expect(attached()).toBe(text)
  fail = true
  fireEvent.click(select)
  await screen.findByText(/请分段核对/)
  expect(preview()).toBeUndefined()
  expect(screen.queryByText('复制')).toBeNull()
  expect(screen.queryByText('添加笔记')).toBeNull()
  expect(attached()).toBe(text)
  fireEvent.click(screen.getByText('发送'))
  await screen.findByText(/证据核验失败/)
  expect(calls.find((r) => r.op === 'ask')).toMatchObject({ source: ['cut'] })
  expect(container.querySelector('.pr-ref')).toBeNull()
  expect(calls.filter((r) => r.op === 'copy')).toHaveLength(1)
  expect(calls.some((r) => r.op === 'saveNote')).toBe(false)
  verified = true
  fireEvent.click(screen.getByText('发送'))
  await waitFor(() => expect(container.querySelectorAll('.pr-ref')).toHaveLength(2))
  expect(container.querySelector('.pr-question')?.textContent?.split(text)).toHaveLength(2)
  const refs = Array.from(container.querySelectorAll('.pr-ref'))
  expect(refs.map((r) => r.textContent)).toEqual(['2', '1'])
  for (const [i, ref] of refs.entries()) {
    fireEvent.click(ref)
    await waitFor(() =>
      expect(calls.filter((r) => r.op === 'resolve')[i]).toMatchObject({ snapshotId: 'fragment' + i }),
    )
  }
  fail = false
  fireEvent.click(select)
  await waitFor(() => expect(preview()).toBe(text))
})
