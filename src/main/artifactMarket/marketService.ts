import * as fs from 'fs'
import * as fsp from 'fs/promises'
import * as os from 'os'
import * as path from 'path'
import { createHash } from 'crypto'
import {
  ArtifactSource,
  InstalledPack,
  KnownMarketplace,
  MarketplaceManifest,
  MarketResult,
  PACK_NAME_RE,
  PackArtifact,
  PackManifest,
  parsePackArtifactFile,
  parsePackRef,
  compareVersions,
  serializePackArtifact,
  validateMarketplaceManifest,
  validatePackManifest
} from '../../shared/artifactMarket'
import { resolvePathBoundary } from '../utils/workspacePath'

/**
 * Artifact 市场内核（主进程）：存储布局 1:1 对齐 ZCode 插件市场四件套
 * （known_marketplaces.json / installed_artifacts.json / marketplaces/<id>/ 目录缓存 /
 *  cache/<市场>/<包>/<版本>/ 本体）。registry 只存指针与元数据，本体在 cache。
 * 不 import electron：rootDir 由调用方注入（app.getPath('userData')/artifacts-market），
 * 测试用 temp 目录直测。
 */

export const BUNDLED_MARKETPLACE_ID = 'nexus-bundled'

/** 内置播种包定义（seed.ts 提供；文件相对包根） */
export interface BundledPackDef {
  entry: { name: string; version: string; description?: string; category?: string }
  manifest: PackManifest
  files: Record<string, string>
}

export interface BundledSeed {
  id: string
  description?: string
  featured?: string[]
  packs: BundledPackDef[]
}

// MarketResult 从 shared/artifactMarket 导入（IPC 契约共用形状）

export interface ArtifactMarketService {
  seedIfNeeded(): Promise<void>
  listMarketplaces(): Promise<KnownMarketplace[]>
  listCatalog(id: string): Promise<{ manifest: MarketplaceManifest; sourceRoot: string | null } | null>
  addMarketplace(input: { source: ArtifactSource; description?: string }): Promise<MarketResult<{ id: string }>>
  removeMarketplace(id: string): Promise<MarketResult<true>>
  refreshMarketplace(id: string): Promise<MarketResult<{ pluginCount: number }>>
  install(packRef: string): Promise<MarketResult<InstalledPack>>
  uninstall(id: string): Promise<MarketResult<true>>
  setEnabled(id: string, enabled: boolean): Promise<MarketResult<InstalledPack>>
  listInstalled(): Promise<InstalledPack[]>
  /** version 比对产出 update-available（对齐 ZCode updateStatus） */
  checkUpdates(): Promise<Array<{ id: string; updateStatus: 'none' | 'update-available' }>>
  readPackArtifacts(id: string): Promise<MarketResult<PackArtifact[]>>
  /** 发布流（P1，upsert-dev-marketplace 模式）：把 artifact 写成 pack 目录并 upsert 市场 marketplace.json */
  publishToMarketplace(input: {
    marketplaceDir: string
    pack: { name: string; version: string; description?: string; category?: string; artifacts: PackArtifact[] }
  }): Promise<MarketResult<{ packDir: string }>>
}

interface KnownFile {
  version: 1
  marketplaces: KnownMarketplace[]
}
interface InstalledFile {
  version: 1
  packs: InstalledPack[]
}

export function createArtifactMarketService(opts: {
  rootDir: string
  bundledSeed?: BundledSeed | null
}): ArtifactMarketService {
  const { rootDir, bundledSeed } = opts
  const knownFile = path.join(rootDir, 'known_marketplaces.json')
  const installedFile = path.join(rootDir, 'installed_artifacts.json')
  const marketsDir = path.join(rootDir, 'marketplaces')
  const cacheDir = path.join(rootDir, 'cache')

  // ---- registry IO（tmp+rename 防半写损坏登记表） ----
  async function readJson<T>(file: string): Promise<T | null> {
    try {
      return JSON.parse(await fsp.readFile(file, 'utf-8')) as T
    } catch {
      return null
    }
  }
  async function writeJson(file: string, data: unknown): Promise<void> {
    await fsp.mkdir(path.dirname(file), { recursive: true })
    const tmp = `${file}.tmp`
    await fsp.writeFile(tmp, JSON.stringify(data, null, 2), 'utf-8')
    await fsp.rename(tmp, file)
  }
  async function readKnown(): Promise<KnownFile> {
    return (await readJson<KnownFile>(knownFile)) ?? { version: 1, marketplaces: [] }
  }
  async function readInstalled(): Promise<InstalledFile> {
    return (await readJson<InstalledFile>(installedFile)) ?? { version: 1, packs: [] }
  }

  function resolveWithin(root: string, rel: string): string | null {
    // Explicit policy: lexical check + parent-fallback realpath (supports targets
    // that do not exist yet while blocking symlink/dangling-link escapes), UNC
    // rejected, workspace root itself allowed (manifest source may be `.`).
    const result = resolvePathBoundary(root, rel, {
      rejectUnc: true,
      allowRoot: true,
      trim: false,
      realpath: 'parent-fallback'
    })
    return result.ok ? result.path : null
  }

  /** directory 源 → 市场根；file 源 → 该 json 文件。远端源 P0 拒绝（fail-closed） */
  async function resolveMarketRoot(source: ArtifactSource): Promise<MarketResult<{ root: string; manifestFile: string }>> {
    if (source.source === 'directory') {
      const root = path.resolve(source.path)
      if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) return { ok: false, error: `市场目录不存在: ${source.path}` }
      // 探测顺序对齐 ZCode：根级 marketplace.json → .claude-plugin/marketplace.json
      const candidates = [path.join(root, 'marketplace.json'), path.join(root, '.claude-plugin', 'marketplace.json')]
      const manifestFile = candidates.find((c) => fs.existsSync(c))
      if (!manifestFile) return { ok: false, error: '目录中没有 marketplace.json（探测 根级 与 .claude-plugin/）' }
      return { ok: true, value: { root, manifestFile } }
    }
    if (source.source === 'file') {
      const file = path.resolve(source.path)
      if (!fs.existsSync(file) || !fs.statSync(file).isFile()) return { ok: false, error: `市场清单文件不存在: ${source.path}` }
      return { ok: true, value: { root: path.dirname(file), manifestFile: file } }
    }
    return { ok: false, error: '暂不支持远端市场源（url/github/git 计划于 P2 实现）' }
  }

  async function loadManifestFrom(manifestFile: string): Promise<MarketResult<MarketplaceManifest>> {
    let raw: unknown
    try {
      raw = JSON.parse(await fsp.readFile(manifestFile, 'utf-8'))
    } catch {
      return { ok: false, error: 'marketplace.json 不是合法 JSON' }
    }
    return validateMarketplaceManifest(raw)
  }

  async function cacheCatalog(id: string, manifest: MarketplaceManifest): Promise<void> {
    await writeJson(path.join(marketsDir, id, 'marketplace.json'), manifest)
  }

  // ---- 内置播种（幂等：.nexus-seed.json 内容 hash，只在意/hash 变化时重写） ----
  async function seedIfNeeded(): Promise<void> {
    if (!bundledSeed) return
    const id = bundledSeed.id
    for (const pack of bundledSeed.packs) {
      const target = path.join(cacheDir, id, pack.manifest.name, pack.manifest.version || '0.0.0')
      const hash = createHash('sha256').update(JSON.stringify(pack.manifest) + JSON.stringify(pack.files)).digest('hex')
      const markerPath = path.join(target, '.nexus-seed.json')
      let existing: { hash?: string } | null = null
      try {
        existing = JSON.parse(await fsp.readFile(markerPath, 'utf-8'))
      } catch {
        /* 首次播种或内容变更 */
      }
      if (existing?.hash === hash) continue
      await fsp.rm(target, { recursive: true, force: true })
      for (const [rel, content] of Object.entries(pack.files)) {
        const dest = resolveWithin(target, rel)
        if (!dest) throw new Error(`播种文件路径越界: ${rel}`)
        await fsp.mkdir(path.dirname(dest), { recursive: true })
        await fsp.writeFile(dest, content, 'utf-8')
      }
      await writeJson(path.join(target, '.zcode-plugin', 'plugin.json'), pack.manifest)
      await writeJson(markerPath, {
        version: 1,
        hash,
        marketplace: id,
        plugin: pack.manifest.name,
        pluginVersion: pack.manifest.version || '0.0.0'
      })
    }
    // 合并目录：内置市场清单由播种数据生成（对齐 ZCode bundled 分片并入官方目录）
    const manifest: MarketplaceManifest = {
      name: id,
      description: bundledSeed.description,
      featured: bundledSeed.featured,
      plugins: bundledSeed.packs.map((p) => ({
        name: p.entry.name,
        version: p.entry.version,
        description: p.entry.description,
        source: { source: 'directory', path: `./${p.manifest.name}` },
        category: p.entry.category,
        publisherType: 'official' as const
      }))
    }
    await cacheCatalog(id, manifest)
    const known = await readKnown()
    if (!known.marketplaces.some((m) => m.id === id)) {
      known.marketplaces.unshift({
        id,
        name: id,
        source: { source: 'directory', path: '' },
        description: bundledSeed.description,
        addedAt: new Date().toISOString(),
        pluginCount: manifest.plugins.length,
        builtin: true
      })
      await writeJson(knownFile, known)
    }
  }

  // ---- 市场注册 ----
  async function addMarketplace(input: { source: ArtifactSource; description?: string }): Promise<MarketResult<{ id: string }>> {
    const resolved = await resolveMarketRoot(input.source)
    if (!resolved.ok) return resolved
    const manifest = await loadManifestFrom(resolved.value.manifestFile)
    if (!manifest.ok) return manifest
    const id = manifest.value.name
    const known = await readKnown()
    const existing = known.marketplaces.find((m) => m.id === id)
    await cacheCatalog(id, manifest.value)
    const record: KnownMarketplace = {
      id,
      name: id,
      source: input.source,
      description: input.description ?? manifest.value.description,
      addedAt: existing?.addedAt ?? new Date().toISOString(),
      pluginCount: manifest.value.plugins.length,
      lastUpdated: new Date().toISOString()
    }
    if (existing) Object.assign(existing, record, { addedAt: existing.addedAt })
    else known.marketplaces.push(record)
    await writeJson(knownFile, known)
    return { ok: true, value: { id } }
  }

  async function removeMarketplace(id: string): Promise<MarketResult<true>> {
    if (id === BUNDLED_MARKETPLACE_ID) return { ok: false, error: '内置市场不可移除' }
    const known = await readKnown()
    if (!known.marketplaces.some((m) => m.id === id)) return { ok: false, error: `未知市场: ${id}` }
    known.marketplaces = known.marketplaces.filter((m) => m.id !== id)
    await writeJson(knownFile, known)
    await fsp.rm(path.join(marketsDir, id), { recursive: true, force: true })
    return { ok: true, value: true }
  }

  async function refreshMarketplace(id: string): Promise<MarketResult<{ pluginCount: number }>> {
    if (id === bundledSeed?.id) {
      await seedIfNeeded()
      return { ok: true, value: { pluginCount: bundledSeed.packs.length } }
    }
    const known = await readKnown()
    const record = known.marketplaces.find((m) => m.id === id)
    if (!record) return { ok: false, error: `未知市场: ${id}` }
    const result = await addMarketplace({ source: record.source, description: record.description })
    if (!result.ok) return result
    const manifest = await readJson<MarketplaceManifest>(path.join(marketsDir, id, 'marketplace.json'))
    return { ok: true, value: { pluginCount: manifest?.plugins.length ?? 0 } }
  }

  async function listMarketplaces(): Promise<KnownMarketplace[]> {
    return (await readKnown()).marketplaces
  }

  async function listCatalog(id: string): Promise<{ manifest: MarketplaceManifest; sourceRoot: string | null } | null> {
    const manifest = await readJson<MarketplaceManifest>(path.join(marketsDir, id, 'marketplace.json'))
    if (!manifest) return null
    const known = await readKnown()
    const record = known.marketplaces.find((m) => m.id === id)
    let sourceRoot: string | null = null
    if (record?.source.source === 'directory') sourceRoot = path.resolve(record.source.path)
    else if (record?.source.source === 'file') sourceRoot = path.dirname(path.resolve(record.source.path))
    return { manifest, sourceRoot }
  }

  // ---- 安装 / 卸载 / 启停 ----
  async function findEntry(name: string, marketplace?: string): Promise<MarketResult<{ marketplaceId: string; manifest: MarketplaceManifest; entry: MarketplaceManifest['plugins'][number] }>> {
    const candidates = marketplace ? [marketplace] : [bundledSeed?.id, ...(await listMarketplaces()).map((m) => m.id)].filter((v): v is string => !!v)
    for (const mid of candidates) {
      const manifest = await readJson<MarketplaceManifest>(path.join(marketsDir, mid, 'marketplace.json'))
      const entry = manifest?.plugins.find((p) => p.name === name)
      if (manifest && entry) return { ok: true, value: { marketplaceId: mid, manifest, entry } }
    }
    return { ok: false, error: `市场目录中找不到包: ${marketplace ? `${name}@${marketplace}` : name}（可先刷新市场源）` }
  }

  async function install(packRef: string): Promise<MarketResult<InstalledPack>> {
    const ref = parsePackRef(packRef)
    if (!ref) return { ok: false, error: `包引用非法: ${packRef}（期望 name 或 name@marketplace）` }
    const found = await findEntry(ref.name, ref.marketplace)
    if (!found.ok) return found
    const { marketplaceId, entry } = found.value
    const version = entry.version ?? '0.0.0'
    const record: InstalledPack = {
      id: `${entry.name}@${marketplaceId}`,
      name: entry.name,
      marketplace: marketplaceId,
      version,
      installPath: path.join(cacheDir, marketplaceId, entry.name, version),
      installedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      enabled: true,
      builtin: marketplaceId === BUNDLED_MARKETPLACE_ID
    }

    if (!record.builtin) {
      if (entry.source.source !== 'directory') {
        return { ok: false, error: '该来源类型暂不支持安装（P0 仅支持目录型市场）' }
      }
      const catalog = await listCatalog(marketplaceId)
      const marketRoot = catalog?.sourceRoot
      if (!marketRoot) return { ok: false, error: `市场源不可解析: ${marketplaceId}` }
      const packRoot = resolveWithin(marketRoot, entry.source.path)
      if (!packRoot) return { ok: false, error: `条目路径越界: ${entry.source.path}` }
      const manifestFile = path.join(packRoot, '.zcode-plugin', 'plugin.json')
      let raw: unknown
      try {
        raw = JSON.parse(await fsp.readFile(manifestFile, 'utf-8'))
      } catch {
        return { ok: false, error: `包清单缺失或非法: ${manifestFile}` }
      }
      const pm = validatePackManifest(raw)
      if (!pm.ok) return pm
      if (pm.value.name !== entry.name) return { ok: false, error: `包名与市场条目不一致: ${pm.value.name} ≠ ${entry.name}` }
      await fsp.rm(record.installPath, { recursive: true, force: true })
      await fsp.mkdir(path.dirname(record.installPath), { recursive: true })
      await fsp.cp(packRoot, record.installPath, { recursive: true })
    }

    const installed = await readInstalled()
    const existingIdx = installed.packs.findIndex((p) => p.id === record.id)
    if (existingIdx >= 0) {
      // 重复安装 = 升级覆盖（对齐 ZCode update 语义：保留 installedAt，刷新 enabled 之外的登记字段）
      record.installedAt = installed.packs[existingIdx].installedAt
      record.enabled = installed.packs[existingIdx].enabled
      installed.packs[existingIdx] = record
    } else {
      installed.packs.push(record)
    }
    await writeJson(installedFile, installed)
    return { ok: true, value: record }
  }

  async function uninstall(id: string): Promise<MarketResult<true>> {
    const installed = await readInstalled()
    const record = installed.packs.find((p) => p.id === id)
    if (!record) return { ok: false, error: `未安装: ${id}` }
    if (record.builtin) return { ok: false, error: '内置包不可卸载，可停用（停用后不出现在画廊与创建区）' }
    await fsp.rm(record.installPath, { recursive: true, force: true })
    installed.packs = installed.packs.filter((p) => p.id !== id)
    await writeJson(installedFile, installed)
    return { ok: true, value: true }
  }

  async function setEnabled(id: string, enabled: boolean): Promise<MarketResult<InstalledPack>> {
    const installed = await readInstalled()
    const record = installed.packs.find((p) => p.id === id)
    if (!record) return { ok: false, error: `未安装: ${id}` }
    record.enabled = enabled
    await writeJson(installedFile, installed)
    return { ok: true, value: record }
  }

  async function listInstalled(): Promise<InstalledPack[]> {
    return (await readInstalled()).packs.sort((a, b) => a.name.localeCompare(b.name))
  }

  async function checkUpdates(): Promise<Array<{ id: string; updateStatus: 'none' | 'update-available' }>> {
    const installed = await readInstalled()
    const result: Array<{ id: string; updateStatus: 'none' | 'update-available' }> = []
    for (const pack of installed.packs) {
      const manifest = await readJson<MarketplaceManifest>(path.join(marketsDir, pack.marketplace, 'marketplace.json'))
      const entry = manifest?.plugins.find((p) => p.name === pack.name)
      const latest = entry?.version ?? pack.version
      result.push({ id: pack.id, updateStatus: compareVersions(latest, pack.version) > 0 ? 'update-available' : 'none' })
    }
    return result
  }

  async function readPackArtifacts(id: string): Promise<MarketResult<PackArtifact[]>> {
    const installed = await readInstalled()
    const record = installed.packs.find((p) => p.id === id)
    if (!record) return { ok: false, error: `未安装: ${id}` }
    let raw: unknown
    try {
      raw = JSON.parse(await fsp.readFile(path.join(record.installPath, '.zcode-plugin', 'plugin.json'), 'utf-8'))
    } catch {
      return { ok: false, error: `包清单缺失: ${id}（缓存被外部改动，可重装）` }
    }
    const pm = validatePackManifest(raw)
    if (!pm.ok) return pm
    const artifactsDir = path.join(record.installPath, pm.value.artifacts || 'artifacts')
    let names: string[] = []
    try {
      names = (await fsp.readdir(artifactsDir)).filter((n) => !n.startsWith('.'))
    } catch {
      return { ok: false, error: `包缺少 artifacts 目录: ${id}` }
    }
    const out: PackArtifact[] = []
    for (const name of names) {
      const filePath = path.join(artifactsDir, name)
      if (!fs.statSync(filePath).isFile()) continue
      const parsed = parsePackArtifactFile(name, await fsp.readFile(filePath, 'utf-8'))
      if (parsed) out.push(parsed)
    }
    return { ok: true, value: out }
  }

  return {
    seedIfNeeded,
    listMarketplaces,
    listCatalog,
    addMarketplace,
    removeMarketplace,
    refreshMarketplace,
    install,
    uninstall,
    setEnabled,
    listInstalled,
    checkUpdates,
    readPackArtifacts,
    async publishToMarketplace(input) {
      const { marketplaceDir, pack } = input
      if (!PACK_NAME_RE.test(pack.name)) return { ok: false, error: `包名非法: ${pack.name}` }
      if (!pack.artifacts.length) return { ok: false, error: '至少需要一个 artifact 才能发布' }
      const slug = pack.name
      const marketRoot = path.resolve(marketplaceDir)
      // trust boundary：marketplaceDir 来自 renderer（对话框选择），删写前必须收紧
      const st = await fsp.stat(marketRoot).catch(() => null)
      if (!st?.isDirectory()) return { ok: false, error: '市场目录不存在或不是目录' }
      if (path.parse(marketRoot).root === marketRoot || marketRoot === path.resolve(os.homedir())) {
        return { ok: false, error: '不能以盘根或用户主目录作为市场目录' }
      }
      const packDir = path.join(marketRoot, slug)
      if (!resolveWithin(marketRoot, slug) || packDir === marketRoot) {
        return { ok: false, error: '发布目录非法' }
      }
      const manifest: PackManifest = {
        name: pack.name,
        version: pack.version,
        description: pack.description,
        author: { name: 'NEXUS' },
        artifacts: 'artifacts'
      }
      // 原子替换：先写临时目录再换名，写失败不动旧包（重发布是替换而非合并）
      const tmpDir = path.join(marketRoot, `.${slug}.tmp-${Date.now()}`)
      try {
        await fsp.rm(tmpDir, { recursive: true, force: true })
        await fsp.mkdir(path.join(tmpDir, '.zcode-plugin'), { recursive: true })
        await fsp.mkdir(path.join(tmpDir, 'artifacts'), { recursive: true })
        await writeJson(path.join(tmpDir, '.zcode-plugin', 'plugin.json'), manifest)
        for (const artifact of pack.artifacts) {
          // identifier 作文件名（已受 name 规则约束的子集路径安全；再兜底过滤）
          const file = `${artifact.identifier.replace(/[^a-zA-Z0-9._-]/g, '-')}.md`
          await fsp.writeFile(path.join(tmpDir, 'artifacts', file), serializePackArtifact(artifact), 'utf-8')
        }
        await fsp.rm(packDir, { recursive: true, force: true })
        await fsp.rename(tmpDir, packDir)
      } catch (e) {
        await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {})
        return { ok: false, error: `发布失败: ${e instanceof Error ? e.message : String(e)}` }
      }
      // upsert 市场清单：保留既有条目，同名更新（版本前进），否则追加
      const manifestPath = path.join(marketRoot, 'marketplace.json')
      let existing: MarketplaceManifest | null = null
      try {
        const parsed = JSON.parse(await fsp.readFile(manifestPath, 'utf-8'))
        existing = validateMarketplaceManifest(parsed).ok ? (parsed as MarketplaceManifest) : null
      } catch {
        existing = null
      }
      const marketName = existing?.name || (PACK_NAME_RE.test(path.basename(marketRoot)) ? path.basename(marketRoot) : 'dev-market')
      const entry = {
        name: pack.name,
        version: pack.version,
        description: pack.description,
        source: { source: 'directory' as const, path: `./${slug}` },
        category: pack.category,
        publisherType: 'community' as const
      }
      const plugins = existing ? existing.plugins.filter((p) => p.name !== pack.name) : []
      plugins.push(entry)
      await writeJson(manifestPath, {
        name: marketName,
        description: existing?.description,
        owner: existing?.owner,
        featured: existing?.featured,
        plugins
      })
      return { ok: true, value: { packDir } }
    }
  }
}
