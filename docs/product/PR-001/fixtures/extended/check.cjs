'use strict'
const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict')
const root=path.resolve(__dirname,'../../../../..')
const scratch=path.join(root,'.tmp/pr001-fixtures')
fs.mkdirSync(scratch,{recursive:true})
const run=fs.mkdtempSync(path.join(scratch,'extended-'))
process.env.TEMP=process.env.TMP=process.env.TMPDIR=run
const {chromium}=require('playwright')
const sha=b=>require('node:crypto').createHash('sha256').update(b).digest('hex')
const start=Date.now()
const e=require('./extended.json')
const masks=JSON.parse(require('node:zlib').gunzipSync(fs.readFileSync(path.join(__dirname,'extended-ink.json.gz'))))
const local='https://local.invalid/'
const result={task:'task_eca4261deab7',scope:'Chrome, PDF.js legacy, synthetic documents only',started:new Date(start).toISOString(),
  versions:{node:process.version,electron:process.versions.electron,playwright:require('playwright/package.json').version,
    pdfjs:require('pdfjs-dist/package.json').version},hashes:{},pages:[],drags:[],frames:[],blocked:[],errors:[],warnings:[]}
for(const name of ['extended.json','extended-ink.json.gz','mixed.pdf','frame.pdf','long-30.pdf'])
  result.hashes[name]=sha(fs.readFileSync(path.join(__dirname,name)))
assert.deepEqual(result.hashes,{
  'extended.json':'7365e93502870db095fa1332f89b1d5880550e5921d440dde8e6ca78ec137bae',
  'extended-ink.json.gz':'333ddc3a3c7a11633bbb619ff2954b2e864d6e2a569eaced7c615a63f988a9ee',
  'mixed.pdf':'df0242bdbaac71036fa185b8defe7e56494fa6bfe0648e5eddae9a16a4c61eb3',
  'frame.pdf':'b66ca3655777659da4f1306e3004bada5f594ff3f9b1a26f2e937577ea27ea8d',
  'long-30.pdf':'ae3c67973caa7763468c5713202c2c21eee6951c83474f2b728ec8ec16e7040b'
})
function coverage(entry,rects){
  let pixels=0,miss=0,wrong=0,beyond1=0
  for(const target of [true,false])for(const [j,a,b] of target?entry.target:entry.other){
    for(let i=a;i<b;i++){
      const x=i+.5,y=j+.5
      const d=Math.min(...rects.map(([l,t,r,b])=>Math.max(l-x,t-y,x-r,y-b)))
      if(target){pixels++;if(d>0)miss++;if(d>1)beyond1++}
      else if(d<=0)wrong++
    }
  }
  return {pixels,miss,beyond1,wrong}
}
async function main(){
  const files=new Map()
  const legacy=path.join(path.dirname(require.resolve('pdfjs-dist/package.json')),'legacy')
  for(const f of ['web/pdf_viewer.css','web/pdf_viewer.mjs','build/pdf.mjs','build/pdf.worker.min.mjs'])
    files.set(local+f,{path:path.join(legacy,f),contentType:f.endsWith('css')?'text/css':'text/javascript'})
  for(const d of e.docs)files.set(local+d.name+'.pdf',{path:path.join(__dirname,d.name+'.pdf'),contentType:'application/pdf'})
  files.set(local,{contentType:'text/html',body:'<!doctype html><link rel="stylesheet" href="/web/pdf_viewer.css"><style>section{position:relative;margin:16px}canvas{display:block}</style><body></body>'})
  const ctx=await chromium.launchPersistentContext(path.join(run,'profile'),{channel:'chrome',headless:true,
    serviceWorkers:'block',viewport:{width:1200,height:1000},deviceScaleFactor:1,
    args:['--disable-background-networking','--disable-component-update','--disable-sync','--no-proxy-server',
          '--host-resolver-rules=MAP * ~NOTFOUND','--disk-cache-dir='+path.join(run,'cache')]})
  try{
    result.versions.chrome=ctx.browser().version()
    await ctx.route('**/*',route=>{
      const url=route.request().url()
      if(!files.has(url)){result.blocked.push(url);return route.abort()}
      return route.fulfill(files.get(url))
    })
    const pg=ctx.pages()[0]||await ctx.newPage()
    pg.on('pageerror',err=>result.errors.push(err.message))
    pg.on('console',m=>{if(['warning','error'].includes(m.type())||m.text().startsWith('Warning:'))result.warnings.push(m.text())})
    await pg.goto(local)
    await pg.evaluate(async()=>{
      const lib=await import('/build/pdf.mjs')
      lib.GlobalWorkerOptions.workerSrc='/build/pdf.worker.min.mjs'
      const {TextLayerBuilder}=await import('/web/pdf_viewer.mjs')
      window.openSample=async(name)=>{
        const data=new Uint8Array(await (await fetch('/'+name+'.pdf')).arrayBuffer())
        window.doc=await lib.getDocument({data,useSystemFonts:false}).promise
        const rows=[]
        for(let i=1;i<=doc.numPages;i++){
          const p=await doc.getPage(i)
          const text=await p.getTextContent({disableNormalization:true})
          rows.push({view:p.view,userUnit:p.userUnit,rotate:p.rotate,
            items:text.items.filter(a=>a.str.trim()).map(a=>({str:a.str,x:a.transform[4],y:a.transform[5],width:a.width}))})
        }
        return rows
      }
      window.pages=[]
      window.draw=async(indices,scale=1,extra=0)=>{
        pages.forEach(p=>p.t.cancel())
        pages.length=0
        document.body.replaceChildren()
        for(const page0 of indices){
          const p=await doc.getPage(page0+1),v=p.getViewport({scale,rotation:(p.rotate+extra)%360})
          const s=document.createElement('section'),cv=document.createElement('canvas')
          s.style.cssText='width:'+v.width+'px;height:'+v.height+'px;--scale-factor:'+scale*p.userUnit
          cv.width=v.width;cv.height=v.height;s.append(cv);document.body.append(s)
          await p.render({canvasContext:cv.getContext('2d'),viewport:v}).promise
          const t=new TextLayerBuilder({pdfPage:p,onAppend:div=>s.append(div)})
          await t.render(v)
          pages.push({s,t,v,cv,page0})
        }
        await document.fonts.ready
        scrollTo(0,0)
      }
    })
    for(const d of e.docs){
      const rows=await pg.evaluate(name=>openSample(name),d.name)
      assert.equal(rows.length,d.pages.length)
      for(const [i,row] of rows.entries()){
        const p=d.pages[i]
        assert.deepEqual([row.view,row.userUnit,row.rotate],[p.view,p.userUnit,p.rotate])
        const expected=p.lines.map(l=>l.text),actual=row.items.map(a=>a.str)
        const mismatch=expected.flatMap((s,j)=>s===actual[j]?[]:[{j,expected:s,actual:actual[j]}])
        const maxWidthError=Math.max(...row.items.map(({width},j)=>Math.abs(width-((p.lines[j]?.rect[2]||0)-(p.lines[j]?.rect[0]||0)))))
        result.pages.push({doc:d.name,page0:i,view:row.view,userUnit:row.userUnit,rotate:row.rotate,lines:actual.length,
          textSHA256:sha(actual.join('\n')),mismatch,maxWidthError,
          exact:actual.length===expected.length&&!mismatch.length,positionError:Math.max(...row.items.map((a,j)=>
            Math.max(Math.abs(a.x-(p.lines[j]?.baseline[0]||0)),Math.abs(a.y-(p.lines[j]?.baseline[1]||0)))))})
      }
      if(d.name==='frame'){
        for(const view of d.views){
          const measurement=await pg.evaluate(async({view,d})=>{
            await draw([0],view.scale,view.extra)
            const {v,cv,s}=pages[0],line=d.pages[0].lines[0]
            const [l,b,r,t]=v.viewBox
            const delta=(a,b)=>Math.max(...a.map((n,i)=>Math.abs(n-b[i])))
            const point=v.convertToViewportPoint(...d.point)
            const corners=line.quad.map(([u,w])=>v.convertToViewportPoint(l+u*(r-l),b+w*(t-b)))
            const uv=view.corners.map(xy=>{
              const [x,y]=v.convertToPdfPoint(...xy)
              return [(x-l)/(r-l),(y-b)/(t-b)]
            })
            const rect=pts=>[Math.min(...pts.map(a=>a[0])),Math.min(...pts.map(a=>a[1])),
              Math.max(...pts.map(a=>a[0])),Math.max(...pts.map(a=>a[1]))]
            const [x,y,X,Y]=rect(corners)
            const el=document.createElement('div')
            el.style.cssText='position:absolute;pointer-events:none;outline:1px dashed blue;left:'+x+'px;top:'+y+'px;width:'+(X-x)+'px;height:'+(Y-y)+'px'
            s.append(el)
            const m=el.getBoundingClientRect(),base=cv.getBoundingClientRect()
            const cssBox=[m.left-base.left,m.top-base.top,m.right-base.left,m.bottom-base.top]
            const bytes=cv.getContext('2d').getImageData(0,0,cv.width,cv.height).data
            let pixels=0,miss=0,wrong=0
            for(let j=0;j<cv.height;j++)for(let i=0;i<cv.width;i++){
              if(bytes[(j*cv.width+i)*4]>128)continue
              // Both runs share x and are 44 user units apart. Fixed midpoint splits them.
              const target=v.convertToPdfPoint(i+.5,j+.5)[1]>218
              const inside=i+.5>=cssBox[0]&&j+.5>=cssBox[1]&&i+.5<=cssBox[2]&&j+.5<=cssBox[3]
              if(target){pixels++;if(!inside)miss++}
              else if(inside)wrong++
            }
            return {extra:view.extra,rotation:v.rotation,scale:view.scale,width:v.width,height:v.height,point,transform:v.transform,
              matrixError:delta(v.transform,view.transform),expectedCorners:view.corners,corners,cssBox,
              pointError:delta(point,view.point),cornerError:delta(corners.flat(),view.corners.flat()),
              cssError:delta(cssBox,rect(view.corners)),uvError:delta(uv.flat(),line.quad.flat()),canvas:{pixels,miss,wrong}}
          },{d,view})
          const mask=masks.entries.find(a=>a.doc===d.name&&a.view.extra===view.extra&&a.view.scale===view.scale)
          measurement.independent=coverage(mask,[measurement.cssBox])
          result.frames.push(measurement)
          if(view.scale===1)await pg.screenshot({path:path.join(run,'frame-'+view.extra+'.png')})
        }
        continue
      }
      for(const c of d.cases){
        const routes=await pg.evaluate(async fragments=>{
          await draw(fragments.map(f=>f.page0))
          if(pages.length>1)scrollTo(0,300)
          const from=fragments[0],to=fragments.at(-1)
          const source=[from,to].map((f,i)=>{
            const {s}=pages.find(p=>p.page0===f.page0),base=s.getBoundingClientRect()
            return [base.left+(i?f.rect[2]-1:f.rect[0]+1),base.bottom-f.rect[1]-(f.rect[3]-f.rect[1])*.55]
          })
          // Read DOM glyph extents for a separate mouse route. Never set Selection to a range.
          const dom=[from,to].map((f,i)=>{
            const {s}=pages.find(p=>p.page0===f.page0)
            const span=[...s.querySelectorAll('.textLayer span')].find(el=>el.textContent.includes(f.text))
            const r=document.createRange()
            r.setStart(span.firstChild,f.start);r.setEnd(span.firstChild,f.end)
            const m=r.getBoundingClientRect()
            return [i?m.right-1:m.left+1,m.top+m.height/2]
          })
          return {source,dom}
        },c.fragments)
        await pg.screenshot({path:path.join(run,c.key+'-before.png')})
        for(const [route,points] of Object.entries(routes))for(const reverse of [false,true]){
          const [a,b]=reverse?[points[1],points[0]]:points
          await pg.evaluate(()=>getSelection().removeAllRanges())
          await pg.mouse.move(...a);await pg.mouse.down();await pg.mouse.move(...b,{steps:25});await pg.mouse.up()
          const measured=await pg.evaluate(()=>{
            const sel=getSelection(),rects=sel.rangeCount?[...sel.getRangeAt(0).getClientRects()]:[]
            return {raw:sel.toString(),offsets:[sel.anchorOffset,sel.focusOffset],parts:pages.map(({s,page0})=>{
              const m=s.getBoundingClientRect()
              return {page0,rects:rects.filter(r=>r.width&&r.height&&r.top>=m.top&&r.bottom<=m.bottom&&r.width<m.width)
                .map(r=>[r.left-m.left,r.top-m.top,r.right-m.left,r.bottom-m.top])}
            })}
          })
          for(const part of measured.parts){
            const mask=masks.entries.find(a=>a.doc===d.name&&a.key===c.key&&a.page0===part.page0)
            const {rect:[l,b,r,t]}=c.fragments.find(f=>f.page0===part.page0)
            part.native=coverage(mask,part.rects)
            part.control=coverage(mask,[[l,mask.view.height-t,r,mask.view.height-b]])
          }
          result.drags.push({doc:d.name,key:c.key,route,reverse,points:[a,b],expected:c.raw,...measured,exactText:c.raw===measured.raw})
          await pg.screenshot({path:path.join(run,c.key+'-'+route+(reverse?'-reverse':'')+'.png')})
        }
      }
    }
    const clean=a=>a.pixels>0&&!a.miss&&!a.wrong
    result.checks={counts:result.pages.length===32&&result.drags.length===24&&result.frames.length===8,
      text:result.pages.every(p=>p.exact&&p.maxWidthError<1e-6&&p.positionError<1e-6),
      mixedDom:result.drags.filter(a=>a.doc==='mixed'&&a.route==='dom').every(a=>a.exactText),
      markersDom:result.drags.filter(a=>a.key.startsWith('marker')&&a.route==='dom').every(a=>a.exactText),
      crossContamination:result.drags.filter(a=>a.key==='across').every(a=>a.raw.includes('第 15 页')&&a.raw.includes('河岸样带观察手册')),
      geometry:result.frames.every((a,i)=>a.width===e.docs[1].views[i].width&&a.height===e.docs[1].views[i].height&&
        a.matrixError<1e-7&&a.cornerError<=1&&a.pointError<=1&&a.cssError<=1&&a.uvError<=1e-7&&clean(a.independent)&&clean(a.canvas)),
      source:result.drags.every(a=>a.parts.every(b=>clean(b.control)))}
    result.allDragsExact=result.drags.every(a=>a.exactText&&a.parts.every(p=>clean(p.native)))
    console.log({diagnostics:result.checks,allDragsExact:result.allDragsExact})
    assert.ok(!result.blocked.length&&!result.errors.length&&Object.values(result.checks).every(Boolean),'probe drift')
    if(process.argv.includes('--strict'))assert.ok(result.allDragsExact,'native drag mismatch')
  } finally {
    await ctx.close()
    result.elapsedMs=Date.now()-start
    fs.writeFileSync(path.join(run,'observed.json'),JSON.stringify(result,null,2)+'\n')
    console.log(path.relative(root,run))
  }
}
main().catch(err=>{console.error(err);process.exitCode=1})
