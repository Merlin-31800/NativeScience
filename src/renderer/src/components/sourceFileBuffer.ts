import { parentFilePath } from '@shared/remoteFiles'
import { SOURCE_EDIT_LIMIT, type SourceError, type SourceFile, type SourceFileApi, type SourceResult, type SourceSave } from '@shared/sourceFiles'

export const AUTOSAVE_DELAY_MS = 800
const normalize = (value: string) => value.replace(/\r\n?/g, '\n')

type BufferState = {
  file?: SourceFile
  draft: string
  dirty: boolean
  saving: boolean
  saved: boolean
  composition?: string
  destination?: string
  error?: SourceError
  disk?: SourceResult<SourceFile>
}

// Keep the pending write and its baseline with the workspace draft. Returning to a
// workspace while IPC is outstanding must not create a second writer for that draft.
export class SourceFileBuffer {
  private state: BufferState = { draft: '', dirty: false, saving: false, saved: false }
  private persisted = ''
  private newline = '\n'
  private listeners = new Set<() => void>()
  private writing?: Promise<boolean>
  private readVersion = 0
  private checkAfterWrite = false

  constructor(
    private api: SourceFileApi,
    private workspace: string,
    private retain: (buffer: SourceFileBuffer | undefined) => void
  ) {}

  snapshot = () => this.state
  subscribe = (listener: () => void) => {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  private update(patch: Partial<BufferState>) {
    this.state = { ...this.state, ...patch }
    this.retain(this.state.dirty || this.state.saving ? this : undefined)
    for (const listener of this.listeners) listener()
  }

  load(file?: SourceFile) {
    this.readVersion++
    this.persisted = file?.kind === 'text' ? normalize(file.content) : ''
    this.newline = file?.kind === 'text' ? file.content.match(/\r\n?|\n/)?.[0] ?? '\n' : '\n'
    this.update({ file, draft: this.persisted, dirty: false, saved: false, error: undefined, disk: undefined, destination: undefined })
  }

  // IME candidates live only in the visible editor. A workspace change can
  // cancel composition without turning an intermediate candidate into a draft.
  compose(composition?: string) {
    if (composition !== this.state.composition) this.update({ composition })
  }

  // Save as must pause writes to the original even when the editor remounts.
  // An empty path still means that the destination form is open.
  setDestination(destination?: string) {
    this.update({ destination })
  }

  edit(draft: string) {
    const { file } = this.state
    if (file?.kind !== 'text' || !file.editable || draft === this.state.draft) return
    this.update({ draft, dirty: draft !== this.persisted, saved: false, error: undefined })
  }

  // The main process only exposes a single directory watcher. Share the explorer's
  // notifications and discard reads overtaken by another read or a save.
  checkDisk = async (folder: string) => {
    const { file, saving } = this.state
    if (file?.kind !== 'text' || parentFilePath(file.path) !== folder) return
    if (saving) {
      this.checkAfterWrite = true
      return
    }
    const version = ++this.readVersion
    const disk = await this.readDisk(file.path)
    if (!this.listeners.size || version !== this.readVersion) return
    if (!disk.ok && disk.error !== 'NOT_FOUND' && disk.error !== 'FORBIDDEN') return
    if (disk.ok && disk.value.kind === 'text' && disk.value.baseline === file.baseline) {
      if (this.state.disk && !this.state.disk.ok) this.update({ disk: undefined })
      return
    }
    if (disk.ok && !this.state.dirty && this.state.composition === undefined && this.state.destination === undefined) this.load(disk.value)
    else this.update({ disk, saved: false })
  }

  private async readDisk(path: string): Promise<SourceResult<SourceFile>> {
    try { return await this.api.read({ workspace: this.workspace, path }) }
    catch { return { ok: false, error: 'IO' } }
  }

  // A shortcut or a file switch during a save waits for that result. If typing
  // continued, the next write must use the returned baseline, never the old one.
  async save(as?: string): Promise<boolean> {
    if (this.writing) {
      if (as !== undefined || !await this.writing) return false
      return this.save(as)
    }
    const { file, draft, dirty, disk } = this.state
    if (this.state.composition !== undefined || this.state.destination !== as || as === '') return false
    if (!dirty && !as) return true
    if (!this.listeners.size || file?.kind !== 'text' || !file.editable || (disk && !as)) return false
    const content = draft.replaceAll('\n', this.newline)
    if (new TextEncoder().encode(content).byteLength > SOURCE_EDIT_LIMIT) {
      this.update({ error: 'TOO_LARGE' })
      return false
    }
    this.readVersion++
    this.update({ saving: true, saved: false, error: undefined })
    this.writing = this.write({ workspace: this.workspace, path: as ?? file.path, content, baseline: as ? null : file.baseline })
    try {
      return await this.writing
    } finally {
      this.writing = undefined
      this.update({ saving: false })
      if (this.checkAfterWrite && this.listeners.size) void this.checkDisk(parentFilePath(file.path))
      this.checkAfterWrite = false
    }
  }

  private async write(input: SourceSave) {
    try {
      const reply = await this.api.save(input)
      if (!reply.ok) {
        if (reply.error === 'CONFLICT' && input.baseline !== null) {
          this.update({ disk: await this.readDisk(input.path) })
        } else this.update({ error: reply.error })
        return false
      }
      this.persisted = normalize(reply.value.content)
      const dirty = this.state.draft !== this.persisted
      this.update({ file: reply.value, dirty, saved: !dirty, disk: undefined, destination: undefined })
      return true
    } catch {
      this.update({ error: 'IO' })
      return false
    }
  }
}
