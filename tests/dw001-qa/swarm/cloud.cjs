// Run with node tests/dw001-qa/swarm/cloud.cjs from the project root.
// Renderer execution only. No provider is configured; bridge faults are injected
// as exceptions, never as successful tool or provider responses.
const { chromium } = require('playwright')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const crypto = require('node:crypto')
const { bundle } = require('../paired-tools.cjs')
const names = ['web_search', 'image_search', 'generate_image']
const sha = s => crypto.createHash('sha256').update(s).digest('hex')
const dir = '.tmp/cloud'
const median = xs => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)]

async function exercise(names) {
  const { Editor, executeTool, editorExtensions, AGENT_TOOLS } = window.app
  const editor = new Editor({ extensions: editorExtensions, content: '<p>Before</p><p>Target</p>' })
  const original = editor.state.doc
  const records = []
  let writes = 0
  editor.on('transaction', ({ transaction }) => { if (transaction.docChanged) writes++ })
  try {
    for (const name of names) {
      const def = AGENT_TOOLS.find(t => t.name === name)
      for (const scenario of ['empty', 'absent', 'cancel', 'bridgeFault', 'lateCancel']) {
        const input = { [name === 'generate_image' ? 'prompt' : 'query']: scenario === 'empty' ? ' \t' : 'fixture' }
        const attempts = []
        const times = []
        const batch = 32
        let first
        for (let i = 0; i < 1 + batch * 21; i++) {
          const ac = new AbortController()
          const offline = async (...args) => {
            attempts.push(args)
            if (scenario === 'lateCancel') ac.abort()
            throw new Error('fixture transport offline')
          }
          window.desktop = scenario === 'absent' ? {} :
            { webSearch: offline, imageSearch: offline, aiGenerateImage: offline }
          if (scenario === 'cancel') ac.abort()
          const t = performance.now()
          let result
          try {
            result = await executeTool(editor, {name, input}, {}, undefined, ac.signal)
          } catch (e) {
            result = { rejected: e.name }
          }
          const elapsed = performance.now() - t
          const index = Math.ceil(i / batch)
          times[index] = (times[index] ?? 0) + elapsed / (i === 0 ? 1 : batch)
          if (!first) first = result
          else if (JSON.stringify(first) !== JSON.stringify(result)) throw new Error('unstable '+name+scenario)
          if (editor.state.doc !== original || writes !== 0 || editor.can().undo()) throw new Error('mutation')
        }
        records.push({ name, scenario, input, schema:def.inputSchema, first, attempted:attempts.length,
          args:attempts[0], firstMs:times[0], batch, samplesMs:times.slice(1) })
      }
    }
  } finally {
    editor.destroy()
  }
  return records
}

async function rendering() {
  const browser = await chromium.launch({ channel: process.env.DW_BROWSER || 'chrome', headless: true })
  const sides = []
  try {
    for (const local of [false, true]) {
      const code = await bundle(local)
      const page = await browser.newPage({ offline: true, locale: 'zh-CN' })
      const requests = [], errors = []
      page.on('pageerror',e=>errors.push(String(e)))
      await page.route('**/*', route=>{ requests.push(route.request().url()); return route.abort() })
      await page.route('https://fixture.invalid/',route=>route.fulfill({
        contentType:'text/html',headers:{'Cross-Origin-Opener-Policy':'same-origin','Cross-Origin-Embedder-Policy':'require-corp'},
        body:'<!doctype html><html lang="zh-CN"><body></body></html>',
      }), {times:1})
      await page.goto('https://fixture.invalid/')
      await page.addScriptTag({ content: code })
      const rows = await page.evaluate(exercise, names)
      await page.close()
      assert.deepEqual(requests, [])
      assert.deepEqual(errors, [])
      sides.push({local, sha:sha(code), browser:browser.version(), requests, rows})
    }
  } finally {
    await browser.close()
  }

  const report = []
  const [up,local] = sides
  assert.equal(up.rows.length,15)
  assert.equal(local.rows.length,15)
  for (let i = 0; i < local.rows.length; i++) {
    const a=up.rows[i], b=local.rows[i]
    assert.equal(b.name,a.name)
    assert.equal(b.scenario,a.scenario)
    assert.deepEqual(b.input,a.input)
    assert.deepEqual(b.schema,a.schema)
    assert.equal(b.first.isError,true)
    assert.equal(b.first.mutated,false)
    assert.equal(b.attempted,['empty','absent','cancel'].includes(b.scenario)?0:1 + b.batch * 21)
    if (b.scenario === 'empty') {
      assert.deepEqual(b.first,a.first)
      assert.match(b.first.output,/must not be empty/)
      assert.equal(a.attempted,0)
    } else {
      if (b.scenario === 'absent') assert.match(b.first.output,/not available/)
      if (b.scenario === 'bridgeFault') assert.match(b.first.output,/service error/)
      if (['lateCancel','cancel'].includes(b.scenario)) assert.equal(b.first.output,'CANCELED')
      if (b.attempted) assert.deepEqual(b.args,a.args)
    }
    report.push({ name:b.name, scenario:b.scenario, upMs:median(a.samplesMs), localMs:median(b.samplesMs),
      parity: b.scenario==='empty'?'same rejection':'local guard' })
  }
  fs.writeFileSync(dir+'/renderer.json',JSON.stringify({sides,report},null,2))
  console.table(report)
}

async function mainTools() {
  const path = require('node:path')
  const aliases = { '@shared':path.resolve('src/shared') }
  for (const name of fs.readdirSync('src/packages')) aliases['@genoffice/'+name] = path.resolve('src/packages/'+name)
  const target = path.resolve(dir,'entry.cjs')
  await require('esbuild').build({
    entryPoints:['src/main/agent/tools/wordCloudTools.ts'], alias:aliases, outfile:target,
    platform:'node', packages:'external', bundle:true, format:'cjs',
    loader:{'.png':'dataurl','.css':'empty'}, tsconfig:'tsconfig.node.json',
  })
  const {docxImageSearchTool:image,docxGenerateImageTool:generate}=require(target)
  const ctx={workspaceRoot:process.cwd(),sessionId:'offline',userModified:true}
  const input={query:'synthetic'}
  const req=[],aborted=[]
  const originalFetch=global.fetch
  const originalKey=process.env.SERPER_API_KEY
  let controller
  try {
    // Fail closed at the transport boundary. No response data or credentials.
    delete process.env.SERPER_API_KEY
    global.fetch=async (url,{signal})=>{
      req.push(new URL(url).hostname)
      controller?.abort()
      if (controller) aborted.push(signal.aborted)
      throw new Error('transport offline')
    }
    await assert.rejects(image.execute({query:'  '},ctx),/query must not be empty/)
    await assert.rejects(generate.execute({prompt:'  '},ctx),/prompt must not be empty/)
    await assert.rejects(generate.execute({prompt:'fixture'},ctx),/no image-generation provider/)
    for(const patch of [{sessionId:undefined},{sessionId:' '},{userModified:false},{userModified:undefined},
      {userModified:'true'},{signal:AbortSignal.abort()}]) {
      await assert.rejects(image.execute(input,{...ctx,...patch}),/GRANT_DENIED/)
    }
    assert.deepEqual(req,[])
    await assert.rejects(image.execute(input,ctx),/service error, not an empty result/)
    assert.deepEqual(req,['duckduckgo.com'])
    for(const [key,host] of [['','duckduckgo.com'],['test-only','google.serper.dev']]){
      process.env.SERPER_API_KEY=key
      controller=new AbortController()
      const n=req.length
      await assert.rejects(image.execute(input,{...ctx,signal:controller.signal}),{name:'AbortError'})
      assert.deepEqual(req.slice(n),[host])
    }
    assert.deepEqual(aborted,[true,true])
    console.log('Main tool rejections and cancellation checked. Network disabled.')
  } finally {
    global.fetch=originalFetch
    if(originalKey===undefined)delete process.env.SERPER_API_KEY
    else process.env.SERPER_API_KEY=originalKey
  }
}
fs.mkdirSync(dir,{recursive:true})
mainTools().then(rendering).catch(e=>{console.error(e);process.exitCode=1})
