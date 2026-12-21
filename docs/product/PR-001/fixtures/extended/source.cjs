'use strict'
const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict')
const sha=b=>require('node:crypto').createHash('sha256').update(b).digest('hex')
const fontBytes=fs.readFileSync(path.join(process.env.WINDIR,'Fonts','NotoSansSC-VF.ttf'))
const fontHash='763146584cf0710223441356b4395e279021b0806c196614377a7a0174ae074a'
assert.equal(sha(fontBytes),fontHash,'Noto Sans SC version mismatch; never substitute')
const font=require('opentype.js').parse(fontBytes.buffer)
const names=font.names.windows
assert.match(names.license.en,/SIL Open Font License, Version 1\.1/)
assert.equal(font.tables.os2.fsType,0)
assert.equal(font.unitsPerEm,1000)
const cache=new Map()
function glyph(ch){
  if(!cache.has(ch)){
    const original=font.charToGlyph(ch)
    assert.ok(original.index,'missing '+ch)
    const g=font.variation.getTransform(original,{wght:400})
    assert.ok(g.points?.length || ch===' ','no contours '+ch)
    cache.set(ch,g)
  }
  return cache.get(ch)
}
const id=n=>String(n).padStart(3,'0')
const units=text=>[...text].reduce((w,c)=>w+glyph(c).advanceWidth,0)
const fix=n=>Math.round(n*1e6)/1e6
function quad([l,b,r,t],[x,y,u,v]){
  return [[l,b],[r,b],[r,t],[l,t]].map(([a,d])=>[(a-x)/(u-x),(d-y)/(v-y)])
}
function page(n,mediaBox,cropBox=mediaBox,userUnit=1,rotate=0){
  return {page0:n-1,label:String(n),mediaBox,cropBox,view:cropBox,userUnit,rotate,lines:[]}
}
function add(p,key,text,x,y,size,role='body'){
  const rect=[x,fix(y-size*.2),fix(x+units(text)*size/1000),y+size]
  const q=quad(rect,p.view)
  assert.ok(q.flat().every(a=>a>=0&&a<=1),key+' overflow')
  p.lines.push({key,text,role,baseline:[x,y],size,rect,quad:q})
}
function sample(doc,key,keys,exclude=[],substring){
  const fragments=keys.map(k=>{
    const p=doc.pages.find(p=>p.lines.some(l=>l.key===k))
    const l=p.lines.find(l=>l.key===k)
    const text=substring||l.text,start=l.text.indexOf(text),end=start+text.length
    assert.ok(start>=0)
    const x=i=>fix(l.baseline[0]+units(l.text.slice(0,i))*l.size/1000)
    const rect=[x(start),l.rect[1],x(end),l.rect[3]]
    return {key:k,page0:p.page0,label:p.label,start,end,text,rect,quad:quad(rect,p.view)}
  })
  doc.cases.push({key,fragments,raw:fragments.map(a=>a.text).join('\n'),exclude})
}
function mixed(){
  const p=page(1,[0,0,560,340])
  add(p,'heading','河岸样带记录',36,286,22,'title')
  add(p,'mixed','岸边，Wiill WWW；风向变了。',36,220,24)
  add(p,'context','对照点在桥下，记作 Mill。',36,164,20)
  add(p,'neighbor','邻行不得选入。',36,104,20)
  const d={name:'mixed',pages:[p],cases:[]}
  sample(d,'whole',['mixed'],['heading','context','neighbor'])
  sample(d,'inner',['mixed'],['heading','context','neighbor'],'，Wiill WWW；')
  d.advances=[...p.lines[1].text].map(c=>[c,glyph(c).advanceWidth])
  return d
}
// PDF -> page-local CSS/device, fit factor 1, DPR 1. Never call PDF.js here.
function projection(p,scale,extra){
  const [l,b,r,t]=p.view,rotation=(p.rotate+extra)%360,k=scale*p.userUnit
  const transform={
    0:[k,0,0,-k,-l*k,t*k],90:[0,k,k,0,-b*k,-l*k],
    180:[-k,0,0,k,r*k,-b*k],270:[0,-k,-k,0,t*k,r*k]
  }[rotation]
  const [width,height]=(rotation%180?[t-b,r-l]:[r-l,t-b]).map(n=>n*k)
  return {scale,extra,rotation,transform,width,height}
}
function project([x,y],[a,b,c,d,e,f]){return [fix(a*x+c*y+e),fix(b*x+d*y+f)]}
function frame(){
  const p=page(1,[0,0,440,340],[20,30,420,310],2,90)
  add(p,'target','河湾，WiW。',120,240,18)
  add(p,'near','下游记录',120,196,18)
  const d={name:'frame',pages:[p],cases:[],point:[120,240],uv:[.25,.75]}
  sample(d,'rotated',['target'],['near'])
  const [l,b,r,t]=p.lines[0].rect
  d.views=[0,90,180,270].flatMap(extra=>[1,1.25].map(scale=>{
    const v=projection(p,scale,extra)
    return {...v,point:project(d.point,v.transform),
      corners:[[l,b],[r,b],[r,t],[l,t]].map(xy=>project(xy,v.transform))}
  }))
  return d
}
function long(count){
  const doc={name:'long-'+count,pages:[],cases:[]}, mid=Math.floor(count/2)
  const stations=['河湾','石桥','浅滩','渡口','柳林','芦岸']
  const times=['清晨','上午','午后','傍晚']
  for(let n=1;n<=count;n++){
    const p=page(n,[0,0,540,760]),tag=id(n),place=stations[(n-1)%6]
    doc.pages.push(p)
    add(p,'head'+tag,'河岸样带观察手册',42,734,10,'margin')
    add(p,'title'+tag,'第 '+tag+' 节 '+place+'的水位与风向',42,688,19,'title')
    add(p,'mark'+tag,'观察点 SITE'+tag+'，记录从这里开始。',42,650,14)
    for(let i=0;i<8;i++){
      const j=(n+i)%6, hour=6+i*2,depth=16+(n*7+i*3)%39
      const wind=['北','东北','东','东南','南','西南','西','西北'][(n+i)%8]
      const x=42,y=610-i*68
      const a=times[Math.floor(i/2)]+hour+'时，沿'+place+'样带向'+stations[j]+'方向步行'+(30+5*i)+'米，在第'+(i+1)+'根标尺旁停下。'
      const b='水面距标尺零点'+depth+'厘米，风从'+wind+'面吹来。'+[
        '先读近岸标尺，再与岸上的固定刻度核对。','观察水纹在背风处的变化，待波峰过去再复读。',
        '记录两次读数的差异，并在草图上圈出测点。','记下水草遮挡的位置，下次沿同一路径返回。'
      ][(n+i)%4]
      for(const [line,text] of [a,b].entries()){
        assert.ok(units(text)*.011<=456)
        add(p,'p'+tag+'-'+i+'-'+line,text,x+(line?0:22),y-line*22,11)
      }
    }
    add(p,'end'+tag,'本节末行 END'+tag+'，下一步核对测点。',42,70,12)
    add(p,'foot'+tag,'第 '+n+' 页',246,22,10,'margin')
  }
  for(const n of [1,mid,count]){
    const tag=id(n)
    sample(doc,'marker-'+tag,['mark'+tag],['head'+tag,'title'+tag,'p'+tag+'-0-0','foot'+tag])
  }
  sample(doc,'across',['end'+id(mid),'title'+id(mid+1)],['foot'+id(mid),'head'+id(mid+1),'mark'+id(mid+1)])
  return doc
}
function design(count=30){
  return {version:2,prd:'1.1',contract:'paper:v1',font:{source:names.fontFamily.en,version:names.version.en,sha256:fontHash,
    weight:400,unitsPerEm:1000,ascent:1000,descent:-200,subset:'BankWalk-Regular',license:names.license.en,copyright:names.copyright.en},
    rules:{rect:'PDF unrotated [l,b,r,t]',quad:'normalized LL LR UR UL relative to view, u=(x-l)/(r-l), v=(y-b)/(t-b)',
      css:'top left; [a*x+c*y+e,b*x+d*y+f]; extra clockwise; scale excludes UserUnit; DPR=1',
      order:'pages then lines in array order, omit role=margin, LF separator',ranges:'graphemes [start,end), BMP only',
      exclude:'all other lines, explicitly named neighbors, prefix and suffix in partial runs',
      tolerance:{css:1,normalized:1e-7,inkCoverage:1,wrongPixels:0,aaEdgePx:1,grayMax:128}},
    docs:count===30?[mixed(),frame(),long(count)]:[long(count)]}
}
module.exports={design,glyph,sha,projection,project,fontBytes,names}
