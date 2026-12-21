import fs from 'node:fs/promises'
import path from 'node:path'
import { z } from 'zod'
import { imageSize } from 'image-size'
import type { AgentTool } from './ToolRegistry'

const MAX_IMAGE_BYTES = 5 * 1024 * 1024
const MIME_BY_EXT: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp',
  '.tif': 'image/tiff',
  '.tiff': 'image/tiff',
  '.avif': 'image/avif',
  '.svg': 'image/svg+xml'
}

function resolveReadablePath(filePath: string, workspaceRoot: string): string {
  return path.normalize(path.isAbsolute(filePath) ? filePath : path.join(workspaceRoot, filePath))
}

export const viewImageTool: AgentTool = {
  name: 'view_image',
  aliases: ['viewImage'],
  description: 'Read a local image and return a typed image content block for multimodal models.',
  searchHint: 'view inspect image png jpg screenshot',
  alwaysLoad: true,
  isReadOnly: () => true,
  isConcurrencySafe: () => true,
  maxResultSizeChars: Infinity,
  parameters: z.object({
    path: z.string().min(1).describe('Absolute path or workspace-relative image path'),
    detail: z.enum(['low', 'high', 'original']).optional().default('high')
  }),
  validateInput: async ({ path: filePath }, context) => {
    if (context.sandboxGuard) {
      const verdict = context.sandboxGuard.validateFileTarget(filePath, { readOnly: true })
      if (!verdict.passed) return { result: false, message: verdict.reason }
    }
    return { result: true }
  },
  execute: async ({ path: filePath, detail }, context) => {
    const resolved = resolveReadablePath(filePath, context.workspaceRoot)
    const stat = await fs.stat(resolved)
    if (!stat.isFile()) throw new Error(`Image path is not a file: ${filePath}`)
    if (stat.size > MAX_IMAGE_BYTES) throw new Error(`Image exceeds the ${MAX_IMAGE_BYTES} byte inline limit`)
    const bytes = await fs.readFile(resolved)
    const ext = path.extname(resolved).toLowerCase()
    const mimeType = MIME_BY_EXT[ext]
    if (!mimeType) throw new Error(`Unsupported image type: ${ext || '(no extension)'}`)
    if (mimeType !== 'image/svg+xml') {
      const dimensions = imageSize(bytes)
      if (!dimensions.width || !dimensions.height) throw new Error(`Unable to decode image: ${filePath}`)
      const output = `Image: ${resolved}\nType: ${mimeType}\nDimensions: ${dimensions.width}x${dimensions.height}`
      return {
        output,
        content: [{ type: 'text', text: output }, { type: 'image', dataUrl: `data:${mimeType};base64,${bytes.toString('base64')}`, mimeType, name: path.basename(resolved), detail }]
      }
    }
    const output = `Image: ${resolved}\nType: ${mimeType}\nBytes: ${bytes.byteLength}`
    return {
      output,
      content: [{ type: 'text', text: output }, { type: 'image', dataUrl: `data:${mimeType};base64,${bytes.toString('base64')}`, mimeType, name: path.basename(resolved), detail }]
    }
  }
}
