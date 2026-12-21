import { constants } from 'node:fs'
import { lstat, open, realpath } from 'node:fs/promises'
import path from 'node:path'
import { imageSize } from 'image-size'
import { SandboxGuard } from '../sandbox/SandboxGuard'
import type { ToolContext } from './ToolRegistry'

const LIMIT = 5 * 1024 * 1024

function requireImage(ok: unknown): asserts ok {
  if (!ok) throw new Error('GRANT_DENIED')
}

function checkPolicy(ctx: ToolContext, file: string) {
  const { permissionEngine } = ctx
  const sandbox = ctx.sandboxGuard ?? new SandboxGuard({ workspaceRoot: ctx.workspaceRoot })
  requireImage(sandbox.validateFileTarget(file, { readOnly: true }).passed)
  if (!permissionEngine) return
  const mode = ctx.getPermissionMode?.() ?? ctx.permissionMode
  for (const target of [file, path.relative(ctx.workspaceRoot, file)]) {
    const read = permissionEngine.evaluate('Read', { file_path: target }, mode)
    requireImage(read.allowed && !read.requiresApproval)
    // No preview is sent to the model, but respect explicit image inspection rules too.
    const preview = permissionEngine.evaluate('view_image', { path: target }, mode)
    requireImage(preview.allowed && !(preview.matchingRule && preview.requiresApproval))
  }
}

function assertImageBytes(data: Buffer, png: boolean) {
  if (png) {
    requireImage(
      data.subarray(0, 16).equals(Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex')),
    )
    requireImage(
      data.includes('IDAT') &&
        data.subarray(-12).equals(Buffer.from('0000000049454e44ae426082', 'hex')),
    )
  } else {
    requireImage(data.readUInt16BE(0) === 0xffd8 && data.readUInt16BE(data.length - 2) === 0xffd9)
    requireImage(data.includes(Buffer.from([0xff, 0xda])))
  }
  const { width, height, type } = imageSize(data)
  requireImage(
    type === (png ? 'png' : 'jpg') && width > 0 && height > 0 && width * height <= 40_000_000,
  )
}

// Accept paths copied from directory listings, but only inside this workspace.
// Reject traversal before path.relative() can normalize it away.
function workspaceParts(root: string, source: string): string[] {
  if (!path.isAbsolute(source)) return source.replace(/^\.[\\/]/, '').split(/[\\/]/)
  requireImage(process.platform === 'win32' ? /^[a-z]:[\\/]/i.test(source) : /^\/[^/]/.test(source))
  const canonical = source.replaceAll('/', path.sep)
  requireImage(path.resolve(source) === canonical)
  const relative = path.relative(root, canonical)
  requireImage(!path.isAbsolute(relative) && !relative.startsWith('..' + path.sep))
  return relative.split(path.sep)
}

// Resolve only in-workspace PNG/JPEG files. Never pass a path to the renderer
// or to readImageSource, whose CLI fallback can search process.cwd() and fetch URLs.
export async function workspaceImageDataUrl(source: string, ctx: ToolContext): Promise<string> {
  try {
    const root = path.resolve(ctx.workspaceRoot)
    requireImage(path.isAbsolute(ctx.workspaceRoot) && !root.startsWith('\\\\'))
    const parts = workspaceParts(root, source)
    requireImage(/\.(png|jpe?g)$/i.test(source))
    for (const part of parts) {
      requireImage(part && !/[<>:"|?*\p{Cc}]|[. ]$/u.test(part))
      requireImage(!/^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]) *(\.|$)/i.test(part))
    }
    const file = path.join(root, ...parts)
    checkPolicy(ctx, file)
    let current = root
    for (const part of parts) {
      const dir = await lstat(current)
      requireImage(dir.isDirectory() && !dir.isSymbolicLink())
      current = path.join(current, part)
    }
    const before = await lstat(file, { bigint: true })
    requireImage(before.isFile() && before.nlink === 1n && before.size > 0n && before.size <= LIMIT)
    requireImage(path.relative(root, await realpath(file)) === path.join(...parts))
    const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
    try {
      const checkIdentity = async () => {
        const stat = await handle.stat({ bigint: true })
        requireImage(stat.dev === before.dev && stat.ino === before.ino && stat.nlink === 1n)
        requireImage(stat.size === before.size && stat.ctimeNs === before.ctimeNs)
      }
      await checkIdentity()
      const data = Buffer.alloc(Number(before.size))
      for (let offset = 0; offset < data.length; ) {
        ctx.signal?.throwIfAborted()
        const { bytesRead } = await handle.read(data, offset, data.length - offset, offset)
        requireImage(bytesRead)
        offset += bytesRead
      }
      await checkIdentity()
      const png = /\.png$/i.test(source)
      assertImageBytes(data, png)
      return `data:image/${png ? 'png' : 'jpeg'};base64,${data.toString('base64')}`
    } finally {
      await handle.close()
    }
  } catch {
    // Do not expose filesystem details through the tool response.
    throw new Error(ctx.signal?.aborted ? 'CANCELED' : 'GRANT_DENIED')
  }
}
