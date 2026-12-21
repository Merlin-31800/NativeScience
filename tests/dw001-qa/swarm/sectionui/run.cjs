// From project root: node tests/dw001-qa/swarm/sectionui/run.cjs
// Uses the production App's layout hooks in a small React host. No IPC,
// ribbon, auto-save effect, chat, or real files. Only generated DOCX bytes.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const { createHash } = require('node:crypto')
const { execFileSync } = require('node:child_process')
const { chromium } = require('playwright')
const es = require('esbuild')
const JSZip = require('jszip')
const { bundle } = require('../../paired-tools.cjs')
const digest = (data) => createHash('sha256').update(data).digest('hex')
const rev = '0688a85052a5e9143e2f25c38c61b73fb4a9a026'
const out = '.tmp/sectionui'
fs.mkdirSync(out, { recursive: true })
const dir = fs.mkdtempSync(out + '/run-')

// Select whole declarations by their source names, retaining both sides'
// own callbacks (including live React refs, state setters and memo deps).
function entry(r) {
  const local = r.startsWith('src/')
  const source = fs.readFileSync(r + '/App.tsx', 'utf8')
  if (!local)
    assert.equal(
      source,
      execFileSync(
        'git',
        [
          '-C',
          '.tmp/dw001-upstream-0688a850/objects.git',
          'show',
          rev + ':apps/docs/src/renderer/App.tsx',
        ],
        { encoding: 'utf8', maxBuffer: 2e6 },
      ),
    )
  const body = source.replaceAll('\r\n', '\n')
  function fragment(begin, end) {
    const start = body.indexOf('  const ' + begin + ' ')
    const stop = body.indexOf(end, start)
    assert(start >= 0 && stop > start, begin)
    return body.slice(start, stop)
  }
  const fields = {
    sections: 'parsed.sections',
    section: 'parsed.sections.at(-1).settings',
    sectionsDirty: '[]',
    sectionDirty: 'false',
    titlePg: 'false',
    titlePgDirty: 'false',
    pgNumEdit: 'null',
    pgNumDirtySections: '[]',
    trailingStartType: 'null',
  }
  const code = `
${local ? "import {carryDocSeen} from './" + r + "/ai/tools'" : ''}
import {useRef,useMemo,useCallback,useState} from 'react'
import {createRoot} from 'react-dom/client'
import {flushSync} from 'react-dom'
import {applySectionSettings,applyTitlePg,applyPageNumType,applySectionStartType,${local ? '' : 'defaultSectPrXml'}} from '@genoffice/docx-engine'
import {sectionIndexAtBlock,patchPendingSectPr,${local ? '' : 'pendingSectionAt'}} from './${r}/ai/pending-sections'
import {describeSection,applyResolvedPageSetup,${local ? '' : 'mergePendingPgNum'}} from './${r}/ai/page-setup'
export {buildBlankDocx,parseDocx,saveDocx,readSections} from '@genoffice/docx-engine'
export {pmDocToSavePlan,blocksToPmDoc} from './${r}/editor/convert'
export function launch(editor,parsed,locked) {
const root=createRoot(document.body.appendChild(document.createElement('div')))
const doc={parsed}, isProtected=locked,readMode=false,activeSection=0,t=(key)=>key,setStatus=()=>{},armPageSetupUndo=()=>{}
const host={flushSync,unmount:()=>root.unmount()}
function Host(){
const editorRef=useRef(editor),pendingSectionSaveRef=useRef(false)
${Object.entries(fields)
  .map(
    ([k, v]) => 'const [' + k + ',set' + k[0].toUpperCase() + k.slice(1) + ']=useState(' + v + ')',
  )
  .join('\n')}
${local ? fragment('layoutStateRef', '  /** Pending numbering') : ''}
${fragment('effectiveSectPrXml', '  insertSectionBreakRef.current = insertSectionBreak')}
insertSectionBreakRef.current=insertSectionBreak
${fragment('aiPageCtx', local ? '  void [' : '  const gutterAtTop')}
Object.assign(host,{access:aiPageSetupAccess,${Object.keys(fields).join(',')}})
return null
}
flushSync(()=>root.render(require('react').createElement(Host)))
return host
}
`
  return es.transformSync(code, { loader: 'tsx', target: 'es2022' }).code
}

async function exercise({ bytes, commands, locked }) {
  const a = window.app
  const parsed = await a.parseDocx(new Uint8Array(bytes))
  parsed.sections = a.readSections(parsed)
  const ed = new a.Editor({
    element: document.body.appendChild(document.createElement('div')),
    extensions: a.editorExtensions,
    content: a.blocksToPmDoc(parsed.blocks, parsed.sections),
    editorProps: { attributes: { class: 'doc-page' } },
  })
  const host = a.launch(ed, parsed, locked)
  const before = host.access.list()
  const same = ed.state.doc
  const calls = []
  const start = performance.now()
  host.flushSync(() => {
    for (const [name, input] of commands) {
      const t = performance.now()
      const receipt = a.executeTool(
        ed,
        { name, input },
        {},
        undefined,
        undefined,
        null,
        undefined,
        undefined,
        undefined,
        host.access,
      )
      calls.push({ receipt, ms: performance.now() - t })
    }
  })
  await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
  const frameMs = performance.now() - start
  const dom = [...ed.view.dom.children].map((el) => ({
    text: el.innerText.trim(),
    label: el.textContent.trim(),
    labelHeight: el.querySelector('.doc-sectbreak-label')?.getBoundingClientRect().height,
    height: el.getBoundingClientRect().height,
    selected: el.classList.contains('ProseMirror-selectednode'),
    marker: el.dataset.sectBreak,
  }))
  const result = {
    before,
    calls,
    frameMs,
    after: host.access.list(),
    dom,
    unchanged: same.eq(ed.state.doc),
  }
  if (locked || !commands.length) return result
  const t = performance.now()
  const plan = a.pmDocToSavePlan(ed.getJSON(), parsed.blocks)
  const saved = await a.saveDocx(parsed, plan.saveBlocks, {
    section: host.sectionDirty ? host.section : undefined,
    sectionStartType: host.trailingStartType ?? undefined,
    pgNumType: host.pgNumEdit ?? undefined,
    titlePg: host.titlePgDirty ? host.titlePg : undefined,
  })
  const saveMs = performance.now() - t
  ed.commands.insertContentAt(1, 'user')
  const beforeRetry = ed.state.doc
  const retry = a.executeTool(
    ed,
    {
      name: 'set_page_setup',
      input: { blockIndex: 0, orientation: 'portrait' },
    },
    {},
    undefined,
    undefined,
    null,
    undefined,
    undefined,
    undefined,
    host.access,
  )
  const deniedWithoutChange = ed.state.doc.eq(beforeRetry)
  host.unmount()
  ed.destroy()
  document.body.replaceChildren()
  return {
    ...result,
    saveMs,
    saved: [...saved],
    retry,
    deniedWithoutChange,
  }
}
const commands = [
  ['insert_section_break', { afterBlockIndex: 0, type: 'continuous' }],
  ['set_page_setup', { blockIndex: 0, orientation: 'landscape', margins: { left: '1.5in' } }],
  ['set_page_setup', { blockIndex: 2, pageNumberStart: 8, margins: { right: '0.5in' } }],
]
async function main() {
  const browser = await chromium.launch({ channel: 'chrome', headless: true })
  const report = { rev, browser: browser.version(), commands }
  let input
  try {
    for (const local of [false, true]) {
      const side = local ? 'local' : 'up'
      const code = await bundle(local, entry)
      const path = local
        ? 'src/renderer/src/components/word'
        : '.tmp/dw001-upstream-0688a850/source/apps/docs/src/renderer'
      const css = fs.readFileSync(path + '/styles.css', 'utf8')
      const errors = []
      async function run(bytes, commands, locked) {
        const page = await browser.newPage({ offline: true, locale: 'zh-CN' })
        page.on('pageerror', (e) => {
          console.error(e)
          errors.push(String(e))
        })
        try {
          await page.route('**/*', (route) => route.abort())
          await page.route('https://fixture.invalid/', (route) =>
            route.fulfill({
              contentType: 'text/html',
              body: '<!doctype html><html><body></body></html>',
            }),
          )
          await page.goto('https://fixture.invalid/')
          await page.addStyleTag({ content: css })
          await page.addScriptTag({ content: code })
          if (!bytes) {
            const zip = await JSZip.loadAsync(
              await page.evaluate(async () => [...(await window.app.buildBlankDocx())]),
            )
            const name = 'word/document.xml'
            const xml = await zip.file(name).async('string')
            zip.file(
              name,
              xml.replace(
                '<w:p/>',
                ['One', 'Two', 'Three']
                  .map((t) => '<w:p><w:r><w:t>' + t + '</w:t></w:r></w:p>')
                  .join(''),
              ),
            )
            input = await zip.generateAsync({ type: 'nodebuffer' })
            fs.writeFileSync(dir + '/input.docx', input)
            report.input = digest(input)
            bytes = input
          }
          const args = { bytes: [...bytes], commands, locked }
          const first = await page.evaluate(exercise, args)
          if (!locked && commands.length) {
            const times = []
            for (let i = 0; i < 5; i++) {
              const row = await page.evaluate(exercise, args)
              assert.deepEqual(row.after, first.after)
              assert.deepEqual(
                row.calls.map((c) => c.receipt),
                first.calls.map((c) => c.receipt),
              )
              assert.equal(row.retry.isError, true)
              const zip = await JSZip.loadAsync(row.saved)
              const xml = await zip.file('word/document.xml').async('string')
              const ref = await JSZip.loadAsync(first.saved)
              assert.equal(xml, await ref.file('word/document.xml').async('string'))
              times.push({
                ms: row.calls.map((c) => c.ms),
                frameMs: row.frameMs,
                saveMs: row.saveMs,
              })
            }
            first.warm = times
          }
          return first
        } finally {
          await page.close()
        }
      }
      const { saved, ...live } = await run(input, commands, false)
      const file = dir + '/' + side + '.docx'
      fs.writeFileSync(file, Buffer.from(saved))
      const actual = fs.readFileSync(file)
      const zip = await JSZip.loadAsync(actual)
      const xml = await zip.file('word/document.xml').async('string')
      const reopened = await run(actual, [], false)
      const denied = await run(input, commands, true)
      report[side] = {
        code: digest(code),
        app: digest(fs.readFileSync(path + '/App.tsx')),
        live,
        xml,
        reopened,
        denied,
        errors,
      }
      console.log(
        side,
        live.calls.map((x) => x.receipt.output),
        live.dom,
      )
    }
  } finally {
    fs.writeFileSync(dir + '/results.json', JSON.stringify(report, null, 2))
    console.log(dir)
    await browser.close()
  }
  for (const { live, denied, reopened, xml, errors } of [report.up, report.local]) {
    assert.deepEqual(errors, [])
    assert.equal(live.unchanged, false)
    assert.equal(denied.unchanged, true)
    assert.deepEqual(denied.before, denied.after)
    for (const x of denied.calls) assert.match(x.receipt.output, /read-only/)
    assert.equal(live.calls[0].receipt.mutated, true)
    for (const x of live.calls.slice(1)) assert.match(x.receipt.output, /Page setup updated/)
    assert.equal(live.after.length, 2)
    assert.equal(live.after[0].orientation, 'landscape')
    assert.equal(live.after[0].margins.left, 2160)
    assert.equal(live.after[1].startType, 'continuous')
    assert.equal(live.after[1].pageNumberStart, 8)
    assert.equal(live.after[1].margins.right, 720)
    assert.equal(live.after[1].orientation, 'portrait')
    assert.equal((xml.match(/<w:sectPr>/g) || []).length, 2)
    assert.deepEqual(reopened.after, live.after)
  }
  assert.deepEqual(
    report.local.live.calls.map((x) => x.receipt),
    report.up.live.calls.map((x) => x.receipt),
  )
  // thesis-layout-fidelity.test.ts case 7 requires suppressed selection borders.
  for (const [name, r] of [
    ['up', report.up],
    ['local', report.local],
  ]) {
    assert.equal(r.live.dom[1].marker, '1')
    assert(r.live.dom[1].labelHeight > 0)
    assert.deepEqual(
      r.live.dom.map((b) => b.text),
      ['One', '分节符', 'Two', 'Three'],
    )
    assert.equal(r.live.dom[1].selected, true)
    assert.equal(r.live.dom[1].height, name === 'up' ? 2 : 0)
    assert.equal(r.live.dom[1].label, '分节符')
    assert.equal(r.live.retry.isError, true)
    assert.match(r.live.retry.output, /edited by the user/)
    assert.equal(r.live.deniedWithoutChange, true)
    assert.equal(r.reopened.dom[1].height, 0)
  }
  assert.deepEqual(report.local.reopened.dom, report.up.reopened.dom)
  assert.deepEqual(
    report.local.live.dom.filter((x) => !x.marker),
    report.up.live.dom.filter((x) => !x.marker),
  )
  assert.deepEqual(report.local.reopened.after, report.up.reopened.after)
  assert.equal(report.local.xml, report.up.xml)
}
main().catch((e) => {
  console.error(e)
  process.exitCode = 1
})
