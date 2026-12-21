// Exercise the two real Docs renderers with one generated ZIP and an offline file bridge.
const fs = require('node:fs')
const path = require('node:path')
const assert = require('node:assert/strict')
const { randomUUID } = require('node:crypto')
const { pathToFileURL } = require('node:url')
const { chromium } = require('playwright')
const esbuild = require('esbuild')
const JSZip = require('jszip')
const { build, sha } = require('../updesk/build.cjs')
fs.mkdirSync('.tmp/vpage', { recursive: true })
const root = fs.mkdtempSync(path.resolve('.tmp/vpage/run-'))
console.log(root)
const put = (name, data) => fs.writeFileSync(path.join(root, name), data)
const json = (name, data) => put(name, JSON.stringify(data, null, 2))
const alias = {
  '@shared': path.resolve('src/shared'),
  '@main': path.resolve('src/main'),
  '@renderer': path.resolve('src/renderer/src'),
}
for (const id of fs.readdirSync('src/packages'))
  alias['@genoffice/' + id] = path.resolve('src/packages', id)
async function localBuild() {
  const src = path.resolve('src/renderer/src/components/word')
  const out = await esbuild.build({
    alias,
    external: ['pinyin-pro', 'path', 'fs/promises'],
    entryPoints: { main: path.join(src, 'main.tsx') },
    platform: 'browser',
    format: 'esm',
    jsx: 'automatic',
    define: {
      'process.env.NODE_ENV': '"production"',
      'import.meta.env.DEV': 'false',
      'import.meta.env.PROD': 'true',
    },
    bundle: true,
    metafile: true,
    write: false,
    outdir: root,
    assetNames: 'media/[hash]-[name]',
    loader: Object.fromEntries(
      ['png', 'webp', 'svg', 'ttf', 'woff', 'woff2', 'otf', 'jpg'].map((k) => ['.' + k, 'file']),
    ),
    nodePaths: [path.resolve('.tmp/dw001-paired/node_modules')],
    logLevel: 'silent',
    plugins: [
      {
        name: 'worker-url',
        setup(b) {
          b.onResolve({ filter: /\?url$/ }, (a) => ({
            path: require.resolve(a.path.slice(0, -4)),
            namespace: 'url',
          }))
          b.onLoad({ filter: /.*/, namespace: 'url' }, (a) => ({
            contents: fs.readFileSync(a.path),
            loader: 'file',
          }))
        },
      },
    ],
  })
  const files = Object.fromEntries(
    out.outputFiles.map((f) => [path.relative(root, f.path).replaceAll('\\', '/'), f.contents]),
  )
  files['index.html'] = Buffer.from(
    '<!doctype html><html><head><meta charset="UTF-8"><link rel="stylesheet" href="./main.css"></head><body><div id="root"></div><script type="module" src="./main.tsx"></script></body></html>',
  )
  return {
    files,
    meta: {
      inputs: Object.keys(out.metafile.inputs),
      outputs: Object.fromEntries(Object.entries(files).map(([f, b]) => [f, sha(b)])),
    },
  }
}
async function brokerFor(file) {
  const outfile = path.join(root, 'lease.mjs')
  await esbuild.build({
    outfile,
    alias,
    platform: 'node',
    bundle: true,
    packages: 'external',
    format: 'esm',
    entryPoints: ['src/main/docx/storage.ts'],
  })
  const { DocxStorage } = await import(pathToFileURL(outfile).href)
  const broker = new DocxStorage({
    library: root,
    recovery: root,
    scope: () => ({ workspaceId: 'current', root }),
    owns: (wc) => wc === 1,
    pick: async () => null,
    saved: (f) => assert.equal(path.resolve(f), path.resolve(file)),
  })
  const live = await broker.open(1, {
    workspaceId: 'current',
    sessionId: null,
    path: file,
    requestId: randomUUID(),
    mode: 'path',
  })
  assert(live.ok, JSON.stringify(live))
  return {
    broker,
    live: { ...live, hash: live.ref.diskHash, data: Array.from(new Uint8Array(live.data)) },
  }
}
async function fixture() {
  const zip = await JSZip.loadAsync(fs.readFileSync('tests/dw001-qa/layout/inputs/format.docx'))
  const w = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main',
    r = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
  const rel = 'word/_rels/document.xml.rels',
    ct = '[Content_Types].xml'
  let rels = await zip.file(rel).async('string'),
    types = await zip.file(ct).async('string')
  function part(kind, id, xml) {
    const file = kind === 'settings' ? 'settings.xml' : kind + id + '.xml'
    rels = rels.replace(
      '</Relationships>',
      '<Relationship Id="rId' +
        id +
        '" Type="' +
        r +
        '/' +
        kind +
        '" Target="' +
        file +
        '"/></Relationships>',
    )
    types = types.replace(
      '</Types>',
      '<Override PartName="/word/' +
        file +
        '" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.' +
        kind +
        '+xml"/></Types>',
    )
    zip.file('word/' + file, xml)
  }
  const run = (t) => '<w:r><w:t>' + t + '</w:t></w:r>'
  const field =
    '<w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText> PAGE </w:instrText></w:r><w:r><w:fldChar w:fldCharType="separate"/></w:r>' +
    run(1) +
    '<w:r><w:fldChar w:fldCharType="end"/></w:r>'
  const hdr = (text, wm = '') =>
    '<w:hdr xmlns:w="' +
    w +
    '" xmlns:v="urn:schemas-microsoft-com:vml"><w:p w:rsidR="0123ABCD">' +
    run(text) +
    field +
    wm +
    '</w:p></w:hdr>'
  const mark =
    '<w:r><w:pict><v:shape id="PowerPlusWaterMarkObject1" type="#_x0000_t136" style="position:absolute;width:185pt;height:76pt;rotation:315;z-index:-251656192;mso-position-horizontal:center;mso-position-horizontal-relative:margin;mso-position-vertical:center;mso-position-vertical-relative:margin" fillcolor="silver" stroked="f"><v:fill opacity="0.5"/><v:textpath style="font-family:Arial;font-size:1pt" string="DRAFT"/></v:shape></w:pict></w:r>'
  const ftr = (t) => '<w:ftr xmlns:w="' + w + '"><w:p>' + run(t) + field + '</w:p></w:ftr>'
  part('header', 11, hdr('HEAD-A', mark))
  part('header', 12, hdr('HEAD-EVEN', mark))
  part('header', 13, hdr('HEAD-B', mark))
  part('footer', 14, ftr('PAGE-A'))
  part('footer', 15, ftr('PAGE-EVEN'))
  part('footer', 16, ftr('PAGE-B'))
  if (!process.env.PLAIN)
    part('settings', 17, '<w:settings xmlns:w="' + w + '"><w:evenAndOddHeaders/></w:settings>')
  const ref = (k, id, type = 'default') =>
    '<w:' + k + 'Reference w:type="' + type + '" r:id="rId' + id + '"/>'
  const section = (second) =>
    '<w:sectPr>' +
    (second
      ? ref('header', 13) + ref('footer', 16)
      : ref('header', 11) +
        ref('header', 12, 'even') +
        ref('footer', 14) +
        ref('footer', 15, 'even')) +
    '<w:type w:val="nextPage"/><w:pgSz w:w="8640" w:h="9600"/><w:pgMar w:top="1200" w:bottom="1200" w:left="1050" w:right="1050" w:header="500" w:footer="500" w:gutter="0"/><w:pgNumType w:start="' +
    (second ? 7 : 1) +
    '"/></w:sectPr>'
  let body = ''
  for (let i = 1; i <= 4; i++) {
    body +=
      '<w:p><w:pPr>' +
      (i % 2 === 0 ? '<w:pageBreakBefore/>' : '') +
      '</w:pPr>' +
      run('ROW-' + i + '-TOP  章节测试') +
      '</w:p>'
    body +=
      '<w:p><w:pPr>' +
      (i === 2 ? section(false) : '') +
      '</w:pPr>' +
      run('ROW-' + i + '-END  Page body') +
      '</w:p>'
  }
  zip.file(
    'word/document.xml',
    '<w:document xmlns:w="' +
      w +
      '" xmlns:r="' +
      r +
      '"><w:body>' +
      body +
      section(true) +
      '</w:body></w:document>',
  )
  zip.file(ct, types)
  zip.file(rel, rels)
  return zip.generateAsync({ type: 'nodebuffer' })
}
function setup({ live, hash }) {
  const empty = async () => [],
    idle = () => () => {},
    no = async () => false
  localStorage.setItem('aidocs.showAi', '0')
  window.desktop = {
    getLanguage: async () => 'zh',
    getTheme: async () => 'light',
    getDocumentTheme: async () => 'follow',
    onLanguageChanged: idle,
    listTemplates: empty,
    listThemes: empty,
    onThemeChanged: idle,
    getRecentFiles: empty,
    getAiSettings: async () => ({ providers: {}, provider: 'openai' }),
    onAiSettingsChanged: idle,
    aiGskStatus: async () => ({ loggedIn: false }),
    skillsList: empty,
    docPasswordIntentRevision: async () => 0,
    discardDocPasswordIntents: async () => {},
    onLinkSourceMark: idle,
    onKeyOverridesChanged: idle,
    getKeyOverrides: async () => ({}),
    onOpenDocx: idle,
    onRenamedDocx: idle,
    onMenuCommand: idle,
    onPastePlain: idle,
    onMcpCommand: idle,
    onZoteroRequest: idle,
    onGskLoginLanded: idle,
    consumeNewBlankDoc: no,
    consumeAiDocContent: async () => null,
    consumeHeadlessExport: async () => null,
    consumePendingOpenDocx: async () =>
      live || {
        path: 'D:/DW001-Fixture/input.docx',
        name: 'input.docx',
        dataUrl: location.origin + '/input.docx',
        hash,
      },
    docxWriting: live
      ? {
          activate: window.activate,
          recovery: window.recovery,
          save: (q) => window.save({ ...q, data: Array.from(new Uint8Array(q.data)) }),
        }
      : undefined,
  }
}
async function main() {
  const input = await fixture()
  put('input.docx', input)
  put('working.docx', input)
  const results = {}
  let saved = false
  const browser = await chromium.launch({ channel: 'chrome', headless: true })
  try {
    for (const side of ['up', 'local', 'reopen']) {
      const { broker, live } = side === 'up' ? {} : await brokerFor(path.join(root, 'working.docx'))
      const { files, meta } = await (side !== 'up' ? localBuild() : build())
      json(side + '-build.json', meta)
      const errors = []
      const page = await browser.newPage({
        viewport: { width: 1440, height: 1050 },
        locale: 'zh-CN',
        offline: true,
        serviceWorkers: 'block',
      })
      page.on('pageerror', (e) => {
        errors.push(String(e.stack))
        console.log(e.stack.slice(0, 300))
      })
      page.on('console', (m) => {
        if (m.type() === 'error') console.log(m.text().slice(0, 200))
      })
      const base = 'https://docs.invalid/'
      await page.route('**/*', (route) => {
        const url = route.request().url()
        const key = url.startsWith(base) && url.slice(base.length)
        const file =
          key === 'input.docx'
            ? input
            : { 'main.tsx': files['main.js'], 'parse-worker.ts': files['parse-worker.js'] }[key] ||
              files[key]
        if (!file) {
          errors.push(url)
          console.log(url)
          return route.abort()
        }
        const type =
          {
            html: 'text/html',
            css: 'text/css',
            tsx: 'text/javascript',
            ts: 'text/javascript',
            ttf: 'font/ttf',
            png: 'image/png',
          }[key.split('.').pop()] || 'application/octet-stream'
        return route.fulfill({ contentType: type, body: Buffer.from(file) })
      })
      if (side !== 'up') {
        await page.exposeFunction('save', async (q) => {
          const r = await broker.save(1, { ...q, data: Uint8Array.from(q.data).buffer })
          saved = r.ok
          console.log('saved', r.ok, r.code)
          return r
        })
        await page.exposeFunction('activate', async (q) => {
          const r = await broker.activate(1, q)
          if (!r.ok || q.action !== 'activate') return r
          const lease = broker.get(1)
          assert.equal(lease.grantId, q.grantId)
          return { ...r, expiresAt: lease.expires }
        })
        await page.exposeFunction('recovery', (q) => broker.recovery(1, q))
      }
      await page.addInitScript(setup, { hash: sha(input), live: side !== 'up' ? live : null })
      const start = performance.now()
      await page.goto(base + 'index.html')
      await page.waitForSelector('.doc-page[contenteditable=true]')
      await page.waitForFunction(() => document.querySelectorAll('.page-hf-footer').length === 4)
      await page.evaluate(() => document.fonts.ready)
      const readyMs = performance.now() - start
      await page.waitForTimeout(450)

      put(side + '.html', await page.content())
      await page.screenshot({ path: path.join(root, side + '.png') })
      const measured = await page.evaluate(() => {
        const el = document.querySelector('.page-wrap')
        const wrap = el.getBoundingClientRect()
        const items = (selector) =>
          [...el.querySelectorAll(selector)].map((node) => {
            const b = node.getBoundingClientRect()
            return {
              text: node.textContent,
              x: b.x - wrap.x,
              y: b.y - wrap.y,
              w: b.width,
              h: b.height,
            }
          })
        return {
          zoom: getComputedStyle(el.parentElement).zoom,
          width: wrap.width,
          height: wrap.height,
          top: items('.page-hf-header .page-hf-para'),
          bottom: items('.page-hf-footer .page-hf-para'),
          marks: items('.page-hf-float-img'),
          body: items('.doc-page > p'),
        }
      })
      assert.deepEqual(errors, [])
      measured.readyMs = readyMs
      results[side] = measured
      console.log(
        side,
        measured.top.map((t) => t.text),
        measured.bottom.map((t) => t.text),
      )
      for (let i = 0; i < 4; i++) {
        const clip = await page.evaluate((idx) => {
          const el = document.querySelector('.page-wrap')
          const row = el.querySelectorAll('.doc-page>p')[idx * 2]
          const scroller = document.querySelector('.editor-scroll')
          scroller.scrollTop += row.getBoundingClientRect().y - 335
          const pos = el.getBoundingClientRect()
          return {
            x: Math.round(pos.x),
            y: Math.round(row.getBoundingClientRect().y - 79),
            width: 576,
            height: 640,
          }
        }, i)
        await page.screenshot({ path: path.join(root, side + '-p' + (i + 1) + '.png'), clip })
      }
      json(side + '.json', measured)
      const expected = process.env.PLAIN ? ['A1', 'A2', 'B7', 'B8'] : ['A1', 'EVEN2', 'B7', 'EVEN8']
      const heads = expected.map((t) => 'HEAD-' + t)
      const feet = expected.map((t) => 'PAGE-' + t)
      const editedHeads = heads.map((t) =>
        t.startsWith(process.env.PLAIN ? 'HEAD-B' : 'HEAD-EVEN') ? 'EDIT-' + t : t,
      )
      const editedFeet = feet.map((t, i) => (i >= (process.env.PLAIN ? 2 : 3) ? 'EDIT-' + t : t))
      const names = (arr) => arr.map((item) => item.text)
      assert.equal(measured.zoom, '1')
      assert.equal(measured.width, 576)
      assert.deepEqual(names(measured.top), side === 'reopen' ? editedHeads : heads)
      assert.deepEqual(names(measured.bottom), side === 'reopen' ? editedFeet : feet)
      assert.deepEqual(names(measured.marks), Array(4).fill('DRAFT'))
      assert.deepEqual(
        names(measured.body),
        [1, 2, 3, 4].flatMap((n) => [
          'ROW-' + n + '-TOP  章节测试',
          'ROW-' + n + '-END  Page body',
        ]),
      )
      for (let i = 0; i < 4; i++) {
        const [h, body, end, f] = [
          measured.top[i],
          measured.body[2 * i],
          measured.body[2 * i + 1],
          measured.bottom[i],
        ]
        assert(h.y + h.h < body.y && body.y + body.h < end.y && end.y + end.h < f.y)
      }
      if (side === 'local') {
        page.setDefaultTimeout(2000)
        for (const part of [
          page.locator('.page-hf-footer').last(),
          page.locator('.page-hf-header').nth(process.env.PLAIN ? 2 : 1),
        ]) {
          await part.scrollIntoViewIfNeeded()
          const box = await part.boundingBox()
          await page.mouse.dblclick(box.x + 12, box.y + 10)
          await page.locator('.page-hf-edit-surface').waitFor()
          await page.waitForTimeout(350)
          await page.keyboard.press('Home')
          await page.keyboard.insertText('EDIT-')
          await page.keyboard.press('Enter')
          await page.waitForTimeout(450)
          await page.locator('.page-hf-edit-surface').waitFor({ state: 'detached' })
        }
        assert.deepEqual(
          await page.locator('.page-hf-header .page-hf-para').allTextContents(),
          editedHeads,
        )
        assert.deepEqual(
          await page.locator('.page-hf-footer .page-hf-para').allTextContents(),
          editedFeet,
        )
        await page.keyboard.press('Control+s')
        for (let j = 0; j < 30 && !saved; j++) await page.waitForTimeout(150)
        assert(saved)
        console.log('editing', await page.locator('.page-hf-footer').allTextContents())
      }
      await page.close()
    }
    const diff = {}
    for (const key of ['top', 'bottom', 'body', 'marks']) {
      diff[key] = Math.max(
        ...results.local[key].flatMap((item, i) =>
          ['x', 'y', 'w', 'h'].map((prop) => Math.abs(item[prop] - results.up[key][i][prop])),
        ),
      )
      assert(
        diff[key] <= (key === 'body' || key === 'marks' ? 0.5 : 2),
        key + ' drift ' + diff[key],
      )
    }
    const before = await JSZip.loadAsync(input),
      after = await JSZip.loadAsync(fs.readFileSync(path.join(root, 'working.docx')))
    for (const id of [11, 12, 13]) {
      const part = 'word/header' + id + '.xml'
      const a = await before.file(part).async('string'),
        b = await after.file(part).async('string')
      if (id !== (process.env.PLAIN ? 13 : 12)) {
        assert.equal(a, b)
        continue
      }
      assert.equal(b.match(/<w:p[ >]/g)?.length, 1)
      assert(b.includes('w:rsidR="0123ABCD"'))
      assert.equal(b.match(/<w:instrText[^>]*> PAGE /g)?.length, 1)
      assert.equal(
        b.match(/<w:pict>[\s\S]+?<\/w:pict>/)?.[0],
        a.match(/<w:pict>[\s\S]+?<\/w:pict>/)?.[0],
      )
    }
    const summary = {
      input: sha(input),
      mode: process.env.PLAIN ? 'plain' : 'even',
      maxCssPixelDelta: diff,
      openMs: [results.up.readyMs, results.local.readyMs],
      saved,
      reopened: true,
    }
    console.log(summary)
    json('result.json', summary)
  } finally {
    await browser.close()
  }
}
main().catch((e) => {
  console.error(e.errors?.map((m) => [m.location?.file, m.text]).slice(0, 18) || e)
  process.exitCode = 1
})
