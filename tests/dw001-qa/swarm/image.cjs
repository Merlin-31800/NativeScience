// DW-001 image identity. Run from project root with pinned upstream available.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const { chromium } = require('playwright')
const JSZip = require('jszip')
const { bundle } = require('../paired-tools.cjs')
const dir = '.tmp/image'
const part = 'word/document.xml'
const raw = fs.readFileSync('tests/dw001-qa/layout/inputs/wrap.docx')
const entries = (r) => [
  "export { parseDocx, saveDocx } from '@genoffice/docx-engine'",
  "export { blocksToPmDoc, pmDocToSavePlan } from './"+r+"/editor/convert'",
  "export { NodeSelection } from '@tiptap/pm/state'",
  "export { undo, redo } from '@tiptap/pm/history'",
  ...(r.startsWith('src/') ? [
    "export { bindDocumentWriting, connectToolPanel, confirmWritingTool } from './"+r+"/components/DocumentWriting'",
    "export { freeze } from './"+r+"/ai/writing-range'",
    "export { validateToolSelection } from './"+r+"/ai/tool-approval'",
    "export { imagePage, imagePatch } from './"+r+"/ai/format-image'",
  ] : []),
].join(';\n')

async function run({ data, custom, index }) {
  const a = window.app
  const rawBytes = Uint8Array.from(atob(data), c => c.charCodeAt(0))
  const parsed = await a.parseDocx(rawBytes)
  const content = a.blocksToPmDoc(parsed.blocks, parsed.sections)
  const ed = new a.Editor({element:document.body.appendChild(document.createElement('div')),extensions:a.editorExtensions, content})
  try {
    let from
    ed.state.doc.forEach((n,pos,i)=>{if(i===index)from=pos})
    ed.view.dispatch(ed.state.tr.setSelection(a.NodeSelection.create(ed.state.doc,from)))
    const before = ed.state.doc
    const read = () => {
      const n = ed.state.doc.child(index)
      return [n.attrs.imageWidthPx,n.attrs.imageHeightPx,n.attrs.imageWrap ?? null]
    }
    let initial=read(), result, ms
    if (custom) {
      const get = id => parsed.blocks[id]
      const request = {
        ref:{revision:0},command:'read_blocks',mode:'ask',target:{kind:'anchor',anchor:a.freeze(ed)},
        args:{includeFormatting:true,startBlockIndex:index,endBlockIndex:index,fields:['image']},
      }
      a.validateToolSelection(request,[])
      const readback = a.imagePage(ed,request,get,true)
      let stale=false
      try { a.imagePage(ed,request,id=>({...get(id),imageDrawingId:'99'}),true) }
      catch { stale=true }
      if(!stale || JSON.stringify(readback).includes('data:image'))throw Error('identity/data')
      const exec = {...request,mode:'execute',command:'apply_ops',args:{ops:[
        {op:'setImageProperties',target:{scope:'selection'},widthCm:7,keepAspect:true,wrap:'square',align:'right'}
      ]}}
      // Exercise the real consent function and only cancel it, without a permissive grant.
      const grant = {ref:{sessionId:'session',workspaceId:'ws',generation:1,docId:'doc',revision:0,sideRevision:0,diskHash:null},
        grantId:'grant',model:'local',recipient:'local'}
      const q = {...exec,...grant,runId:'run',requestId:'req',approvalId:'approval'}
      const context = {...grant,originalImage:get,modifyUnlocked:true}
      let shown=0, calls=0, dismissed
      window.desktop={docxWriting:{approveTool:()=>{calls++;throw Error('approval not allowed')}}}
      const off=a.bindDocumentWriting(ed,()=>context)
      const disconnect=a.connectToolPanel(ed,{
        show(p){
          if(p.image?.block!==index||p.text||!p.isCurrent())return false
          shown++
          p.cancel()
          return true
        },
        dismiss:state=>{dismissed=state}
      })
      try {
        if(await a.confirmWritingTool(ed,q,new AbortController().signal)||shown!==1||dismissed!=='cancelled')
          throw Error('no safe image cancellation')
        context.trackChanges=true
        if(await a.confirmWritingTool(ed,q,new AbortController().signal)||shown!==1||calls||ed.state.doc!==before)
          throw Error('protected approval')
      } finally {disconnect();off();delete window.desktop}
      const preview={...exec,mode:'dryRun',args:{...exec.args,dryRun:true}}
      a.validateToolSelection(preview,[])
      if(a.imagePatch(ed,preview,false,get).status!=='preview'||ed.state.doc!==before||a.undo(ed.state))
        throw Error('preview changed content/history')
      a.validateToolSelection(exec,[])
      const t=performance.now()
      const out=a.imagePatch(ed,exec,false,get)
      ms=performance.now()-t
      if(out.status!=='verified'||!out.mutated)throw Error(JSON.stringify(out))
      result={id:ed.state.doc.child(index).attrs.imageDrawingId,readback:readback.image,status:out.status}
      const after=ed.state.doc
      if(!a.undo(ed.state,ed.view.dispatch)||!ed.state.doc.eq(before))throw Error('undo')
      if(!a.redo(ed.state,ed.view.dispatch)||!ed.state.doc.eq(after))throw Error('redo')
    } else {
      const call = {name:'apply_ops',input:{ops:[{op:'setImageProperties',target:{blockIndexes:[index]},widthPx:240}]}}
      const t=performance.now()
      result=await a.executeTool(ed,call,{})
      ms=performance.now()-t
      if(result.isError||!result.mutated) throw Error(JSON.stringify(result))
    }
    const plan = a.pmDocToSavePlan(ed.getJSON(),parsed.blocks)
    const bytes = await a.saveDocx(parsed,plan.saveBlocks)
    const reopened = await a.parseDocx(bytes)
    const b = reopened.blocks[index]
    return {initial,result,ms,current:read(),reopened:[b.imageWidthPx,b.imageHeightPx,b.imageWrap??null],id:b.imageDrawingId,
      bytes:btoa(Array.from(bytes,v=>String.fromCharCode(v)).join(''))}
  } finally {ed.destroy()}
}

async function variants(page,xml) {
  const p=xml.match(/<w:p\b.*?<\/w:p>/gs)[1]
  const cases=[]
  for(const [value,expected] of [['id="2"',[null,null]],['id="002"',[null,null]],['',[null,'2']],['r:id="rImage"',[null,'2']],['id="x"',[null,'2']],["id='0'",['0','2']],['id="003"',['003','2']]]) {
    cases.push([p.replace('id="1"',value),expected])
  }
  const mixed = p.replace('<w:drawing>','<w:t>X</w:t><w:drawing>')
  const tag = '<wp:docPr id="1" name="Marker"/>'
  for(const sub of [
    p.replace('<wp:docPr','<wp:docPr id="3"/><wp:docPr'),mixed,
    p.replace('<w:drawing>','<w:tab/><w:drawing>'),
    p.replace('</w:r>',p.slice(p.indexOf('<w:drawing>'),p.indexOf('</w:r>')).replace('id="1"','id="3"')+'</w:r>'),
    p.replace(tag,'').replace('<pic:nvPicPr>','<pic:nvPicPr>'+tag),
    p+'<w:tbl><w:tr><w:tc>'+p+'</w:tc></w:tr></w:tbl>'
  ]) cases.push([sub,[null,'2']])
  cases.push([mixed.replace('id="1"','id="2"'),[null,null]])
  for(const [sub,expected] of cases){
    const z=await JSZip.loadAsync(raw)
    const input=await z.file(part,xml.replace(p,sub)).generateAsync({type:'base64'})
    const ids=await page.evaluate(async data=>{
      const parsed=await window.app.parseDocx(Uint8Array.from(atob(data),c=>c.charCodeAt(0)))
      return parsed.blocks.filter(b=>b.originalXml?.startsWith('<w:p>')&&b.originalXml.includes('rImage')).map(b=>b.imageDrawingId??null)
    },input)
    assert.deepEqual(ids,expected,sub.slice(0,250))
  }
  return cases.length
}

async function main(){
  fs.mkdirSync(dir,{recursive:true})
  const browser=await chromium.launch({channel:'chrome',headless:true})
  const z=await JSZip.loadAsync(raw), xml=await z.file(part).async('string')
  const rows=[]
  try {
    for(const local of [false,true]){
      const page=await browser.newPage({offline:true,locale:'zh-CN'})
      await page.route('**/*',route=>route.abort())
      await page.route('https://fixture.invalid/',route=>route.fulfill({body:'<!doctype html><body>',contentType:'text/html'}),{times:1})
      await page.goto('https://fixture.invalid/')
      await page.addScriptTag({content:await bundle(local,entries)})
      for(const custom of local?[false,true]:[false]){
        for(const index of [1,4]){
          const {bytes,...row}=await page.evaluate(run,{data:raw.toString('base64'),custom,index})
          const name=(local?'local':'up')+(custom?'-selection':'-ops')+index
          const buf=Buffer.from(bytes,'base64')
          fs.writeFileSync(dir+'/'+name+'.docx',buf)
          const zip=await JSZip.loadAsync(buf)
          const names=x=>Object.keys(x.files).filter(k=>!x.files[k].dir).sort()
          assert.deepEqual(names(zip),names(z))
          for(const k of names(zip))if(k!==part)
            assert.deepEqual(await zip.file(k).async('nodebuffer'),await z.file(k).async('nodebuffer'),k)
          const modified=await zip.file(part).async('string')
          const paragraph=doc=>doc.match(/<w:p\b.*?<\/w:p>/gs)[index]
          const target=paragraph(modified)
          const id=index===1?'1':'2'
          assert.equal(xml.replace(paragraph(xml),''),modified.replace(target,''))
          assert.match(target,new RegExp('<wp:docPr[^>]* id="'+id+'"'))
          const width=custom?2520000:2286000
          for(const tag of ['wp:extent','a:ext'])assert.match(target,new RegExp('<'+tag+'[^>]* cx="'+width+'" cy="'+(width/2)+'"'))
          if(custom){
            assert.equal(row.id,id)
            assert.match(target,/<wp:wrapSquare\b/)
            assert.match(target,/<wp:align>right<\/wp:align>/)
            assert.equal(row.reopened[2],'square-right')
          }else assert.deepEqual(row.reopened,[240,120,null])
          rows.push({name,...row})
          console.log(name,row.ms,row.reopened)
        }
      }
      if(local) console.log('identity cases',await variants(page,xml))
      await page.close()
    }
    for(const [i,j] of [[0,2],[1,3]]){
      for(const field of ['initial','current','reopened','result'])assert.deepEqual(rows[i][field],rows[j][field],field)
    }
    fs.writeFileSync(dir+'/results.json',JSON.stringify({browser:browser.version(),rows},null,2))
  }finally{await browser.close()}
}
main().catch(e=>{console.error(e);process.exitCode=1})
