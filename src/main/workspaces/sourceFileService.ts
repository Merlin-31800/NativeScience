import { constants, type Stats } from 'node:fs'
import { access, lstat, open, realpath } from 'node:fs/promises'
import { dirname, join, isAbsolute } from 'node:path'
import { z } from 'zod'
import { WorkspaceFileService } from '../remote/WorkspaceFileService'
import { publishSourceFile, sourceVersion, sourceSignature as signature } from '../remote/publishSourceFile'
import { SandboxGuard } from '../agent/sandbox/SandboxGuard'
import { pathKey, serializeWorkspaceOps } from './routing'
import { FILE_IMAGE_LIMIT, remoteFilePathSchema, type RemoteFileListInput } from '../../shared/remoteFiles'
import {
  SOURCE_COPY_LIMIT, SOURCE_EDIT_LIMIT, SOURCE_VIEW_LIMIT,
  type SourceCopy, type SourceError, type SourceFile, type SourceSave, type SourceTarget, type SourceText
} from '../../shared/sourceFiles'

function fail(code: SourceError): never {
  throw Object.assign(new Error(code), { code })
}
const hasControls = (value: string) => /[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(value)
const saveSchema = z.object({
  workspace: z.string(), path: z.string(), baseline: z.string().regex(/^[a-f0-9]{64}$/).nullable(),
  content: z.string()
}).strict()

export function sourceError(e: unknown): SourceError {
  const code = (e as NodeJS.ErrnoException)?.code
  switch (code) {
    case 'CONFLICT': case 'TOO_LARGE': case 'EXISTS': case 'NOT_FOUND': return code
    case 'ENOENT': case 'ENOTDIR': return 'NOT_FOUND'
    case 'EEXIST': return 'EXISTS'
    case 'EPERM': case 'EACCES': case 'ELOOP': case 'EROFS': case 'FORBIDDEN': return 'FORBIDDEN'
    default: return 'IO'
  }
}

export class SourceFileService {
  private readonly browser = new WorkspaceFileService()
  private readonly write = serializeWorkspaceOps()
  constructor(private readonly active: () => string) {}

  private authorize(input: SourceTarget, directory = false) {
    const workspace = this.active()
    if (!workspace || input?.workspace !== workspace || !isAbsolute(workspace) ||
        !remoteFilePathSchema.safeParse(input.path).success || (!directory && !input.path) ||
        /(^|\/)\.git(\/|$)/i.test(input.path)) fail('FORBIDDEN')
    return workspace
  }

  // Enforce the same per-segment symlink checks and protected paths as the read-only browser.
  private async target(input: SourceTarget, directory = false, create = false) {
    const workspace = this.authorize(input, directory)
    const root = await realpath(workspace)
    if (pathKey(root) !== pathKey(workspace)) fail('FORBIDDEN')
    const file = join(root, input.path)
    const guard = new SandboxGuard({ workspaceRoot: root, allowTempDirs: false })
    if (!guard.validateFileTarget(file).passed || !guard.validateFileTarget(join(file, '__preview__')).passed)
      fail('FORBIDDEN')
    const inspection = await this.browser.inspectOptional(root, input.path)
    this.authorize(input, directory)
    if (inspection.signature.startsWith('missing:')) {
      if (!create) fail('NOT_FOUND')
      if (pathKey(await realpath(dirname(file))) !== pathKey(dirname(file))) fail('FORBIDDEN')
      return { file, stat: undefined }
    }
    const stat = await lstat(file)
    if (stat.isSymbolicLink() || (!directory && (!stat.isFile() || stat.nlink !== 1)) ||
        (directory && !stat.isDirectory())) fail('FORBIDDEN')
    if (signature(stat) !== inspection.signature) fail('CONFLICT')
    if (create) fail('EXISTS')
    return { file, stat }
  }

  async directory(input: SourceTarget) {
    return (await this.target(input, true)).file
  }

  async list(input: RemoteFileListInput) {
    const request = { ...input, path: input?.path ?? '' }
    await this.directory(request)
    const page = await this.browser.list(request)
    this.authorize(request, true)
    for (const entry of page.entries) {
      if (entry.name.toLowerCase() === '.git') entry.protected = true
    }
    return page
  }

  private async bytes(input: SourceTarget, file: string, expected: Stats) {
    const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
    try {
      const before = await handle.stat()
      if (!before.isFile() || before.nlink !== 1 || signature(before) !== signature(expected)) fail('CONFLICT')
      const data = Buffer.alloc(expected.size)
      for (let offset = 0; offset < data.length;) {
        const { bytesRead } = await handle.read(data, offset, data.length - offset, offset)
        if (!bytesRead) fail('CONFLICT')
        offset += bytesRead
      }
      const after = await this.target(input)
      if (!after.stat || signature(after.stat) !== signature(expected) ||
          signature(await handle.stat()) !== signature(expected)) fail('CONFLICT')
      return data
    } finally {
      await handle.close()
    }
  }

  async read(input: SourceTarget): Promise<SourceFile> {
    const { file, stat } = await this.target(input)
    if (!stat) fail('NOT_FOUND')
    const meta = { path: input.path, bytes: stat.size }
    if (stat.size > SOURCE_VIEW_LIMIT) return { ...meta, kind: 'unsupported', reason: 'large' }
    const bytes = await this.bytes(input, file, stat)
    let content = ''
    let binary = false
    try {
      content = new TextDecoder('utf8', { fatal: true, ignoreBOM: true }).decode(bytes)
      binary = hasControls(content)
    } catch { binary = true }
    if (binary) {
      if (stat.size <= FILE_IMAGE_LIMIT) {
        const image = await this.browser.read(input)
        this.authorize(input)
        if (image.kind === 'image') return image
      }
      return { ...meta, kind: 'unsupported', reason: 'binary' }
    }
    let editable = stat.size <= SOURCE_EDIT_LIMIT && (stat.mode & 0o222) !== 0
    if (editable) {
      try {
        await access(file, constants.W_OK)
        await access(dirname(file), constants.W_OK)
      } catch { editable = false }
    }
    this.authorize(input)
    const baseline = sourceVersion(file, stat, bytes)
    return { ...meta, kind: 'text', editable, content, baseline }
  }

  private async original(input: SourceSave) {
    let current: SourceFile
    try {
      current = await this.read({ workspace: input.workspace, path: input.path })
    } catch (err) {
      if (sourceError(err) === 'NOT_FOUND') fail('CONFLICT')
      throw err
    }
    if (current.kind !== 'text' || current.baseline !== input.baseline) fail('CONFLICT')
    if (!current.editable) fail('FORBIDDEN')
    return current
  }

  // Stage the complete payload before the last baseline check. No fallback to truncating
  // the original. Exclusive creation uses a hard link so even a late name collision fails.
  private async publish(input: SourceTarget, data: Buffer, replacement?: SourceSave) {
    const { file, stat } = await this.target(input, false, !replacement)
    await publishSourceFile(file, stat, data, () => this.authorize(input),
      replacement ? () => this.original(replacement) : undefined)
  }

  save(input: SourceSave): Promise<SourceText> {
    return this.write(async () => {
      if (!saveSchema.safeParse(input).success || hasControls(input.content)) fail('FORBIDDEN')
      this.authorize(input)
      if (Buffer.byteLength(input.content) > SOURCE_EDIT_LIMIT) fail('TOO_LARGE')
      const data = Buffer.from(input.content)
      if (data.toString() !== input.content) fail('FORBIDDEN')
      if (input.baseline !== null) await this.original(input)
      await this.publish(input, data, input.baseline !== null ? input : undefined)
      const saved = await this.read({ workspace: input.workspace, path: input.path })
      if (saved.kind !== 'text' || saved.content !== input.content) fail('CONFLICT')
      return saved
    })
  }

  copy(input: SourceCopy): Promise<void> {
    return this.write(async () => {
      const { file, stat } = await this.target(input)
      if (!stat) fail('NOT_FOUND')
      if (stat.size > SOURCE_COPY_LIMIT) fail('TOO_LARGE')
      const data = await this.bytes(input, file, stat)
      await this.publish({ workspace: input.workspace, path: input.destination }, data)
    })
  }
}
