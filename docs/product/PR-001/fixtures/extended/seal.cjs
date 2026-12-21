'use strict'
process.env.DISABLE_SYSTEM_FONTS_LOAD='1'
const {createCanvas}=require('@napi-rs/canvas')
const {design,glyph,projection,sha,names}=require('./source.cjs')
const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict')
const zlib=require('node:zlib')
function seal(dir,file,data){
  const dest=path.join(dir,file),bytes=Buffer.from(data)
  if(fs.existsSync(dest))assert.ok(fs.readFileSync(dest).equals(bytes),'drift '+file)
  else fs.writeFileSync(dest,bytes,{flag:'wx'})
  console.log(file,bytes.length,sha(bytes))
}
// Draw source contours directly with a separate rasterizer before any PDF exists.
function mask(page,fragment,view,selected){
  const cv=createCanvas(view.width,view.height),ctx=cv.getContext('2d')
  ctx.fillStyle='white';ctx.fillRect(0,0,view.width,view.height)
  ctx.fillStyle='black';ctx.setTransform(...view.transform)
  for(const {text,key,size,baseline:[x,y]} of page.lines){
    let advance=0
    for(const [i,c] of [...text].entries()){
      const g=glyph(c)
      if((key===fragment.key && i>=fragment.start && i<fragment.end)===selected){
        ctx.save()
        ctx.translate(x+advance*size/1000,y)
        ctx.scale(size/1000,size/1000)
        g.path.draw(ctx)
        ctx.restore()
      }
      advance+=g.advanceWidth
    }
  }
  const pixels=ctx.getImageData(0,0,cv.width,cv.height).data,runs=[]
  for(let j=0;j<cv.height;j++){
    let first=-1
    for(let i=0;i<=cv.width;i++){
      if(i<cv.width&&pixels[4*(j*cv.width+i)]<=128){if(first<0)first=i}
      else if(first>=0){runs.push([j,first,i]);first=-1}
    }
  }
  assert.ok(runs.length,fragment.key+' empty mask')
  return runs
}
function prepare(dir,count){
  const e=design(count)
  const file=count===30?'extended':'load-'+count
  seal(dir,file+'.json',JSON.stringify(e)+'\n')
  const masks={format:'[y,x0,x1) pixel centers, CSS top left at DPR 1, dark gray <=128',entries:[]}
  for(const doc of e.docs)for(const c of doc.cases)for(const f of c.fragments){
    const p=doc.pages[f.page0]
    for(const v of doc.views||[projection(p,1,0)])masks.entries.push({
      doc:doc.name,key:c.key,page0:p.page0,view:v,
      target:mask(p,f,v,true),other:mask(p,f,v,false)
    })
  }
  seal(dir,file+'-ink.json.gz',zlib.gzipSync(JSON.stringify(masks),{level:9}))
  if(count===30){
    const l=fs.readFileSync(path.join(path.dirname(require.resolve('pdfjs-dist/package.json')),'standard_fonts/LICENSE_LIBERATION'),'utf8')
    const ofl=l.slice(l.indexOf('SIL OPEN FONT LICENSE Version 1.1')).replace('substituting ? in part or in whole ?', 'substituting — in part or in whole —').trim()
    assert.ok(ofl.startsWith('SIL OPEN FONT LICENSE')&&ofl.includes('DISCLAIMER'))
    seal(dir,'OFL.txt',names.copyright.en+'\n'+names.license.en+'\n\nBankWalk-Regular is a renamed static subset of Noto Sans SC, weight 400.\n\n'+ofl+'\n')
  }
}
if(require.main===module)prepare(__dirname,30)
module.exports={prepare,seal}
