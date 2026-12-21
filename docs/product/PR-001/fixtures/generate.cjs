'use strict'
const fs = require('node:fs')
const path = require('node:path')
const assert = require('node:assert/strict')
const sha = data => require('node:crypto').createHash('sha256').update(data).digest('hex')
const file = name => path.join(__dirname,name)
const hashes = {
  'expected.json':'022580d0b0d59cb972c3050a86a00fef6d34c9b6f1775f3bb98fa2e070ae3049',
  'ink.json':'cf61bca48f3b7c444799e20ee242fc43da0c746c0964ccc232b90fda67100496'
}
async function generate() {
  for (const [name,hash] of Object.entries(hashes)) assert.equal(sha(fs.readFileSync(file(name))),hash,name)
  const e=require('./expected.json')
  const {PDFDocument,StandardFonts}=require('pdf-lib')
  const pdf=await PDFDocument.create({updateMetadata:false})
  const font=await pdf.embedFont(StandardFonts.Courier)
  const pages=e.pages.map(({view})=>pdf.addPage(view.slice(2)))
  for(const {page0,baseline:[x,y],text} of e.lines)
    pages[page0].drawText(text,{x,y,size:e.font.size,font})
  const {x:xs,y:ys,stroke,page0}=e.grid
  for(const x of xs)pages[page0].drawLine({start:{x,y:ys[2]},end:{x,y:ys[0]},thickness:stroke})
  for(const y of ys)pages[page0].drawLine({start:{x:xs[0],y},end:{x:xs[2],y},thickness:stroke})
  return Buffer.from(await pdf.save({useObjectStreams:false}))
}
async function verify() {
  const a=await generate(), b=await generate()
  assert.ok(a.equals(b),'non-deterministic PDF')
  const target=file('layout.pdf')
  if(!fs.existsSync(target) && process.argv.includes('--create'))fs.writeFileSync(target,a,{flag:'wx'})
  assert.ok(a.equals(fs.readFileSync(target)),'PDF differs from sealed fixture')
  return {...hashes,'layout.pdf':sha(a)}
}
if(require.main===module)verify().then(console.log).catch(err=>{console.error(err);process.exitCode=1})
module.exports=verify
