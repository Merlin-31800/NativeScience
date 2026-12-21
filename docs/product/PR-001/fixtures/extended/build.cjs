'use strict'
const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict')
const {sha}=require('./source.cjs')
const {prepare,seal}=require('./seal.cjs')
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
  const {bytes,widths}=require('./subset.cjs')(chars)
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
    page.node.set(PDFName.of('Contents'),stream(ops.join('\n')+'\n'))
  }
  return Buffer.from(await pdf.save({useObjectStreams:false}))
}
async function main(){
  const load=process.argv.indexOf('--pages')
  const count=load<0?30:Number(process.argv[load+1])
  assert.ok(Number.isInteger(count)&&count>=4&&count<=300)
  let dir=__dirname
  if(count!==30){
    const scratch=path.resolve(__dirname,'../../../../../.tmp/pr001-fixtures')
    fs.mkdirSync(scratch,{recursive:true})
    dir=fs.mkdtempSync(path.join(scratch,'load-'))
    console.log(path.relative(process.cwd(),dir))
    prepare(dir,count)
  }else{
    for(const [name,h] of Object.entries({
      'extended.json':'7365e93502870db095fa1332f89b1d5880550e5921d440dde8e6ca78ec137bae',
      'extended-ink.json.gz':'333ddc3a3c7a11633bbb619ff2954b2e864d6e2a569eaced7c615a63f988a9ee'
    }))assert.equal(sha(fs.readFileSync(path.join(dir,name))),h)
  }
  const source=require(path.join(dir,(count===30?'extended':'load-'+count)+'.json'))
  for(const doc of source.docs){
    const a=await make(doc),b=await make(doc)
    assert.ok(a.equals(b),'non-deterministic '+doc.name)
    const name=doc.name+'.pdf'
    if(count===30&&!process.argv.includes('--create'))assert.ok(fs.existsSync(path.join(dir,name)))
    seal(dir,name,a)
  }
}
main().catch(err=>{console.error(err);process.exitCode=1})
