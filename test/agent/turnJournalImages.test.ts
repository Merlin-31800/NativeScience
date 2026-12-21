import { describe, expect, it } from 'vitest'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { transcriptToModelMessages } from '../../src/main/session/turnJournal'
import type { ChatMessage } from '../../src/shared/types'

const ONE_PIXEL_PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64')

describe('session recovery image inputs', () => {
  it('reloads a persisted local image path into model history', async () => {
    const workspace = join(tmpdir(), `nexus-history-images-${process.pid}-${Date.now()}`)
    await mkdir(workspace, { recursive: true })
    const imagePath = join(workspace, 'recovered.png')
    await writeFile(imagePath, ONE_PIXEL_PNG)
    const messages: ChatMessage[] = [{
      id: 'user-1', role: 'user', content: '分析这张图', timestamp: Date.now(),
      attachments: [{ id: 'image-1', type: 'image', name: 'recovered.png', mimeType: 'image/png', size: ONE_PIXEL_PNG.length, path: imagePath }]
    }]
    try {
      const restored = await transcriptToModelMessages(messages, { workspaceRoot: workspace, allowExternalPaths: false })
      expect(restored[0].images).toHaveLength(1)
      expect(restored[0].images?.[0].mimeType).toBe('image/png')
      expect(restored[0].images?.[0].dataUrl).toMatch(/^data:image\/png;base64,/)
    } finally {
      await rm(workspace, { recursive: true, force: true })
    }
  })

  it('does not reload an external path for a remote session', async () => {
    const workspace = join(tmpdir(), `nexus-history-workspace-${process.pid}-${Date.now()}`)
    const external = join(tmpdir(), `nexus-history-external-${process.pid}-${Date.now()}.png`)
    await mkdir(workspace, { recursive: true })
    await writeFile(external, ONE_PIXEL_PNG)
    const messages: ChatMessage[] = [{
      id: 'user-1', role: 'user', content: '分析这张图', timestamp: Date.now(),
      attachments: [{ id: 'image-1', type: 'image', name: 'external.png', mimeType: 'image/png', size: ONE_PIXEL_PNG.length, path: external }]
    }]
    try {
      const restored = await transcriptToModelMessages(messages, { workspaceRoot: workspace, allowExternalPaths: false })
      expect(restored[0].images).toBeUndefined()
    } finally {
      await rm(workspace, { recursive: true, force: true })
      await rm(external, { force: true })
    }
  })
})
