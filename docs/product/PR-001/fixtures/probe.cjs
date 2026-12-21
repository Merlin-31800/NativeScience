'use strict'
// Adapted from the local PR001-36e48749 experiment. Never load a supplied document or URL.
const fs=require('node:fs'), path=require('node:path'), assert=require('node:assert/strict')
const root=path.resolve(__dirname,'../../../..')
const scratch=path.join(root,'.tmp/pr001-fixtures')
fs.mkdirSync(scratch,{recursive:true})
const run=fs.mkdtempSync(path.join(scratch,'run-'))
process.env.TMP=process.env.TEMP=process.env.TMPDIR=run
const {chromium}=require('playwright')
const start=Date.now()
// Count mask centers captured by the union of page-local rectangles. No whitespace filtering.
function score(e,ink,test,parts){
  let pixels=0,miss=0,foreign=0
  const overlaps={}
  for(const {id,page0} of e.lines){
    let n=0,inside=0
    for(const [row,a,b] of ink.views[0].runs[id])for(let i=a;i<b;i++){
      const x=i+.5,y=350-row-.5
      n++
      if(parts[page0].some(([l,lo,r,hi])=>x>=l&&x<=r&&y>=lo&&y<=hi))inside++
    }
    if(inside)overlaps[id]=inside
    if(test.order.includes(id)){pixels+=n;miss+=n-inside}
    else foreign+=inside
  }
  return {pixels,miss,foreign,overlaps,covered:pixels>0&&!miss&&!foreign}
}
async function main(){
  const hashes=await require('./generate.cjs')()
  const e=require('./expected.json'), ink=require('./ink.json')
  const pdfRoot=path.dirname(require.resolve('pdfjs-dist/package.json'))
  const local='https://local.invalid/'
  const files=new Map(['web/pdf_viewer.css','web/pdf_viewer.mjs','build/pdf.mjs','build/pdf.worker.min.mjs']
    .map(f=>[local+f,{path:path.join(pdfRoot,'legacy',f),contentType:f.endsWith('css')?'text/css':'text/javascript'}]))
  files.set(local+'layout.pdf',{path:path.join(__dirname,'layout.pdf'),contentType:'application/pdf'})
  files.set(local,{contentType:'text/html',body:'<!doctype html><link rel="stylesheet" href="/web/pdf_viewer.css"><style>section{position:relative;margin:20px}canvas{display:block}</style><body></body>'})
  const ctx=await chromium.launchPersistentContext(path.join(run,'profile'),{
    channel:'chrome',headless:true,serviceWorkers:'block',viewport:{width:1100,height:900},deviceScaleFactor:1,
    args:['--disable-background-networking','--disable-component-update','--disable-sync','--no-proxy-server',
          '--host-resolver-rules=MAP * ~NOTFOUND','--disk-cache-dir='+path.join(run,'cache')]
  })
  const result={task:'task_eca4261deab7',scope:'standalone PDF.js legacy, Chrome, no application',hashes,
    started:new Date(start).toISOString(),chrome:ctx.browser().version(),node:process.version,electron:process.versions.electron,
    pdfLib:require('pdf-lib/package.json').version,playwright:require('playwright/package.json').version,
    localRequests:[],blocked:[],errors:[],drags:[]}
  try{
    await ctx.route('**/*',route=>{
      const url=route.request().url()
      if(!files.has(url)){result.blocked.push(url);return route.abort()}
      result.localRequests.push(url.slice(local.length))
      return route.fulfill(files.get(url))
    })
    const pg=ctx.pages()[0] || await ctx.newPage()
    pg.on('pageerror',err=>result.errors.push(err.message))
    await pg.goto(local)
    result.environment=await pg.evaluate(async()=>{
      const lib=await import('/build/pdf.mjs')
      lib.GlobalWorkerOptions.workerSrc='/build/pdf.worker.min.mjs'
      const {TextLayerBuilder}=await import('/web/pdf_viewer.mjs')
      const data=new Uint8Array(await (await fetch('/layout.pdf')).arrayBuffer())
      const doc=await lib.getDocument({data,useSystemFonts:true}).promise
      window.pages=[]
      window.draw=async(scale,rotation)=>{
        pages.forEach(p=>p.t.cancel())
        pages.length=0
        document.body.replaceChildren()
        for(let i=1;i<=doc.numPages;i++){
          const p=await doc.getPage(i),v=p.getViewport({scale,rotation})
          const s=document.createElement('section'),cv=document.createElement('canvas')
          s.style.cssText='width:'+v.width+'px;height:'+v.height+'px;--scale-factor:'+scale
          cv.width=v.width;cv.height=v.height;s.append(cv);document.body.append(s)
          await p.render({canvasContext:cv.getContext('2d'),viewport:v}).promise
          const t=new TextLayerBuilder({pdfPage:p,onAppend:div=>s.append(div)})
          await t.render(v)
          pages.push({s,t,v,cv})
        }
        await document.fonts.ready
      }
      window.box=id=>[...document.querySelectorAll('.textLayer span')].find(n=>n.textContent===id).getBoundingClientRect()
      await draw(1,0)
      return {pdfjs:lib.version,dpr:devicePixelRatio,width:innerWidth,height:innerHeight,
        textLayer:[...document.querySelectorAll('.textLayer span')].map(e=>e.textContent)}
    })
    await pg.screenshot({path:path.join(run,'before.png')})
    result.sourceGeometry=e.cases.filter(c=>c.kind).map(test=>{
      const parts=e.pages.map(({page0})=>test.fragments.filter(f=>f.page0===page0).map(({quad:q})=>
        [400*q[0][0],350*q[0][1],400*q[2][0],350*q[2][1]]))
      const expected=score(e,ink,test,parts)
      const wrong=structuredClone(parts)
      wrong[0][0][2]=320
      if(test.id!=='cross')assert.ok(score(e,ink,test,wrong).foreign>0,'neighbor mutation')
      wrong[0]=[]
      assert.ok(score(e,ink,test,wrong).miss>0,'missing page mutation')
      return {id:test.id,parts,independent:expected}
    })
    for(const test of e.cases.filter(c=>c.kind))for(const reverse of [false,true]){
      const points=await pg.evaluate(ids=>{
        getSelection().removeAllRanges()
        return ids.map((id,i)=>{
          const r=box(id)
          return [i?r.right-1:r.left+1,r.top+r.height/2]
        })
      },test.order)
      if(reverse)points.reverse()
      await pg.mouse.move(...points[0])
      await pg.mouse.down()
      await pg.mouse.move(...points[1],{steps:24})
      await pg.mouse.up()
      const actual=await pg.evaluate(()=>{
        const sel=getSelection()
        const rects=sel.rangeCount?[...sel.getRangeAt(0).getClientRects()].filter(r=>r.width&&r.height):[]
        const parts=pages.map(({s,v})=>{
          const m=s.getBoundingClientRect()
          return rects.filter(r=>r.top>=m.top && r.bottom<=m.bottom && r.width<m.width).map(r=>{
            const [x,t]=v.convertToPdfPoint(r.left-m.left,r.top-m.top)
            const [u,b]=v.convertToPdfPoint(r.right-m.left,r.bottom-m.top)
            return [x,b,u,t]
          })
        })
        return {raw:sel.toString(),parts}
      })
      const foreign=test.exclude.filter(s=>actual.raw.includes(s))
      result.drags.push({id:test.id,reverse,points,expected:test.raw,...actual,foreign,exactText:actual.raw===test.raw,
        independent:score(e,ink,test,actual.parts)})
      await pg.screenshot({path:path.join(run,test.id+(reverse?'-reverse':'')+'.png')})
    }
    const saved=result.drags.find(d=>d.id==='cross'&&!d.reverse)
    assert.ok(saved.parts.length===2&&saved.parts.every(p=>p.length===1),'ambiguous cross-page drag')
    // Geometry control uses fixed source corners only. Native Range boxes stay separate.
    result.projections=await pg.evaluate(async({e,ink,parts})=>{
      const target=e.cases.find(c=>c.id==='return')
      await draw(...target.to)
      document.body.style.paddingBottom='1000px'
      const reference=ink.views.find(a=>a.zoom===2&&a.rotation===90)
      const tol=e.tolerances
      const distance=(a,b)=>Math.max(...a.map((x,i)=>Math.abs(x-b[i])))
      return pages.map(({s,v,cv},page0)=>{
        const id=target.order[page0],line=e.lines.find(l=>l.id===id)
        const bytes=cv.getContext('2d').getImageData(0,0,cv.width,cv.height).data
        const actual=[],other=[]
        for(const l of e.lines.filter(l=>l.page0===page0)){
          // Fixed source zones contain a single run, independently of measured DOM size.
          const [x,y,r,t]=l.inkZone
          for(let j=Math.floor(2*x);j<2*r;j++)for(let i=Math.floor(2*y);i<2*t;i++){
            const k=4*(j*cv.width+i)
            if(bytes[k]+bytes[k+1]+bytes[k+2]<=3*tol.darkMax)
              (l.id===id?actual:other).push([i+.5,j+.5])
          }
        }
        const gold=[],foreign=[]
        for(const l of e.lines.filter(l=>l.page0===page0)){
          for(const [j,a,b] of reference.runs[l.id])for(let i=a;i<b;i++)
            (l.id===id?gold:foreign).push([i+.5,j+.5])
        }
        function assess(pdfRect,mode){
          const [x,y,r,t]=pdfRect
          const [a,b]=v.convertToViewportPoint(x,y),[c,d]=v.convertToViewportPoint(r,t)
          const el=document.createElement('div')
          el.style.cssText='position:absolute;pointer-events:none;outline:1px dashed blue;left:'+a+'px;top:'+b+'px;width:'+(c-a)+'px;height:'+(d-b)+'px'
          s.append(el)
          el.scrollIntoView({block:'center'})
          const m=el.getBoundingClientRect(),base=cv.getBoundingClientRect(),dom=box(id)
          const rect=q=>[q.left-base.left,q.top-base.top,q.right-base.left,q.bottom-base.top]
          const css=rect(m),domDelta=distance(css,rect(dom)),cssDelta=distance(css,target.cssRects[page0])
          const normalized=distance(pdfRect.map((n,i)=>n/(i%2?350:400)),[...line.quad[0],...line.quad[2]])
          const hit=document.elementFromPoint((m.left+m.right)/2,(m.top+m.bottom)/2)?.textContent
          function count(points,others){
            const delta=([i,j])=>Math.max(css[0]-i,i-css[2],css[1]-j,j-css[3])
            const misses=points.map(delta).filter(d=>d>0)
            const wrong=others.filter(p=>delta(p)<=0).length
            return {pixels:points.length,miss:misses.length,beyond1:misses.filter(d=>d>tol.aaEdgeDevicePx).length,
              maxOutside:Math.max(0,...misses),foreign:wrong,covered:points.length>0&&!misses.length&&!wrong}
          }
          const value={mode,pdfRect,css,hit,domDelta,cssDelta,normalized,
            geometry:cssDelta<=tol.cssPxPerCorner&&normalized<=tol.normalized,
            visible:m.top>=0&&m.bottom<=innerHeight&&m.left>=0&&m.right<=innerWidth,
            independent:count(gold,foreign),canvas:count(actual,other)}
          if(mode==='control')el.remove()
          return value
        }
        return {id,page0,expected:target.cssRects[page0],control:assess(line.rect,'control'),native:assess(parts[page0][0],'native')}
      })
    },{e,ink,parts:saved.parts})
    await pg.screenshot({path:path.join(run,'return.png'),fullPage:true})
    const matches=(id,token)=>result.drags.filter(d=>d.id===id).every(d=>token?d.foreign.includes(token):d.exactText)
    result.reproduced={
      mixedColumn:matches('columns','RIGHT1'),mixedCell:matches('first-column','B12'),crossText:matches('cross'),
      control:result.sourceGeometry.every(r=>r.independent.covered)&&
        result.projections.every(({control:c})=>c.geometry&&c.canvas.covered&&c.independent.covered),
      hitWithLoss:result.projections.some(({id,native:n})=>n.visible&&n.hit===id&&n.domDelta<=1&&n.canvas.beyond1>0&&n.independent.beyond1>0)
    }
    console.log(JSON.stringify({checks:result.reproduced,projections:result.projections,blocked:result.blocked,errors:result.errors}))
    assert.ok(!result.blocked.length&&!result.errors.length&&Object.values(result.reproduced).every(Boolean),'probe drift; inspect actual.json')
  } finally {
    await ctx.close()
    result.elapsedMs=Date.now()-start
    fs.writeFileSync(path.join(run,'actual.json'),JSON.stringify(result,null,2)+'\n')
    console.log(path.relative(root,run))
  }
}
main().catch(error=>{console.error(error);process.exitCode=1})
