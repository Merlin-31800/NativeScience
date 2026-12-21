'use strict'
// In-memory PDF encoding from PR-001/fixtures/extended/build.cjs. No fixture writers.
const {PDFDocument,PDFName,PDFNumber,PDFString,degrees}=require('pdf-lib')
const hex=n=>n.toString(16).padStart(4,'0')
function unicode(chars){
  const parts=['/CIDInit /ProcSet findresource begin','12 dict begin','begincmap',
    '/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def',
    '/CMapName /BankWalk-UCS def','/CMapType 2 def','1 begincodespacerange','<0000> <FFFF>','endcodespacerange']
  for(let i=0;i<chars.length;i+=100){
    const section=chars.slice(i,i+100)
    parts.push(section.length+' beginbfchar',...section.map((c,k)=>'<'+hex(i+k+1)+'> <'+hex(c.charCodeAt(0))+'>'),'endbfchar')
  }
  return [...parts,'endcmap','CMapName currentdict /CMap defineresource pop','end','end',''].join('\n')
}
async function make(doc){
  const pdf=await PDFDocument.create({updateMetadata:false}),ctx=pdf.context
  const obj=d=>ctx.register(ctx.obj(d)),stream=(b,d)=>ctx.register(ctx.flateStream(b,d))
  const chars=[...new Set(doc.pages.flatMap(p=>p.lines.flatMap(l=>[...l.text])))].sort()
  const codes=new Map(chars.map((c,k)=>[c,hex(k+1)]))
  const {bytes,widths}=require(require('path').resolve('docs/product/PR-001/fixtures/extended/subset.cjs'))(chars)
  const name='PRTEST+BankWalk-Regular'
  const desc=obj({Type:'FontDescriptor',FontName:name,Flags:4,FontBBox:[-100,-200,1150,1000],
    Ascent:1000,Descent:-200,CapHeight:733,ItalicAngle:0,StemV:80,FontFile2:stream(bytes,{Length1:bytes.length})})
  const cid=obj({Type:'Font',Subtype:'CIDFontType2',BaseFont:name,
    CIDSystemInfo:{Registry:PDFString.of('Adobe'),Ordering:PDFString.of('Identity'),Supplement:0},
    FontDescriptor:desc,CIDToGIDMap:'Identity',DW:1000,W:[0,widths]})
  const font=obj({Type:'Font',Subtype:'Type0',BaseFont:name,Encoding:'Identity-H',
    DescendantFonts:[cid],ToUnicode:stream(unicode(chars))})
  for(const p of doc.pages){
    const page=pdf.addPage(p.mediaBox.slice(2)),[l,b,r,t]=p.cropBox
    page.setCropBox(l,b,r-l,t-b)
    page.setRotation(degrees(p.rotate))
    page.node.set(PDFName.of('UserUnit'),PDFNumber.of(p.userUnit))
    page.node.set(PDFName.of('Resources'),ctx.obj({Font:{F:font}}))
    const ops=p.lines.map(({size,baseline:[x,y],text})=>
      'BT /F '+size+' Tf 1 0 0 1 '+x+' '+y+' Tm <'+[...text].map(c=>codes.get(c)).join('')+'> Tj ET')
    if(doc.partial)ops.push('q 0.2 0.6 0.85 rg 120 110 160 70 re f Q')
    page.node.set(PDFName.of('Contents'),stream(ops.join('\n')+'\n'))
  }
  return Buffer.from(await pdf.save({useObjectStreams:false}))
}

const line='试验甲第8周A组5 mg，B组8 mg，组间差异未达到统计学显著。'
async function fixture(partial){
 const {glyph}=require(require('path').resolve('docs/product/PR-001/fixtures/extended/source.cjs'))
 const advance=[...line].map(c=>glyph(c).advanceWidth*16/1000)
 const end=50+advance.reduce((a,b)=>a+b,0)
 require('assert/strict')(end<565)
 const box=[0,0,600,500]
 const pdf=await make({partial,pages:[{mediaBox:box,cropBox:box,rotate:0,userUnit:1,lines:[{text:line,size:16,baseline:[50,355]}]}]})
 return {pdf,from:50+advance[0]*.35,to:end-advance.at(-1)*.35,end,y:361}
}
module.exports={line,fixture}