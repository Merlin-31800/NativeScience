'use strict'
// Static TrueType subset for the authored BMP alphabet. New names and no variable tables.
const {fontBytes:src,glyph,names}=require('./source.cjs')
const assert=require('node:assert/strict')
const join=(...arrays)=>Buffer.concat(arrays)
function words(...values){
  const b=Buffer.alloc(values.length*2)
  values.forEach((v,i)=>b.writeUInt16BE(v&65535,i*2))
  return b
}
const long=n=>words(n>>>16,n)
const pad=b=>join(b,Buffer.alloc((-b.length)&3))
function sum(b){
  let n=0
  for(let i=0;i<b.length;i+=4)n=(n+b.readUInt32BE(i))>>>0
  return n
}
function original(tag){
  for(let i=12;i<12+src.readUInt16BE(4)*16;i+=16){
    if(src.toString('ascii',i,i+4)===tag){
      const offset=src.readUInt32BE(i+8)
      return Buffer.from(src.subarray(offset,offset+src.readUInt32BE(i+12)))
    }
  }
  throw Error(tag)
}
function directory(n,unit){
  const power=Math.floor(Math.log2(n))
  return words(n*unit,2**power*unit,power,n*unit-2**power*unit)
}
function nameTable(){
  const entries={0:names.copyright.en,1:'BankWalk',2:'Regular',3:'BankWalk-Regular-1',
    4:'BankWalk Regular',5:'Version 1.0',6:'BankWalk-Regular',13:names.license.en,14:names.licenseURL.en}
  let offset=0
  const records=[],strings=[]
  for(const [key,value] of Object.entries(entries)){
    const s=Buffer.from(value,'utf16le').swap16()
    records.push(words(3,1,1033,Number(key),s.length,offset))
    strings.push(s);offset+=s.length
  }
  return join(words(0,records.length,6+12*records.length),...records,...strings)
}
module.exports=function subset(chars){
  const keys=chars.map(c=>c.charCodeAt(0))
  assert.ok(chars.every((c,i)=>c.length===1&&(!i||keys[i]>keys[i-1])))
  const tables={},offsets=[0],outlines=[],metrics=[],widths=[]
  let maxPoints=0,maxContours=0
  for(const ch of [null,...chars]){
    const g=ch?glyph(ch):null
    const points=g?.points||[],advance=g?g.advanceWidth:1000
    widths.push(advance)
    const ends=[],xs=[],ys=[]
    let bytes=Buffer.alloc(0)
    if(points.length){
      points.forEach(({x,y,lastPointOfContour},i)=>{
        xs.push(Math.round(x));ys.push(Math.round(y))
        if(lastPointOfContour)ends.push(i)
      })
      assert.equal(ends.at(-1),points.length-1)
      const deltas=a=>words(...a.map((v,i)=>v-(a[i-1]||0)))
      bytes=pad(join(words(ends.length,Math.min(...xs),Math.min(...ys),Math.max(...xs),Math.max(...ys),...ends,0),
        Buffer.from(points.map(p=>+p.onCurve)),deltas(xs),deltas(ys)))
      maxPoints=Math.max(maxPoints,points.length)
      maxContours=Math.max(maxContours,ends.length)
    }
    outlines.push(bytes);offsets.push(offsets.at(-1)+bytes.length)
    metrics.push(words(advance,xs.length?Math.min(...xs):0))
  }
  tables.glyf=join(...outlines)
  tables.loca=join(...offsets.map(long))
  tables.hmtx=join(...metrics)
  tables.head=original('head')
  tables.head.writeUInt32BE(0,8);tables.head.writeUInt16BE(1,50)
  tables.hhea=original('hhea')
  tables.hhea.writeUInt16BE(widths.length,34)
  tables.maxp=words(1,0,widths.length,maxPoints,maxContours,0,0,1,0,0,0,0,0,0,0,0)
  tables['OS/2']=original('OS/2')
  tables['OS/2'].writeUInt16BE(keys[0],64);tables['OS/2'].writeUInt16BE(keys.at(-1),66)
  tables['OS/2'].writeUInt16BE(400,4)
  tables.name=nameTable()
  tables.post=join(words(3,0),Buffer.alloc(28))
  const codes=[...keys,65535]
  const cmap4=join(words(4,16+8*codes.length,0),directory(codes.length,2),words(...codes,0,...codes),
    words(...keys.map((code,i)=>i+1-code),1),Buffer.alloc(2*codes.length))
  tables.cmap=join(words(0,1,3,1,0,12),cmap4)
  const tags=Object.keys(tables).sort(),header=directory(tags.length,16)
  header.writeUInt16BE(tags.length,0)
  const records=[],contents=[]
  let offset=12+16*tags.length,head
  for(const tag of tags){
    const raw=tables[tag],aligned=pad(raw)
    if(tag==='head')head=offset
    records.push(join(Buffer.from(tag),long(sum(aligned)),long(offset),long(raw.length)))
    contents.push(aligned);offset+=aligned.length
  }
  const bytes=join(words(1,0),header,...records,...contents)
  bytes.writeUInt32BE((0xb1b0afba-sum(bytes))>>>0,head+8)
  assert.equal(sum(bytes),0xb1b0afba)
  return {bytes,widths}
}
