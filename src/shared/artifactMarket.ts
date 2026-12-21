// Artifact 市场共享契约（1:1 对齐 ZCode 插件市场三层清单设计，见
// D:\nexus-audit\Artifacts\01_调研_ZCode插件市场架构逆向.md）：
// ① 来源判别联合 source（ZCode zod discriminatedUnion 的手写子集）
// ② 市场清单 marketplace.json（name/plugins[]/owner/featured/category/publisherType）
// ③ 包清单 .zcode-plugin/plugin.json（name/version/description/artifacts 组件目录）
// 本模块不 import electron，供主进程服务、renderer 类型与 bun:test 直接复用。

export const PACK_NAME_RE = /^[a-z0-9][a-z0-9._-]{0,127}$/

export type ArtifactSource =
  | { source: 'directory'; path: string }
  | { source: 'file'; path: string }
  | { source: 'url'; url: string }
  | { source: 'github'; repo: string; ref?: string; path?: string }
  | { source: 'git'; url: string; ref?: string; path?: string }

/** 市场清单中的一个条目（分发元数据与来源；icon/keywords 等展示字段按 ZCode schema 预留） */
export interface MarketplaceEntry {
  name: string
  version?: string
  description?: string
  source: ArtifactSource
  category?: string
  publisherType?: 'official' | 'community'
  icon?: string
}

export interface MarketplaceManifest {
  name: string
  description?: string
  owner?: { name: string; url?: string }
  /** 静态策展推荐位（对齐 ZCode featured：目录顶部精选，无推荐算法） */
  featured?: string[]
  plugins: MarketplaceEntry[]
}

/** .zcode-plugin/plugin.json；artifacts 为 nexus 扩展组件字段（ZCode 探测器会忽略未知字段） */
export interface PackManifest {
  name: string
  version?: string
  description?: string
  author?: { name?: string; url?: string }
  license?: string
  /** 包内 artifact 组件目录名（相对包根），缺省 'artifacts' */
  artifacts?: string
}

/** 安装登记（对齐 ZCode installed_plugins.json：id=<name>@<marketplace> + 指针不存内容） */
export interface InstalledPack {
  id: string
  name: string
  marketplace: string
  version: string
  installPath: string
  installedAt: string
  updatedAt: string
  /** 内联启停（ZCode 存 config.json plugins.enabledPlugins 是为 user/project 双 scope；
   *  nexus 仅 user scope，内联进登记表语义等价、少一个文件）。新装默认 true。 */
  enabled: boolean
  /** bundled 播种包：不可卸载，只能停用（对齐 ZCode suppressedBuiltins 语义） */
  builtin?: boolean
}

/** 已知市场登记（对齐 ZCode known_marketplaces.json） */
export interface KnownMarketplace {
  id: string
  source: ArtifactSource
  name: string
  description?: string
  addedAt: string
  pluginCount: number
  lastUpdated?: string
  builtin?: boolean
}

export interface PackArtifact {
  identifier: string
  title: string
  type: string
  language?: string
  content: string
}

export type ValidationResult<T> = { ok: true; value: T } | { ok: false; error: string }

/** 服务/IPC 统一返回形状（主进程 marketService 与 preload 契约共用） */
export type MarketResult<T> = { ok: true; value: T } | { ok: false; error: string }

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

/** 来源判别联合校验（缺字段/未知 source/空串一律拒绝，fail-closed） */
export function validateArtifactSource(raw: unknown): ValidationResult<ArtifactSource> {
  if (!isPlainObject(raw) || typeof raw.source !== 'string') return { ok: false, error: 'source 缺失或非法' }
  const s = raw.source
  if (s === 'directory' || s === 'file') {
    if (typeof raw.path !== 'string' || raw.path.length === 0) return { ok: false, error: `${s} 源缺少 path` }
    return { ok: true, value: { source: s, path: raw.path } }
  }
  if (s === 'url') {
    if (typeof raw.url !== 'string' || !/^https?:\/\//.test(raw.url)) return { ok: false, error: 'url 源缺少合法 url' }
    return { ok: true, value: { source: 'url', url: raw.url } }
  }
  if (s === 'github' || s === 'git') {
    const repoOrUrl = s === 'github' ? raw.repo : raw.url
    if (typeof repoOrUrl !== 'string' || repoOrUrl.length === 0) return { ok: false, error: `${s} 源缺少 ${s === 'github' ? 'repo' : 'url'}` }
    const value: ArtifactSource = s === 'github'
      ? { source: 'github', repo: repoOrUrl as string, ref: optionalStr(raw.ref), path: optionalStr(raw.path) }
      : { source: 'git', url: repoOrUrl as string, ref: optionalStr(raw.ref), path: optionalStr(raw.path) }
    return { ok: true, value }
  }
  return { ok: false, error: `不支持的来源类型: ${s}` }
}

function optionalStr(v: unknown): string | undefined {
  return typeof v === 'string' && v.length > 0 ? v : undefined
}

/** 包清单校验：name 规则同 ZCode；artifacts 目录名必须留在包根内（拒绝绝对路径/..） */
export function validatePackManifest(raw: unknown): ValidationResult<PackManifest> {
  if (!isPlainObject(raw)) return { ok: false, error: 'plugin.json 不是对象' }
  if (typeof raw.name !== 'string' || !PACK_NAME_RE.test(raw.name)) {
    return { ok: false, error: `包名非法（须匹配 ${PACK_NAME_RE.source}）` }
  }
  if (raw.artifacts !== undefined) {
    // 不用 node path（renderer 侧共享）：绝对路径 = 盘符/UNC/POSIX 根；同时拒绝 .. 段
    const absRe = /^([a-zA-Z]:[\\/]|\\\\|\/)/
    if (typeof raw.artifacts !== 'string' || raw.artifacts.length === 0 ||
        absRe.test(raw.artifacts) || raw.artifacts.split(/[\\/]/).includes('..')) {
      return { ok: false, error: 'artifacts 目录必须是非空的包内相对路径' }
    }
  }
  const author =
    isPlainObject(raw.author) && typeof raw.author.name === 'string' && raw.author.name.length > 0
      ? { name: raw.author.name, url: optionalStr(raw.author.url) }
      : undefined
  return {
    ok: true,
    value: {
      name: raw.name,
      version: optionalStr(raw.version),
      description: optionalStr(raw.description),
      author: author && author.name ? author : undefined,
      license: optionalStr(raw.license),
      artifacts: optionalStr(raw.artifacts)
    }
  }
}

/** 市场清单校验：name 合法 + plugins 数组且每条 name/source 合法；featured 必须指向存在的条目 */
export function validateMarketplaceManifest(raw: unknown): ValidationResult<MarketplaceManifest> {
  if (!isPlainObject(raw)) return { ok: false, error: 'marketplace.json 不是对象' }
  if (typeof raw.name !== 'string' || !PACK_NAME_RE.test(raw.name)) {
    return { ok: false, error: `市场名非法（须匹配 ${PACK_NAME_RE.source}）` }
  }
  if (!Array.isArray(raw.plugins)) return { ok: false, error: 'plugins 必须是数组' }
  const entries: MarketplaceEntry[] = []
  const names = new Set<string>()
  for (const item of raw.plugins) {
    if (!isPlainObject(item) || typeof item.name !== 'string' || !PACK_NAME_RE.test(item.name)) {
      return { ok: false, error: '存在 name 非法的市场条目' }
    }
    if (names.has(item.name)) return { ok: false, error: `条目重名: ${item.name}` }
    const source = validateArtifactSource(item.source)
    if (!source.ok) return { ok: false, error: `条目 ${item.name}: ${source.error}` }
    names.add(item.name)
    entries.push({
      name: item.name,
      version: optionalStr(item.version),
      description: optionalStr(item.description),
      source: source.value,
      category: optionalStr(item.category),
      publisherType: item.publisherType === 'community' ? 'community' : item.publisherType === 'official' ? 'official' : undefined,
      icon: optionalStr(item.icon)
    })
  }
  let featured: string[] | undefined
  if (raw.featured !== undefined) {
    if (!Array.isArray(raw.featured) || raw.featured.some((f) => typeof f !== 'string')) {
      return { ok: false, error: 'featured 必须是字符串数组' }
    }
    const unknown = (raw.featured as string[]).filter((f) => !names.has(f))
    if (unknown.length > 0) return { ok: false, error: `featured 引用了不存在的条目: ${unknown.join(', ')}` }
    featured = raw.featured as string[]
  }
  const owner =
    isPlainObject(raw.owner) && typeof raw.owner.name === 'string' && raw.owner.name.length > 0
      ? { name: raw.owner.name, url: optionalStr(raw.owner.url) }
      : undefined
  return {
    ok: true,
    value: {
      name: raw.name,
      description: optionalStr(raw.description),
      owner: owner && owner.name ? owner : undefined,
      featured,
      plugins: entries
    }
  }
}

/** 语义化版本比较（按 '.' 分段数值比较，段数不足补 0；非数字段按字符串比）。返回 -1/0/1 */
export function compareVersions(a: string, b: string): number {
  const pa = a.split('.')
  const pb = b.split('.')
  const len = Math.max(pa.length, pb.length)
  for (let i = 0; i < len; i++) {
    const sa = pa[i] ?? '0'
    const sb = pb[i] ?? '0'
    const na = /^\d+$/.test(sa)
    const nb = /^\d+$/.test(sb)
    let c: number
    if (na && nb) c = Number(sa) - Number(sb)
    else c = sa < sb ? -1 : sa > sb ? 1 : 0
    if (c !== 0) return c < 0 ? -1 : 1
  }
  return 0
}

/**
 * 包内 artifact 文件格式：`---` 围栏 front-matter（identifier/title/type/language，
 * 与 <antArtifact> 标签属性一一对应）+ 正文。
 */
export function parsePackArtifactFile(fileName: string, text: string): PackArtifact | null {
  const m = text.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/)
  if (!m) return null
  const attrs: Record<string, string> = {}
  for (const line of m[1].split(/\r?\n/)) {
    const idx = line.indexOf(':')
    if (idx > 0) attrs[line.slice(0, idx).trim()] = line.slice(idx + 1).trim()
  }
  const content = text.slice(m[0].length).replace(/^\r?\n/, '')
  const stem = fileName.replace(/\.[^.]+$/, '')
  if (!attrs.type) return null
  return {
    identifier: attrs.identifier || stem,
    title: attrs.title || stem,
    type: attrs.type,
    language: optionalStr(attrs.language),
    content
  }
}

/** 发布流（P1）：把 artifact 序列化为带 front-matter 的包文件文本 */
export function serializePackArtifact(a: PackArtifact): string {
  const lines = ['---', `identifier: ${a.identifier}`, `title: ${a.title}`, `type: ${a.type}`]
  if (a.language) lines.push(`language: ${a.language}`)
  return `${lines.join('\n')}\n---\n\n${a.content}`
}

/** 解析 "name" 或 "name@marketplace" 引用（ZCode install 语法） */
export function parsePackRef(ref: string): { name: string; marketplace?: string } | null {
  const at = ref.lastIndexOf('@')
  if (at <= 0) return PACK_NAME_RE.test(ref) ? { name: ref } : null
  const name = ref.slice(0, at)
  const marketplace = ref.slice(at + 1)
  if (!PACK_NAME_RE.test(name) || !PACK_NAME_RE.test(marketplace)) return null
  return { name, marketplace }
}
