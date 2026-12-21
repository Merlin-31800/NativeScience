import { mkdir, mkdtemp, writeFile, readFile, rm, symlink, link, readdir, truncate } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { SourceFileService } from '../../src/main/workspaces/sourceFileService'
import { SOURCE_EDIT_LIMIT, SOURCE_VIEW_LIMIT } from '../../src/shared/sourceFiles'

let dir: string, workspace: string, current: string
let files: SourceFileService
const target = (path = 'file.ts') => ({ workspace, path })
const readText = async (path?: string) => {
  const doc = await files.read(target(path))
  if (doc.kind !== 'text') throw Error(doc.kind)
  return doc
}
beforeEach(async () => {
  await mkdir(resolve('.tmp'), { recursive: true })
  dir = await mkdtemp(resolve('.tmp/source-test-'))
  current = workspace = join(dir, 'test')
  await mkdir(workspace)
  files = new SourceFileService(() => current)
})
afterEach(() => rm(dir, { recursive: true, force: true }))

it('supports exactly 1 MiB, refuses one more byte both on disk and when UTF-8 encoding the draft', async () => {
  expect(SOURCE_EDIT_LIMIT).toBe(1024 * 1024)
  const path = join(workspace, 'file.ts')
  await writeFile(path, 'x'.repeat(SOURCE_EDIT_LIMIT))
  const exact = await readText()
  expect(exact.editable).toBe(true)
  await expect(files.save({ ...target(), baseline: exact.baseline, content: exact.content.slice(2) + '字' })).rejects.toMatchObject({code:'TOO_LARGE'})
  const saved = await files.save({ ...target(), baseline: exact.baseline, content: exact.content.slice(3) + '字' })
  expect(saved.bytes).toBe(SOURCE_EDIT_LIMIT)
  await writeFile(path, 'x'.repeat(SOURCE_EDIT_LIMIT + 1))
  const large = await readText()
  expect(large.editable).toBe(false)
  await expect(files.save({ ...target(), baseline: large.baseline, content:'small' })).rejects.toMatchObject({code:'FORBIDDEN'})
  await truncate(path, SOURCE_VIEW_LIMIT + 1)
  expect(await files.read(target())).toMatchObject({kind:'unsupported',reason:'large'})
})
it('keeps BOM, CRLF and raw binary contents on copy and refuses an existing destination', async () => {
  const original = Buffer.from('\uFEFFone\r\ntwo\r\n')
  await writeFile(join(workspace, 'file.ts'), original)
  const doc = await readText()
  const saved = await files.save({ ...target(), baseline:doc.baseline, content:doc.content.replace('one','three') })
  expect(saved.content).toBe('\uFEFFthree\r\ntwo\r\n')
  expect(await readFile(join(workspace,'file.ts'),'utf8')).toBe(saved.content)
  const bytes = Buffer.from([0, 255, 16, 37])
  await writeFile(join(workspace,'file.bin'),bytes)
  expect(await files.read(target('file.bin'))).toMatchObject({kind:'unsupported',reason:'binary'})
  await files.copy({...target('file.bin'),destination:'copy.bin'})
  expect(await readFile(join(workspace,'copy.bin'))).toEqual(bytes)
  await expect(files.copy({...target('file.bin'),destination:'file.ts'})).rejects.toMatchObject({code:'EXISTS'})
  expect(await readFile(join(workspace,'file.ts'),'utf8')).toBe(saved.content)
})
it('returns a conflict for equal-sized external changes or deletion and permits a new copy', async () => {
  const path = join(workspace, 'file.ts')
  await writeFile(path, 'old')
  const {baseline} = await readText()
  await writeFile(path, 'new')
  const request = {...target(),baseline,content:'draft'}
  await expect(files.save(request)).rejects.toMatchObject({code:'CONFLICT'})
  expect(await readFile(path,'utf8')).toBe('new')
  await expect(files.save({...request,baseline:null})).rejects.toMatchObject({code:'EXISTS'})
  await rm(path)
  await expect(files.save(request)).rejects.toMatchObject({code:'CONFLICT'})
  await files.save({...request,baseline:null,path:'draft.ts'})
  expect(await readdir(workspace)).toEqual(['draft.ts'])
  expect(await readFile(join(workspace,'draft.ts'),'utf8')).toBe('draft')
})
it('serializes simultaneous saves against one baseline', async () => {
  await writeFile(join(workspace,'file.ts'), 'initial')
  const {baseline} = await readText()
  const results = await Promise.allSettled(['first','second'].map(content=>files.save({...target(),baseline,content})))
  expect(results[0].status).toBe('fulfilled')
  expect(results[1]).toMatchObject({status:'rejected',reason:{code:'CONFLICT'}})
  expect((await readText()).content).toBe('first')
  expect(await readdir(workspace)).toEqual(['file.ts'])
})
it('forbids traversal, stale requests, protected paths, linked directories and hard-linked files', async () => {
  await writeFile(join(dir,'outside.ts'), 'outside')
  await symlink(dir, join(workspace, 'link'), 'junction')
  await link(join(dir, 'outside.ts'), join(workspace, 'linked.ts'))
  await mkdir(join(workspace,'.ssh'))
  for (const path of ['../outside.ts', 'C:/outside.ts','\\\\host\\share', 'link/outside.ts','linked.ts','.ssh/id_rsa','.git/config']) {
    await expect(files.read(target(path))).rejects.toMatchObject({code:'FORBIDDEN'})
    await expect(files.save({...target(path),baseline:null,content:'test'})).rejects.toMatchObject({code:'FORBIDDEN'})
  }
  await expect(files.list(target('link'))).rejects.toMatchObject({code:'FORBIDDEN'})
  await expect(files.read(target())).rejects.toMatchObject({code:'NOT_FOUND'})
  current = dir
  await expect(files.list(target(''))).rejects.toMatchObject({code:'FORBIDDEN'})
  await expect(files.save({...target(),baseline:null,content:'test'})).rejects.toMatchObject({code:'FORBIDDEN'})
  expect(await readFile(join(dir,'outside.ts'),'utf8')).toBe('outside')
})
it('lists only the selected directory and safely reads an image', async () => {
  await mkdir(join(workspace,'sub'))
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a0ZQAAAAASUVORK5CYII='
  await writeFile(join(workspace,'sub/one.png'),Buffer.from(png,'base64'))
  expect((await files.list(target(''))).entries.map(e=>e.name)).toEqual(['sub'])
  expect(await files.read(target('sub/one.png'))).toMatchObject({kind:'image',mime:'image/png',data:png})
})
