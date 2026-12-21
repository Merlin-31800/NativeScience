// Registered tool -> headless editor -> actual DOCX commit -> independent nested ZIP checks.
// Electron transport is in process. No model, external calls or product user data.
import { it, expect, beforeAll, afterAll, vi } from 'vitest'
import { readFileSync, writeFileSync, mkdirSync, mkdtempSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { randomUUID, createHash } from 'node:crypto'
import JSZip from 'jszip'
import { ToolRegistry } from '../../../../src/main/agent/tools/ToolRegistry'
import { wordTools, closeHeadlessSessions } from '../../../../src/main/agent/tools/wordTools'
import { setDesktopCapabilities } from '../../../../src/main/agent/runtime/desktopCapabilities'
import { DocxStorage } from '../../../../src/main/docx/storage'
import { buildBlankDocx, parseDocx, parseChartPartXml } from '../../../../src/packages/docx-engine'

const root = resolve('.tmp/chspeed')
mkdirSync(root, { recursive: true })
const base = mkdtempSync(join(root, 'run-'))
const registry = new ToolRegistry()
const report = []
const writes = []
const storage = new DocxStorage({
  library: base,
  recovery: base,
  scope: () => ({ workspaceId: 'fixture', root: base }),
  owns: () => false,
  pick: async () => null,
  saved: (file) => writes.push(file),
})
const sha = (b) => createHash('sha256').update(b).digest('hex')
const net = vi.fn(() => {
  throw Error('unexpected network')
})
const book = 'word/charts/embeddings/workbook1.xlsx'
const chart = 'word/charts/chart1.xml'
const chartRels = 'word/charts/_rels/chart1.xml.rels'
const sheet1 = 'xl/worksheets/sheet1.xml'
const sheet2 = 'xl/worksheets/sheet2.xml'
const rels = 'xl/_rels/workbook.xml.rels'
const read = (zip, key) => zip.file(key).async('string')
const open = (bytes) => JSZip.loadAsync(bytes, { checkCRC32: true })
const workbook = (zip) => zip.file(book).async('uint8array').then(open)
const pack = (zip) => zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' })
const edit = { blockIndex: 1, series: [{ index: 1, values: [13, null] }] }
const formula = '<c r="D2"><f>SUM(2,3)</f><v>5</v></c>'
const old = '<c r="C2"><v>3</v></c>'
const updated = '<c r="C2"><v>13</v></c>'
let seed
async function call(filePath, name, input, reject = false) {
  const count = writes.length
  const before = sha(readFileSync(filePath))
  const start = performance.now()
  const r = await registry.executeTool(
    name,
    { filePath, ...input },
    {
      workspaceRoot: base,
      sessionId: 'fixture',
      toolCallId: randomUUID(),
    },
  )
  const ms = performance.now() - start
  const after = sha(readFileSync(filePath))
  report.push({ filePath, name, input, before, after, ms, error: r.error, output: r.output })
  if (reject) {
    expect(r.isError).toBe(true)
    expect(r.error).toBe('UNSAFE_ROUNDTRIP')
    expect(writes.length).toBe(count)
    expect(after).toBe(before)
  } else {
    expect(r.error).toBeUndefined()
    expect(r.output).toBe('applied')
    expect(writes.slice(count)).toEqual([filePath])
    expect(after).not.toBe(before)
  }
}

beforeAll(async () => {
  vi.stubGlobal('fetch', net)
  wordTools.forEach((t) => registry.registerTool(t))
  setDesktopCapabilities({
    isDocsEditorReady: () => false,
    runDocsCommandForPath: async (cmd, file, payload, ctx) => {
      if (ctx.sessionId !== payload.sessionId || ctx.toolCallId !== payload.requestId)
        throw Error('GRANT_DENIED')
      return storage.tool(cmd, file, payload)
    },
  })
  const file = join(base, 'seed.docx')
  writeFileSync(file, await buildBlankDocx())
  await call(file, 'docx_insert_chart', {
    afterBlockIndex: 0,
    kind: 'bar',
    title: 'Two sheets',
    categories: ['A', 'B'],
    series: [
      { name: 'One', values: [1, 2] },
      { name: 'Two', values: [3, 4] },
    ],
  })
  seed = readFileSync(file)
})
afterAll(() => {
  setDesktopCapabilities()
  closeHeadlessSessions()
  vi.unstubAllGlobals()
  writeFileSync(join(base, 'report.json'), JSON.stringify(report, null, 2))
  console.log(base)
  expect(net).not.toHaveBeenCalled()
})

async function fixture(mode) {
  const doc = await open(seed)
  const wb = await workbook(doc)
  const first = await read(wb, sheet1)
  expect(first).toContain(old)
  const sheet = first.replace(/(<row r="2">[\s\S]*?)<\/row>/, '$1' + formula + '</row>')
  expect(sheet).toContain(formula)
  const value =
    mode === 'stale'
      ? old.replace('3', '9')
      : mode === 'target-formula'
        ? '<c r="C2"><f>SUM(1,2)</f><v>3</v></c>'
        : old
  wb.file(sheet2, sheet.replace(old, value))
  const types = await read(wb, '[Content_Types].xml')
  const entry = types.match(/<Override PartName="\/xl\/worksheets\/sheet1.xml"[^>]*\/>/)[0]
  wb.file('[Content_Types].xml', types.replace(entry, entry + entry.replace('sheet1', 'sheet2')))
  const sheetRef = '<sheet name="Sheet1" sheetId="2" r:id="rId3"/>'
  wb.file(
    'xl/workbook.xml',
    (await read(wb, 'xl/workbook.xml'))
      .replace('name="Sheet1"', mode === 'duplicate' ? 'name="Sheet1"' : 'name="Archive"')
      .replace('</sheets>', sheetRef + '</sheets>'),
  )
  const target =
    mode === 'external'
      ? 'TargetMode="External" Target="https://fixture.invalid/sheet2.xml"'
      : mode === 'alias'
        ? 'Target="worksheets/sheet1.xml"'
        : 'Target="/xl/worksheets/sheet2.xml"'
  wb.file(
    rels,
    (await read(wb, rels)).replace(
      '</Relationships>',
      '<Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" ' +
        target +
        '/></Relationships>',
    ),
  )
  if (mode === 'wrong-chart-link') {
    const oldRels = await read(doc, chartRels)
    doc.file(
      chartRels,
      oldRels
        .replace('Id="rId1"', 'Id="rId2"')
        .replace(
          '</Relationships>',
          '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" TargetMode="External" Target="https://fixture.invalid/"/>' +
            '</Relationships>',
        ),
    )
  }
  doc.file(book, await pack(wb))
  const file = join(base, mode + '.docx')
  const raw = await pack(doc)
  writeFileSync(file, raw)
  if (mode === 'valid') writeFileSync(join(base, 'input.docx'), raw)
  return { file, first, sheet, doc, wb }
}

it('edits the tab named Sheet1 even when another tab occupies sheet1.xml', async () => {
  const { file, first, sheet, doc, wb } = await fixture('valid')
  await call(file, 'docx_edit_chart', edit)
  const bytes = readFileSync(file)
  const after = await open(bytes)
  const saved = await workbook(after)
  expect(await read(saved, sheet1)).toBe(first)
  expect(await read(saved, sheet2)).toBe(sheet.replace(old, updated))
  for (const name of Object.keys(wb.files)) {
    if (name !== sheet2 && !wb.files[name].dir)
      expect(await read(saved, name)).toBe(await read(wb, name))
  }
  expect(await read(after, 'word/document.xml')).toBe(await read(doc, 'word/document.xml'))
  const parsed = await parseDocx(bytes)
  const model = parseChartPartXml(parsed.extras.chartParts[chart], chart)
  expect(model.series.map((x) => x.values)).toEqual([
    [1, 2],
    [13, 4],
  ])
  // Reopen through the registry once more, changing the other series.
  await call(file, 'docx_edit_chart', { blockIndex: 1, series: [{ index: 0, values: [null, 22] }] })
  const twice = await workbook(await open(readFileSync(file)))
  expect(await read(twice, sheet1)).toBe(first)
  expect(await read(twice, sheet2)).toBe(
    sheet.replace(old, updated).replace('r="B3"><v>2<', 'r="B3"><v>22<'),
  )
})
for (const mode of [
  'stale',
  'target-formula',
  'duplicate',
  'external',
  'alias',
  'wrong-chart-link',
]) {
  it(mode + ' is refused before commit', async () => {
    const { file } = await fixture(mode)
    await call(file, 'docx_edit_chart', edit, true)
  })
}
