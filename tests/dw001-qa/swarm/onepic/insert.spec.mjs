import { afterAll, beforeAll, it, expect, vi } from 'vitest'
import {
  copyFileSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { randomUUID } from 'node:crypto'
import { isAbsolute, join, resolve } from 'node:path'
import JSZip from 'jszip'
import { parseDocx } from '@genoffice/docx-engine'
import { PermissionEngine } from '../../../../src/main/agent/permissions/PermissionEngine'
import { SandboxGuard } from '../../../../src/main/agent/sandbox/SandboxGuard'
import { ToolRegistry } from '../../../../src/main/agent/tools/ToolRegistry'
import { wordTools, closeHeadlessSessions } from '../../../../src/main/agent/tools/wordTools'
import { docxCreateTool } from '../../../../src/main/agent/tools/docxTools'
import { DocxStorage } from '../../../../src/main/docx/storage'
import { setDesktopCapabilities } from '../../../../src/main/agent/runtime/desktopCapabilities'

const dir = resolve('.tmp/onepic')
mkdirSync(dir, { recursive: true })
const run = mkdtempSync(join(dir, 'run-'))
const root = join(run, 'workspace')
const seed = join(root, 'seed.docx')
const registry = new ToolRegistry()
const png = readFileSync('tests/dw001-qa/swarm/aidata/apparatus.png')
// 4 x 4 black JPEG
const jpg = Buffer.from(
  '/9j/4AAQSkZJRgABAQEAYABgAAD/2wBDAAMCAgMCAgMDAwMEAwMEBQgFBQQEBQoHBwYIDAoMDAsKCwsNDhIQDQ4RDgsLEBYQERMUFRUVDA8XGBYUGBIUFRT/2wBDAQMEBAUEBQkFBQkUDQsNFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBT/wAARCAAEAAQDASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwD8qqKKKAP/2Q==',
  'base64',
)
const blockedFetch = vi.fn(() => {
  throw Error('offline')
})
const storage = new DocxStorage({
  library: root,
  recovery: root,
  scope: () => ({ workspaceId: 'test', root }),
  owns: () => false,
  pick: async () => null,
  saved: () => {},
})
const call = (name, filePath, args, rules = []) =>
  registry.executeTool(
    name,
    { filePath, ...args },
    {
      workspaceRoot: root,
      sessionId: 'test',
      toolCallId: randomUUID(),
      permissionEngine: new PermissionEngine({ rules }),
      sandboxGuard: new SandboxGuard({ workspaceRoot: root }),
    },
  )
beforeAll(async () => {
  mkdirSync(join(root, '插图'), { recursive: true })
  mkdirSync(join(root, '.ssh'))
  writeFileSync(join(root, '.ssh/photo.png'), png)
  writeFileSync(join(root, '插图/a.png'), png)
  writeFileSync(join(root, 'photo.JPEG'), jpg)
  writeFileSync(join(root, 'bad.jpg'), png)
  writeFileSync(join(root, 'bad.png'), png.subarray(0, 1024))
  writeFileSync(join(root, 'oversize.png'), Buffer.concat([png, Buffer.alloc(5 * 1024 * 1024)]))
  mkdirSync(join(run, 'external'))
  mkdirSync(join(run, 'workspace-other'))
  writeFileSync(join(run, 'workspace-other/a.png'), png)
  writeFileSync(join(run, 'outside.png'), png)
  writeFileSync(join(run, 'external/outside.png'), png)
  symlinkSync(join(run, 'external'), join(root, 'link'), 'junction')
  linkSync(join(run, 'outside.png'), join(root, 'hardlink.png'))
  vi.stubGlobal('fetch', blockedFetch)
  for (const t of [...wordTools, docxCreateTool]) registry.registerTool(t)
  setDesktopCapabilities({
    isDocsEditorReady: () => false,
    notifyFocusWordDoc: () => {},
    runDocsCommandForPath: (cmd, file, payload) => storage.tool(cmd, file, payload),
  })
  const r = await call('docx_create', seed, { content: '<p>方法</p><p>结果</p>' })
  expect(r.error).toBeUndefined()
})
afterAll(() => {
  setDesktopCapabilities()
  closeHeadlessSessions()
  vi.unstubAllGlobals()
  console.log('Evidence', run)
  expect(blockedFetch).not.toHaveBeenCalled()
})

for (const [name, url, bytes, params] of [
  [
    'docx_insert_picture',
    '插图/a.png',
    png,
    {
      afterBlockIndex: 0,
      width: '180px',
      float: { x: '12px', y: '8px', wrap: 'square', anchor: 'page' },
    },
  ],
  ['docx_insert_image', './photo.JPEG', jpg, { maxWidthPx: 200 }],
  ['docx_insert_picture', join(root, '插图/a.png'), png, { afterBlockIndex: 0, width: '180px' }],
  ['docx_insert_image', join(root, 'photo.JPEG').replaceAll('\\', '/'), jpg, { maxWidthPx: 200 }],
]) {
  const id = name + (isAbsolute(url) ? '-absolute' : '')
  it(id + ' embeds the original file offline and survives cold reopen', async () => {
    const tool = wordTools.find((t) => t.name === name)
    expect(tool.parametersJsonSchema.properties.url.description).toContain('workspace-relative')
    const file = join(root, id + '.docx')
    copyFileSync(seed, file)
    const start = performance.now()
    const r = await call(name, file, { url, ...params })
    console.log(name, performance.now() - start, 'ms')
    expect(r.error).toBeUndefined()
    expect(r.output).toBe('applied')
    const buf = readFileSync(file)
    const zip = await JSZip.loadAsync(buf, { checkCRC32: true })
    const media = zip.file(/^word\/media\/.+/)
    expect(media).toHaveLength(1)
    expect(await media[0].async('nodebuffer')).toEqual(bytes)
    const result = await parseDocx(buf)
    const image = result.blocks.find((b) => b.type === 'image')
    expect(image).toBeDefined()
    expect(image.imageWrap).toBe(params.float ? 'square-left' : undefined)
  })
}
for (const url of [
  '../outside.png',
  '..\\outside.png',
  join(run, 'outside.png'),
  join(run, 'workspace-other/a.png'),
  root + '/插图/../插图/a.png',
  root + '/插图/./a.png',
  join(root, 'link/outside.png'),
  join(root, 'hardlink.png'),
  join(root, 'bad.jpg'),
  join(root, '.ssh/photo.png'),
  'link/outside.png',
  'hardlink.png',
  'https://invalid.local/a.png',
  '//server/share/p.png',
  'file:///a.png',
  'photo.JPEG:1.png',
  'bad.jpg',
  'oversize.png',
  'bad.png',
  '.ssh/photo.png',
  'absent.png',
]) {
  it('rejects ' + url, async () => {
    const original = readFileSync(seed)
    const r = await call('docx_insert_picture', seed, { url })
    expect(r.error).toContain('GRANT_DENIED')
    expect(readFileSync(seed)).toEqual(original)
  })
}
for (const [ruleStr, behavior] of [
  ['Read(插图/**)', 'deny'],
  ['Read(插图/a.png)', 'deny'],
  ['Read', 'ask'],
  ['view_image', 'deny'],
  ['view_image', 'ask'],
]) {
  it('respects ' + ruleStr + ' ' + behavior, async () => {
    for (const url of ['插图/a.png', join(root, '插图/a.png')]) {
      const r = await call('docx_insert_image', seed, { url }, [
        { ruleStr, behavior, source: 'session' },
      ])
      expect(r.error).toContain('GRANT_DENIED')
    }
  })
}
it('keeps workspace paths unavailable for watermark', async () => {
  const r = await call('docx_set_watermark', seed, { image: 'photo.JPEG' })
  expect(r.error).toContain('GRANT_DENIED')
})
it('binds local bytes before invoking the live bridge without changing model input', async () => {
  const bridge = vi.fn(async () => ({ mutated: true }))
  setDesktopCapabilities({ isDocsEditorReady: () => true, runDocsCommandForPath: bridge })
  const args = { url: '插图/a.png', afterBlockIndex: 0 }
  expect((await call('docx_insert_picture', seed, args)).output).toBe('applied')
  expect(bridge.mock.calls[0][2].args.url).toBe('data:image/png;base64,' + png.toString('base64'))
  expect(args.url).toBe('插图/a.png')
})
