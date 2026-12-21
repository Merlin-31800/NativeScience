import { describe, expect, it } from 'vitest'
import { buildComposerHistory, findPreviousComposerHistory, historyPromptText, loadPersistentComposerHistory, mergeComposerHistory, restoreComposerAttachments, savePersistentComposerHistory, shouldHandleComposerNavigation } from '../src/renderer/src/utils/composerHistory'
import { toChatAttachments } from '../src/renderer/src/utils/attachmentUtils'

describe('ordinary chat composer history', () => {
  function memoryStorage() {
    const values = new Map<string, string>()
    return {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => { values.set(key, value) }
    }
  }

  it('separates visible attachment badges from the recalled prompt text', () => {
    expect(historyPromptText('画面里有什么？\n\n📎 附带附件：\n• 🖼️ screenshot.png')).toBe('画面里有什么？')
    expect(historyPromptText('📎 附带附件：\n• 🖼️ screenshot.png')).toBe('')
    expect(historyPromptText('请解释“📎 附带附件：”这句话')).toBe('请解释“📎 附带附件：”这句话')
  })

  it('builds ordered user history with image metadata', () => {
    const entries = buildComposerHistory([
      { id: 'a', role: 'assistant', content: 'answer', timestamp: 1 },
      { id: 'u1', role: 'user', content: 'first', timestamp: 2 },
      { id: 'u2', role: 'user', content: 'second\n\n📎 附带附件：\n• 🖼️ a.png', timestamp: 3,
        attachments: [{ id: 'img', type: 'image', name: 'a.png', size: 3, dataUrl: 'data:image/png;base64,QUJD' }] }
    ])
    expect(entries.map((entry) => entry.text)).toEqual(['first', 'second'])
    expect(entries[1].attachments[0].name).toBe('a.png')
  })

  it('rehydrates data URLs and local paths into composer image chips', () => {
    const restored = restoreComposerAttachments([
      { id: 'inline', type: 'image', name: 'clip.png', size: 3, dataUrl: 'data:image/png;base64,QUJD' },
      { id: 'local', type: 'image', name: 'local.png', size: 8, path: 'D:/workspace/local.png' }
    ])
    expect(restored[0]).toMatchObject({ dataUrl: 'data:image/png;base64,QUJD', previewUrl: 'data:image/png;base64,QUJD' })
    expect(restored[1]).toMatchObject({ path: 'D:/workspace/local.png' })
    expect(restored[1].previewUrl).toMatch(/^data:image\/svg\+xml,/)
  })

  it('keeps restored snapshots and MIME metadata when sending history again', async () => {
    const restored = restoreComposerAttachments([
      { id: 'inline', type: 'image', name: 'clip.png', mimeType: 'image/png', size: 3, dataUrl: 'data:image/png;base64,QUJD' }
    ])
    await expect(toChatAttachments(restored)).resolves.toEqual([{
      id: 'inline', type: 'image', name: 'clip.png', mimeType: 'image/png', size: 3,
      dataUrl: 'data:image/png;base64,QUJD'
    }])
  })

  it('does not put non-image data URLs into the composer preview', () => {
    const restored = restoreComposerAttachments([
      { id: 'bad', type: 'image', name: 'bad.png', size: 3, dataUrl: 'data:text/html;base64,QUJD' }
    ])
    expect(restored[0]).not.toHaveProperty('dataUrl')
    expect(restored[0].previewUrl).toMatch(/^data:image\/svg\+xml,/)
  })

  it('does not restore unsafe local paths from legacy history', () => {
    const restored = restoreComposerAttachments([
      { id: 'unsafe', type: 'image', name: 'bad.png', size: 3, path: `bad${String.fromCharCode(0)}path` },
      { id: 'long', type: 'image', name: 'long.png', size: 3, path: 'x'.repeat(4097) }
    ])
    expect(restored[0]).not.toHaveProperty('path')
    expect(restored[1]).not.toHaveProperty('path')
  })

  it('persists cross-session entries with image metadata and survives malformed storage', () => {
    const storage = memoryStorage()
    const entries = [{
      text: '来自另一个会话',
      attachments: [{ id: 'persisted-image', type: 'image' as const, name: 'clip.png', mimeType: 'image/png', size: 3, path: 'D:/workspace/clip.png', dataUrl: 'data:image/png;base64,QUJD' }]
    }]
    savePersistentComposerHistory(entries, storage)
    expect(loadPersistentComposerHistory(storage)).toEqual(entries)
    storage.setItem('nexus_composer_history_v1', '{broken')
    expect(loadPersistentComposerHistory(storage)).toEqual([])
  })

  it('drops a single oversized history entry instead of bypassing the total cap', () => {
    const storage = memoryStorage()
    const oversized = [{
      text: 'oversized image history',
      attachments: Array.from({ length: 5 }, (_, index) => ({
        id: `large-${index}`,
        type: 'image' as const,
        name: `large-${index}.png`,
        size: 512 * 1024,
        dataUrl: `data:image/png;base64,${'A'.repeat(500 * 1024)}`
      }))
    }]
    expect(savePersistentComposerHistory(oversized, storage)).toEqual([])
    expect(loadPersistentComposerHistory(storage)).toEqual([])
  })

  it('merges session history after persistent history without duplicating the current session', () => {
    const persistent = [{ text: '旧会话', attachments: [] }, { text: '当前会话', attachments: [] }]
    const session = [{ text: '当前会话', attachments: [] }, { text: '最新会话', attachments: [] }]
    expect(mergeComposerHistory(session, persistent).map((entry) => entry.text)).toEqual(['旧会话', '当前会话', '最新会话'])
  })

  it('supports repeated Ctrl+R style reverse search with exact-text deduplication', () => {
    const entries = [
      { text: '重复日志', attachments: [] },
      { text: '解释图片', attachments: [] },
      { text: '重复日志', attachments: [{ id: 'new', type: 'image' as const, name: 'new.png', size: 1 }] },
      { text: '更早日志', attachments: [] }
    ]
    const seen = new Set<string>()
    const newest = findPreviousComposerHistory(entries, '日志', entries.length, seen)
    expect(newest).toEqual({ entry: entries[3], index: 3 })
    seen.add(newest!.entry.text)
    const older = findPreviousComposerHistory(entries, '日志', newest!.index, seen)
    expect(older).toEqual({ entry: entries[2], index: 2 })
    seen.add(older!.entry.text)
    expect(findPreviousComposerHistory(entries, '日志', older!.index, seen)).toBeNull()
  })

  it('matches Codex navigation boundaries for typed and recalled text', () => {
    expect(shouldHandleComposerNavigation('', 0, 0, null, true)).toBe(true)
    expect(shouldHandleComposerNavigation('typed', 0, 0, null, true)).toBe(false)
    expect(shouldHandleComposerNavigation('recalled', 0, 0, 'recalled', true)).toBe(true)
    expect(shouldHandleComposerNavigation('recalled', 3, 3, 'recalled', true)).toBe(false)
  })
})
