// Run from the project root: node tests/dw001-qa/swarm/media.cjs
// Compares renderer execution in the same offline browser. Only the provider response
// is fixed. No DOCX file, IPC, provider availability or external network is required.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const { createHash } = require('node:crypto')
const { chromium } = require('playwright')
const { bundle } = require('../paired-tools.cjs')

async function exercise(local) {
  const {
    AGENT_TOOLS,
    Editor,
    editorExtensions,
    executeTool,
    createDocsSkill,
    blockPictureSource,
    shownPictures,
    undoDepth,
  } = window.app
  const pixel = (color) => {
    const canvas = document.createElement('canvas')
    canvas.width = canvas.height = 1
    const ctx = canvas.getContext('2d')
    ctx.fillStyle = color
    ctx.fillRect(0, 0, 1, 1)
    return canvas.toDataURL()
  }
  const sources = ['red', 'blue', 'green'].map(pixel)
  const img = (i, mark) => ({
    type: 'docInlineImage',
    attrs: { dataUrl: sources[i], widthPx: 12, heightPx: 12 },
    ...(mark ? { marks: [{ type: mark }] } : {}),
  })
  const content = {
    type: 'doc',
    content: [
      { type: 'docParagraph', content: [{ type: 'text', text: 'Title' }] },
      {
        type: 'docParagraph',
        content: [
          img(0),
          img(2, 'del'),
          { type: 'docInlineImage', attrs: { rule: { thicknessPx: 1 } } },
          img(1),
        ],
      },
      { type: 'docProtected', attrs: { blockType: 'image', imageDataUrl: sources[2] } },
    ],
  }
  const editor = new Editor({ extensions: editorExtensions, content })
  try {
    const before = editor.state.doc,
      depth = undoDepth(editor.state)
    const lookups = [
      [1, 0],
      [1, 1],
      [1, 2],
      [2, 0],
      [2, 1],
      [0, 0],
      [-1, 0],
      [3, 0],
      [1, '0'],
      [1, 1.2],
      [1, -1],
    ].map(([b, p]) => sources.indexOf(blockPictureSource(editor, b, p)))
    const requests = []
    let enabled = false
    const model = async ({ mediaUrls, requirements }) => {
      requests.push({ media: mediaUrls.map((s) => sources.indexOf(s)), requirements })
      if (requirements === 'long') return { text: 'M'.repeat(6001) }
      if (requirements === 'error') return { error: 'fixture unavailable' }
      return { text: 'fixed provider output' }
    }
    // Only the unmodified upstream calls window.desktop. A local fallback would
    // violate the capability boundary and must fail even if the bridge exists.
    window.desktop = { analyzeMedia: model }
    const access = { analyzeAuthorized: model }
    const extras = () => (enabled ? { mediaAnalysis: access } : {})
    const skill = createDocsSkill(
      () => editor,
      () => ({}),
      undefined,
      undefined,
      undefined,
      () => false,
      undefined,
      undefined,
      extras,
      undefined,
      () => enabled,
    )
    const visible = () => skill.tools.some((t) => t.name === 'analyze_media')
    const off = {
      visible: visible(),
      note: skill.systemPrompt.includes('analyze_media is currently unavailable'),
    }
    enabled = true
    const on = {
      visible: visible(),
      note: skill.systemPrompt.includes('analyze_media is currently unavailable'),
    }
    const call = (input, signal, grant = access) =>
      executeTool(
        editor,
        { id: 'paired-media', name: 'analyze_media', input },
        {},
        undefined,
        signal,
        null,
        undefined,
        undefined,
        undefined,
        undefined,
        { mediaAnalysis: grant },
      )
    const cases = [
      { blockIndex: 1 },
      { blockIndex: 1, pictureIndex: 1 },
      { blockIndex: 2 },
      { blockIndex: 1, pictureIndex: 1, mediaUrls: [sources[0]] },
      { mediaUrls: [sources[0]] },
      { requirements: 'long', blockIndex: 2 },
      { requirements: 'error', blockIndex: 2 },
      { requirements: '  ' },
      {},
      { blockIndex: 0 },
      { blockIndex: 1, pictureIndex: 2 },
      { blockIndex: -1 },
      { blockIndex: 3 },
      { blockIndex: 2, pictureIndex: 1 },
      { blockIndex: 1, pictureIndex: '0' },
    ]
    const outputs = []
    for (const spec of cases) {
      const input = { requirements: '  describe  ', ...spec }
      const value = await call(input)
      outputs.push(value)
    }
    const guards = []
    if (local) {
      enabled = false
      for (const input of [
        { blockIndex: 2 },
        { mediaUrls: ['https://offline.invalid/image.png'] },
        { mediaUrls: ['file:///private'] },
      ]) {
        const hit = await skill.executeTool({
          id: 'unapproved',
          name: 'analyze_media',
          input: { requirements: 'describe', ...input },
        })
        guards.push(hit.output)
      }
      const ctrl = new AbortController()
      ctrl.abort()
      guards.push((await call({ blockIndex: 1, requirements: 'describe' }, ctrl.signal)).output)
      const late = new AbortController()
      const pending = call({ blockIndex: 1, requirements: 'describe' }, late.signal, {
        analyzeAuthorized: async () => {
          late.abort()
          return { text: 'late result' }
        },
      })
      guards.push((await pending).output)
      const stale = await executeTool(
        editor,
        { id: 'stale', name: 'analyze_media', input: { blockIndex: 2, requirements: 'describe' } },
        {},
        undefined,
        undefined,
        { doc: before.type.createAndFill() },
        undefined,
        undefined,
        undefined,
        undefined,
        { mediaAnalysis: access },
      )
      guards.push(stale.output)
      const hidden = [
        { attrs: { hidden: true } },
        { attrs: { vanish: true } },
        { attrs: { redact: true } },
        { marks: [{ type: { name: 'redaction' }, attrs: {} }] },
        { marks: [{ type: { name: 'docStyle' }, attrs: { vanish: true } }] },
      ]
      const block = {
        descendants(visit) {
          hidden.forEach((item, i) =>
            visit({ type: { name: 'docInlineImage' }, attrs: {}, marks: [], ...item }, i),
          )
        },
      }
      if (shownPictures(block).length) throw Error('withheld image exposed')
    }
    // Measure the same successful request and refusal in batches to avoid
    // rounding every sub-millisecond call down to zero.
    const functionalCalls = requests.slice()
    const timings = {}
    for (const [label, blockIndex] of [
      ['lookup', 1],
      ['reject', 0],
    ]) {
      const samples = [],
        input = { blockIndex, requirements: 'describe' }
      for (let i = -2; i < 12; i++) {
        const t = performance.now()
        for (let j = 0; j < 2000; j++) await call(input)
        if (i >= 0) samples.push(((performance.now() - t) * 1000) / 2000)
      }
      timings[label] = samples.sort((a, b) => a - b)
    }
    return {
      schema: AGENT_TOOLS.find((t) => t.name === 'analyze_media'),
      lookups,
      off,
      on,
      outputs,
      requests: functionalCalls,
      sameDoc: before === editor.state.doc,
      sameHistory: depth === undoDepth(editor.state),
      guards,
      timings,
    }
  } finally {
    editor.destroy()
  }
}

async function main() {
  const browser = await chromium.launch({
    headless: true,
    channel: process.env.DW_BROWSER || 'chrome',
  })
  const report = {
    upstream: '0688a85052a5e9143e2f25c38c61b73fb4a9a026',
    browser: browser.version(),
    layer: 'offline renderer, fixed provider; timing µs/call per batch of 2000; two warmup batches',
    sides: [],
  }
  try {
    for (const local of [false, true]) {
      const code = await bundle(
        local,
        (r) => `
        export {createDocsSkill} from './${r}/ai/docs-skill';
        export {shownPictures} from './${r}/ai/doc-utils';
        export {undoDepth} from '@tiptap/pm/history';
      `,
      )
      const page = await browser.newPage({ locale: 'zh-CN', offline: true })
      const outgoing = []
      await page.route('**/*', (route) => {
        outgoing.push(route.request().url())
        return route.abort()
      })
      await page.route(
        'https://fixture.invalid/',
        (route) =>
          route.fulfill({ contentType: 'text/html', body: '<!doctype html><body></body>' }),
        { times: 1 },
      )
      await page.goto('https://fixture.invalid/')
      await page.addScriptTag({ content: code })
      const { timings, guards, ...result } = await page.evaluate(exercise, local)
      await page.close()
      assert.deepEqual(outgoing, [])
      assert.ok(result.sameDoc && result.sameHistory)
      assert.deepEqual(result.lookups, [0, 1, -1, 2, -1, -1, -1, -1, -1, -1, -1])
      assert.deepEqual(result.off, { visible: false, note: true })
      assert.deepEqual(result.on, { visible: true, note: false })
      assert.deepEqual(
        result.requests.map((r) => r.media),
        [[0], [1], [2], [1, 0], [0], [2], [2]],
      )
      assert.equal(result.requests[0].requirements, 'describe')
      assert.ok(result.outputs.every((o) => o.mutated === false))
      assert.ok(result.outputs.slice(0, 6).every((o) => !o.isError))
      assert.ok(result.outputs.slice(6).every((o) => o.isError))
      assert.equal(result.outputs[5].output, 'M'.repeat(6000) + '\n…(truncated)')
      if (local) {
        assert.deepEqual(guards, [
          ...Array(3).fill('analyze_media is unavailable without authorized media access'),
          'CANCELED',
          'CANCELED',
          'STALE_RANGE',
        ])
        assert.deepEqual(result, report.sides[0].result)
      }
      report.sides.push({
        local,
        bundle: createHash('sha256').update(code).digest('hex'),
        result,
        guards,
        timings,
      })
      console.log(local ? 'local' : 'upstream', timings)
    }
    fs.mkdirSync('.tmp/media', { recursive: true })
    fs.writeFileSync('.tmp/media/results.json', JSON.stringify(report, null, 2))
    console.log(
      '15 renderer cases, 11 source probes and availability matched; 6 local guards passed.',
    )
  } finally {
    await browser.close()
  }
}
main().catch((e) => {
  console.error(e)
  process.exitCode = 1
})
