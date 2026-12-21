import { describe, expect, it, spyOn, afterEach } from 'bun:test'
import fs from 'node:fs/promises'
import { join } from 'node:path'
import { mkdtemp, rm, readdir, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { writeToFileTool, replaceFileContentTool } from '../src/main/agent/tools/fileTools'
import { replaceDurably } from '../src/main/session/durableFile'

/**
 * 上游取证(2026-10-02,亲读原文):cc-haha 模型写入路径是原子写 ——
 * FileWriteTool.ts:305 → writeTextContent → writeFileSyncAndFlush_DEPRECATED
 * (D:\claude code\src\utils\file.ts:362-477):同目录 temp + flush 写入 + chmod 保权限
 * + renameSync 原子替换;失败时清理 temp 后降级非原子写。
 * 本仓 fileTools Write/Edit 原为 in-place fs.writeFile —— 本测试钉住原子化后的不变量:
 * 1) 不得再对目标文件调用 fs.writeFile(原子路径写 temp 用 handle.writeFile,不走此 API);
 * 2) 写后目录无 .tmp 残留;
 * 3) replaceDurably 故障注入(注入 rename):瞬时失败可重试恢复;持续失败时原文件完好。
 *
 * 注:bun spyOn 默认不透传原实现,须显式 mockImplementation(original)。
 */

const temporary: string[] = []
afterEach(async () => {
  await Promise.all(temporary.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
})

/** 透传式 spy:先捕获原实现再替换(spyOn 之后捕获会拿到 spy 自身导致递归)。 */
function interceptFsWriteFile() {
  const original = fs.writeFile.bind(fs)
  const spy = spyOn(fs, 'writeFile')
  spy.mockImplementation(original as any)
  return spy
}

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'nexus-atomic-writes-'))
  temporary.push(root)
  return { root, ctx: { workspaceRoot: root, toolCallId: 'test' } as any }
}

const noTempLeftovers = async (dir: string) =>
  (await readdir(dir)).filter(name => name.includes('.tmp.')).length === 0

describe('model Write/Edit atomicity (cc-haha writeFileSyncAndFlush alignment)', () => {
  it('Write does not fs.writeFile the target in-place; content lands via temp+rename with no leftovers', async () => {
    const { root, ctx } = await fixture()
    const target = join(root, 'memory-topic.md')
    const spy = interceptFsWriteFile()

    await writeToFileTool.execute({ file_path: target, content: '---\nname: t\ndescription: d\n---\nbody' } as any, ctx)
    // 断言必须在 mockRestore 之前:restore 会清空调用记录(否则是恒真空断言)
    const targetCalls = spy.mock.calls.filter(args => String(args[0]) === target)
    spy.mockRestore()

    expect(await readFile(target, 'utf-8')).toContain('body')
    expect(await noTempLeftovers(root)).toBe(true)
    // 载荷断言:目标文件的 in-place writeFile 必须为 0(原子路径写 temp 用 handle.writeFile)
    expect(targetCalls).toHaveLength(0)
  })

  it('Edit does not fs.writeFile the target in-place either', async () => {
    const { root, ctx } = await fixture()
    const target = join(root, 'edit-target.md')
    await writeToFileTool.execute({ file_path: target, content: 'alpha beta' } as any, ctx)

    const spy = interceptFsWriteFile()
    await replaceFileContentTool.execute({ file_path: target, old_string: 'beta', new_string: 'gamma' } as any, ctx)
    const targetCalls = spy.mock.calls.filter(args => String(args[0]) === target)
    spy.mockRestore()

    expect(await readFile(target, 'utf-8')).toBe('alpha gamma')
    expect(await noTempLeftovers(root)).toBe(true)
    expect(targetCalls).toHaveLength(0)
  })

  it('replaceDurably: transient rename failure (EPERM) is retried and the write still lands', async () => {
    const { root } = await fixture()
    const target = join(root, 'retry-target.md')
    await fs.writeFile(target, 'original', 'utf-8')

    const realRename = fs.rename.bind(fs)
    let transientFailures = 0
    const injectedRename = async (from: string, to: string) => {
      if (transientFailures++ === 0) {
        const error = new Error('transient lock') as NodeJS.ErrnoException
        error.code = 'EPERM'
        throw error
      }
      return realRename(from, to)
    }
    await replaceDurably(target, 'replaced-once', { rename: injectedRename })

    expect(transientFailures).toBe(2) // 1 次失败 + 1 次成功
    expect(await readFile(target, 'utf-8')).toBe('replaced-once')
    expect(await noTempLeftovers(root)).toBe(true)
  })

  it('replaceDurably: persistent rename failure keeps the original intact and leaves no temp', async () => {
    const { root } = await fixture()
    const target = join(root, 'locked-target.md')
    await fs.writeFile(target, 'original', 'utf-8')

    const injectedRename = async () => {
      const error = new Error('locked') as NodeJS.ErrnoException
      error.code = 'EPERM'
      throw error
    }
    await expect(replaceDurably(target, 'should-not-land', { rename: injectedRename })).rejects.toThrow(/locked/)

    expect(await readFile(target, 'utf-8')).toBe('original')
    expect(await noTempLeftovers(root)).toBe(true)
  })
})
