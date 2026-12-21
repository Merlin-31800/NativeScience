// Run with ELECTRON_RUN_AS_NODE=1. Real Electron IPC, fixture host and fixture editor.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { createHash } = require('node:crypto')
const { pathToFileURL } = require('node:url')
const hash = file => createHash('sha256').update(fs.readFileSync(file)).digest('hex')
if (process.env.ELECTRON_RUN_AS_NODE === '1') {
  const dir = fs.mkdtempSync(path.resolve('.tmp/dw001-mx-'))
  console.log(dir)
  const build = require('esbuild').buildSync({
    stdin: { contents: [
      "export { AgentHostClient } from './src/main/host/AgentHostClient'",
      "export { DocxStorage } from './src/main/docx/storage'",
      "export { installDocsBridge, waitForReady } from './src/main/docx/docsBridge'"
    ].join('\n'),resolveDir:process.cwd(),loader:'ts'},
    bundle:true,platform:'node',format:'esm',outfile:path.join(dir,'bridge.mjs'),
    banner:{js:"import { createRequire as mxRequire } from 'node:module'; const require=mxRequire(import.meta.url);"},
    packages:'external',metafile:true
  })
  const inputs = Object.keys(build.metafile.inputs).filter(f=>fs.existsSync(f))
  fs.writeFileSync(path.join(dir,'inputs.json'),JSON.stringify(Object.fromEntries(inputs.map(f=>[f,hash(f)])),null,2))
  const env = {...process.env, DW_MX_DIR:dir}
  delete env.ELECTRON_RUN_AS_NODE
  const r = require('node:child_process').spawnSync(process.execPath,[__filename],{env,windowsHide:true,timeout:30000,encoding:'utf8'})
  fs.writeFileSync(path.join(dir,'log.txt'),String(r.stdout)+String(r.stderr))
  if (r.status !== 0) console.error(r.error,r.stderr)
  assert.equal(r.status,0)
  console.log(fs.readFileSync(path.join(dir,'result.json'),'utf8'))
} else if (process.parentPort) {
  const pending = new Map()
  const post = msg => process.parentPort.postMessage({...msg,hostEpoch:process.env.NEXUS_HOST_EPOCH})
  process.parentPort.on('message',({data:m})=>{
    if (m.type==='response') {
      const requestId=pending.get(m.requestId)
      pending.delete(m.requestId)
      post({type:'response',requestId,result:m})
    } else if (m.method==='probe') {
      const {transport,params,method}=m.params
      pending.set(transport,m.requestId)
      post({type:'request',protocolVersion:1,requestId:transport,method,params})
    } else post({type:'response',requestId:m.requestId,result:true})
  })
} else {
  const {app, BrowserWindow,session,ipcMain} = require('electron')
  const dir=process.env.DW_MX_DIR
  for(const key of ['userData','sessionData','crashDumps']) app.setPath(key,dir)
  app.disableHardwareAcceleration()
  const run=async()=>{
    await app.whenReady()
    session.defaultSession.webRequest.onBeforeRequest((req,cb)=>cb({cancel:!req.url.startsWith('file:')}))
    const {AgentHostClient,DocxStorage,installDocsBridge,waitForReady}=await import(pathToFileURL(path.join(dir,'bridge.mjs')).href)
    const file=path.join(dir,'case.docx')
    fs.copyFileSync('tests/dw001-qa/shared/repeat.docx',file)
    const before=hash(file)
    fs.writeFileSync(path.join(dir,'fixture.html'),'<!doctype html><title>fixture</title>')
    fs.writeFileSync(path.join(dir,'fixture.cjs'),`
      const {ipcRenderer:ipc}=require('electron')
      let held
      const reply=(m,result)=>ipc.send('docs:mcp-result',{requestId:m.requestId,ok:true,result})
      ipc.on('docs:mcp-command',(_,m)=>{
        ipc.send('mx:seen',m.command,m.payload.requestId)
        if(m.command==='cancel_writing') {
          reply(m,'cancel')
          reply(held,'stopped')
        } else if(m.payload.requestId==='hold') held=m
        else reply(m,'normal')
      })
      ipc.send('docs:mcp-ready',{path:${JSON.stringify(file)}})
    `)
    const win=new BrowserWindow({show:false,webPreferences:{preload:path.join(dir,'fixture.cjs'),sandbox:true}})
    const wc=win.webContents.id
    const storage=new DocxStorage({scope:()=>({root:dir,workspaceId:'w'}),library:dir,recovery:dir,owns:n=>n===wc})
    const opened=await storage.open(wc,{requestId:'open',mode:'path',path:file,workspaceId:'w',sessionId:'s'})
    assert.equal(opened.ok,true,opened.code)
    const active=await storage.activate(wc,{requestId:'active',action:'activate',ref:opened.ref,grantId:opened.grantId})
    assert.equal(active.ok,true,active.code)
    installDocsBridge(()=>win,storage)
    const seen=[]
    let started
    const ready=new Promise(resolve=>{started=resolve})
    ipcMain.on('mx:seen',(_,command,id)=>{seen.push([command,id]);if(id==='hold')started()})
    await win.loadFile(path.join(dir,'fixture.html'))
    await waitForReady(wc)
    const host=new AgentHostClient(__filename,{},()=>{})
    try {
      await host.start()
      const records={}
      const probe=async(transport,id,command,patch={},method='desktop.pathCommand')=>{
        const params={command,sessionId:'s',toolCallId:id,docPath:file,payload:{sessionId:'s',requestId:id},...patch}
        const r=await host.call('probe',{method,transport,params})
        assert.equal(r.requestId,transport)
        return records[transport]=r.error?.code??r.result
      }
      const denied='GRANT_DENIED'
      assert.equal(await probe('rpc-1','ok','read_document'),'normal')
      assert.equal(await probe('rpc-2','ok','apply_ops',{sessionId:'other'}),denied)
      assert.equal(await probe('rpc-3','ok','apply_ops',{toolCallId:'other'}),denied)
      assert.equal(await probe('rpc-4','ok','apply_ops',{payload:{}}),denied)
      assert.equal(await probe('rpc-5','ok','apply_ops',{toolCallId:undefined}),denied)
      assert.equal(await probe('rpc-6','ok','apply_ops',{sessionId:undefined}),denied)
      // Queue behavior is separate from the live, per-turn selection policy.
      const held=probe('rpc-7','hold','read_document')
      await ready
      const queued=probe('rpc-8','queue','read_document')
      const cancel='cancel_writing'
      assert.equal(await probe('rpc-9','hold',cancel,{sessionId:'other',payload:{sessionId:'other',requestId:'hold'}}),denied)
      assert.equal(await probe('rpc-10','hold',cancel,{docPath:file+'.docx'}),denied)
      assert.equal(await probe('rpc-11','hold',cancel,{toolCallId:'rpc-7'}),denied)
      assert.equal(await probe('rpc-12','hold',cancel,{},'desktop.command'),denied)
      assert.equal((await probe('rpc-13','queue',cancel)).ok,true)
      assert.equal(await probe('rpc-14','hold',cancel),'cancel')
      assert.equal(await held,'stopped')
      assert.equal(await queued,'CANCELED')
      assert.equal(await probe('rpc-15','hold',cancel),denied)
      assert.equal(await probe('rpc-16','new','read_document'),'normal')
      // A headless operation retains its original identity while it edits the
      // in-memory document between storage.begin and storage.commit.
      const closed=path.join(dir,'closed.docx')
      fs.copyFileSync(file,closed)
      const begin=await probe('rpc-17','lease','storage.begin',{docPath:closed,payload:{
        sessionId:'s',requestId:'lease',mode:'write',workspaceRoot:dir}})
      assert.ok(begin.token)
      records['rpc-17']='ticket'
      assert.equal(await probe('rpc-18','lease',cancel,{docPath:closed,sessionId:'other',payload:{sessionId:'other',requestId:'lease'}}),denied)
      assert.equal((await probe('rpc-19','lease',cancel,{docPath:closed})).ok,true)
      const commit=await probe('rpc-20','lease','storage.commit',{docPath:closed,payload:{
        sessionId:'s',requestId:'lease',token:begin.token,data:begin.data}})
      assert.ok(['CANCELED','GRANT_DENIED'].includes(commit))
      assert.equal(hash(closed),before)
      const next=await probe('rpc-21','retry','storage.begin',{docPath:closed,payload:{
        sessionId:'s',requestId:'retry',mode:'write',workspaceRoot:dir}})
      assert.ok(next.token)
      records['rpc-21']='ticket'
      const replacement=fs.readFileSync('tests/dw001-qa/expected/repeat-after.docx')
      const payload={sessionId:'s',requestId:'retry',token:next.token,data:new Uint8Array(replacement)}
      assert.equal(await probe('rpc-22','retry','storage.commit',{docPath:closed,payload:{...payload,requestId:'lease'}}),denied)
      assert.equal(hash(closed),before)
      const saved=await probe('rpc-23','retry','storage.commit',{docPath:closed,payload})
      assert.equal(saved.ok,true,JSON.stringify(saved))
      records['rpc-23']='committed'
      assert.equal(hash(closed),hash('tests/dw001-qa/expected/repeat-after.docx'))
      assert.equal(await probe('rpc-24','retry','storage.commit',{docPath:closed,payload}),denied)
      for (const [n,name] of ['read_blocks','apply_ops'].entries()) {
        const id='no-turn-'+n
        const args=n ? {ops:[{op:'setFont',target:{scope:'selection'},fontSize:16}]} :
          {startBlockIndex:0,endBlockIndex:0,includeFormatting:true}
        const payload={sessionId:'s',requestId:id,args}
        assert.equal(await probe('blocked-'+n,id,name,{payload}),denied)
        assert.equal(await probe('wrong-route-'+n,id,name,{payload},'desktop.command'),denied)
        assert.equal(await probe('injected-'+n,id,name,{payload:{...payload,approvalId:'injected'}}),denied)
        assert.equal(host.claimWritingTool(wc,{ref:opened.ref,requestId:id,command:name,approvalId:'injected'}),false)
      }
      assert.deepEqual(seen,[['read_document','ok'],['read_document','hold'],[cancel,'hold'],['read_document','new']])
      assert.equal(hash(file),before)
      assert.equal(win.isVisible(),false)
      fs.writeFileSync(path.join(dir,'result.json'),JSON.stringify({records,seen,before,after:hash(file),electron:process.versions.electron,bridge:hash(path.join(dir,'bridge.mjs'))},null,2))
    } finally {await host.shutdown();win.destroy()}
  }
  run().then(()=>app.exit(0),e=>{console.error(e);app.exit(1)})
}
