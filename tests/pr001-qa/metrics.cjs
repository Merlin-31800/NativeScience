const {layout}=require('./mask.cjs'),{save,main}=require('./base.cjs')
async function run(){
 const lib=await import('pdfjs-dist/legacy/build/pdf.mjs')
 const pdf=await lib.getDocument({data:new Uint8Array(layout),disableFontFace:true,useSystemFonts:false,isEvalSupported:false,standardFontDataUrl:require('path').resolve('node_modules/pdfjs-dist/standard_fonts')+'/'}).promise
 const report=[]
 for(let i=1;i<=2;i++){
 const page=await pdf.getPage(i),list=await page.getOperatorList(),content=await page.getTextContent({disableNormalization:true})
 const sample=content.items.find(x=>x.str),style=content.styles[sample.fontName]
 let failure
 try{main('paperReader/layout').layoutPage({view:page.view},content,list,lib.OPS)}catch(e){failure=e.stack}
 report.push({sample,style,ascent:String(style.ascent),descent:String(style.descent),failure})
 }
 save('diagnostic',report);console.log(report[0]);await pdf.destroy()
}
run()