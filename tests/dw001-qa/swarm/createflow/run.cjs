// From repository root: node tests/dw001-qa/swarm/createflow/run.cjs
// Offline renderer/engine comparison plus local ToolRegistry -> DocxStorage -> disk.
// No model, main-window, approvals or desktop-navigation claim.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { execFileSync } = require('node:child_process')
const { createHash } = require('node:crypto')
const { pathToFileURL } = require('node:url')
const { chromium } = require('playwright')
const esbuild = require('esbuild')
const JSZip = require('jszip')
const { bundle } = require('../../paired-tools.cjs')
const rev = '0688a85052a5e9143e2f25c38c61b73fb4a9a026'
const base = path.resolve('.tmp/createflow')
fs.mkdirSync(base, { recursive: true })
const dir = fs.mkdtempSync(path.join(base, 'run-'))
console.log(dir)
const sha = (b) => createHash('sha256').update(b).digest('hex')
const cases = [
  '<table><tr><td>A</td><td>B</td></tr></table>',
  '<h1>结果</h1><table><tr><th>组别</th><th>值</th></tr><tr><td>甲</td><td><b>3</b></td></tr><tr><td>乙</td><td></td></tr></table><p>表后文字</p>',
  '<p>表前</p><table><tr><td><p>first</p><p>second</p></td><td>two</td></tr></table><p>表后</p>',
  '<p>Paragraph</p><p>second</p>',
  '<table><tr><td>Only</td></tr></table><p></p>',
  '<h2>结果</h2><table><tr><td>Last</td></tr></table><p><br></p>',
  '<h2>一</h2><table><tr><td>One</td></tr></table><table><tr><td>Two</td></tr></table>',
]
async function upstreamSide(browser) {
  // Load only the pinned boot conversion functions. Importing the whole window
  // module would also initialize unrelated Electron and PDF integration.
  const source = execFileSync(
    'git',
    [
      '-C',
      '.tmp/dw001-upstream-0688a850/objects.git',
      'show',
      rev + ':apps/docs/src/renderer/file-actions.ts',
    ],
    { encoding: 'utf8' },
  )
  const start = source.indexOf('function stripAiChanged(')
  const end = source.indexOf('\n}', source.indexOf('export function aiDocContentNodes(')) + 2
  assert(start >= 0 && end > start)
  const boot = esbuild.transformSync(
    source.slice(start, end).replace('export function', 'function'),
    { loader: 'ts' },
  ).code
  const js = await bundle(
    false,
    (r) => `
    import { BLANK_BULLET_NUM_ID, BLANK_ORDERED_NUM_ID } from '@genoffice/docx-engine'
    export { parseDocx, saveDocx, buildBlankDocx } from '@genoffice/docx-engine'
    export { blocksToPmDoc, pmDocOptions, pmDocToSavePlan } from './${r}/editor/convert'
    import { parseHtmlFragment } from './${r}/ai/protocol'
    export { replaceBlockRange } from './${r}/ai/protocol'
    ${boot}
    export { aiDocContentNodes }
  `,
  )
  const page = await browser.newPage({ locale: 'zh-CN', offline: true })
  await page.route('**/*', (route) => route.abort())
  await page.route(
    'https://fixture.invalid/',
    (route) => route.fulfill({ contentType: 'text/html', body: '<!doctype html><body>' }),
    { times: 1 },
  )
  await page.goto('https://fixture.invalid/')
  await page.addScriptTag({ content: js })
  return {
    hash: sha(js),
    blank: () => page.evaluate(async () => Array.from(await window.app.buildBlankDocx())),
    run: (input, html) =>
      page.evaluate(
        async ({ input, html }) => {
          const a = window.app
          const start = performance.now()
          const parsed = await a.parseDocx(Uint8Array.from(input))
          const editor = new a.Editor({
            extensions: a.editorExtensions,
            content: a.blocksToPmDoc(parsed.blocks, parsed.sections, a.pmDocOptions(parsed)),
          })
          try {
            const nodes = a.aiDocContentNodes(html)
            if (!nodes.length) throw Error('No parsed blocks')
            a.replaceBlockRange(editor, 0, editor.state.doc.childCount - 1, nodes)
            const plan = a.pmDocToSavePlan(editor.getJSON(), parsed.blocks)
            const bytes = await a.saveDocx(parsed, plan.saveBlocks)
            const review = []
            editor.state.doc.descendants((node, pos) => {
              if (node.attrs.aiChanged) review.push([node.type.name, pos])
            })
            return {
              review,
              bytes: Array.from(bytes),
              ms: performance.now() - start,
              text: editor.state.doc.textContent,
            }
          } finally {
            editor.destroy()
          }
        },
        { input, html },
      ),
  }
}

async function registry() {
  const outfile = path.join(dir, 'registry.mjs')
  const packages = [
    'docx-engine',
    'font-metrics',
    'i18n',
    'ui',
    'electron-utils',
    'agent-core',
    'ai-provider',
  ]
  await esbuild.build({
    outfile,
    platform: 'node',
    bundle: true,
    packages: 'external',
    format: 'esm',
    alias: {
      '@shared': path.resolve('src/shared'),
      '@main': path.resolve('src/main'),
      '@agent': path.resolve('src/main/agent'),
      ...Object.fromEntries(
        packages.map((k) => ['@genoffice/' + k, path.resolve('src/packages', k)]),
      ),
    },
    stdin: {
      resolveDir: process.cwd(),
      contents: `
    export { ToolRegistry } from './src/main/agent/tools/ToolRegistry'
    export { docxCreateTool } from './src/main/agent/tools/docxTools'
    export { DocxStorage } from './src/main/docx/storage'
    export { setDesktopCapabilities } from './src/main/agent/runtime/desktopCapabilities'
    export { openDocument, closeDocument, fillFromHtml, saveDocument } from './src/main/docx/headless/headlessDocument'

  `,
    },
  })
  const a = await import(pathToFileURL(outfile).href)
  const tools = new a.ToolRegistry()
  tools.registerTool(a.docxCreateTool)
  const saved = []
  const broker = new a.DocxStorage({
    library: dir,
    recovery: dir,
    scope: () => ({ workspaceId: 'w', root: dir }),
    owns: (wc) => wc === 1,
    pick: async () => null,
    saved: (file, source) => saved.push([file, source]),
  })
  a.setDesktopCapabilities({
    notifyFocusWordDoc: () => {},
    isDocsEditorReady: () => false,
    runDocsCommandForPath: (cmd, file, args) => broker.tool(cmd, file, args),
  })
  return {
    hash: sha(fs.readFileSync(outfile)),
    close: () => a.setDesktopCapabilities(),
    async run(input, html) {
      const start = performance.now()
      const doc = await a.openDocument(Buffer.from(input))
      try {
        const blocks = a.fillFromHtml(doc, html)
        const bytes = await a.saveDocument(doc)
        const ms = performance.now() - start
        const review = []
        doc.editor.state.doc.descendants((node, pos) => {
          if (node.attrs.aiChanged) review.push([node.type.name, pos])
        })
        return {
          review,
          bytes: Buffer.from(bytes),
          ms,
          blocks,
          text: doc.editor.state.doc.textContent,
        }
      } finally {
        a.closeDocument(doc)
      }
    },
    async disk(i, html) {
      const filePath = path.join(dir, 'registry-' + i + '.docx')
      const request = { workspaceRoot: dir, sessionId: 's', toolCallId: 'new-' + i }
      const start = performance.now()
      const result = await tools.executeTool('docx_create', { filePath, content: html }, request)
      assert.equal(result.error, undefined)
      const elapsed = performance.now() - start
      assert.equal(saved.length, i + 1)
      assert.deepEqual(saved[i], [filePath, 'tool'])
      const bytes = fs.readFileSync(filePath)
      const reopened = await a.openDocument(bytes)
      try {
        const text = reopened.editor.state.doc.textContent
        return { bytes, ms: elapsed, text }
      } finally {
        a.closeDocument(reopened)
      }
    },
  }
}
async function xml(bytes) {
  return (await JSZip.loadAsync(bytes)).file('word/document.xml').async('string')
}
async function main() {
  const browser = await chromium.launch({ channel: 'chrome', headless: true })
  let local
  try {
    const up = await upstreamSide(browser)
    local = await registry()
    const input = await up.blank()
    const report = {
      rev,
      scope:
        'GenOffice Chrome editor and local Node headless open, populate and save the same bytes. Separate local ToolRegistry timings include disk writes. No IPC or model.',
      browser: browser.version(),
      node: process.version,
      up: up.hash,
      local: local.hash,
      input: sha(Buffer.from(input)),
      rows: [],
    }
    fs.writeFileSync(path.join(dir, 'blank.docx'), Buffer.from(input))
    for (const [i, html] of cases.entries()) {
      const row = { html, up: [], local: [] }
      report.rows.push(row)
      const results = {}
      for (let n = 0; n < 4; n++) {
        for (const key of n % 2 ? ['local', 'up'] : ['up', 'local']) {
          const side = key === 'up' ? up : local
          const r = await side.run(input, html)
          row[key].push(r.ms)
          results[key] = r
          const document = await xml(r.bytes)
          if (!n && key === 'up') row.xml = sha(document)
          if (!n) fs.writeFileSync(path.join(dir, key + i + '.xml'), document)
          assert.equal(sha(document), row.xml, 'XML case ' + i + ' ' + key)
        }
      }
      row.highlighted = results.up.review
      assert.deepEqual(results.local.review, results.up.review)
      const disk = await local.disk(i, html)
      const saved = await xml(disk.bytes)
      fs.writeFileSync(path.join(dir, 'disk' + i + '.xml'), saved)
      row.diskMs = disk.ms
      row.diskHash = sha(disk.bytes)
      row.text = disk.text
      assert.equal(disk.text, results.up.text)
      assert.equal(results.local.text, disk.text)
      assert.equal(sha(saved), row.xml, 'disk XML case ' + i)
      if (i === 0) {
        assert.equal((saved.match(/w:val="single" w:sz="4"/g) || []).length, 6)
        assert.equal((saved.match(/w:after="0" w:line="240" w:lineRule="auto"/g) || []).length, 2)
      }
      if ([0, 4, 6].includes(i)) assert.match(saved, /<\/w:tbl><w:p><\/w:p><w:sectPr>/)
      console.log(i, disk.text, row.xml)
    }
    assert.equal(report.rows.length, cases.length)
    // A fresh Node process reopens all registered outputs from disk. This process
    // has no editor, request cache, workspace state or model from the producer.
    execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `
    import { openDocument, closeDocument } from './registry.mjs'
    import fs from 'node:fs'
    const files=fs.readdirSync('.').filter(f=>f.endsWith('.docx')&&f.startsWith('registry-')).sort()
    const rows=[]
    for(const file of files){
      const bytes=fs.readFileSync(file)
      const start=performance.now()
      const doc=await openDocument(bytes)
      try {
        const state=doc.editor.state.doc
        rows.push({file,ms:performance.now()-start,text:state.textContent,blocks:state.childCount,tail:state.lastChild?.type.name})
      } finally {closeDocument(doc)}
    }
    fs.writeFileSync('reopened.json',JSON.stringify(rows,null,2))
  `,
      ],
      { cwd: dir, timeout: 30000 },
    )
    const reopened = JSON.parse(fs.readFileSync(path.join(dir, 'reopened.json'), 'utf8'))
    assert.equal(reopened.length, cases.length)
    for (const [i, item] of reopened.entries()) {
      assert.equal(item.file, 'registry-' + i + '.docx')
      assert.equal(item.text, report.rows[i].text)
      assert.equal(item.tail, 'docParagraph')
      assert.equal(item.blocks, [2, 3, 3, 2, 2, 3, 4][i])
      assert.equal(sha(fs.readFileSync(path.join(dir, item.file))), report.rows[i].diskHash)
    }
    report.reopened = reopened
    fs.writeFileSync(path.join(dir, 'report.json'), JSON.stringify(report, null, 2))
  } finally {
    local?.close()
    await browser.close()
  }
}
main().catch((e) => {
  console.error(String(e.stack).slice(0, 1300))
  process.exitCode = 1
})
