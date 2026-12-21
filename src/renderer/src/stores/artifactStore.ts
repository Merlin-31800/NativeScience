import { create } from 'zustand'

export type ArtifactType =
  | 'application/vnd.ant.code'
  | 'application/vnd.ant.react'
  | 'text/html'
  | 'image/svg+xml'
  | 'text/markdown'
  | string

export interface ArtifactData {
  id: string
  identifier: string
  title: string
  type: ArtifactType
  language?: string
  versions: string[]          // [v1 content, v2 content, ...]
  /** 与 versions 平行的时间戳（版本创建时刻）；旧数据缺省时由 loadPersistedArtifacts 回填 */
  versionTimestamps?: number[]
  activeVersionIndex: number  // 0-indexed
  isStreaming: boolean
  createdAt: number
  updatedAt: number
}

interface ArtifactStoreState {
  artifacts: Record<string, ArtifactData>
  activeArtifactId: string | null
  /** 最近一次打开的产物（close 不清除），供 Ctrl+] / 输入框胶囊重开 */
  lastOpenedId: string | null
  isOpen: boolean
  isGalleryOpen: boolean
  viewMode: 'preview' | 'code'
  width: number
  /** Artifacts 能力总开关（设置弹窗可关）：关 = 全部入口隐藏、斜杠失效、回灌停止 */
  enabled: boolean
  /** 生成完成后自动打开画布 */
  autoOpen: boolean

  // Actions
  openArtifact: (identifier: string) => void
  closeArtifact: () => void
  toggleOpen: () => void
  /** 重开最近产物（Ctrl+] / 胶囊）；无记录或产物已删则空操作 */
  reopenLast: () => void
  openGallery: () => void
  closeGallery: () => void
  toggleGallery: () => void
  setArtifactsEnabled: (enabled: boolean) => void
  setArtifactAutoOpen: (autoOpen: boolean) => void
  deleteArtifact: (identifier: string) => void
  setViewMode: (mode: 'preview' | 'code') => void
  setWidth: (width: number) => void
  setVersion: (identifier: string, versionIndex: number) => void
  /** 手动保存编辑：追加新版本并置为活跃（不覆盖历史）；流式生成中或内容无变化返回 false */
  saveArtifactEdit: (identifier: string, content: string) => boolean
  upsertArtifact: (data: {
    identifier: string
    title: string
    type: ArtifactType
    language?: string
    content: string
    isStreaming: boolean
  }) => void
  clearArtifacts: () => void
}

// ===== 会话间持久化（renderer 本地）：重启/崩溃后产物与编辑成果不丢 =====
const PERSIST_KEY = 'nexus-artifacts-store:v1'

function loadPersistedArtifacts(): Record<string, ArtifactData> {
  if (typeof window === 'undefined') return {}
  try {
    const raw = window.localStorage.getItem(PERSIST_KEY)
    if (!raw) return {}
    const parsed = JSON.parse(raw) as { artifacts?: Record<string, ArtifactData> }
    const arts = parsed?.artifacts
    if (!arts || typeof arts !== 'object') return {}
    for (const k of Object.keys(arts)) {
      if (!arts[k] || !Array.isArray(arts[k].versions)) return {}
      // 流式状态不可能跨会话存活，强制复位避免重启后永久禁编辑
      arts[k] = { ...arts[k], isStreaming: false }
      // shortcut: 旧数据无 versionTimestamps 时统一回填 updatedAt，时间不准；等真实版本流失真后可弃
      const a = arts[k]
      if (!Array.isArray(a.versionTimestamps) || a.versionTimestamps.length !== a.versions.length) {
        arts[k] = {
          ...a,
          versionTimestamps: a.versions.map(() => a.updatedAt || a.createdAt || Date.now())
        }
      }
    }
    return arts
  } catch {
    return {}
  }
}

let persistTimer: ReturnType<typeof setTimeout> | null = null
function persistArtifacts(artifacts: Record<string, ArtifactData>) {
  if (typeof window === 'undefined') return
  if (persistTimer) clearTimeout(persistTimer)
  persistTimer = setTimeout(() => {
    try {
      window.localStorage.setItem(PERSIST_KEY, JSON.stringify({ version: 1, artifacts }))
    } catch {}
    // 配额超限等写失败静默跳过：会话内功能不受影响
  }, 400)
}

// ===== 设置开关（localStorage 直存，与 persistArtifacts 分离互不影响）=====
const ENABLED_KEY = 'nexus_artifacts_enabled'
const AUTO_OPEN_KEY = 'nexus_artifact_auto_open'

function readFlag(key: string, defaultValue: boolean): boolean {
  if (typeof window === 'undefined') return defaultValue
  try {
    const raw = window.localStorage.getItem(key)
    if (raw === null) return defaultValue
    return raw === 'true'
  } catch {
    return defaultValue
  }
}

function writeFlag(key: string, value: boolean) {
  if (typeof window === 'undefined') return
  try {
    window.localStorage.setItem(key, String(value))
  } catch {}
}

export const useArtifactStore = create<ArtifactStoreState>((set, get) => ({
  artifacts: loadPersistedArtifacts(),
  activeArtifactId: null,
  lastOpenedId: null,
  isOpen: false,
  isGalleryOpen: false,
  viewMode: 'preview',
  width: 520,
  enabled: readFlag(ENABLED_KEY, true),
  autoOpen: readFlag(AUTO_OPEN_KEY, true),

  openArtifact: (identifier: string) => {
    const art = get().artifacts[identifier]
    const defaultView =
      art &&
      (art.type === 'application/vnd.ant.react' ||
        art.type === 'text/html' ||
        art.type === 'image/svg+xml' ||
        art.type === 'text/markdown')
        ? 'preview'
        : 'code'
    set({
      activeArtifactId: identifier,
      lastOpenedId: identifier,
      isOpen: true,
      isGalleryOpen: false,
      viewMode: defaultView
    })
  },

  closeArtifact: () => {
    set({ isOpen: false })
  },

  toggleOpen: () => {
    set((state) => ({ isOpen: !state.isOpen }))
  },

  reopenLast: () => {
    const { lastOpenedId, artifacts, isOpen, activeArtifactId } = get()
    if (!lastOpenedId || !artifacts[lastOpenedId]) return
    if (isOpen && activeArtifactId === lastOpenedId) {
      set({ isOpen: false })
    } else {
      get().openArtifact(lastOpenedId)
    }
  },

  openGallery: () => {
    set({ isGalleryOpen: true })
  },

  closeGallery: () => {
    set({ isGalleryOpen: false })
  },

  toggleGallery: () => {
    set((state) => ({ isGalleryOpen: !state.isGalleryOpen }))
  },

  setArtifactsEnabled: (enabled: boolean) => {
    set({ enabled })
    writeFlag(ENABLED_KEY, enabled)
  },

  setArtifactAutoOpen: (autoOpen: boolean) => {
    set({ autoOpen })
    writeFlag(AUTO_OPEN_KEY, autoOpen)
  },

  deleteArtifact: (identifier: string) => {
    set((state) => {
      const next = { ...state.artifacts }
      delete next[identifier]
      const wasActive = state.activeArtifactId === identifier
      return {
        artifacts: next,
        activeArtifactId: wasActive ? null : state.activeArtifactId,
        isOpen: wasActive ? false : state.isOpen,
        lastOpenedId: state.lastOpenedId === identifier ? null : state.lastOpenedId
      }
    })
  },

  setViewMode: (mode: 'preview' | 'code') => {
    set({ viewMode: mode })
  },

  setWidth: (width: number) => {
    const clamped = Math.max(320, Math.min(width, Math.floor(window.innerWidth * 0.85)))
    set({ width: clamped })
  },

  setVersion: (identifier: string, versionIndex: number) => {
    set((state) => {
      const art = state.artifacts[identifier]
      if (!art || versionIndex < 0 || versionIndex >= art.versions.length) return state
      return {
        artifacts: {
          ...state.artifacts,
          [identifier]: {
            ...art,
            activeVersionIndex: versionIndex
          }
        }
      }
    })
  },

  saveArtifactEdit: (identifier: string, content: string) => {
    const art = get().artifacts[identifier]
    if (!art || art.isStreaming) return false
    const current = art.versions[art.activeVersionIndex]
    if (content === current) return false
    set((state) => {
      const target = state.artifacts[identifier]
      if (!target || target.isStreaming) return state
      const versions = [...target.versions, content]
      const timestamps = [...(target.versionTimestamps || target.versions.map(() => target.updatedAt)), Date.now()]
      return {
        artifacts: {
          ...state.artifacts,
          [identifier]: {
            ...target,
            versions,
            versionTimestamps: timestamps,
            activeVersionIndex: versions.length - 1,
            updatedAt: Date.now()
          }
        }
      }
    })
    return true
  },

  upsertArtifact: ({ identifier, title, type, language, content, isStreaming }) => {
    set((state) => {
      const existing = state.artifacts[identifier]
      const now = Date.now()

      if (!existing) {
        // 新建 Artifact
        const newArt: ArtifactData = {
          id: identifier,
          identifier,
          title: title || 'Artifact',
          type: type || 'application/vnd.ant.code',
          language: language || 'typescript',
          versions: [content],
          versionTimestamps: [now],
          activeVersionIndex: 0,
          isStreaming,
          createdAt: now,
          updatedAt: now
        }
        return {
          artifacts: {
            ...state.artifacts,
            [identifier]: newArt
          }
        }
      }

      // 已有 Artifact: 如果当前正在流式输出该版本，则直接更新当前活跃版本内容
      const versions = [...existing.versions]
      const currentIdx = existing.activeVersionIndex

      // 若旧版本已完成且又有新的内容流进入且当前并非流式追加态，则推入新版本
      if (!existing.isStreaming && isStreaming && content.length > 0 && content !== versions[versions.length - 1]) {
        versions.push(content)
        const timestamps = [...(existing.versionTimestamps || existing.versions.map(() => existing.updatedAt)), now]
        return {
          artifacts: {
            ...state.artifacts,
            [identifier]: {
              ...existing,
              title: title || existing.title,
              type: type || existing.type,
              language: language || existing.language,
              versions,
              versionTimestamps: timestamps,
              activeVersionIndex: versions.length - 1,
              isStreaming,
              updatedAt: now
            }
          }
        }
      }

      // 否则更新当前版本内容
      versions[currentIdx] = content
      return {
        artifacts: {
          ...state.artifacts,
          [identifier]: {
            ...existing,
            title: title || existing.title,
            type: type || existing.type,
            language: language || existing.language,
            versions,
            isStreaming,
            updatedAt: now
          }
        }
      }
    })
  },

  clearArtifacts: () => {
    set({ artifacts: {}, activeArtifactId: null, lastOpenedId: null, isOpen: false })
  }
}))

if (typeof window !== 'undefined') {
  ;(window as any).useArtifactStore = useArtifactStore
  // 任意变更防抖落盘（含 clearArtifacts 写回空对象）
  useArtifactStore.subscribe((state) => persistArtifacts(state.artifacts))
}
