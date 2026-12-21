'use strict'
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path')
async function main(){
  const key=process.argv[2]
  assert.match(key,/^load-[a-zA-Z0-9]{6}$/)
  const dir=path.resolve(__dirname,'../../../../../.tmp/pr001-fixtures',key)
  const source=require(path.join(dir,'load-300.json')).docs[0]
  const pdf=await import('pdfjs-dist/legacy/build/pdf.mjs')
  const data=new Uint8Array(fs.readFileSync(path.join(dir,'long-300.pdf')))
  const doc=await pdf.getDocument({data,useSystemFonts:false,disableFontFace:true}).promise
  try{
    assert.equal(doc.numPages,300)
    let lines=0
    for(let i=0;i<doc.numPages;i++){
      const p=await doc.getPage(i+1)
      const t=await p.getTextContent({disableNormalization:true})
      const actual=t.items.map(a=>a.str).filter(s=>s.trim())
      assert.deepEqual(actual,source.pages[i].lines.map(a=>a.text))
      lines+=actual.length
    }
    console.log({pages:doc.numPages,lines,version:pdf.version})
  }finally{await doc.destroy()}
}
main().catch(err=>{console.error(err);process.exitCode=1})
