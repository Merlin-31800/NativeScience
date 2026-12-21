import { describe, expect, it } from 'vitest'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { isPathInsideWorkspace, loadImageAttachment, loadImageInputs, MAX_TOTAL_IMAGE_DATA_URL_CHARS, totalImageDataUrlChars } from '../../src/main/host/imageAttachmentUtils'

const ONE_PIXEL_PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64')

describe('remote image path boundary', () => {
  it('accepts workspace descendants and rejects traversal or external paths', () => {
    expect(isPathInsideWorkspace('D:/workspace/assets/image.png', 'D:/workspace')).toBe(true)
    expect(isPathInsideWorkspace('D:/workspace/assets/../image.png', 'D:/workspace')).toBe(true)
    expect(isPathInsideWorkspace('D:/workspace/../secrets/image.png', 'D:/workspace')).toBe(false)
    expect(isPathInsideWorkspace('D:/other/image.png', 'D:/workspace')).toBe(false)
  })

  it('validates path bytes instead of trusting the declared MIME type', async () => {
    const workspace = join(tmpdir(), `nexus-image-workspace-${process.pid}-${Date.now()}`)
    await mkdir(workspace, { recursive: true })
    const validPath = join(workspace, 'valid.png')
    const invalidPath = join(workspace, 'fake.png')
    await writeFile(validPath, ONE_PIXEL_PNG)
    await writeFile(invalidPath, Buffer.from('this is not an image'))
    try {
      await expect(loadImageAttachment({ id: 'valid', type: 'image', name: 'valid.png', mimeType: 'image/png', size: ONE_PIXEL_PNG.length, path: validPath }, workspace, false)).resolves.toMatchObject({ mimeType: 'image/png' })
      await expect(loadImageAttachment({ id: 'invalid', type: 'image', name: 'fake.png', mimeType: 'image/png', size: 19, path: invalidPath }, workspace, false)).resolves.toBeNull()
    } finally {
      await rm(workspace, { recursive: true, force: true })
    }
  })

  it('enforces a total image byte cap across one model request', async () => {
    const largePng = Buffer.concat([ONE_PIXEL_PNG, Buffer.alloc(4 * 1024 * 1024)])
    const dataUrl = `data:image/png;base64,${largePng.toString('base64')}`
    const attachments = Array.from({ length: 5 }, (_, index) => ({
      id: `large-${index}`, type: 'image' as const, name: `large-${index}.png`, mimeType: 'image/png', size: largePng.length, dataUrl
    }))
    const images = await loadImageInputs(attachments, tmpdir(), true)
    expect(images).toHaveLength(4)
  })

  it('tracks encoded inline payload size before the host persists attachments', () => {
    const attachments = Array.from({ length: 4 }, (_, index) => ({
      id: `inline-${index}`, type: 'image' as const, name: `${index}.png`, size: 1,
      dataUrl: `data:image/png;base64,${'A'.repeat(8 * 1024 * 1024 - 24)}`
    }))
    expect(totalImageDataUrlChars(attachments)).toBeGreaterThan(MAX_TOTAL_IMAGE_DATA_URL_CHARS)
  })
})
