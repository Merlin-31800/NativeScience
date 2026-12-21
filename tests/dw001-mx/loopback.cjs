// DW-001. Only the model is replaced. No Electron import, application RPC,
// input synthesis, document editing, or access to the user's configuration.
'use strict'
const http = require('node:http')
const fs = require('node:fs')
const path = require('node:path')
const { createHash, randomUUID } = require('node:crypto')
const sha = data => createHash('sha256').update(data).digest('hex')
const fixtures = {
  size:'f8cdad8a7fc8104d6427c4053fda5680f26cd647a45a0ca5819c6f1c33a45317',
  format:'45330dd2c660528254bdf29460172bdc8f6affa93eed41db37afa80f9cfccbdf',
  adjacent:'b555eb63a377cbb334998c4f736ff529545f1194449833f88e5f490e118ba34e',
  gap:'bc7fdc33cb52b392519553f2be6a274e44c59efcdcf6ea7488f53ea9fc7faf46'
}
const model = 'dw001-loopback'
const basePrompt = 'DW001-R8 请读取当前选区字号，预演后仅将选区改为16磅，再读回字号。'

function summarize(content, layout) {
  const full = typeof content === 'string' ? content : ''
  // The desktop query loop can append this exact hint to silent tool turns.
  const hint = '\n\n[Guidance: In your next response, briefly explain what you discovered from the output above and your next planned step before executing any further tools.]'
  const raw = full.endsWith(hint) ? full.slice(0,-hint.length) : full
  const info = { bytes: Buffer.byteLength(full), sha256: sha(full), hint:raw!==full }
  if (['planned','applied'].includes(raw.trim())) return {...info, status:raw.trim()}
  try {
    const value = JSON.parse(raw)
    if (layout && value?.items?.length===1 && value.saved===false) {
      const x=value.items[0]
      return {...info,status:value.status,mutated:value.mutated,dirty:value.dirty,stop:value.stop,
        objectId:x.objectId,field:x.field,before:x.before?.value,target:x.target?.value,
        actual:x.actual?.value,reason:x.reason,matched:x.matched,changed:x.changed,
        skipped:x.skipped,countUnit:x.countUnit,unit:x.target?.unit}
    }
    if (value && Array.isArray(value.items) && value.saved===false && value.items.length===1) {
      const item=value.items[0]
      if (item?.field==='fontSize' && item.target?.value===16 && item.target?.unit==='pt' &&
          item.before?.value===14 && item.matched===12) {
        if(value.status==='preview' && !value.mutated && item.reason==='DRY_RUN') return {...info,status:'planned'}
        if(value.status==='verified' && value.mutated && item.actual?.value===16 && item.changed===12)
          return {...info,status:'applied'}
      }
    }
    if (value && Array.isArray(value.runs) && ['uniform','mixed','unknown'].includes(value.fontSizeStatus)) {
      if(layout) {
        info.objectId=value.objectId
        info.truncated=value.truncated
        const t=value.table
        if(t) {
          if(value.text!=='' || value.runs.length) return {...info,status:'unexpected-content'}
          const master=t.cells?.find(c=>c.row===0 && c.col===0)
          return {...info,status:'table',block:t.blockIndex,rows:t.rows,cols:t.cols,
            headerRows:t.headerRows,covered:t.covered?.length,cells:t.cells?.length,issues:t.issueCount,
            missing:t.missing?.length,header:master?.borders?.bottom?.value?.szEighths}
        }
        const p=value.paragraphs?.[0]
        info.paragraph=p?.blockIndex
        info.indent=[p?.indentFirstLine?.value,p?.indentFirstLine?.unit,p?.indentFirstLine?.source]
        info.sources=value.runs.map(r=>r.source)
      }
      return {...info, status:value.fontSizeStatus, pt:Number.isFinite(value.fontSizePt) ? value.fontSizePt : null,
        runs:value.runs.map(r=>[r.blockIndex,r.from,r.to,r.fontSizePt].map(x=>Number.isFinite(x)?x:null))}
    }
  } catch {}
  return {...info, status:raw.match(/\b(GRANT_DENIED|PROTECTED|CANCELED|NO_ANCHOR|STALE_RANGE|STALE_REVISION|NO_SESSION|TIMEOUT|INVALID_INPUT|WRONG_DOCUMENT|OUTCOME_UNKNOWN)\b/)?.[0] ?? 'unrecognized'}
}

async function start(scenario='sequence') {
  const table=['adjacent','gap'].includes(scenario)
  const layout=table || ['format','format15','mixed'].includes(scenario)
  if (!layout && !['sequence','reject','wrong-block','read','retry','wrong-file'].includes(scenario)) throw Error('unknown scenario')
  const fixture=table?scenario:layout?'format':'size'
  const fixtureHash=fixtures[fixture]
  const prompt=table?'DW001-R8 读取所选整表及边框，预演后按两行表头改为三线表，并复读。':
    scenario==='mixed'?'DW001-R8 仅读取选区文字及段落格式。':
    scenario==='format'?'DW001-R8 读取选区格式并将字号设为16磅，已符合则不写入。':
    layout?'DW001-R8 读取选区格式，预演后仅将选区改为16磅，再读回格式。':basePrompt
  const root = path.resolve(__dirname,'../..')
  const source = fs.readFileSync(path.join(root,layout?'tests/dw001-qa/layout/inputs':'.tmp/dw001-qa-size-input-12c507e0',fixture+'.docx'))
  if (sha(source)!==fixtureHash) throw Error('fixture drift')
  const dir = fs.mkdtempSync(path.join(root,'.tmp','dw001-loopback-'))
  const userData = path.join(dir,'profile'), workspace = path.join(dir,'workspace')
  for (const folder of [userData,workspace,path.join(dir,'home')]) fs.mkdirSync(folder)
  const filePath = path.join(workspace,fixture+'.docx')
  fs.writeFileSync(filePath,source,{flag:'wx'})
  const audit = (kind,data={}) => fs.appendFileSync(path.join(dir,'events.jsonl'),
    JSON.stringify({at:new Date().toISOString(),kind,...data})+'\n')
  const block = ['wrong-block','format15'].includes(scenario)?1:['mixed','gap'].includes(scenario)?2:0
  const read = ['docx_read_blocks',{filePath:scenario==='wrong-file'?path.join(workspace,'other.docx'):filePath,
    startBlockIndex:block,endBlockIndex:block,includeFormatting:true,
    ...(layout?{offset:0,limit:64,fields:table?['table','borders']:['font','paragraph']}:{})}]
  const edit = {filePath,ops:[table?{op:'setThreeLineTable',target:{scope:'selection'},headerRows:2}:
    {op:'setFont',target:{scope:'selection'},fontSize:16}]}
  const write = ['docx_apply_ops',edit]
  const steps = scenario==='format'?[read,write]:scenario==='retry'?[read,read]:
    table || ['sequence','format15'].includes(scenario) ? [read,[write[0],{...edit,dryRun:true}],write,read]
    : scenario==='reject' ? [write] : [read]
  let objectId
  function layoutMatches(r,index) {
    if(index===1) objectId=r.objectId
    if(!objectId || objectId!==r.objectId) return false
    if(index===1 || index===4) {
      if(r.truncated!==false) return false
      if(table) return r.status==='table' && r.block===block && r.rows===4 && r.cols===5 &&
        r.headerRows===2 && r.cells===17 && r.covered===3 && !r.issues && r.missing===0 && (index===1 || r.header===6)
      if(r.paragraph!==block || !r.runs?.length || r.runs.some(a=>a[0]!==block)) return false
      if(scenario==='mixed') return r.status==='mixed' && r.pt===null
      return r.status==='uniform' && r.pt===(index===1 && scenario==='format15'?15:16) &&
        r.runs.reduce((n,a)=>n+a[2]-a[1],0)==='方法 Method 24'.length
    }
    if(r.field!==(table?'borders':'fontSize') || r.unit!==(table?'eighthPt':'pt') ||
       r.target!==(table?'threeLine':16) || r.countUnit!==(table?'edges':'utf16') ||
       r.matched!==(table?74:12) || r.changed+r.skipped!==r.matched) return false
    if(scenario==='format') return r.status==='already' && r.before===16 && r.actual===16 &&
      r.mutated===false && r.changed===0 && r.reason==='ALREADY_MATCHES'
    if(r.before!==(table?'grid':15)) return false
    return index===2 ? r.status==='preview' && r.mutated===false && r.changed===0 && r.reason==='DRY_RUN' :
      r.status==='verified' && r.mutated===true && r.dirty===true && r.changed>0 && r.actual===r.target
  }
  let awaiting, index = 0, done = false
  function reply(body) {
    const names = (body.tools ?? []).map(t=>t.function?.name)
    const messages = body.messages
    const nudge = "The task list tools haven't been used yet. This task clearly involves multiple steps - " +
      'call TodoWrite (or TaskCreate) now to create a task list, then keep it updated (mark each task completed ' +
      "immediately after finishing it). Make sure that you NEVER mention this reminder to the user."
    const last = messages.findLastIndex(m=>m.role==='user' && !(awaiting && m.content===nudge))
    if ((!names.length && !awaiting) || last<0 || !JSON.stringify(messages[last].content).includes('DW001-R8')) {
      audit('auxiliary',{toolCount:names.length})
      return {content:'DW001 本地文档验证'}
    }
    const stop = reason => {
      done = true
      audit('stop',{reason,issued:index})
      return {content:'本地固定序列已停止，请核对实际工具记录。'}
    }
    if (done) return stop('already-finished')
    if (awaiting) {
      const subsequent = messages.slice(last+1)
      const results = subsequent.filter(m=>m.role==='tool')
      const r = results.at(-1)
      if (!r || r.tool_call_id !== awaiting.id ||
          results.filter(x=>x.tool_call_id===awaiting.id).length!==1 ||
          !subsequent.some(x=>x.role==='assistant' && x.tool_calls?.some(c=>c.id===awaiting.id && c.function?.name===steps[index-1][0])))
        return stop('missing-or-mismatched-receipt')
      const info = summarize(r.content,layout)
      audit('receipt',{toolCallId:r.tool_call_id,step:index,elapsedMs:Date.now()-awaiting.at,...info})
      awaiting = undefined
      if (layout) {
        if(!layoutMatches(info,index)) return stop('unexpected-layout-receipt')
      } else if (scenario==='retry' && index===2) return stop('check-duplicate-denial')
      else if (!['sequence','retry'].includes(scenario)) return stop('single-call')
      else if ((index===1 && (info.status!=='uniform'||info.pt!==14)) ||
          (index===2 && info.status!=='planned') || (index===3 && info.status!=='applied') ||
          (index===4 && (info.status!=='uniform'||info.pt!==16))) return stop('unexpected-receipt')
    }
    if (index===steps.length) return stop('sequence-ended')
    const [name,args] = steps[index]
    if (!names.includes(name)) return stop('tool-not-registered')
    const id = 'call_dw_'+randomUUID().replaceAll('-','').slice(0,16)
    awaiting={id,at:Date.now()}
    audit('issued',{step:++index,toolCallId:id,name,args,toolCount:names.length})
    return {content:null,tool_calls:[{id,type:'function',function:{name,arguments:JSON.stringify(args)}}]}
  }
  const server = http.createServer(async (req,res)=>{
    const fail = n=>{audit('rejected',{http:n});res.writeHead(n);res.end()}
    if (req.socket.remoteAddress!=='127.0.0.1' || req.headers.host!=='127.0.0.1:'+server.address().port ||
        req.headers.origin || (req.headers.authorization && req.headers.authorization!=='Bearer dw001-local-fixture') ||
        req.headers.cookie) return fail(403)
    if (req.method==='GET' && req.url==='/v1/models') {
      res.writeHead(200,{'Content-Type':'application/json'})
      return res.end(JSON.stringify({object:'list',data:[{id:model,object:'model'}]}))
    }
    if(req.method!=='POST'||req.url!=='/v1/chat/completions') return fail(404)
    try {
      let raw = ''
      req.setEncoding('utf8')
      for await (const chunk of req) { raw+=chunk; if(raw.length>4*1024*1024) return fail(413) }
      const body=JSON.parse(raw)
      if(body.model!==model || !Array.isArray(body.messages)) return fail(400)
      const message={role:'assistant',...reply(body)}
      const finish_reason = message.tool_calls?'tool_calls':'stop'
      const base={id:'chatcmpl-'+randomUUID(),created:Math.floor(Date.now()/1000),model}
      if (!body.stream) {
        res.writeHead(200,{'Content-Type':'application/json'})
        return res.end(JSON.stringify({...base,object:'chat.completion',choices:[{index:0,message,finish_reason}]}))
      }
      if(message.tool_calls) message.tool_calls[0].index=0
      const chunk=(delta,finish_reason=null)=>'data: '+JSON.stringify({...base,object:'chat.completion.chunk',
        choices:[{index:0,delta,finish_reason}]})+'\n\n'
      res.writeHead(200,{'Content-Type':'text/event-stream','Cache-Control':'no-store'})
      res.end(chunk(message)+chunk({},finish_reason)+'data: [DONE]\n\n')
    } catch { if(!res.headersSent) fail(400); else res.end() }
  })
  await new Promise((ok,no)=>server.once('error',no).listen(0,'127.0.0.1',ok))
  const baseURL='http://127.0.0.1:'+server.address().port+'/v1'
  const config={activeProviderId:'dw001',activeModelId:model,temperature:0,providers:[{
    id:'dw001',name:'DW001 本地',baseURL,apiFormat:'chat_completions',enabled:true,apiKey:'dw001-local-fixture',
    models:[{id:model,name:model,enabled:true}]}]}
  const info={dir,workspace,userData,home:path.join(dir,'home'),filePath,scenario,prompt,baseURL,model,
    fixtureHash,driver:sha(fs.readFileSync(__filename))}
  const put=(f,data)=>fs.writeFileSync(f,JSON.stringify(data,null,2),{flag:'wx'})
  put(path.join(userData,'agent-config.json'),config)
  put(path.join(dir,'launch.json'),info)
  audit('ready',info)
  return {...info,close:()=>{server.close();server.closeAllConnections();audit('closed')}}
}
module.exports={start}
if(require.main===module) start(process.argv[2]).then(handle=>{
  console.log(JSON.stringify(handle))
  process.once('SIGINT',handle.close)
  process.once('SIGTERM',handle.close)
}).catch(err=>{console.error(err.message);process.exit(1)})
