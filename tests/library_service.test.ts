import { describe, it, expect, beforeEach, afterEach } from 'bun:test'
import * as fs from 'node:fs/promises'
import * as path from 'node:path'
import * as os from 'node:os'
import {
  LibraryService,
  LibraryApiError,
  MAX_LIBRARY_TEXT_BYTES,
  atomicLibraryWrite,
} from '../src/main/library/LibraryService'
import { isLibraryTextExt } from '../src/shared/library'

describe('library service: 资料库增删改查与路径沙箱', () => {
  let root: string
  let service: LibraryService
  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'nexus-library-'))
    service = new LibraryService({ rootDir: path.join(root, 'library') })
  })
  afterEach(async () => { await fs.rm(root, { recursive: true, force: true }) })

  it('首次 list 惰性创建根目录并返回空列表;根目录不可删', async () => {
    expect(await service.list()).toEqual([])
    expect((await fs.stat(service.root)).isDirectory()).toBe(true)
    await expect(service.deleteEntry('')).rejects.toMatchObject({ status: 400 })
  })

  it('创建文件夹/Word/Markdown/文本文件:docx 为合法 zip、md 带标题模板、重名自动加 (2)', async () => {
    const folder = await service.createFolder('', '参考资料')
    expect(folder).toMatchObject({ path: '参考资料', name: '参考资料', kind: 'folder', ext: '' })

    const word = await service.createFile('参考资料', '未命名文档.docx', 'word')
    expect(word.kind).toBe('file')
    expect(word.ext).toBe('docx')
    const docxBytes = await fs.readFile(path.join(service.root, '参考资料', '未命名文档.docx'))
    expect(docxBytes.readUInt32LE(0)).toBe(0x04034b50) // PK\x03\x04

    const md = await service.createFile('', '未命名文档.md', 'markdown')
    expect(await service.read(md.path)).toMatchObject({ content: '# 未命名文档\n' })

    const txt = await service.createFile('', '未命名文本.txt', 'text')
    expect(await service.read(txt.path)).toMatchObject({ content: '' })

    const dup = await service.createFolder('', '参考资料')
    expect(dup.name).toBe('参考资料 (2)')
    const dupMd = await service.createFile('', '未命名文档.md', 'markdown')
    expect(dupMd.name).toBe('未命名文档 (2).md')
  })

  it('list:文件夹在前名称升序;隐藏文件与符号链接不出现;子文件夹列表正确', async () => {
    await service.createFolder('', '乙文件夹')
    await service.createFolder('', '甲文件夹')
    await service.createFile('', 'b.md', 'markdown')
    await service.createFile('', 'a.txt', 'text')
    await fs.writeFile(path.join(service.root, '.hidden.md'), 'x')
    const outside = path.join(root, 'outside')
    await fs.mkdir(outside)
    await fs.writeFile(path.join(outside, 'secret.md'), 'x')
    await fs.symlink(outside, path.join(service.root, 'jump'), process.platform === 'win32' ? 'junction' : 'dir')

    const entries = await service.list()
    // 中文按拼音序(甲 jiǎ < 乙 yǐ),文件夹整体在文件前
    expect(entries.map(e => e.name)).toEqual(['甲文件夹', '乙文件夹', 'a.txt', 'b.md'])
    expect(entries.every(e => e.bytes >= 0 && e.updatedAt && e.createdAt)).toBe(true)
  })

  it('read/write:读写文本、乐观并发冲突 409、二进制扩展名 400、超过 1MB 400', async () => {
    const file = await service.createFile('', '笔记.md', 'markdown')
    const fixtureTime = new Date('2020-01-01T00:00:00.000Z')
    await fs.utimes(path.join(service.root, file.path), fixtureTime, fixtureTime)
    const first = await service.read(file.path)
    expect(first.content).toBe('# 笔记\n')

    const saved = await service.write({ path: file.path, content: '新内容', expectedUpdatedAt: first.updatedAt, expectedBytes: first.bytes })
    expect(saved).toMatchObject({ path: '笔记.md', content: '新内容' })
    // Same byte count with an explicitly older mtime still conflicts.
    expect(saved.bytes).toBe(first.bytes)
    expect(saved.updatedAt).not.toBe(first.updatedAt)
    await expect(service.write({ path: file.path, content: 'stale', expectedUpdatedAt: first.updatedAt, expectedBytes: first.bytes }))
      .rejects.toMatchObject({ status: 409 })
    expect((await service.read(file.path)).content).toBe('新内容')
    // mtime 匹配但 bytes 不匹配(同毫秒不同大小的外部写入)→ 409
    const current = await service.read(file.path)
    await expect(service.write({ path: file.path, content: 'x', expectedUpdatedAt: current.updatedAt, expectedBytes: current.bytes + 1 }))
      .rejects.toMatchObject({ status: 409 })
    // 版本因子必须成对出现
    await expect(service.write({ path: file.path, content: 'x', expectedUpdatedAt: current.updatedAt }))
      .rejects.toMatchObject({ status: 400 })
    await expect(service.write({ path: file.path, content: 'x', expectedBytes: current.bytes }))
      .rejects.toMatchObject({ status: 400 })

    // docx 不是文本白名单 → read/write 均 400
    const word = await service.createFile('', 'w.docx', 'word')
    await expect(service.read(word.path)).rejects.toMatchObject({ status: 400 })
    await expect(service.write({ path: word.path, content: 'x' })).rejects.toMatchObject({ status: 400 })

    await expect(service.write({ path: 'a.md', content: '中'.repeat(MAX_LIBRARY_TEXT_BYTES) }))
      .rejects.toMatchObject({ status: 400 })
    await expect(service.write({ path: 'missing.md', content: 'x' })).rejects.toMatchObject({ status: 404 })
  })

  it('rename:成功改名(含扩展名)、目标重名 409、非法名 400', async () => {
    const a = await service.createFile('', 'a.md', 'markdown')
    const b = await service.createFile('', 'b.md', 'markdown')
    const renamed = await service.rename(a.path, '重命名笔记.md')
    expect(renamed).toMatchObject({ path: '重命名笔记.md', name: '重命名笔记.md', ext: 'md' })
    expect(await service.read('重命名笔记.md')).toBeTruthy()

    await expect(service.rename(b.path, '重命名笔记.md')).rejects.toMatchObject({ status: 409 })
    for (const bad of ['', ' . ', '..', 'a/b', 'a\\b', 'a:b', '.hidden']) {
      await expect(service.rename(b.path, bad)).rejects.toBeInstanceOf(LibraryApiError)
    }
    // 同名改名 → 幂等返回
    const same = await service.rename(b.path, 'b.md')
    expect(same.path).toBe('b.md')
  })

  it('move:跨文件夹移动(文件与文件夹)、移入自身 400、目标重名 409', async () => {
    await service.createFolder('', '目标')
    await service.createFolder('', '源')
    const file = await service.createFile('源', '文档.md', 'markdown')
    const moved = await service.move(file.path, '目标')
    expect(moved.path).toBe('目标/文档.md')
    expect((await service.list('源'))).toEqual([])
    expect((await service.list('目标')).map(e => e.name)).toEqual(['文档.md'])

    const folder = await service.createFolder('目标', '子文件夹')
    const movedFolder = await service.move(folder.path, '')
    expect(movedFolder.path).toBe('子文件夹')
    await service.createFolder('子文件夹', '更深')
    await expect(service.move('子文件夹', '子文件夹/更深')).rejects.toMatchObject({ status: 400 })

    await service.createFile('', '冲突.md', 'markdown')
    await service.createFile('目标', '冲突.md', 'markdown')
    await expect(service.move('目标/冲突.md', '')).rejects.toMatchObject({ status: 409 })
    await expect(service.move('不存在.md', '目标')).rejects.toMatchObject({ status: 404 })
  })

  it('delete:删除文件与递归删除文件夹;缺失 404', async () => {
    await service.createFolder('', '容器')
    await service.createFile('容器', 'inner.md', 'markdown')
    await service.createFolder('容器', '嵌套')
    await service.deleteEntry('容器/嵌套')
    expect((await service.list('容器')).map(e => e.name)).toEqual(['inner.md'])
    await service.deleteEntry('容器/inner.md')
    expect(await service.list('容器')).toEqual([])
    await service.deleteEntry('容器')
    expect((await service.list('')).map(e => e.name)).toEqual([])
    await expect(service.deleteEntry('容器')).rejects.toMatchObject({ status: 404 })
  })

  it('importFiles:外部文件复制入库、重名 uniquify、目录/隐藏文件跳过', async () => {
    const outside = path.join(root, 'outside')
    await fs.mkdir(outside)
    await fs.writeFile(path.join(outside, '论文.pdf'), 'PDF-bytes')
    await fs.writeFile(path.join(outside, '数据.csv'), 'a,b\n1,2\n')
    await fs.mkdir(path.join(outside, '目录'))
    await fs.writeFile(path.join(outside, '.dotfile'), 'x')

    const result = await service.importFiles('', [
      path.join(outside, '论文.pdf'),
      path.join(outside, '数据.csv'),
      path.join(outside, '目录'),
      path.join(outside, '.dotfile'),
      path.join(outside, 'missing.txt'),
      'relative/path.md',
    ])
    expect(result.imported.map(e => e.name)).toEqual(['论文.pdf', '数据.csv'])
    expect(result.skipped.length).toBe(4)
    expect((await service.list('')).map(e => e.name)).toEqual(['论文.pdf', '数据.csv'])

    const again = await service.importFiles('', [path.join(outside, '论文.pdf')])
    expect(again.imported[0].name).toBe('论文 (2).pdf')
    expect(await service.read('数据.csv')).toMatchObject({ content: 'a,b\n1,2\n' })
  })

  it('路径沙箱:.. 穿越、绝对路径、反斜杠、盘符一律 400;junction 逃逸 403 且外部数据不变', async () => {
    for (const target of ['../escape.md', 'a/../../escape.md', 'C:/escape.md', 'D:\\escape.md', 'a\\b.md', 'a/.md', '/abs.md']) {
      await expect(service.write({ path: target, content: 'bad' })).rejects.toMatchObject({ status: 400 })
      await expect(service.list(target)).rejects.toMatchObject({ status: 400 })
    }
    const outside = path.join(root, 'outside')
    await fs.mkdir(outside, { recursive: true })
    await fs.mkdir(service.root, { recursive: true })
    await fs.writeFile(path.join(outside, 'secret.md'), 'outside')
    await fs.symlink(outside, path.join(service.root, 'jump'), process.platform === 'win32' ? 'junction' : 'dir')
    await expect(service.read('jump/secret.md')).rejects.toMatchObject({ status: 403 })
    await expect(service.write({ path: 'jump/secret.md', content: 'overwrite' })).rejects.toMatchObject({ status: 403 })
    expect(await fs.readFile(path.join(outside, 'secret.md'), 'utf8')).toBe('outside')
    expect((await service.list('')).map(e => e.name)).toEqual([])
  })

  it('absolutePath:返回库内绝对路径;越界/缺失报错;文本扩展名白名单判断', async () => {
    const file = await service.createFile('', 'x.md', 'markdown')
    const abs = await service.absolutePath(file.path)
    expect(path.resolve(abs)).toBe(path.resolve(path.join(service.root, 'x.md')))
    await expect(service.absolutePath('../evil.md')).rejects.toMatchObject({ status: 400 })
    await expect(service.absolutePath('missing.md')).rejects.toMatchObject({ status: 404 })
    expect(isLibraryTextExt('md')).toBe(true)
    expect(isLibraryTextExt('MD')).toBe(true)
    expect(isLibraryTextExt('docx')).toBe(false)
  })

  it('atomicLibraryWrite:崩溃中间态不残留 tmp;并发写按文件串行', async () => {
    const target = path.join(service.root, '并发.md')
    await fs.mkdir(service.root, { recursive: true })
    await Promise.all([
      atomicLibraryWrite(target, 'a'),
      atomicLibraryWrite(target, 'b'),
    ])
    expect(['a', 'b']).toContain(await fs.readFile(target, 'utf8'))
    expect((await fs.readdir(service.root)).some(f => f.endsWith('.tmp'))).toBe(false)
  })

  it('并发同名 createFile 串行化:第二个自动 (2) 而非静默覆盖', async () => {
    const [a, b] = await Promise.all([
      service.createFile('', '同.md', 'markdown'),
      service.createFile('', '同.md', 'markdown'),
    ])
    const names = [a.name, b.name].sort()
    expect(names).toEqual(['同 (2).md', '同.md'])
    expect((await service.list('')).map(e => e.name).sort()).toEqual(names)
  })

  it('并发同名 createFolder 不抛 EEXIST:两者都创建且名字唯一', async () => {
    const [a, b] = await Promise.all([
      service.createFolder('', '文件夹'),
      service.createFolder('', '文件夹'),
    ])
    expect(a.name).not.toBe(b.name)
    expect(await service.list('')).toHaveLength(2)
  })

  it('write 与 delete 同 key 串行:删除后文件不复活', async () => {
    const f = await service.createFile('', 'x.md', 'markdown')
    const first = await service.read(f.path)
    const writePromise = service.write({ path: f.path, content: 'late-write', expectedUpdatedAt: first.updatedAt, expectedBytes: first.bytes })
    await service.deleteEntry(f.path)
    // 无论队列次序(先写后删 → 成功;先删 → write 404),最终文件必须不存在
    const outcome = await writePromise.then(() => 'written', (e: { status?: number }) => e.status)
    expect(['written', 404]).toContain(outcome)
    expect(await service.list('')).toEqual([])
  })

  it('名称校验加固:尾随点号与 Windows 保留名 400;长 CJK 名遵循平台文件名长度限制', async () => {
    for (const bad of ['a.md.', '结尾点.', 'CON.md', 'nul', 'COM1.txt', 'LPT9']) {
      await expect(service.createFolder('', bad)).rejects.toMatchObject({ status: 400 })
      await expect(service.createFile('', bad, 'text')).rejects.toMatchObject({ status: 400 })
    }
    // NTFS counts UTF-16 units; Linux filesystems generally cap components at 255 bytes.
    const longCjk = '资'.repeat(process.platform === 'win32' ? 200 : 84) + '.md'
    const entry = await service.createFile('', longCjk, 'markdown')
    expect(entry.name).toBe(longCjk)
    if (process.platform !== 'win32') {
      const tooLong = '资'.repeat(85) + '.md'
      await expect(service.createFile('', tooLong, 'markdown')).rejects.toMatchObject({ status: 400 })
      await expect(service.read(tooLong)).rejects.toMatchObject({ status: 400 })
    }
    await expect(service.createFile('', '资'.repeat(256) + '.md', 'markdown')).rejects.toMatchObject({ status: 400 })
    // 尾随点段在相对路径层同样拒绝(防 Win32 归一化别名)
    await expect(service.read('a./b.md')).rejects.toMatchObject({ status: 400 })
  })

  it('纯大小写改名(win32 大小写不敏感文件系统)放行,不再误报 409', async () => {
    const f = await service.createFile('', 'notes.md', 'markdown')
    const renamed = await service.rename(f.path, 'Notes.md')
    expect(renamed.name).toBe('Notes.md')
    expect((await service.list('')).map(e => e.name)).toEqual(['Notes.md'])
    // 大小写之外的不同名仍 409
    await service.createFile('', 'other.md', 'markdown')
    await expect(service.rename('other.md', 'Notes.md')).rejects.toMatchObject({ status: 409 })
  })

  it('import 超出单次上限 200 的源进 skipped,不静默截断', async () => {
    const sources = Array.from({ length: 203 }, (_, i) => path.join(root, `f${i}.pdf`))
    const result = await service.importFiles('', sources)
    expect(result.imported).toEqual([])
    // 3 个超限源全部进 skipped(前 200 个 stat 失败也进 skipped)
    expect(result.skipped.length).toBe(203)
  })
})
