// node tests/dw001-qa/swarm/mediagate/check.cjs
// In-process pixel reader, synthetic pictures and a host-side approval fixture.
// Neither the approval UI nor a remote provider is exercised.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const { createHash } = require('node:crypto')
const { chromium } = require('playwright')
const { bundle } = require('../../paired-tools.cjs')

async function exercise(local) {
  const { createDocsSkill, editorExtensions, Editor } = window.app
  const canvas = document.createElement('canvas')
  canvas.width = canvas.height = 1
  const ctx = canvas.getContext('2d', { willReadFrequently: true })
  const pictures = ['red', 'blue'].map((color) => {
    ctx.fillStyle = color
    ctx.fillRect(0, 0, 1, 1)
    return canvas.toDataURL()
  })
  ctx.clearRect(0, 0, 1, 1)
  const content = {
    type: 'doc',
    content: [
      {
        type: 'docParagraph',
        content: pictures.map((dataUrl) => ({
          type: 'docInlineImage',
          attrs: { dataUrl, widthPx: 1, heightPx: 1 },
        })),
      },
    ],
  }
  const primary = new Editor({ extensions: editorExtensions, content })
  const other = new Editor({ extensions: editorExtensions, content })
  let active = primary,
    reachable = false,
    approved = true,
    duringDialog,
    duringSend
  const before = primary.state.doc
  let sent = 0,
    dialogs = 0
  const question = 'What is the primary color?'
  const inspect = async ({ mediaUrls, requirements }) => {
    sent++
    if (mediaUrls.length !== 1 || mediaUrls[0] !== pictures[1] || requirements !== question)
      throw Error('unexpected payload')
    const img = new Image()
    img.src = mediaUrls[0]
    await img.decode()
    ctx.clearRect(0, 0, 1, 1)
    ctx.drawImage(img, 0, 0)
    duringSend?.()
    return { text: [...ctx.getImageData(0, 0, 1, 1).data].join(',') }
  }
  if (!local) window.desktop = { analyzeMedia: inspect }
  const grant = {
    isCurrent: () => approved,
    async analyzeAuthorized(request, signal, isCurrent) {
      dialogs++
      await Promise.resolve()
      duringDialog?.()
      if (
        !isCurrent() ||
        signal?.aborted ||
        !approved ||
        request.callId !== 'blue' ||
        request.mediaUrls.length !== 1 ||
        request.mediaUrls[0] !== pictures[1] ||
        request.requirements !== question
      )
        return { error: 'permission denied' }
      return inspect(request)
    },
  }
  let access = grant
  const skill = createDocsSkill(
    () => active,
    () => ({}),
    undefined,
    undefined,
    undefined,
    () => false,
    undefined,
    undefined,
    () => ({ mediaAnalysis: access }),
    undefined,
    () => reachable,
  )
  const status = () => [
    skill.tools.some((t) => t.name === 'analyze_media'),
    skill.systemPrompt.includes('analyze_media is currently unavailable'),
  ]
  const request = {
    id: 'blue',
    name: 'analyze_media',
    input: { requirements: question, blockIndex: 0, pictureIndex: 1 },
  }
  const run = (input = {}, opts = {}, signal) =>
    skill.executeTool({ ...request, ...opts, input: { ...request.input, ...input } }, signal)
  const off = status()
  reachable = true
  const on = status()
  skill.buildContext()
  const result = await run()
  const samples = []
  for (let i = -3; i < 15; i++) {
    const start = performance.now()
    for (let j = 0; j < 50; j++) {
      const answer = await run()
      if (answer.output !== '0,0,255,255' || answer.mutated || answer.isError)
        throw Error('unexpected pixel response')
    }
    if (i >= 0) samples.push((performance.now() - start) / 50)
  }
  const positiveCalls = sent
  const guards = []
  if (local) {
    const deny = async (name, args = [], expectedSent = 0, expectedDialogs = 0) => {
      const counts = [sent, dialogs]
      const r = await run(...args)
      if (
        !r.isError ||
        r.mutated ||
        r.output.includes('255') ||
        r.output.includes('media analysis failed') ||
        sent - counts[0] !== expectedSent ||
        dialogs - counts[1] !== expectedDialogs
      )
        throw Error(
          'invalid denial: ' + name + ' / ' + r.output + ' sent:' + sent + ' dialogs:' + dialogs,
        )
      guards.push({ name, output: r.output, providerCalls: sent - counts[0] })
    }
    const hidden = () => {
      if (status().join() !== 'false,true') throw Error('expected hidden tool')
    }
    reachable = false
    hidden()
    await deny('provider off')
    reachable = true
    access = undefined
    hidden()
    await deny('provider alone')
    await deny('unapproved block probe', [{ blockIndex: 99 }])
    if (guards.at(-1).output !== guards.at(-2).output) throw Error('picture presence disclosed')
    access = {}
    hidden()
    await deny('invalid capability')
    access = grant
    approved = false
    hidden()
    await deny('revoked')
    approved = true
    await deny('blank id', [{}, { id: ' ' }])
    await deny('truncated', [{}, { truncated: true }])
    await deny('invalid JSON', [{}, { inputError: 'invalid' }])
    await deny('non-string question', [{ requirements: [question] }])
    await deny('coerced paths', [{ mediaUrls: [null] }])
    await deny('ambiguous source', [{ pictureIndex: null }])
    await deny('wrong picture', [{ pictureIndex: 0 }], 0, 1)
    await deny('extra source', [{ mediaUrls: [pictures[0]] }], 0, 1)
    await deny('different id', [{}, { id: 'other' }], 0, 1)
    const abort = new AbortController()
    duringDialog = () => abort.abort()
    await deny('canceled during approval', [{}, {}, abort.signal], 0, 1)
    duringDialog = () => {
      active = other
    }
    await deny('switch while approving', [], 0, 1)
    active = primary
    duringDialog = () => {
      access = { ...grant }
    }
    await deny('replace while approving', [], 0, 1)
    access = grant
    duringDialog = () => {
      reachable = false
    }
    await deny('provider off while approving', [], 0, 1)
    reachable = true
    duringDialog = undefined
    duringSend = () => {
      approved = false
    }
    await deny('revoke during response', [], 1, 1)
    approved = true
    duringSend = () => {
      active = other
    }
    await deny('switch during response', [], 1, 1)
    active = primary
    duringSend = undefined
  }
  const sameDoc = before === primary.state.doc
  primary.destroy()
  other.destroy()
  return {
    off,
    on,
    result,
    positiveCalls,
    sameDoc,
    guards,
    samples,
    medianMs: [...samples].sort((a, b) => a - b)[7],
  }
}

async function main() {
  const browser = await chromium.launch({
    channel: process.env.DW_BROWSER || 'chrome',
    headless: true,
  })
  const report = {
    upstream: '0688a85052a5e9143e2f25c38c61b73fb4a9a026',
    browser: browser.version(),
    layer:
      'Renderer skill + in-process PNG decode, 3 warmup batches, 15 measured batches, 50 calls per batch, ms/call',
    sides: [],
  }
  try {
    for (const local of [false, true]) {
      const code = await bundle(
        local,
        (r) => "export {createDocsSkill} from './" + r + "/ai/docs-skill';",
      )
      const page = await browser.newPage({ offline: true, locale: 'zh-CN' })
      const external = []
      await page.route('**/*', (route) => {
        external.push(route.request().url())
        return route.abort()
      })
      await page.route(
        'https://fixture.invalid/',
        (route) =>
          route.fulfill({
            contentType: 'text/html',
            body: '<!doctype html><body></body>',
          }),
        { times: 1 },
      )
      await page.goto('https://fixture.invalid/')
      await page.addScriptTag({ content: code })
      const data = await page.evaluate(exercise, local)
      await page.close()
      assert.deepEqual(external, [])
      assert.deepEqual(data.off, [false, true])
      assert.deepEqual(data.on, [true, false])
      assert.equal(data.positiveCalls, 901)
      assert.equal(data.sameDoc, true)
      assert.equal(data.result.output, '0,0,255,255')
      assert.equal(data.result.mutated, false)
      assert.equal(data.guards.length, local ? 20 : 0)
      if (local) assert.deepEqual(data.result, report.sides[0].result)
      report.sides.push({ local, bundle: createHash('sha256').update(code).digest('hex'), ...data })
      console.log(
        local ? 'local' : 'upstream',
        data.result.output,
        data.medianMs,
        'ms',
        data.guards.length,
        'guards',
      )
    }
    fs.mkdirSync('.tmp/mediagate', { recursive: true })
    const dst = fs.mkdtempSync('.tmp/mediagate/run-') + '/report.json'
    fs.writeFileSync(dst, JSON.stringify(report, null, 2))
    console.log(dst)
  } finally {
    await browser.close()
  }
}
main().catch((e) => {
  console.error(e)
  process.exitCode = 1
})
