// Closed-file black box: no renderer, provider, user profile or test-provided tool results.
// Wall time measures one real registry invocation through the storage receipt (no ZIP oracle).
import { it, expect, afterAll, beforeAll, vi } from 'vitest'
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  copyFileSync,
  writeFileSync,
  existsSync,
  statSync,
} from 'node:fs'
import { execFileSync } from 'node:child_process'
import { resolve, join } from 'node:path'
import { randomUUID, createHash } from 'node:crypto'
import { deflateSync, crc32 } from 'node:zlib'
import JSZip from 'jszip'
import { DOMParser } from '@xmldom/xmldom'
import { ToolRegistry } from '../../../../src/main/agent/tools/ToolRegistry'
import { wordTools, closeHeadlessSessions } from '../../../../src/main/agent/tools/wordTools'
import { docxCreateTool } from '../../../../src/main/agent/tools/docxTools'
import {
  docxImageSearchTool,
  docxGenerateImageTool,
  createDocxWriteDocumentTool,
} from '../../../../src/main/agent/tools/wordCloudTools'
import { DocxStorage } from '../../../../src/main/docx/storage'
import { setDesktopCapabilities } from '../../../../src/main/agent/runtime/desktopCapabilities'

const root = resolve('.tmp/blackbox')
mkdirSync(root, { recursive: true })
const base = mkdtempSync(join(root, 'run-')),
  seed = join(base, 'seed.docx')
const registry = new ToolRegistry(),
  calls = [],
  receipts = [],
  focus = [],
  rows = []
const network = vi.fn(() => {
  throw Error('network unavailable')
})
const storage = new DocxStorage({
  library: base,
  recovery: base,
  scope: () => ({ workspaceId: 'fixture', root: base }),
  owns: () => false,
  pick: async () => null,
  saved: (p, source) => receipts.push([p, source]),
})
const tools = [
  ...wordTools,
  docxCreateTool,
  docxImageSearchTool,
  docxGenerateImageTool,
  createDocxWriteDocumentTool({ getProvider: () => null }),
]
const sha = (b) => createHash('sha256').update(b).digest('hex')
const parse = (xml) => new DOMParser().parseFromString(xml, 'application/xml')
const nodes = (doc, name) => Array.from(doc.getElementsByTagName(name))
const attr = (node, name) => node.getAttribute(name)
const texts = (doc) => nodes(doc, 'w:t').map((n) => n.textContent)
const bodyPath = 'word/document.xml'
async function unpack(buffer) {
  const zip = await JSZip.loadAsync(buffer, { checkCRC32: true }),
    xml = async (p) => parse(await zip.file(p).async('string'))
  const body = await xml(bodyPath)
  const all = texts(body)
  expect(all.filter((x) => x === 'left')).toHaveLength(1)
  expect(all.filter((x) => x === 'right')).toHaveLength(1)
  expect(all.indexOf('left')).toBeLessThan(all.indexOf('right'))
  return { zip, xml, body, all }
}
function png() {
  const integer = (n) => {
    const b = Buffer.alloc(4)
    b.writeUInt32BE(n)
    return b
  }
  function chunk(tag, data) {
    const bytes = Buffer.concat([Buffer.from(tag), data])
    return Buffer.concat([integer(data.length), bytes, integer(crc32(bytes))])
  }
  return Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'),
    chunk('IHDR', Buffer.concat([integer(480), integer(240), Buffer.from([8, 2, 0, 0, 0])])),
    chunk('IDAT', deflateSync(Buffer.alloc((480 * 3 + 1) * 240))),
    chunk('IEND', Buffer.alloc(0)),
  ])
}
const content = '<p>left</p><p><b>middle</b></p><p>right</p>'
function sample(suffix) {
  const file = join(base, suffix + '.docx')
  copyFileSync(seed, file)
  return file
}
async function call(
  file,
  key,
  input,
  mode = 'write',
  verify = () => {},
  toolCallId = randomUUID(),
) {
  const name = 'docx_' + key
  const args = { filePath: file, ...input }
  const before = existsSync(file) ? readFileSync(file) : null
  const mtime = before ? statSync(file, { bigint: true }).mtimeNs : null
  const ci = calls.length,
    ri = receipts.length
  const id = rows.length + 1
  const row = { id, name, mode, input, toolCallId, passed: false, source: before && sha(before) }
  rows.push(row)
  const start = performance.now()
  const result = await registry.executeTool(name, args, {
    workspaceRoot: base,
    sessionId: 'fixture',
    toolCallId,
  })
  const wallMs = performance.now() - start
  const after = readFileSync(file)
  const snapshot = id + '-' + key + '.docx'
  writeFileSync(join(base, snapshot), after, { flag: 'wx' })
  Object.assign(row, {
    wallMs,
    output: result.output,
    error: result.error,
    calls: calls.slice(ci),
    writes: receipts.length - ri,
    snapshot,
    target: sha(after),
  })
  expect(result.toolCallId).toBe(toolCallId)
  expect(result.name).toBe(name)
  expect(network).not.toHaveBeenCalled()
  if (mode === 'reject') {
    expect(result.isError, name).toBe(true)
    expect(result.error).not.toMatch(/not registered|IO_FAILED|aborted before invocation/)
  } else {
    expect(result.error, name).toBeUndefined()
    expect(result.isError, name).not.toBe(true)
  }
  if (mode === 'write' || mode === 'create') {
    expect(receipts.slice(ri)).toEqual([[file, 'tool']])
    expect(row.calls).toEqual(['storage.begin:' + mode, 'storage.commit'])
    expect(row.source).not.toBe(row.target)
    if (mode === 'write') expect(result.output).toBe('applied')
  } else {
    expect(row.writes).toBe(0)
    expect(row.source).toBe(row.target)
    expect(statSync(file, { bigint: true }).mtimeNs).toBe(mtime)
    if (mode === 'read' || mode === 'preview') expect(row.calls).toEqual(['storage.begin:read'])
    if (mode === 'replay') expect(row.calls).toEqual([])
  }
  const parts = await unpack(after)
  await verify(parts, result)
  row.passed = true
  return parts
}
const read = (file, key, args = {}, blocks = 3) =>
  call(file, key, args, 'read', (_, result) => {
    expect(JSON.parse(result.output)).toEqual({ blocks, status: 'read' })
  })
const refuse = (file, key, input, reason) =>
  call(file, key, input, 'reject', (_, r) => expect(r.error).toMatch(reason))
const range = { startBlockIndex: 1, endBlockIndex: 1 }
beforeAll(async () => {
  vi.stubGlobal('fetch', network)
  tools.forEach((t) => registry.registerTool(t))
  setDesktopCapabilities({
    isDocsEditorReady: () => false,
    notifyFocusWordDoc: (file) => focus.push(file),
    runDocsCommandForPath: async (cmd, file, payload, ctx) => {
      if (ctx.sessionId !== payload.sessionId || ctx.toolCallId !== payload.requestId)
        throw Error('GRANT_DENIED')
      calls.push(cmd + (cmd === 'storage.begin' ? ':' + payload.mode : ''))
      return storage.tool(cmd, file, payload)
    },
  })
  await call(seed, 'create', { content }, 'create', ({ body, all }) => {
    expect(all).toEqual(['left', 'middle', 'right'])
    expect(nodes(nodes(body, 'w:p')[1], 'w:b').length).toBeGreaterThan(0)
    expect(focus).toEqual([seed])
  })
})
afterAll(() => {
  setDesktopCapabilities()
  closeHeadlessSessions()
  vi.unstubAllGlobals()
  const positive = [
    ...new Set(
      rows
        .filter((r) => r.passed && ['read', 'create', 'write'].includes(r.mode))
        .map((r) => r.name),
    ),
  ]
  const unsupported = tools.map((t) => t.name).filter((n) => !positive.includes(n))
  const report = {
    base,
    head: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
    node: process.version,
    harness: sha(readFileSync('tests/dw001-qa/swarm/blackbox/disk.spec.mjs')),
    scope:
      'Real ToolRegistry + headless DOCX + real storage. Synthetic workspace, desktop capability routed in process. No UI, user approval flow, model, IPC, or upstream speed claim.',
    registered: tools.length,
    positive,
    unsupported,
    requests: network.mock.calls.length,
    rows,
  }
  writeFileSync(join(base, 'report.json'), JSON.stringify(report, null, 2))
  console.log(
    'DW001 closed-file',
    base,
    positive.length,
    '/',
    tools.length,
    'no positive:',
    unsupported,
  )
  expect(network).not.toHaveBeenCalled()
  expect(rows.every((r) => r.passed)).toBe(true)
  expect(positive).toHaveLength(30)
  expect(rows).toHaveLength(55)
  expect(unsupported.sort()).toEqual([
    'docx_generate_image',
    'docx_image_search',
    'docx_replace_selection',
    'docx_write_document',
  ])
})
it('a reused read ticket never returns a cached result or reopens storage', async () => {
  const f = sample('read-ticket')
  for (const key of ['get_context', 'read_blocks', 'read_revisions', 'read_comments', 'read_notes', 'list_styles']) {
    const id = randomUUID()
    const args = key === 'read_blocks' ? range : {}
    await call(f, key, args, 'read', () => {}, id)
    const count = calls.length
    await call(f, key, args, 'reject', (_, r) => {
      expect(r.error).toMatch(/GRANT_DENIED/)
      expect(calls).toHaveLength(count)
    }, id)
  }
})
it('create collision, read authorization, explicit block positions and rejection paths', async () => {
  const f = sample('basic')
  await refuse(f, 'create', { content }, /TARGET_EXISTS/)
  await read(f, 'get_context')
  await read(f, 'read_blocks', range)
  await refuse(f, 'read_blocks', { ...range, endBlockIndex: 99 }, /INVALID_INPUT/)
  await refuse(f, 'replace_selection', { html: '<b>B</b>' }, /NO_ANCHOR/)
  await refuse(f, 'write_document', { plan: 'sample', afterBlockIndex: 0 }, /NO_ANCHOR/)
  await refuse(f, 'image_search', { query: 'sample' }, /GRANT_DENIED/)
  await refuse(f, 'generate_image', { prompt: 'sample' }, /not available/)
  await call(
    f,
    'insert_content',
    { html: '<p>added</p>', afterBlockIndex: 0 },
    'write',
    ({ all }) => expect(all).toEqual(['left', 'added', 'middle', 'right']),
  )
  await call(f, 'replace_blocks', { ...range, html: '<p>replacement</p>' }, 'write', ({ all }) =>
    expect(all).toEqual(['left', 'replacement', 'middle', 'right']),
  )
})
for (const choice of ['accept_changes', 'reject_changes'])
  it(choice + ' after real tracked writes', async () => {
    const f = sample(choice)
    await call(
      f,
      'replace_blocks',
      { ...range, html: '<p>tracked</p>', trackChanges: true, author: 'TestAuthor' },
      'write',
      ({ body }) => {
        expect(nodes(body, 'w:ins').length).toBeGreaterThan(0)
        expect(nodes(body, 'w:del').length).toBeGreaterThan(0)
      },
    )
    await call(f, 'read_revisions', {}, 'read', (_, r) => {
      const info = JSON.parse(r.output)
      expect(info.body).toBeGreaterThan(0)
      expect(info.stories).toBe(0)
      expect(r.output).not.toContain('TestAuthor')
    })
    await call(f, choice, { all: true, area: 'body' }, 'write', ({ body, all }) => {
      expect(nodes(body, 'w:ins')).toHaveLength(0)
      expect(nodes(body, 'w:del')).toHaveLength(0)
      expect(all.join('')).toBe(
        choice === 'accept_changes' ? 'lefttrackedright' : 'leftmiddleright',
      )
    })
  })
it('comments, thread state and scoped removal', async () => {
  const f = sample('comments')
  let id
  const comments = async (x) => nodes(await x.xml('word/comments.xml'), 'w:comment')
  await call(
    f,
    'add_comment',
    { blockIndex: 1, text: 'middle', comment: 'thread', author: 'Ada' },
    'write',
    async (x) => {
      const [root] = await comments(x)
      expect(root.textContent).toBe('thread')
      id = attr(root, 'w:id')
      expect(nodes(x.body, 'w:commentRangeStart').some((n) => attr(n, 'w:id') === id)).toBe(true)
    },
  )
  await read(f, 'read_comments')
  await call(f, 'reply_comment', { parentId: id, text: 'reply' }, 'write', async (x) => {
    expect((await comments(x)).map((n) => n.textContent)).toEqual(['thread', 'reply'])
  })
  await call(f, 'resolve_comment', { id }, 'write', async (x) => {
    expect(await x.zip.file('word/commentsExtended.xml').async('string')).toMatch(/:done="1"/)
  })
  await call(f, 'delete_comment', { id, withReplies: true }, 'write', async (x) => {
    if (x.zip.file('word/comments.xml')) expect(await comments(x)).toHaveLength(0)
    expect(nodes(x.body, 'w:commentRangeStart')).toHaveLength(0)
  })
})
it('separate footnote and endnote identities', async () => {
  const f = sample('notes')
  let id
  const note = async (x, k) => nodes(x.body, 'w:' + k + 'Reference')
  for (const kind of ['footnote', 'endnote']) {
    await call(f, 'insert_' + kind, { blockIndex: 1, text: kind + ' seed' }, 'write', async (x) => {
      const [ref] = await note(x, kind)
      if (id === undefined) id = attr(ref, 'w:id')
      expect(attr(ref, 'w:id')).toBe(id)
      expect(texts(await x.xml('word/' + kind + 's.xml'))).toContain(kind + ' seed')
    })
  }
  await read(f, 'read_notes')
  await call(
    f,
    'edit_note',
    { kind: 'footnote', id, find: 'seed', replace: 'changed' },
    'write',
    async (x) => {
      expect(texts(await x.xml('word/footnotes.xml'))).toContain('footnote changed')
      expect(texts(await x.xml('word/endnotes.xml'))).toContain('endnote seed')
    },
  )
  await call(f, 'delete_note', { kind: 'footnote', id }, 'write', async (x) => {
    expect(await note(x, 'footnote')).toHaveLength(0)
    expect(await note(x, 'endnote')).toHaveLength(1)
  })
})
it('native chart relationship and data update', async () => {
  const f = sample('chart')
  const values = async (x) =>
    nodes(await x.xml('word/charts/chart1.xml'), 'c:numCache').flatMap((s) =>
      nodes(s, 'c:v').map((v) => v.textContent),
    )
  await call(
    f,
    'insert_chart',
    {
      afterBlockIndex: 1,
      kind: 'bar',
      categories: ['A', 'B'],
      series: [{ name: 'Series', values: [5, 11] }],
    },
    'write',
    async (x) => {
      expect(await values(x)).toEqual(['5', '11'])
      expect(await x.zip.file('word/_rels/document.xml.rels').async('string')).toContain(
        'charts/chart1.xml',
      )
    },
  )
  await call(
    f,
    'edit_chart',
    { blockIndex: 2, series: [{ index: 0, values: [null, 23] }] },
    'write',
    async (x) => expect(await values(x)).toEqual(['5', '23']),
  )
})
it('header, watermark and sections', async () => {
  const f = sample('layout')
  const headers = async (x) =>
    (await Promise.all(x.zip.file(/^word\/header\d+\.xml$/).map((e) => e.async('string')))).join('')
  await call(
    f,
    'set_header_footer',
    { kind: 'header', text: 'header-marker' },
    'write',
    async (x) => expect(await headers(x)).toContain('header-marker'),
  )
  await call(f, 'set_watermark', { text: 'DRAFT' }, 'write', async (x) => {
    expect(await headers(x)).toContain('DRAFT')
    expect(await headers(x)).toContain('header-marker')
  })
  await call(
    f,
    'insert_section_break',
    { afterBlockIndex: 0, type: 'evenPage' },
    'write',
    ({ body }) => {
      expect(nodes(body, 'w:sectPr')).toHaveLength(2)
      expect(nodes(body, 'w:type').some((n) => attr(n, 'w:val') === 'evenPage')).toBe(true)
    },
  )
  await call(f, 'set_page_setup', { section: 1, orientation: 'landscape' }, 'write', ({ body }) => {
    const pages = nodes(body, 'w:pgSz')
    expect(pages).toHaveLength(2)
    expect(attr(pages[0], 'w:orient')).not.toBe('landscape')
    expect(attr(pages[1], 'w:orient')).toBe('landscape')
  })
})
it('style XML, dry-run and replay', async () => {
  const f = sample('styles')
  const styleId = 'Marker'
  await call(
    f,
    'define_style',
    { styleId, type: 'paragraph', name: 'Marker', paragraph: { align: 'center' } },
    'write',
    async (x) => {
      const style = nodes(await x.xml('word/styles.xml'), 'w:style').find(
        (n) => attr(n, 'w:styleId') === styleId,
      )
      expect(attr(nodes(style, 'w:jc')[0], 'w:val')).toBe('center')
    },
  )
  await read(f, 'list_styles')
  const input = { ops: [{ op: 'applyStyle', styleId, target: { blockIndexes: [1] } }] }
  const key = randomUUID()
  await call(f, 'apply_ops', { ...input, dryRun: true }, 'preview', (_, r) =>
    expect(r.output).toBe('planned'),
  )
  await call(
    f,
    'apply_ops',
    input,
    'write',
    ({ body }) => {
      expect(
        nodes(body, 'w:p').map((n) =>
          nodes(n, 'w:pStyle').some((el) => attr(el, 'w:val') === styleId),
        ),
      ).toEqual([false, true, false])
    },
    key,
  )
  await call(f, 'apply_ops', input, 'replay', (_, r) => expect(r.output).toBe('applied'), key)
})
it('anchored text box', async () => {
  await call(
    sample('box'),
    'insert_text_box',
    { afterBlockIndex: 1, x: '10pt', y: '12pt', text: 'caption', width: '120px', height: '60px' },
    'write',
    ({ body }) => {
      expect(nodes(body, 'wp:anchor').length).toBeGreaterThan(0)
      expect(nodes(body, 'w:txbxContent').some((n) => n.textContent === 'caption')).toBe(true)
    },
  )
})
for (const key of ['insert_image', 'insert_picture'])
  it('embedded PNG ' + key, async () => {
    const f = sample(key)
    const data = png(),
      url = 'data:image/png;base64,' + data.toString('base64')
    const input =
      key === 'insert_image'
        ? { url, maxWidthPx: 320 }
        : {
            url,
            width: '320px',
            altText: 'caption',
            afterBlockIndex: 1,
            float: { x: '5px', y: '5px' },
          }
    await refuse(f, key, { ...input, url: 'https://invalid.invalid/a.png' }, /GRANT_DENIED/)
    await call(f, key, input, 'write', async (x) => {
      const [file] = x.zip.file(/^word\/media\/.*\.png$/i)
      expect(sha(await file.async('nodebuffer'))).toBe(sha(data))
      expect(attr(nodes(x.body, 'wp:extent')[0], 'cx')).toBe(String(320 * 9525))
      expect(nodes(x.body, key === 'insert_image' ? 'wp:inline' : 'wp:anchor')).toHaveLength(1)
    })
  })
