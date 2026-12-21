// Same synthetic DOCX and operations, isolated offline Chrome, no model provider.
const fs = require('node:fs')
const path = require('node:path')
const assert = require('node:assert/strict')
const { createHash } = require('node:crypto')
const { chromium } = require('playwright')
const JSZip = require('jszip')
const {
  buildBlankDocx,
  BLANK_ORDERED_NUM_ID,
  BLANK_BULLET_NUM_ID,
} = require('../../../../src/packages/docx-engine/blank.ts')
const { bundle } = require('../../paired-tools.cjs')
const dir = path.resolve('.tmp/aipara')
const part = 'word/document.xml'
const entries = (r) =>
  [
    "export { parseDocx, saveDocx } from '@genoffice/docx-engine'",
    "export { blocksToPmDoc, pmDocToSavePlan } from './" + r + "/editor/convert'",
    "export { undo, redo } from '@tiptap/pm/history'",
    "export { ParagraphDialog } from './" +
      r +
      '/components/' +
      (r.startsWith('src/') ? 'ContextMenu' : 'ParagraphDialog') +
      "'",
    "export { createRoot } from 'react-dom/client'",
    "export { default as React } from 'react'",
    "export { opNames, executeOps } from './" + r + "/ai/ops'",
  ].join(';\n')

async function sample() {
  const raw = await JSZip.loadAsync(await buildBlankDocx())
  const xml = await raw.file(part).async('string')
  const paragraphs = [
    ['Materials', '<w:pStyle w:val="Heading1"/>'],
    ['Body', '<w:pStyle w:val="Normal"/><w:shd w:val="pct20" w:color="336699" w:fill="F0F0F0"/>'],
    ['Methods', ''],
    ['Reference', '<w:ind w:left="480" w:hanging="480"/>'],
    ['List', ''],
    ['Bullet', ''],
    ['Keep', '<w:jc w:val="right"/>'],
  ]
    .map(
      ([text, props]) =>
        '<w:p><w:pPr>' + props + '</w:pPr><w:r><w:t>' + text + '</w:t></w:r></w:p>',
    )
    .join('')
  raw.file(part, xml.replace(/<w:body>[\s\S]*?<w:sectPr/, '<w:body>' + paragraphs + '<w:sectPr'))
  return raw.generateAsync({ type: 'nodebuffer' })
}
async function exercise({ data, numIds }) {
  const a = window.app
  const raw = Uint8Array.from(atob(data), (c) => c.charCodeAt(0))
  const parsed = await a.parseDocx(raw)
  const ed = new a.Editor({
    element: document.body.appendChild(document.createElement('div')),
    extensions: a.editorExtensions,
    content: a.blocksToPmDoc(parsed.blocks, parsed.sections),
  })
  const node = (i) => ed.state.doc.child(i)
  const target = (...blockIndexes) => ({ blockIndexes })
  const outline = (level) => ({ op: 'setOutlineLevel', target: target(0, 1), level })
  function snap() {
    return ed
      .getJSON()
      .content.map((n) => [
        n.type,
        n.attrs.styleId ?? null,
        n.attrs.level ?? null,
        !!n.attrs.outlineOnly,
      ])
  }
  const history = []
  function change(ops, ui = false) {
    const before = ed.state.doc
    const result = a.executeOps(ed, ops, { source: ui ? 'ui' : 'ai', numIds })
    if (!result.ok) throw Error(result.error)
    history.push([result.results.map((x) => x.changed), !ed.state.doc.eq(before)])
  }
  try {
    const original = ed.state.doc
    const rejected = [
      a.opNames().includes('setOutlineLevel'),
      a.executeOps(ed, [outline(1)]).ok,
      a.executeOps(ed, [outline(10)], { source: 'ui' }).ok,
      ed.state.doc.eq(original),
    ]
    change([outline(9)], true)
    const ninth = snap()
    const undo = a.undo(ed.state, ed.view.dispatch) && ed.state.doc.eq(original)
    const redo = a.redo(ed.state, ed.view.dispatch)
    change([outline(0)], true)
    const demoted = snap()
    change([outline(3)], true)
    const ops = [
      {
        op: 'setParagraphFormat',
        target: target(1),
        shadingFill: '#FFEEDD',
        lineSpacing: '22pt',
        indentFirstLine: 480,
        align: 'justify',
      },
      { op: 'setHeadingLevel', target: target(2), level: 2 },
      {
        op: 'setParagraphFormat',
        target: target(3),
        indentLeft: 540,
        indentFirstLine: -540,
        spaceAfter: 100,
      },
      { op: 'setList', target: target(0, 4), kind: 'number' },
      { op: 'setList', target: target(5), kind: 'bullet' },
    ]
    const start = performance.now()
    const result = await a.executeTool(ed, { name: 'apply_ops', input: { ops } }, numIds)
    const ms = performance.now() - start
    if (result.isError || !result.mutated) throw Error(JSON.stringify(result))
    const shading = [
      node(1).attrs.shadingFill,
      node(1).attrs.shadingPattern ?? null,
      node(1).attrs.shadingDisplay ?? null,
    ]
    const plan = a.pmDocToSavePlan(ed.getJSON(), parsed.blocks)
    const saved = await a.saveDocx(parsed, plan.saveBlocks)
    const after = await a.parseDocx(saved)
    const reopened = after.blocks.map((b) => [
      b.type,
      b.level ?? null,
      !!b.outlineOnly,
      b.styleId ?? null,
    ])
    return {
      rejected,
      ninth,
      undo,
      redo,
      demoted,
      history,
      shading,
      edited: snap(),
      reopened,
      ms,
      saved: btoa(Array.from(saved, (c) => String.fromCharCode(c)).join('')),
    }
  } finally {
    ed.destroy()
  }
}
async function dialog(p, data) {
  await p.evaluate(async (bytes) => {
    const a = window.app
    window.React = a.React
    const parsed = await a.parseDocx(Uint8Array.from(atob(bytes), (c) => c.charCodeAt(0)))
    const ed = (window.ed = new a.Editor({
      element: document.body.appendChild(document.createElement('div')),
      extensions: a.editorExtensions,
      content: a.blocksToPmDoc(parsed.blocks, parsed.sections),
    }))
    const root = a.createRoot(document.body.appendChild(document.createElement('div')))
    window.openDialog = (i) => {
      ed.commands.setTextSelection(ed.state.doc.resolve(0).posAtIndex(i, 0) + 1)
      root.render(
        a.React.createElement(a.ParagraphDialog, { editor: ed, onClose: () => root.render(null) }),
      )
    }
    window.openDialog(3)
  }, data)
  p.setDefaultTimeout(2500)
  const trigger = (name) => p.getByRole('button', { name, exact: true })
  const pick = async (label, choice) => {
    await trigger(label).click()
    await p.getByRole('option', { name: choice, exact: true }).click()
  }
  assert.equal(await trigger('特殊格式').locator('.gs-dd-value').innerText(), '悬挂缩进')
  await pick('大纲级别', '4 级')
  await p.locator('.modal .btn-primary').click()
  await p.locator('.modal').waitFor({ state: 'detached' })
  assert.deepEqual(
    await p.evaluate(() => {
      const n = window.ed.state.doc.child(3)
      return [n.type.name, n.attrs.level, n.attrs.indentFirstLine, n.attrs.indentLeft]
    }),
    ['docHeading', 4, -480, 480],
  )
  await p.evaluate(() => window.openDialog(0))
  await trigger('大纲级别').waitFor()
  assert(await trigger('大纲级别').isDisabled())
  await p.locator('.modal .btn-ghost').last().click()
  await p.locator('.modal').waitFor({ state: 'detached' })
  await p.evaluate(() => window.openDialog(3))
  await pick('大纲级别', '正文文本')
  await pick('特殊格式', '首行缩进')
  await p.locator('.modal .btn-primary').click()
  await p.locator('.modal').waitFor({ state: 'detached' })
  assert.deepEqual(
    await p.evaluate(() => {
      const n = window.ed.state.doc.child(3)
      return [n.type.name, n.attrs.indentFirstLine]
    }),
    ['docParagraph', 480],
  )
  await p.evaluate(() => window.ed.destroy())
}
async function run() {
  fs.mkdirSync(dir, { recursive: true })
  const out = fs.mkdtempSync(path.join(dir, 'run-'))
  console.log(out)
  const seed = await sample()
  fs.writeFileSync(path.join(out, 'sample.docx'), seed)
  const chrome = await chromium.launch({ channel: 'chrome', headless: true })
  const results = {}
  try {
    for (const name of ['up', 'local']) {
      const code = await bundle(name === 'local', entries)
      const p = await chrome.newPage({ offline: true })
      const errors = []
      p.on('pageerror', (e) => errors.push(String(e)))
      await p.route('https://qa.invalid/', (r) =>
        r.fulfill({ contentType: 'text/html', body: '<body></body>' }),
      )
      await p.goto('https://qa.invalid/')
      await p.addScriptTag({ content: code })
      const { ms, saved, ...info } = await p.evaluate(exercise, {
        data: seed.toString('base64'),
        numIds: { ordered: BLANK_ORDERED_NUM_ID, bullet: BLANK_BULLET_NUM_ID },
      })
      const bytes = Buffer.from(saved, 'base64')
      const xml = await (await JSZip.loadAsync(bytes, { checkCRC32: true }))
        .file(part)
        .async('string')
      fs.writeFileSync(path.join(out, name + '.docx'), bytes)
      fs.writeFileSync(path.join(out, name + '.xml'), xml)
      results[name] = { ms, info, errors }
      await dialog(p, seed.toString('base64'))
      results[name].dialogPassed = true
      await p.close()
    }
  } finally {
    await chrome.close()
    fs.writeFileSync(
      path.join(out, 'report.json'),
      JSON.stringify({ sha: createHash('sha256').update(seed).digest('hex'), results }, null, 2),
    )
  }
  assert.deepEqual(results.up.info, results.local.info)
  assert.deepEqual(results.up.errors, [])
  assert.deepEqual(results.local.errors, [])
  const info = results.local.info
  assert.deepEqual(info.rejected, [false, false, false, true])
  assert(info.undo && info.redo)
  assert.deepEqual(info.shading, ['FFEEDD', null, null])
  assert.deepEqual(info.ninth.slice(0, 2), [
    ['docHeading', 'Heading1', 1, false],
    ['docHeading', 'Normal', 9, true],
  ])
  assert.deepEqual(info.demoted[1], ['docParagraph', 'Normal', null, false])
  assert.deepEqual(info.reopened.slice(0, 7), [
    ['heading', 1, false, 'Heading1'],
    ['heading', 3, true, 'Normal'],
    ['heading', 2, false, 'Heading2'],
    ['paragraph', null, false, null],
    ['listItem', null, false, 'ListParagraph'],
    ['listItem', null, false, 'ListParagraph'],
    ['paragraph', null, false, null],
  ])
  const local = fs.readFileSync(path.join(out, 'local.xml'), 'utf8')
  assert.equal(local, fs.readFileSync(path.join(out, 'up.xml'), 'utf8'))
  for (const xml of [
    'w:hanging="540"',
    'w:firstLine="480"',
    'w:line="440" w:lineRule="exact"',
    'w:fill="FFEEDD"',
    '<w:outlineLvl w:val="2"/>',
    '<w:numId w:val="1"/>',
  ])
    assert(local.includes(xml), xml)
  const paras = local.match(/<w:p>[\s\S]*?<\/w:p>/g)
  assert.deepEqual(
    paras.map((p) => p.match(/<w:t[^>]*>(.*?)<\/w:t>/)?.[1]),
    ['Materials', 'Body', 'Methods', 'Reference', 'List', 'Bullet', 'Keep'],
  )
  assert(paras[4].includes('<w:numId w:val="2"/>'))
  assert(paras[5].includes('<w:numId w:val="1"/>'))
  assert(paras[6].includes('<w:jc w:val="right"/>'))
  fs.writeFileSync(
    path.join(out, 'passed.txt'),
    'Both dialogs, operations and saved DOCX checks passed.\n',
  )
  console.log('OK', results.up.ms, results.local.ms)
}
run().catch((e) => {
  console.error(e)
  process.exitCode = 1
})
