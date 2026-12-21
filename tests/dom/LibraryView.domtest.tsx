// @vitest-environment happy-dom
/**
 * 资料库视图(LibraryView)交互冒烟:
 * - 挂载即拉取根列表,文件夹树 + 表格条目渲染
 * - 双击进入文件夹(面包屑更新);双击 markdown → 应用内编辑器 + 预览
 * - 编辑后保存 → libraryWrite 携带 expectedUpdatedAt(乐观并发契约)
 * - 新建文件夹 → libraryCreateFolder 默认名 + 自动进入重命名态
 * - 删除(confirm 确认)→ libraryDelete;重命名提交 → libraryRename
 */
import React from 'react'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, fireEvent, screen, cleanup, waitFor, within } from '@testing-library/react'
import { LibraryView } from '../../src/renderer/src/components/LibraryView'
import type { LibraryEntry } from '@shared/library'

const TS = '2026-01-01T08:00:00.000Z'

function folder(path: string, name = path.split('/').pop()!): LibraryEntry {
  return { path, name, kind: 'folder', ext: '', bytes: 0, updatedAt: TS, createdAt: TS }
}
function file(path: string, ext: string, bytes = 10): LibraryEntry {
  return { path, name: path.split('/').pop()!, kind: 'file', ext, bytes, updatedAt: TS, createdAt: TS }
}

const ROOT_ENTRIES: LibraryEntry[] = [
  folder('参考资料'),
  file('论文.docx', 'docx', 12000),
  file('笔记.md', 'md', 12),
  file('报告.pdf', 'pdf', 99999),
]

function installApiStub() {
  // 有状态桩:列表随创建/改名/删除/移动变化,模拟真实服务端
  const store: Record<string, LibraryEntry[]> = {
    '': [...ROOT_ENTRIES],
    参考资料: [file('参考资料/草稿.txt', 'txt', 3)],
  }
  const api = {
    libraryList: vi.fn(async (dir?: string): Promise<LibraryEntry[]> => {
      const entries = store[dir ?? ''] ?? []
      return entries.map(e => ({ ...e }))
    }),
    libraryRead: vi.fn(async (path: string) => ({ path, content: '# 你好\n正文', bytes: 20, updatedAt: TS })),
    libraryWrite: vi.fn(async (input: { path: string; content: string }) => ({
      path: input.path, content: input.content, bytes: input.content.length, updatedAt: '2026-01-02T08:00:00.000Z'
    })),
    libraryCreateFolder: vi.fn(async (dir: string, name: string): Promise<LibraryEntry> => {
      const path = dir ? `${dir}/${name}` : name
      const entry = folder(path)
      store[dir ?? ''] = [...(store[dir ?? ''] ?? []), entry]
        .sort((a, b) => Number(a.kind !== 'folder') - Number(b.kind !== 'folder') || a.name.localeCompare(b.name, 'zh-Hans-CN'))
      return { ...entry }
    }),
    libraryCreateFile: vi.fn(async (dir: string, name: string): Promise<LibraryEntry> => {
      const path = dir ? `${dir}/${name}` : name
      const entry = file(path, name.split('.').pop() ?? 'txt')
      store[dir ?? ''] = [...(store[dir ?? ''] ?? []), entry]
      return { ...entry }
    }),
    libraryRename: vi.fn(async (path: string, newName: string): Promise<LibraryEntry> => {
      const dir = path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : ''
      const renamed = { ...(store[dir] ?? []).find(e => e.path === path)!, name: newName }
      renamed.path = dir ? `${dir}/${newName}` : newName
      store[dir] = (store[dir] ?? []).map(e => (e.path === path ? renamed : e))
      return { ...renamed }
    }),
    libraryDelete: vi.fn(async (path: string) => {
      const dir = path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : ''
      store[dir] = (store[dir] ?? []).filter(e => e.path !== path)
      return { deleted: true }
    }),
    libraryReveal: vi.fn(async () => ({ revealed: true })),
    libraryAbsPath: vi.fn(async (path: string) => `C:\\userData\\library\\${path}`),
    libraryImport: vi.fn(async () => ({ imported: [], skipped: [] })),
    libraryMove: vi.fn(async (path: string, toDir: string): Promise<LibraryEntry> => {
      const name = path.split('/').pop()!
      const moved = { ...(store[path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : ''] ?? []).find(e => e.path === path)!, path: toDir ? `${toDir}/${name}` : name }
      return { ...moved }
    }),
  }
  ;(window as unknown as Record<string, unknown>).electronAPI = api
  return api
}

function setup() {
  const onBackToChat = vi.fn()
  const api = installApiStub()
  const utils = render(<LibraryView onBackToChat={onBackToChat} />)
  return { onBackToChat, api, ...utils }
}

describe('LibraryView 资料库视图', () => {
  beforeEach(() => {
    localStorage.clear()
    vi.restoreAllMocks()
  })
  afterEach(() => {
    cleanup()
    ;(window as unknown as Record<string, unknown>).electronAPI = undefined
  })

  it('挂载即拉取根列表:树含根与文件夹,表格渲染全部条目(文件夹在前)', async () => {
    setup()
    await waitFor(() => expect(screen.getByTestId('library-entry-笔记.md')).toBeTruthy())
    expect(screen.getByTestId('library-tree-root').textContent).toContain('资料库')
    expect(screen.getByTestId('library-tree-参考资料')).toBeTruthy()
    expect(screen.getByTestId('library-entry-参考资料')).toBeTruthy()
    expect(screen.getByTestId('library-entry-论文.docx')).toBeTruthy()
    expect(screen.getByTestId('library-entry-报告.pdf')).toBeTruthy()
    const names = screen.getAllByTestId(/^library-entry-/).map(el => el.getAttribute('data-testid'))
    expect(names.indexOf('library-entry-参考资料')).toBeLessThan(names.indexOf('library-entry-论文.docx'))
  })

  it('双击文件夹进入子目录:面包屑更新并加载子列表;再双击 md 打开编辑器与预览', async () => {
    setup()
    await waitFor(() => expect(screen.getByTestId('library-entry-参考资料')).toBeTruthy())
    fireEvent.doubleClick(screen.getByTestId('library-entry-参考资料'))
    await waitFor(() => expect(screen.getByTestId('library-entry-草稿.txt')).toBeTruthy())
    expect(screen.getByTestId('library-crumb-0').textContent).toBe('参考资料')

    // 返回根并打开 markdown 编辑器
    fireEvent.click(screen.getByTestId('library-crumb-root'))
    await waitFor(() => expect(screen.getByTestId('library-entry-笔记.md')).toBeTruthy())
    fireEvent.doubleClick(screen.getByTestId('library-entry-笔记.md'))
    await waitFor(() => expect(screen.getByTestId('library-editor-textarea')).toBeTruthy())
    expect((screen.getByTestId('library-editor-textarea') as HTMLTextAreaElement).value).toContain('你好')
    // markdown 文件提供预览切换
    fireEvent.click(screen.getByTestId('library-editor-preview'))
    await waitFor(() => expect(screen.getByTestId('library-editor-preview-body')).toBeTruthy())
  })

  it('编辑并保存:libraryWrite 携带读取时的 expectedUpdatedAt', async () => {
    const { api } = setup()
    await waitFor(() => expect(screen.getByTestId('library-entry-笔记.md')).toBeTruthy())
    fireEvent.doubleClick(screen.getByTestId('library-entry-笔记.md'))
    const textarea = await screen.findByTestId('library-editor-textarea')
    fireEvent.change(textarea, { target: { value: '# 修改后的内容' } })
    fireEvent.click(screen.getByTestId('library-editor-save'))
    await waitFor(() => expect(api.libraryWrite).toHaveBeenCalled())
    expect(api.libraryWrite).toHaveBeenCalledWith({
      path: '笔记.md',
      content: '# 修改后的内容',
      expectedUpdatedAt: TS,
      expectedBytes: 20
    })
  })

  it('新建文件夹:默认名调用 libraryCreateFolder 并自动进入重命名态;Enter 提交改名', async () => {
    const { api } = setup()
    await waitFor(() => expect(screen.getByTestId('library-entry-笔记.md')).toBeTruthy())
    fireEvent.click(screen.getByTestId('library-new-folder'))
    await waitFor(() => expect(api.libraryCreateFolder).toHaveBeenCalledWith('', '新建文件夹'))
    const input = await screen.findByTestId('library-rename-input')
    expect((input as HTMLInputElement).value).toBe('新建文件夹')
    fireEvent.change(input, { target: { value: '我的资料' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    await waitFor(() => expect(api.libraryRename).toHaveBeenCalledWith('新建文件夹', '我的资料'))
  })

  it('删除条目:confirm 确认后调用 libraryDelete(默认进回收站),取消则不调用', async () => {
    const { api } = setup()
    await waitFor(() => expect(screen.getByTestId('library-entry-论文.docx')).toBeTruthy())
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(true)
    fireEvent.click(screen.getByTestId('library-delete-论文.docx'))
    await waitFor(() => expect(api.libraryDelete).toHaveBeenCalledWith('论文.docx', false))
    confirmSpy.mockReturnValue(false)
    fireEvent.click(screen.getByTestId('library-delete-报告.pdf'))
    expect(api.libraryDelete).toHaveBeenCalledTimes(1)
    confirmSpy.mockRestore()
  })

  it('不支持应用内编辑的类型:双击显示存放详情卡与「在文件管理器中显示」', async () => {
    const { api } = setup()
    await waitFor(() => expect(screen.getByTestId('library-entry-报告.pdf')).toBeTruthy())
    fireEvent.doubleClick(screen.getByTestId('library-entry-报告.pdf'))
    await waitFor(() => expect(screen.getByTestId('library-unsupported')).toBeTruthy())
    fireEvent.click(screen.getByTestId('library-unsupported-reveal'))
    await waitFor(() => expect(api.libraryReveal).toHaveBeenCalledWith('报告.pdf'))
  })

  it('搜索框按名称过滤当前文件夹', async () => {
    setup()
    await waitFor(() => expect(screen.getByTestId('library-entry-笔记.md')).toBeTruthy())
    fireEvent.change(screen.getByTestId('library-search-input'), { target: { value: '笔记' } })
    expect(screen.queryByTestId('library-entry-论文.docx')).toBeNull()
    expect(screen.getByTestId('library-entry-笔记.md')).toBeTruthy()
  })

  it('移动弹窗:未选目标时确认禁用;选中子文件夹确认 → libraryMove(路径, 目标);文件夹不可移入自身', async () => {
    const { api } = setup()
    await waitFor(() => expect(screen.getByTestId('library-entry-笔记.md')).toBeTruthy())

    // 打开「笔记.md」的移动弹窗:初始未选择目标 → 确认禁用
    fireEvent.click(screen.getByTestId('library-move-笔记.md'))
    const modal = screen.getByTestId('library-move-modal')
    expect((within(modal).getByTestId('library-move-confirm') as HTMLButtonElement).disabled).toBe(true)

    // 弹窗树内选中「参考资料」(与左侧导航树同名 testid,必须 within 作用域)
    fireEvent.click(within(modal).getByTestId('library-tree-参考资料'))
    await waitFor(() =>
      expect((within(modal).getByTestId('library-move-confirm') as HTMLButtonElement).disabled).toBe(false)
    )
    fireEvent.click(within(modal).getByTestId('library-move-confirm'))
    await waitFor(() => expect(api.libraryMove).toHaveBeenCalledWith('笔记.md', '参考资料'))

    // 文件夹不可移入自身:打开「参考资料」的移动弹窗,树内选中其自身 → 确认保持禁用
    fireEvent.click(screen.getByTestId('library-move-参考资料'))
    const modal2 = screen.getByTestId('library-move-modal')
    fireEvent.click(within(modal2).getByTestId('library-tree-参考资料'))
    await waitFor(() =>
      expect((within(modal2).getByTestId('library-move-confirm') as HTMLButtonElement).disabled).toBe(true)
    )
    expect(api.libraryMove).toHaveBeenCalledTimes(1)
  })

  it('删除遇回收站不可用(503):二次确认后以 permanent=true 重试', async () => {
    const { api } = setup()
    await waitFor(() => expect(screen.getByTestId('library-entry-报告.pdf')).toBeTruthy())
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(true)
    api.libraryDelete.mockRejectedValueOnce(new Error('[NEXUS_LIBRARY_STATUS:503] 系统回收站不可用'))
    fireEvent.click(screen.getByTestId('library-delete-报告.pdf'))
    await waitFor(() => expect(api.libraryDelete).toHaveBeenCalledTimes(2))
    expect(api.libraryDelete).toHaveBeenNthCalledWith(1, '报告.pdf', false)
    expect(api.libraryDelete).toHaveBeenNthCalledWith(2, '报告.pdf', true)
    confirmSpy.mockRestore()
  })

  it('导入有 skipped 项时显示 info 提示(区别于错误横幅)', async () => {
    const { api } = setup()
    api.libraryImport.mockResolvedValueOnce({ imported: [], skipped: ['a.txt'] })
    await waitFor(() => expect(screen.getByTestId('library-entry-笔记.md')).toBeTruthy())
    fireEvent.click(screen.getByTestId('library-import'))
    await waitFor(() => expect(screen.getByTestId('library-info')).toBeTruthy())
    expect(screen.queryByTestId('library-error')).toBeNull()
    expect(screen.getByTestId('library-info').textContent).toContain('已跳过 1')
  })
})
