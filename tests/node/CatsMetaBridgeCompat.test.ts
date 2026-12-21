import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { catsMetaApi } from '../../src/renderer/src/services/catsApi'

describe('CatsMetaBridge runtime compatibility (B-05)', () => {
  const g = globalThis as unknown as { window?: unknown }
  let hadWindow = false
  let savedWindow: unknown

  beforeEach(() => {
    hadWindow = 'window' in g
    savedWindow = g.window
  })

  afterEach(() => {
    if (hadWindow) g.window = savedWindow
    else delete g.window
  })

  it('keeps fallback behavior when the metadata bridge is absent', async () => {
    g.window = { electronAPI: {} }
    expect(catsMetaApi.isAvailable()).toBe(false)
    await expect(catsMetaApi.listGroupMeta()).resolves.toEqual([])
    await expect(catsMetaApi.deleteGroupMeta('g1')).resolves.toBe(false)
    await expect(catsMetaApi.getCatPreferences('cat-1')).resolves.toMatchObject({ cat_id: 'cat-1', updated_at: '' })
    await expect(catsMetaApi.listGroupMessageDurations('g1')).resolves.toEqual({})
    await expect(catsMetaApi.listGroupMessageRuns('g1')).resolves.toEqual({})
    await expect(catsMetaApi.listGroupUserMessages('g1')).resolves.toEqual([])
    await expect(catsMetaApi.uploadAvatarBytes({} as never)).rejects.toThrow('Cats metadata bridge is unavailable.')
  })

  it('tolerates an older preload/mock bridge that lacks optional newer methods', async () => {
    g.window = {
      electronAPI: {
        catsMeta: {
          listTemplates: vi.fn(async () => ({ builtIn: [], custom: [] })),
        },
      },
    }
    expect(catsMetaApi.isAvailable()).toBe(true)
    await expect(catsMetaApi.listTemplates()).resolves.toEqual({ builtIn: [], custom: [] })
    await expect(catsMetaApi.listGroupMeta()).resolves.toEqual([])
    await expect(catsMetaApi.upsertGroupMeta({} as never)).rejects.toThrow('Cats metadata bridge is unavailable.')
    await expect(catsMetaApi.deleteGroupMeta('g1')).resolves.toBe(false)
    await expect(catsMetaApi.getCatPreferences('cat-1')).resolves.toMatchObject({ cat_id: 'cat-1', updated_at: '' })
    await expect(catsMetaApi.updateCatPreferences({} as never)).rejects.toThrow('Cats metadata bridge is unavailable.')
    await expect(catsMetaApi.markGroupUserMessage('g1', 'm1')).resolves.toBeUndefined()
    await expect(catsMetaApi.listGroupUserMessages('g1')).resolves.toEqual([])
    await expect(catsMetaApi.listGroupMessageDurations('g1')).resolves.toEqual({})
    await expect(catsMetaApi.listGroupMessageRuns('g1')).resolves.toEqual({})
    await expect(catsMetaApi.uploadAvatarBytes({} as never)).rejects.toThrow('Cats metadata bridge is unavailable.')
  })

  it('calls present methods with bridge receiver and preserves error fallbacks', async () => {
    const listGroupMeta = vi.fn(function (this: { marker: string }) {
      return Promise.resolve([{ group_id: this.marker }])
    })
    const listGroupMessageDurations = vi.fn(async () => {
      throw new Error('legacy bridge failure')
    })
    const uploadAvatarBytes = vi.fn(async () => ({ hash: 'abc' }))
    g.window = {
      electronAPI: {
        catsMeta: {
          marker: 'bound-bridge',
          listGroupMeta,
          listGroupMessageDurations,
          uploadAvatarBytes,
        },
      },
    }

    await expect(catsMetaApi.listGroupMeta()).resolves.toEqual([{ group_id: 'bound-bridge' }])
    expect(listGroupMeta).toHaveBeenCalledTimes(1)
    await expect(catsMetaApi.listGroupMessageDurations('g1')).resolves.toEqual({})
    await expect(catsMetaApi.uploadAvatarBytes({} as never)).resolves.toEqual({ hash: 'abc' })
    expect(uploadAvatarBytes).toHaveBeenCalledTimes(1)
  })
})