// Node-level refusal checks. These do not count as application success cases.
'use strict'
const assert = require('node:assert/strict')
const fs = require('node:fs')
const p = require('node:path')
const esbuild = require('esbuild')

async function main() {
  const base = p.resolve('.tmp/gendesk')
  fs.mkdirSync(base,{recursive:true})
  const workspaceRoot = fs.mkdtempSync(p.join(base,'guard-'))
  const alias = {'@shared':p.resolve('src/shared')}
  for (const name of fs.readdirSync('src/packages')) alias['@genoffice/'+name]=p.resolve('src/packages',name)
  const outfile = p.join(workspaceRoot,'entry.cjs')
  await esbuild.build({
    entryPoints:['src/main/agent/tools/wordCloudTools.ts'], alias, outfile,
    packages:'external', bundle:true, format:'cjs', platform:'node',
    loader:{'.png':'dataurl','.css':'empty'},tsconfig:'tsconfig.node.json'
  })
  const {docxGenerateImageTool:tool} = require(outfile)
  const ctx = { workspaceRoot, sessionId:'offline',toolCallId:'R8-32' }
  const {args} = require('./cases.cjs')[0]
  const fetch = global.fetch
  let requests = 0
  global.fetch = async () => { requests++; throw Error('unexpected provider call') }
  try {
    assert.match(tool.description,/NOT AVAILABLE/)
    assert.doesNotMatch(tool.description,/use docx_image_search/i)
    for(const userModified of [false,true]) {
      const context = {...ctx,userModified}
      await assert.rejects(tool.execute(args,{...context,signal:AbortSignal.abort()}),/^Error: CANCELED$/)
      await assert.rejects(tool.execute({prompt:' '},context),/prompt must not be empty/)
      await assert.rejects(tool.execute(args,context),/no image-generation provider configured.*No image was inserted/)
    }
    assert.equal(requests,0)
    assert.deepEqual(fs.readdirSync(workspaceRoot),['entry.cjs'])
    const report = {checks:6,requests,scope:'unconfigured generation tool only'}
    fs.writeFileSync(p.join(workspaceRoot,'report.json'),JSON.stringify(report),{flag:'wx'})
    console.log(workspaceRoot,report)
  } finally { global.fetch = fetch }
}
main().catch(e=>{console.error(e);process.exitCode=1})
