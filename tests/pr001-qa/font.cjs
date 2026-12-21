const {layout,expected}=require('./mask.cjs'),{q,verify}=require('./seal.cjs'),{save,p,assert}=require('./base.cjs')
async function run(){
 const url=require('url').pathToFileURL
 verify(p.join(q,'M3-qa2'))
 const lib=await import('pdfjs-dist/legacy/build/pdf.mjs')
 const pdf=await lib.getDocument({data:new Uint8Array(layout),disableFontFace:true,useSystemFonts:false,isEvalSupported:false,standardFontDataUrl:p.resolve('node_modules/pdfjs-dist/standard_fonts')+'/'}).promise
 const report=[]
 for(let i=0;i<=1;i++){
 const page=await pdf.getPage(i+1),list=await page.getOperatorList({annotationMode:lib.AnnotationMode.DISABLE}),content=await page.getTextContent({disableNormalization:true})
 const styles=Object.values(content.styles).map(s=>[s.fontFamily,String(s.ascent),String(s.descent)])
 for(const [ver,path] of [['A','A/candidate/main/chunks/layout-CMH-To60.js'],['qa2','M3-qa2/main/chunks/layout-BUPdj6ZA.js']]){
 const layoutPage=(await import(url(p.join(q,path)).href)).a
 try{
 const {blocks}=layoutPage({page0:i,view:page.view},content,list,lib.OPS)
 const gold=expected.lines.filter(x=>x.page0===i)
 const target=gold.map(l=>{
 const b=blocks.find(b=>b.text===l.text)
 if(!b)return {missing:l.id}
 const quad=b.quad,valid=quad.flat().every(v=>Number.isFinite(v)&&v>=0&&v<=1)&&quad[2][0]>quad[0][0]&&quad[2][1]>quad[0][1]
 const error=Math.max(...quad.flat().map((v,n)=>Math.abs(v-(l.cell?.quad||l.quad).flat()[n])))
 return {id:l.id,quad,valid,error}
 })
 report.push({ver,i,styles,target})
 }catch(e){report.push({ver,i,styles,failure:e.stack})}
 }
 }
 save('font',report)
 for(const r of report)console.log(r.ver,r.i,r.styles,r.failure?.split('\n')[0],r.target?.length,r.target?.filter(t=>!t.valid||t.error>1e-7).map(t=>[t.id,t.error]))
 await pdf.destroy()
}
run()