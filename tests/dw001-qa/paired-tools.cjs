// Run from the project root. Uses a read-only, pinned upstream checkout and the working tree.
const fs = require('node:fs'),
  path = require('node:path'),
  es = require('esbuild')
const { execFileSync } = require('node:child_process')
const { createHash } = require('node:crypto'),
  assert = require('node:assert/strict')
const rev = '0688a85052a5e9143e2f25c38c61b73fb4a9a026'
const base = '.tmp/dw001-upstream-0688a850',
  out = '.tmp/dw001-paired'
const upstream = base + '/source',
  local = 'src/renderer/src/components/word'
const hash = (b) => createHash('sha256').update(b).digest('hex')
const save = (file, obj) =>
  fs.writeFileSync(out + '/' + file + '.json', JSON.stringify(obj, null, 2) + '\n')
const git = (...args) =>
  execFileSync('git', ['-C', base + '/objects.git', ...args], { maxBuffer: 32 * 1024 * 1024 })
const tree = new Map(
  git('ls-tree', '-r', rev, 'packages', 'apps/docs')
    .toString()
    .trim()
    .split('\n')
    .map((row) => {
      const [meta, file] = row.split('\t')
      return [file, meta.split(' ')[2]]
    }),
)
function prepare() {
  const files = [
    'pptx-engine/src/crc32.ts',
    'pptx-engine/src/xml-utils.ts',
    ...['excel', 'general', 'image', 'pdf', 'ppt', 'video', 'voice'].map(
      (s) => 'ui/src/assets/file-' + s + '.png',
    ),
    'font-metrics/word-faces.json',
    'font-metrics/measurements/substitution-steps.json',
    'font-metrics/measurements/substitutions.json',
    'pptx-engine/src/chart-workbook.ts',
    'pptx-engine/src/chartex-build.ts',
    'pptx-engine/src/custgeom.ts',
    'pptx-render/src/preset-geometry.ts',
  ]
  for (const file of files) {
    const name = 'packages/' + file,
      dest = out + '/' + name
    fs.mkdirSync(path.dirname(dest), { recursive: true })
    if (!fs.existsSync(dest)) fs.writeFileSync(dest, git('cat-file', 'blob', tree.get(name)))
  }
}
async function bundle(isLocal, extraEntry = () => '', record = false) {
  prepare()
  const r = isLocal ? local : upstream + '/apps/docs/src/renderer'
  const alias = { '@shared': path.resolve('src/shared') }
  for (const p of fs.readdirSync(upstream + '/packages'))
    alias['@genoffice/' + p] = path.resolve(
      isLocal ? 'src/packages/' + p : upstream + '/packages/' + p + '/src',
    )
  if (!isLocal) {
    alias['@genoffice/font-metrics/word-faces.json'] = path.resolve(
      out + '/packages/font-metrics/word-faces.json',
    )
    alias['@genoffice/pptx-render'] = path.resolve(out + '/packages/pptx-render/src')
    alias['@genoffice/pptx-engine'] = path.resolve(out + '/packages/pptx-engine/src')
  }
  const { outputFiles, metafile } = await es.build({
    write: false,
    metafile: true,
    alias,
    loader: { '.png': 'dataurl' },
    plugins: isLocal
      ? []
      : [
          {
            name: 'pinned-deps',
            setup(b) {
              b.onResolve(
                { filter: /^\.\/assets\/file-(excel|general|image|pdf|ppt|video|voice)\.png$/ },
                (a) => ({ path: path.resolve(out + '/packages/ui/src/' + a.path) }),
              )
              b.onResolve(
                {
                  filter:
                    /\/(measurements\/substitution(s|-steps)\.json|pptx-render\/src\/preset-geometry)$/,
                },
                (a) => ({
                  path: path.resolve(
                    out +
                      '/packages/' +
                      (a.path.includes('measurements')
                        ? 'font-metrics/measurements/' + path.basename(a.path)
                        : 'pptx-render/src/preset-geometry.ts'),
                  ),
                }),
              )
            },
          },
        ],
    nodePaths: [path.resolve(out + '/node_modules')],
    outdir: out,
    stdin: {
      contents:
        "export * from './" +
        r +
        "/ai/tools';export {editorExtensions} from './" +
        r +
        "/editor/extensions';export {Editor} from '@tiptap/core';" +
        extraEntry(r),
      resolveDir: process.cwd(),
    },
    bundle: true,
    platform: 'browser',
    globalName: 'app',
    format: 'iife',
    define: { 'process.env.NODE_ENV': '"production"' },
    logLevel: 'silent',
  })
  const inputs = {}
  for (const f of Object.keys(metafile.inputs)) {
    if (f === '<stdin>') continue
    const buf = fs.readFileSync(f)
    inputs[f] = hash(buf)
    if (f.includes('node_modules/')) continue
    if (isLocal) {
      assert(f.startsWith('src/'), f)
      continue
    }
    const name = f.slice((f.startsWith(out + '/') ? out : upstream).length + 1)
    assert.equal(
      createHash('sha1')
        .update('blob ' + buf.length + '\0')
        .update(buf)
        .digest('hex'),
      tree.get(name),
      f,
    )
  }
  if (record)
    save((isLocal ? 'local' : 'up') + '-inputs', {
      inputs,
      rev,
      node: process.version,
      esbuild: es.version,
      jsdom: require('jsdom/package.json').version,
    })
  return outputFiles.find((f) => f.path.endsWith('.js')).text
}
module.exports = { bundle }
// Compare renderer tools. The side stores below capture calls; they are not disk or model tests.
async function exercise() {
  const { Editor, editorExtensions, executeTool, AGENT_TOOLS } = window.app
  const range = { startBlockIndex: 1, endBlockIndex: 1 }
  const box = { text: 'Box', width: 100, height: 55, x: 0, y: 0 }
  const note = { kind: 'footnote', id: '1', find: 'old', replace: 'new' }
  const ops = [{ op: 'setFont', target: { scope: 'selection' }, bold: true }]
  const chart = { kind: 'bar', categories: ['A', 'B'], series: [{ name: 'T', values: [1, 2] }] }
  const cases = [
    ['get_document_context', {}],
    ['read_blocks', range],
    ['read_blocks', { ...range, endBlockIndex: 5 }],
    ['read_blocks', { ...range, offset: 3 }],
    ['read_blocks', { ...range, offset: 999 }],
    ['insert_content', { html: '<p>New</p>', afterBlockIndex: 1 }],
    ['insert_content', { html: '<p><b>A<span data-tab></span>B</b></p>', afterBlockIndex: 1 }],
    ['replace_blocks', { ...range, html: '<p>One<span data-tab />Two</p>' }],
    ['replace_blocks', { ...range, html: '<p>Replacement</p>' }],
    ['replace_blocks', { ...range, html: '<tool_response>bad</tool_response>' }],
    ['replace_selection', { html: '<b>Changed</b>' }],
    ['replace_selection', { html: 'Text' }, 'cross'],
    ['apply_ops', { ops, dryRun: true }],
    ['apply_ops', { ops }],
    ['apply_ops', { ops: [...ops, { op: 'bad' }] }],
    ...[0.5, 1, 1638, 1639].map((fontSize) => ['apply_ops', { ops: [{ ...ops[0], fontSize }] }]),
    ['read_revisions', {}],
    ['accept_changes', { all: true }],
    ['reject_changes', { all: true }],
    ['read_comments', {}],
    ['reply_comment', { parentId: '1', text: 'ok' }],
    ['resolve_comment', { id: '1' }],
    ['add_comment', { blockIndex: 1, comment: 'review' }],
    ['delete_comment', { id: '1' }],
    ['insert_footnote', { blockIndex: 1, text: 'Foot' }],
    ['insert_endnote', { blockIndex: 1, text: 'End' }],
    ['read_notes', {}],
    ['delete_note', { kind: 'footnote', id: '1' }],
    ['edit_note', note],
    ['edit_note', { ...note, kind: 'endnote' }],
    ['edit_note', { ...note, kind: null }],
    ['edit_note', { ...note, find: 'missing' }],
    ['insert_chart', chart],
    ['edit_chart', { blockIndex: 1, title: 'New' }],
    ['set_header_footer', { kind: 'footer', text: 'Page {PAGE}' }],
    ['set_header_footer', { kind: 'bad', text: 'Page' }],
    ['set_page_setup', { orientation: 'landscape' }],
    ['insert_section_break', { afterBlockIndex: 1 }],
    ['define_style', { styleId: 'MyStyle', paragraph: { align: 'center' } }],
    [
      'define_style',
      {
        styleId: 'Exact',
        paragraph: { lineSpacing: '30pt', tabs: [{ pos: '1in', leader: 'dot' }] },
      },
    ],
    ['list_styles', {}],
    ['set_watermark', { text: 'Draft' }],
    ...['12pt', 0.5, 1, 1638, 1639].map((fontSize) => ['insert_text_box', { ...box, fontSize }]),
    ['write_document', { plan: 'Draft' }],
    ['web_search', { query: '' }],
    ['image_search', { query: '' }],
    ['insert_image', { url: '' }],
    ['insert_picture', { url: '' }],
    ['generate_image', { prompt: '' }],
    ['create_document', { title: '', content: '' }],
    ['analyze_media', { requirements: '' }],
    ['generate_mindmap', { root: { label: 'Root', children: [{ label: 'Branch' }] } }],
    ['edit_chart', { blockIndex: 1, title: 'Revised' }, 'chart'],
    ['accept_changes', { all: true }, 'track'],
    ['reject_changes', { all: true }, 'track'],
    [
      'apply_ops',
      {
        ops: [
          {
            op: 'setParagraphFormat',
            target: { scope: 'selection' },
            lineSpacing: '30pt',
            tabs: [{ pos: '1in', leader: 'dot' }],
          },
        ],
      },
    ],
    [
      'insert_content',
      {
        afterBlockIndex: 1,
        html: '<table><tr><th>A</th><th>B</th></tr><tr><td>Value</td></tr></table>',
      },
    ],
  ]
  const rows = [],
    durations = []
  for (const [name, input, mode] of cases) {
    durations.push(null)
    if (!AGENT_TOOLS.some((t) => t.name === name)) {
      rows.push({ name, input, missing: true })
      continue
    }
    const ed = new Editor({
      extensions: editorExtensions,
      content: '<p>Target</p><p>Target</p><p>Right</p>',
    })
    const changes = [],
      record = (...args) => {
        changes.push(args)
        return null
      }
    const store = {
      footnote: [{ id: '1', text: 'old foot' }],
      endnote: [{ id: '1', text: 'old end' }],
    }
    const notes = {
      list: (k) => store[k],
      replace: (k, id, n) => {
        const index = store[k].findIndex((note) => note.id === id)
        if (index === -1 || n.id !== id) return false
        store[k][index] = n
        return true
      },
      add: (k, text) => {
        store[k].push({ text, id: '2' })
        return '2'
      },
      remove: (k, id) => {
        store[k] = store[k].filter((n) => n.id !== id)
        return true
      },
    }
    const comments = {
      list: () => [{ id: '1', text: 'Seed', author: 'Test', initials: 'T' }],
      reply: (...a) => !record('reply', ...a),
      resolve: (...a) => !record('resolve', ...a),
      add: (...a) => {
        record('add', ...a)
        return '2'
      },
      remove: (...a) => !record('remove', ...a),
    }
    const hf = { set: (...a) => record('hf', ...a), read: () => ({}) }
    const section = {
      index: 0,
      firstBlock: 0,
      lastBlock: 2,
      paper: 'A4',
      width: 11906,
      height: 16838,
      orientation: 'portrait',
      margins: {
        left: 1440,
        right: 1440,
        top: 1440,
        bottom: 1440,
        header: 720,
        footer: 720,
        gutter: 0,
      },
      columns: { count: 1, spacing: 720 },
      titlePg: false,
      startType: 'nextPage',
    }
    const setup = {
      list: () => [section],
      current: () => ({
        settings: {
          pageWidth: section.width,
          pageHeight: section.height,
          marginLeft: 1440,
          marginRight: 1440,
          marginTop: 1440,
          marginBottom: 1440,
          orientation: section.orientation,
        },
      }),
      set: (...a) => record('setup', ...a),
      insertBreak: (...a) => record('break', ...a),
    }
    const extras = {
      styles: { list: () => [], upsert: (...a) => record('style', ...a) },
      watermark: { set: (...a) => record('watermark', ...a) },
    }
    try {
      ed.commands.setTextSelection({ from: 15, to: mode === 'cross' ? 1 : 9 })
      if (mode === 'chart') {
        const seed = await executeTool(
          ed,
          { name: 'insert_chart', input: { ...chart, afterBlockIndex: 0 } },
          {},
        )
        if (seed.isError) throw Error(seed.output)
      }
      if (mode === 'track') {
        const seed = await executeTool(
          ed,
          { name: 'replace_blocks', input: { ...range, html: '<p>Revised</p>' } },
          {},
          { author: 'Fixture' },
        )
        if (seed.isError) throw Error(seed.output)
      }
      const before = ed.state
      const noteState = JSON.stringify(store)
      const start = performance.now()
      const result = await executeTool(
        ed,
        { name, input },
        {},
        undefined,
        undefined,
        null,
        comments,
        name === 'get_document_context' ? undefined : hf,
        undefined,
        name === 'get_document_context' ? undefined : setup,
        extras,
        notes,
      )
      durations[durations.length - 1] = performance.now() - start
      const effects = {
        body: !before.doc.eq(ed.state.doc),
        selection: !before.selection.eq(ed.state.selection),
        side: changes.length > 0 || noteState !== JSON.stringify(store),
      }
      rows.push({ name, input, result, html: ed.getHTML(), text: ed.getText(), changes, store, effects })
    } catch (e) {
      rows.push({ name, input, error: String(e), stack: e.stack?.slice(0, 350) })
    } finally {
      ed.destroy()
    }
  }
  return { rows, durations, schema: AGENT_TOOLS, isolated: window.crossOriginIsolated }
}
async function main() {
  const { chromium } = require('playwright')
  const browser = await chromium.launch({
    channel: process.env.DW_BROWSER || 'chrome',
    headless: true,
  })
  const results = [],
    sides = []
  const rounds = Number(process.env.DW_ROUNDS || 10)
  assert(Number.isInteger(rounds) && rounds >= 2 && rounds <= 50)
  const metadata = {
    rev,
    browser: browser.version(),
    node: process.version,
    rounds,
    measurement:
      'performance.now() directly around executeTool, fresh editor per call. First suite separate. Alternating order. No model, IPC, paint or disk.',
    script: hash(fs.readFileSync(__filename)),
    sides: [],
  }
  try {
    for (const side of [false, true]) {
      const code = await bundle(side, undefined, true)
      const page = await browser.newPage({ locale: 'zh-CN', offline: true })
      const errors = [],
        requests = []
      page.on('pageerror', (e) => errors.push(String(e)))
      await page.route('**/*', (route) => {
        requests.push(route.request().url())
        return route.abort()
      })
      await page.route(
        'https://fixture.invalid/',
        (route) =>
          route.fulfill({
            contentType: 'text/html',
            headers: {
              'Cross-Origin-Opener-Policy': 'same-origin',
              'Cross-Origin-Embedder-Policy': 'require-corp',
            },
            body: '<!doctype html><html lang="zh-CN"><body></body></html>',
          }),
        { times: 1 },
      )
      await page.goto('https://fixture.invalid/')
      await page.addScriptTag({ content: code })
      sides.push({
        name: side ? 'local' : 'up',
        page,
        bundle: hash(code),
        errors,
        requests,
        samples: [],
        unstable: new Set(),
      })
    }
    for (let round = 0; round <= rounds; round++) {
      for (const side of round % 2 ? [...sides].reverse() : sides) {
        const { rows, schema, durations, isolated } = await side.page.evaluate(exercise)
        assert.equal(rows.length, 64)
        assert.equal(durations.length, rows.length)
        assert(durations.every((n) => Number.isFinite(n) && n >= 0))
        if (round === 0) {
          save(side.name + '-schema', schema)
          side.rows = rows
          side.isolated = isolated
          side.first = durations
        } else {
          side.samples.push(durations)
          rows.forEach((r, i) => {
            if (!require('node:util').isDeepStrictEqual(side.rows[i], r)) side.unstable.add(i + 1)
          })
        }
      }
    }
    for (const {
      name,
      bundle,
      errors,
      requests,
      rows,
      first,
      samples,
      isolated,
      unstable,
    } of sides) {
      save(name + '-cases', { bundle, rows, errors, requests })
      assert.deepEqual(requests, [])
      assert.deepEqual(errors, [])
      results.push(rows)
      metadata.sides.push({ name, bundle, first, samples, isolated, unstable: [...unstable] })
    }
    save('timings', metadata)
  } finally {
    await browser.close()
  }
  function median(s, i) {
    const a = s.samples
      .map((r) => r[i])
      .filter(Number.isFinite)
      .sort((a, b) => a - b)
    return a.length === rounds
      ? Number(((a[(a.length - 1) >> 1] + a[a.length >> 1]) / 2).toFixed(4))
      : null
  }
  const [up, ours] = results
  assert.equal(ours.length, up.length)
  assert.equal(new Set(up.map((r) => r.name)).size, 37)
  // Explicit negatives: a shared refusal on any other input is a regression.
  const negative = new Set([
    3, 5, 10, 12, 15, 16, 19, 21, 22, 34, 35, 37, 39, 47, 50, 51, 52, 53, 54, 55, 56, 57, 58,
  ])
  const passive = new Set([1, 2, 4, 13, 20, 23, 30, 44, 59])
  const summary = up.map((a, i) => {
    const b = ours[i]
    assert.equal(a.name, b.name)
    const diff = [...new Set([...Object.keys(a), ...Object.keys(b)])].filter(
      (k) => !require('node:util').isDeepStrictEqual(a[k], b[k]),
    )
    const status =
      !a.missing &&
      !b.missing &&
      (!a.result ||
        !b.result ||
        [a, b].some(
          (r) => typeof r.result.output !== 'string' || typeof r.result.mutated !== 'boolean',
        ))
        ? 'invalid'
        : a.error || b.error
          ? 'error'
          : a.missing || b.missing
            ? 'missing'
            : diff.length
              ? 'diff'
              : a.result?.isError
                ? 'reject'
                : 'match'
    console.log(i + 1, a.name, status, diff.join(','), a.error || b.error || '')
    const readOnly = negative.has(i + 1) || passive.has(i + 1)
    const validEffects = [a, b].every((r) =>
      r.effects && (readOnly
        ? !r.result?.mutated && !r.effects.body && !r.effects.side && !r.effects.selection
        : r.effects.body || r.effects.side),
    )
    return {
      id: i + 1,
      validEffects,
      name: a.name,
      status,
      expected: negative.has(i + 1) ? 'reject' : 'match',
      diff,
      stable: metadata.sides.every((s) => !s.unstable.includes(i + 1)),
      upMs: median(sides[0], i),
      localMs: median(sides[1], i),
    }
  })
  save('summary', summary)
  const failed = summary.filter(
    (s) => s.status !== s.expected || !s.validEffects || !s.stable || s.upMs === null || s.localMs === null,
  )
  if (failed.length) {
    console.error(
      'Failed checks:',
      failed.map((s) => s.id),
    )
    process.exitCode = 1
  }
}
if (require.main === module)
  main().catch((e) => {
    console.error(e.errors?.map((i) => i.text).slice(0, 20) || e.stack?.slice(0, 1100))
    process.exitCode = 1
  })
