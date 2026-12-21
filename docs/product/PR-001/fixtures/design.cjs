'use strict'
// Only source layout and an independent reference rasterizer. Never load PDF tools here.
const fs = require('node:fs')
const path = require('node:path')
const assert = require('node:assert/strict')
const crypto = require('node:crypto')
const sha = data => crypto.createHash('sha256').update(data).digest('hex')
const box = [0,0,400,350]
const grid = {page0:0, id:'T', rows:2, cols:2, x:[20,210,320], y:[173,141,111], stroke:1,
  matrix:[['A11','B12'],['C21','D22']], tsv:'A11\tB12\nC21\tD22'}
const pages = [0,1].map(page0 => ({page0,label:String(page0+1),mediaBox:box,cropBox:box,view:box,userUnit:1,rotate:0}))
function quad([x,y,r,t]) {
  return [[x,y],[r,y],[r,t],[x,t]].map(([a,b]) => [a/400,b/350])
}
const lines = [
  [0,30,310,'ALPHA'], [0,30,284,'BRAVO'],
  [0,30,240,'LEFT1'], [0,230,240,'RIGHT1'],
  [0,30,210,'LEFT2'], [0,230,210,'RIGHT2'],
  [0,30,150,'A11',0,0], [0,230,150,'B12',0,1],
  [0,30,120,'C21',1,0], [0,230,120,'D22',1,1],
  [0,30,25,'ENDONE'], [1,30,310,'STARTTWO'], [1,230,310,'GUARD']
].map(([page0,x,y,text,row,col]) => {
  const end = (10*x+96*text.length)/10
  const rect = [x,y-4,end,y+12] // design line, not a font's tight outline
  const inkZone = [x-5,y-6,end+10,y+16]
  const line = {id:text,page0,text,range:[0,text.length],baseline:[x,y],rect,quad:quad(rect),inkZone}
  if (row == null) line.column = x<200 ? 'left':'right'
  else {
    const b = [grid.x[col],grid.y[row+1],grid.x[col+1],grid.y[row]]
    assert.equal(grid.matrix[row][col], text)
    line.cell = {tableId:'T',row,col,rowSpan:1,colSpan:1,rect:b,quad:quad(b)}
  }
  return line
})
const cases = [
  {id:'columns',test:'T03',kind:'range',order:['LEFT1','LEFT2'],raw:'LEFT1\nLEFT2',exclude:['RIGHT1','RIGHT2']},
  {id:'first-column',test:'T04',kind:'table',tableId:'T',page0:0,col:0,order:['A11','C21'],raw:'A11\nC21',tsv:'A11\nC21',exclude:['B12','D22']},
  {id:'cross',test:'T03',kind:'range',order:['ENDONE','STARTTWO'],raw:'ENDONE\nSTARTTWO',exclude:['RIGHT1','RIGHT2','GUARD'],unloadedPage:'NOT_READY'},
  {id:'return',test:'T11',source:'cross',order:['ENDONE','STARTTWO'],raw:'ENDONE\nSTARTTWO',exclude:['GUARD'],from:[1,0],to:[2,90],dpr:1,
    cssRects:[[42,60,74,175.2],[612,60,644,213.6]],diagnostic:'DOM hit can coexist with ink loss'}
]
for (const c of cases) {
  c.fragments = c.order.map(id => {
    const l = lines.find(l=>l.id===id)
    return {id,page0:l.page0,start:0,end:l.text.length,quad:l.cell?.quad || l.quad}
  })
  assert.equal(c.order.join('\n'),c.raw)
}
const expected = {
  version:1,prd:'PR-001 v1.1',contract:'paper:v1',file:'layout.pdf',
  coordinates:{rect:'[left,bottom,right,top] unrotated PDF user space',quad:'LL LR UR UL',
    normalized:'u=(x-l)/(r-l), v=(y-b)/(t-b), effective view=[l,b,r,t]',
    css:'page-local top-left: 0deg=(x,350-y)*zoom, 90deg=(y,x)*zoom, DPR=1',
    device:'[a*x+c*y+e,b*x+d*y+f], scale includes DPR, convert to CSS by actual CSS/pixel ratios',
    cssRects:'[left,top,right,bottom] CSS px'},
  tolerances:{normalized:1e-7,cssPxPerCorner:1,coverage:1,foreignInkPixels:0,aaEdgeDevicePx:1,darkMax:128,
    policy:'Dark pixel centers must be covered. Only AA fringe may differ by 1 device px. Compare all other text zones; ignore grid strokes.'},
  pages,font:{base:'Courier',size:16,advance:9.6},lines,paintOrder:lines.map(l=>l.id),
  readingOrder:[['ALPHA','BRAVO','LEFT1','LEFT2','RIGHT1','RIGHT2','A11','B12','C21','D22','ENDONE'],['STARTTWO','GUARD']],
  grid,separator:'\n',range:'graphemes [start,end), forward and reverse',cases,
  masks:'ink.json'
}
function seal(name,value) {
  const f=path.join(__dirname,name), bytes=Buffer.from(JSON.stringify(value,null,name==='ink.json'?0:2)+'\n')
  if(fs.existsSync(f)) assert.ok(fs.readFileSync(f).equals(bytes),name+' differs; keep original')
  else fs.writeFileSync(f,bytes,{flag:'wx'})
  console.log(name,sha(bytes))
}
seal('expected.json',expected)
// Reference masks from the authored strings, independent of the PDF file and PDF.js.
// System font used in place only, without embedding or redistribution.
process.env.DISABLE_SYSTEM_FONTS_LOAD='1'
const {createCanvas,GlobalFonts}=require('@napi-rs/canvas')
const fontPath=path.join(process.env.WINDIR,'Fonts','cour.ttf')
assert.ok(GlobalFonts.registerFromPath(fontPath,'ReferenceMono'))
const masks = {font:'Courier New',fontSHA256:sha(fs.readFileSync(fontPath)),rasterizer:require('@napi-rs/canvas/package.json').version,
  format:'[device y, x inclusive, x exclusive] per line, local to page, top left; mean RGB <=128 on white',views:[]}
for(const [zoom,rotation] of [[1,0],[2,90]]) {
  const view={zoom,rotation,dpr:1,runs:{}}
  for(const {text,baseline:[x,y]} of lines) {
    const cv=createCanvas((rotation?350:400)*zoom,(rotation?400:350)*zoom)
    const ctx=cv.getContext('2d')
    ctx.fillStyle='white'
    ctx.fillRect(0,0,cv.width,cv.height)
    ctx.fillStyle='black'
    ctx.scale(zoom,zoom)
    if(rotation){ctx.translate(350,0);ctx.rotate(Math.PI/2)}
    ctx.font='16px ReferenceMono'
    assert.ok(Math.abs(ctx.measureText('M').width-9.6)<0.1)
    for(let i=0;i<text.length;i++)ctx.fillText(text[i],x+i*9.6,350-y)
    const rgba=ctx.getImageData(0,0,cv.width,cv.height).data
    const runs=view.runs[text]=[]
    for(let j=0;j<cv.height;j++){
      let start=-1
      for(let i=0;i<=cv.width;i++) {
        const k=4*(j*cv.width+i)
        if(i<cv.width && rgba[k]+rgba[k+1]+rgba[k+2]<=384){if(start<0)start=i}
        else if(start>=0){runs.push([j,start,i]);start=-1}
      }
    }
    assert.ok(runs.length)
  }
  masks.views.push(view)
}
seal('ink.json',masks)
