import { describe, it, expect, beforeEach, afterEach } from 'bun:test'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import {
  validatePackManifest,
  validateMarketplaceManifest,
  validateArtifactSource,
  compareVersions,
  parsePackArtifactFile,
  parsePackRef,
  serializePackArtifact
} from '../../src/shared/artifactMarket'
import {
  createArtifactMarketService,
  BUNDLED_MARKETPLACE_ID
} from '../../src/main/artifactMarket/marketService'
import { bundledSeed } from '../../src/main/artifactMarket/seed'

/**
 * Artifact 市场内核（P0）：校验器正反例 + 真实 temp 目录上的全生命周期
 * （播种幂等/添加市场/安装/启停/更新检测/卸载/内置禁卸载）。
 * 存储布局 1:1 对齐 ZCode 四件套，回归基线见
 * D:\nexus-audit\Artifacts\04_测试矩阵_TEST-MATRIX.md。
 */

let root = ''
let marketDir = ''

function fixtureMarket(dir: string, entryVersion = '0.1.0', packName = 'hello-pack'): string {
  const packRoot = path.join(dir, packName)
  fs.mkdirSync(path.join(packRoot, '.zcode-plugin'), { recursive: true })
  fs.mkdirSync(path.join(packRoot, 'artifacts'), { recursive: true })
  fs.writeFileSync(
    path.join(packRoot, '.zcode-plugin', 'plugin.json'),
    JSON.stringify({ name: packName, version: entryVersion, description: '测试包', artifacts: 'artifacts' })
  )
  fs.writeFileSync(
    path.join(packRoot, 'artifacts', 'demo.md'),
    `---\nidentifier: demo\ntitle: 演示文档\ntype: text/markdown\n---\n\n# 演示\n\n正文。\n`
  )
  fs.writeFileSync(
    path.join(dir, 'marketplace.json'),
    JSON.stringify({
      name: 'market-a',
      description: '测试市场',
      featured: [packName],
      plugins: [
        {
          name: packName,
          version: entryVersion,
          description: '测试包',
          source: { source: 'directory', path: `./${packName}` },
          category: 'apps',
          publisherType: 'community'
        }
      ]
    })
  )
  return dir
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-amkt-'))
  marketDir = fixtureMarket(fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-amkt-fixture-')))
})
afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true })
  fs.rmSync(marketDir, { recursive: true, force: true })
})

function makeService() {
  return createArtifactMarketService({ rootDir: root, bundledSeed })
}

describe('校验器（shared/artifactMarket）', () => {
  it('包名规则与 artifacts 路径边界', () => {
    expect(validatePackManifest({ name: 'doc-template', artifacts: 'artifacts' }).ok).toBe(true)
    expect(validatePackManifest({ name: 'Bad Name' }).ok).toBe(false)
    expect(validatePackManifest({ name: '-lead' }).ok).toBe(false)
    expect(validatePackManifest({ name: 'ok-name', artifacts: '../escape' }).ok).toBe(false)
    expect(validatePackManifest({ name: 'ok-name', artifacts: 'C:\\abs' }).ok).toBe(false)
    expect(validatePackManifest({ name: 'ok-name', artifacts: '/abs' }).ok).toBe(false)
    expect(validatePackManifest({}).ok).toBe(false)
  })

  it('来源判别联合：合法形状通过，缺字段/未知类型拒绝', () => {
    expect(validateArtifactSource({ source: 'directory', path: './x' }).ok).toBe(true)
    expect(validateArtifactSource({ source: 'file', path: 'a/marketplace.json' }).ok).toBe(true)
    expect(validateArtifactSource({ source: 'url', url: 'https://cdn.example.com/m.json' }).ok).toBe(true)
    expect(validateArtifactSource({ source: 'github', repo: 'owner/repo' }).ok).toBe(true)
    expect(validateArtifactSource({ source: 'git', url: 'https://x/y.git' }).ok).toBe(true)
    expect(validateArtifactSource({ source: 'url', url: 'ftp://x' }).ok).toBe(false)
    expect(validateArtifactSource({ source: 'directory' }).ok).toBe(false)
    expect(validateArtifactSource({ source: 'npm', package: 'x' }).ok).toBe(false)
    expect(validateArtifactSource('directory').ok).toBe(false)
  })

  it('市场清单校验：featured 必须指向存在条目，条目重名拒绝', () => {
    const good = validateMarketplaceManifest({
      name: 'market-a',
      featured: ['p1'],
      plugins: [{ name: 'p1', source: { source: 'directory', path: './p1' } }]
    })
    expect(good.ok).toBe(true)
    expect(
      validateMarketplaceManifest({
        name: 'market-a',
        featured: ['nope'],
        plugins: [{ name: 'p1', source: { source: 'directory', path: './p1' } }]
      }).ok
    ).toBe(false)
    expect(
      validateMarketplaceManifest({
        name: 'market-a',
        plugins: [
          { name: 'p1', source: { source: 'directory', path: './p1' } },
          { name: 'p1', source: { source: 'directory', path: './p2' } }
        ]
      }).ok
    ).toBe(false)
    expect(validateMarketplaceManifest({ name: 'market-a', plugins: 'x' }).ok).toBe(false)
  })

  it('版本比较：数值分段、缺段补零', () => {
    expect(compareVersions('1.2.0', '1.1.9')).toBe(1)
    expect(compareVersions('1.0', '1.0.1')).toBe(-1)
    expect(compareVersions('0.2.10', '0.2.9')).toBe(1)
    expect(compareVersions('1.0.0', '1.0.0')).toBe(0)
  })

  it('包文件 front-matter 解析与序列化往返', () => {
    const parsed = parsePackArtifactFile(
      'demo.md',
      `---\nidentifier: demo\ntitle: 演示\ntype: text/markdown\nlanguage: markdown\n---\n\n# 演示\n`
    )
    expect(parsed).toEqual({
      identifier: 'demo',
      title: '演示',
      type: 'text/markdown',
      language: 'markdown',
      content: '# 演示\n'
    })
    // 无 type 的 front-matter 拒绝；无 identifier 回退文件名
    expect(parsePackArtifactFile('a.md', '---\ntitle: x\n---\nbody')).toBeNull()
    expect(parsePackArtifactFile('stem-name.md', '---\ntype: text/html\n---\n<p/>')?.identifier).toBe('stem-name')
    // 序列化 → 解析往返
    const round = parsePackArtifactFile('demo.md', serializePackArtifact(parsed!))
    expect(round).toEqual(parsed)
  })

  it('包引用解析 name@marketplace', () => {
    expect(parsePackRef('doc-template')).toEqual({ name: 'doc-template' })
    expect(parsePackRef('doc-template@nexus-bundled')).toEqual({ name: 'doc-template', marketplace: 'nexus-bundled' })
    expect(parsePackRef('@market')).toBeNull()
    expect(parsePackRef('Bad Name@x')).toBeNull()
  })
})

describe('市场内核生命周期（真实 temp 目录）', () => {
  it('内置播种：首启物化 + 二次调用幂等零重写', async () => {
    const svc = makeService()
    await svc.seedIfNeeded()
    const target = path.join(root, 'cache', BUNDLED_MARKETPLACE_ID, 'doc-template', '1.0.0')
    const markerPath = path.join(target, '.nexus-seed.json')
    expect(fs.existsSync(path.join(target, '.zcode-plugin', 'plugin.json'))).toBe(true)
    expect(fs.existsSync(path.join(target, 'artifacts', 'untitled-doc.md'))).toBe(true)
    const marker = JSON.parse(fs.readFileSync(markerPath, 'utf-8'))
    expect(marker.plugin).toBe('doc-template')
    expect(typeof marker.hash).toBe('string')
    // 登记表：内置市场存在且 builtin 标记
    const known = JSON.parse(fs.readFileSync(path.join(root, 'known_marketplaces.json'), 'utf-8'))
    const bundled = known.marketplaces.find((m: { id: string }) => m.id === BUNDLED_MARKETPLACE_ID)
    expect(bundled?.builtin).toBe(true)
    expect(bundled?.pluginCount).toBe(3)
    // 幂等：二次播种不重写（marker mtime 不变）
    const before = fs.statSync(markerPath).mtimeMs
    await svc.seedIfNeeded()
    expect(fs.statSync(markerPath).mtimeMs).toBe(before)
    // 目录清单已生成
    const catalog = await svc.listCatalog(BUNDLED_MARKETPLACE_ID)
    expect(catalog?.manifest.plugins.length).toBe(3)
    expect(catalog?.manifest.featured).toContain('doc-template')
  })

  it('添加目录型市场：登记 + 目录缓存 + listCatalog', async () => {
    const svc = makeService()
    await svc.seedIfNeeded()
    const added = await svc.addMarketplace({ source: { source: 'directory', path: marketDir } })
    expect(added.ok).toBe(true)
    if (!added.ok) return
    expect(added.value.id).toBe('market-a')
    const catalog = await svc.listCatalog('market-a')
    expect(catalog?.manifest.plugins[0]?.name).toBe('hello-pack')
    expect(catalog?.sourceRoot).toBe(path.resolve(marketDir))
    // 重复添加同一市场 = 刷新（幂等，不重复登记）
    const again = await svc.addMarketplace({ source: { source: 'directory', path: marketDir } })
    expect(again.ok).toBe(true)
    expect((await svc.listMarketplaces()).filter((m) => m.id === 'market-a').length).toBe(1)
  })

  it('添加市场失败路径：无清单目录 / 远端源 / 坏 JSON', async () => {
    const svc = makeService()
    const noManifest = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-amkt-empty-'))
    const r1 = await svc.addMarketplace({ source: { source: 'directory', path: noManifest } })
    expect(r1.ok).toBe(false)
    if (!r1.ok) expect(r1.error).toContain('marketplace.json')
    fs.rmSync(noManifest, { recursive: true, force: true })

    const r2 = await svc.addMarketplace({ source: { source: 'url', url: 'https://cdn.example.com/m.json' } })
    expect(r2.ok).toBe(false)
    if (!r2.ok) expect(r2.error).toContain('暂不支持')

    const badJson = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-amkt-bad-'))
    fs.writeFileSync(path.join(badJson, 'marketplace.json'), '{oops')
    const r3 = await svc.addMarketplace({ source: { source: 'directory', path: badJson } })
    expect(r3.ok).toBe(false)
    if (!r3.ok) expect(r3.error).toContain('JSON')
    fs.rmSync(badJson, { recursive: true, force: true })
  })

  it('安装 → 启停 → 读取包内容 → 卸载 全链路', async () => {
    const svc = makeService()
    await svc.seedIfNeeded()
    await svc.addMarketplace({ source: { source: 'directory', path: marketDir } })
    const inst = await svc.install('hello-pack@market-a')
    expect(inst.ok).toBe(true)
    if (!inst.ok) return
    expect(inst.value.enabled).toBe(true)
    expect(inst.value.installPath).toContain(path.join('cache', 'market-a', 'hello-pack', '0.1.0'))
    expect(fs.existsSync(path.join(inst.value.installPath, 'artifacts', 'demo.md'))).toBe(true)

    // 内容读取（front-matter → PackArtifact）
    const arts = await svc.readPackArtifacts('hello-pack@market-a')
    expect(arts.ok).toBe(true)
    if (arts.ok) {
      expect(arts.value.length).toBe(1)
      expect(arts.value[0]?.title).toBe('演示文档')
      expect(arts.value[0]?.type).toBe('text/markdown')
    }

    // 启停持久化（直接读登记表验证）
    const toggled = await svc.setEnabled('hello-pack@market-a', false)
    expect(toggled.ok).toBe(true)
    const installedFile = JSON.parse(fs.readFileSync(path.join(root, 'installed_artifacts.json'), 'utf-8'))
    expect(installedFile.packs[0]?.enabled).toBe(false)
    expect((await svc.listInstalled())[0]?.enabled).toBe(false)

    // 未安装 id 的启停失败
    const missing = await svc.setEnabled('ghost@market-a', true)
    expect(missing.ok).toBe(false)

    // 卸载：登记与缓存一起清除
    const un = await svc.uninstall('hello-pack@market-a')
    expect(un.ok).toBe(true)
    expect(fs.existsSync(inst.value.installPath)).toBe(false)
    expect((await svc.listInstalled()).length).toBe(0)
  })

  it('内置包：裸名解析到 bundled、可启停、不可卸载', async () => {
    const svc = makeService()
    await svc.seedIfNeeded()
    const inst = await svc.install('doc-template')
    expect(inst.ok).toBe(true)
    if (!inst.ok) return
    expect(inst.value.builtin).toBe(true)
    expect(inst.value.id).toBe('doc-template@nexus-bundled')
    const un = await svc.uninstall('doc-template@nexus-bundled')
    expect(un.ok).toBe(false)
    if (!un.ok) expect(un.error).toContain('不可卸载')
    const off = await svc.setEnabled('doc-template@nexus-bundled', false)
    expect(off.ok).toBe(true)
    // 内置市场不可移除
    const rm = await svc.removeMarketplace(BUNDLED_MARKETPLACE_ID)
    expect(rm.ok).toBe(false)
    const arts = await svc.readPackArtifacts('doc-template@nexus-bundled')
    expect(arts.ok).toBe(true)
    if (arts.ok) expect(arts.value[0]?.identifier).toBe('untitled-doc')
  })

  it('更新检测：市场条目升版 + 刷新后 update-available，重装即升级', async () => {
    const svc = makeService()
    await svc.seedIfNeeded()
    await svc.addMarketplace({ source: { source: 'directory', path: marketDir } })
    await svc.install('hello-pack@market-a')
    expect((await svc.checkUpdates()).find((u) => u.id === 'hello-pack@market-a')?.updateStatus).toBe('none')
    // 市场侧升版并刷新
    fixtureMarket(marketDir, '0.2.0')
    const refreshed = await svc.refreshMarketplace('market-a')
    expect(refreshed.ok).toBe(true)
    expect((await svc.checkUpdates()).find((u) => u.id === 'hello-pack@market-a')?.updateStatus).toBe('update-available')
    // 重装 = 升级覆盖（版本前进，installedAt 保留）
    const before = (await svc.listInstalled()).find((p) => p.id === 'hello-pack@market-a')?.installedAt
    const up = await svc.install('hello-pack@market-a')
    expect(up.ok).toBe(true)
    if (up.ok) {
      expect(up.value.version).toBe('0.2.0')
      expect(up.value.installedAt).toBe(before)
    }
    expect((await svc.checkUpdates()).find((u) => u.id === 'hello-pack@market-a')?.updateStatus).toBe('none')
  })

  it('安装失败路径：未知包 / 包清单名与市场条目不一致', async () => {
    const svc = makeService()
    await svc.seedIfNeeded()
    await svc.addMarketplace({ source: { source: 'directory', path: marketDir } })
    const ghost = await svc.install('nope@market-a')
    expect(ghost.ok).toBe(false)
    if (!ghost.ok) expect(ghost.error).toContain('找不到包')
    // 条目名 entry-name 与包清单名 pack-name 不一致 → 安装拒绝（防止错位分发）
    const badDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-amkt-mismatch-'))
    const packRoot = path.join(badDir, 'pack-dir')
    fs.mkdirSync(path.join(packRoot, '.zcode-plugin'), { recursive: true })
    fs.writeFileSync(
      path.join(packRoot, '.zcode-plugin', 'plugin.json'),
      JSON.stringify({ name: 'pack-name', version: '1.0.0' })
    )
    fs.writeFileSync(
      path.join(badDir, 'marketplace.json'),
      JSON.stringify({
        name: 'market-bad',
        plugins: [{ name: 'entry-name', version: '1.0.0', source: { source: 'directory', path: './pack-dir' } }]
      })
    )
    await svc.addMarketplace({ source: { source: 'directory', path: badDir } })
    const mismatch = await svc.install('entry-name@market-bad')
    expect(mismatch.ok).toBe(false)
    if (!mismatch.ok) expect(mismatch.error).toContain('不一致')
    fs.rmSync(badDir, { recursive: true, force: true })
  })

  it('发布流：写 pack 目录 + upsert 市场清单（保留既有条目，同名升版，可被完整消费）', async () => {
    const svc = makeService()
    const market = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-amkt-publish-'))
    const r1 = await svc.publishToMarketplace({
      marketplaceDir: market,
      pack: {
        name: 'my-pack',
        version: '0.1.0',
        description: '首个发布',
        category: 'apps',
        artifacts: [{ identifier: 'demo doc', title: '演示', type: 'text/markdown', content: '# 演示\n' }]
      }
    })
    expect(r1.ok).toBe(true)
    const manifestPath = path.join(market, 'marketplace.json')
    const m1 = JSON.parse(fs.readFileSync(manifestPath, 'utf-8'))
    expect(m1.plugins[0]?.name).toBe('my-pack')
    expect(m1.plugins[0]?.source).toEqual({ source: 'directory', path: './my-pack' })
    // pack 清单可被同一套校验器接受；identifier 中的空格落盘时被替换为 '-'
    const pm = validatePackManifest(
      JSON.parse(fs.readFileSync(path.join(market, 'my-pack', '.zcode-plugin', 'plugin.json'), 'utf-8'))
    )
    expect(pm.ok).toBe(true)
    const parsed = parsePackArtifactFile(
      'demo-doc.md',
      fs.readFileSync(path.join(market, 'my-pack', 'artifacts', 'demo-doc.md'), 'utf-8')
    )
    expect(parsed?.identifier).toBe('demo doc')
    // 同名再发布 = 升版，条目数不变
    const r2 = await svc.publishToMarketplace({
      marketplaceDir: market,
      pack: { name: 'my-pack', version: '0.2.0', artifacts: [{ identifier: 'demo', title: '演示', type: 'text/markdown', content: 'x' }] }
    })
    expect(r2.ok).toBe(true)
    const m2 = JSON.parse(fs.readFileSync(manifestPath, 'utf-8'))
    expect(m2.plugins.length).toBe(1)
    expect(m2.plugins[0]?.version).toBe('0.2.0')
    // 发布产物可被市场内核完整消费：添加 → 安装 → 读内容
    const added = await svc.addMarketplace({ source: { source: 'directory', path: market } })
    expect(added.ok).toBe(true)
    const inst = await svc.install('my-pack@dev-market')
    expect(inst.ok).toBe(true)
    const arts = await svc.readPackArtifacts('my-pack@dev-market')
    expect(arts.ok).toBe(true)
    if (arts.ok) expect(arts.value[0]?.identifier).toBe('demo')
    // 失败路径：非法包名
    const bad = await svc.publishToMarketplace({
      marketplaceDir: market,
      pack: { name: 'Bad Name', version: '1.0.0', artifacts: [{ identifier: 'a', title: 'a', type: 'text/html', content: '' }] }
    })
    expect(bad.ok).toBe(false)
    // 失败路径：目录不存在 / 盘根作为市场目录（trust boundary 收紧）
    const noDir = await svc.publishToMarketplace({
      marketplaceDir: path.join(market, 'no-such-dir'),
      pack: { name: 'x-pack', version: '1.0.0', artifacts: [{ identifier: 'a', title: 'a', type: 'text/html', content: '' }] }
    })
    expect(noDir.ok).toBe(false)
    const rootDir = await svc.publishToMarketplace({
      marketplaceDir: path.parse(market).root,
      pack: { name: 'x-pack', version: '1.0.0', artifacts: [{ identifier: 'a', title: 'a', type: 'text/html', content: '' }] }
    })
    expect(rootDir.ok).toBe(false)
    fs.rmSync(market, { recursive: true, force: true })
  })
})
