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
    ops.unshift(...doc.grid)
    page.node.set(PDFName.of('Contents'),stream(ops.join('\n')+'\n'))
  }
  return Buffer.from(await pdf.save({useObjectStreams:false}))
}

const texts=['甲区记录了七次降雨。','乙区记录了三次降雨。','丙区记录了九次降雨。']
async function fixture(table){
 const box=[0,0,600,500],grid=[],lines=[]
 const add=(x,y,text)=>lines.push({size:16,baseline:[x,y],text})
 if(table){
  for(const y of [400,330,260,190])grid.push('60 '+y+' m 540 '+y+' l S')
  for(const x of [60,220,380,540])grid.push(x+' 190 m '+x+' 400 l S')
  const rows=[['时刻','A组 (mg)','B组 (mg)'],['8时','5','8'],['9时','4','11']]
  rows.forEach((r,j)=>r.forEach((s,i)=>add([100,260,420][i],360-70*j,s)))
 }else texts.forEach((s,i)=>add(85,370-120*i,s))
 const pdf=await make({grid,pages:[{mediaBox:box,cropBox:box,rotate:0,userUnit:1,lines}]})
 return {pdf,lines}
}
module.exports={fixture,texts}