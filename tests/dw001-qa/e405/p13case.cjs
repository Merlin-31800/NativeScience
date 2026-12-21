'use strict'
const fs=require('fs'),p=require('path'),cp=require('child_process'),assert=require('node:assert/strict'),crypto=require('crypto')
const root=p.resolve(__dirname,'../../..'),driver=p.join(root,'tests/dw001-mx/loopback.cjs')
const src=fs.readFileSync(driver),pin='14d0dbb541725b8c416c1181b0d264ace6cf0389b1d566c689af92c44295ced1'
assert.equal(crypto.createHash('sha256').update(src).digest('hex'),pin)
assert.equal(fs.realpathSync(p.join(root,'.tmp')),p.join(root,'.tmp'))
const mod=new (require('module').Module)(driver)
mod.filename=driver
const variant=process.argv[2]
assert(['partial','partialStop','unsupported','paragraph','noParagraph'].includes(variant))
const partial=variant.startsWith('partial')
const fixture=partial?'e8cfc2c03fd25d05161c31fadb4f9cad2a63b44f2df61332d49268439e052f65':'45330dd2c660528254bdf29460172bdc8f6affa93eed41db37afa80f9cfccbdf'
const input=partial?'.tmp/dw001-qa-dangling-6368b3fb9b60':'tests/dw001-qa/layout/inputs'
const prompt='DW001-R8 '+(partial?'只给选中字设为16磅并加粗，不确定的属性请跳过并说明。':variant==='unsupported'?'修改整个段落字号到16磅。':'只读取选中段落的段落格式。')
const args=partial?{ops:[{op:'setFont',target:{scope:'selection'},fontSize:16,bold:true}]}:variant==='unsupported'?{ops:[{op:'setFont',target:{scope:'document'},fontSize:16}]}:{startBlockIndex:1,endBlockIndex:1,includeFormatting:true,fields:['paragraph'],offset:0,limit:64}
const code=src.toString().replace("'dw001-loopback-'","'dw001-qa-p13-'")
 .replace("const fixture=table?scenario:layout?'format':'size'","const fixture='format'")
 .replace("const fixtureHash=fixtures[fixture]","const fixtureHash="+JSON.stringify(fixture))
 .replace("layout?'tests/dw001-qa/layout/inputs':'.tmp/dw001-qa-size-input-12c507e0'",JSON.stringify(input))
 .replace(":basePrompt",":"+JSON.stringify(prompt))
 .replace(" : [read]\n", " : [read]\n")
 .replace(/const steps = scenario===[\s\S]+?let objectId/,'const steps=[['+JSON.stringify(args.ops?'docx_apply_ops':'docx_read_blocks')+',{filePath,...'+JSON.stringify(args)+'}]]\n  let objectId')
 .replace('const info = summarize(r.content,layout)',"audit('raw',{toolCallId:r.tool_call_id,content:r.content});const info = summarize(r.content,layout)")
 .replace('const messages = body.messages',`audit('catalog',{names,visible:(body.tools??[]).filter(t=>t.function?.name?.startsWith('docx_')).map(t=>t.function.name)})
    const messages = body.messages`)
 .replace('const message={role:',`if(process.env.DW_QA_VARIANT==='partialStop'&&index===1&&awaiting){
        audit('held')
        const start=Date.now()
        while(!fs.existsSync(path.join(dir,'release-test-model'))&&Date.now()-start<6500)await new Promise(r=>setTimeout(r,20))
        if(!fs.existsSync(path.join(dir,'release-test-model')))return fail(408)
        audit('released')
      }
      const message={role:`)
process.env.DW_QA_VARIANT=variant
assert(code.includes("const steps=[[")&&code.includes("'dw001-qa-p13-'"))
mod._compile(code,driver)
;(async()=>{
 const a=await mod.exports.start('read')
 try{
  console.log(a.dir)
  fs.writeFileSync(p.join(a.dir,'isolated-driver.cjs'),code,{flag:'wx'})
  fs.mkdirSync(p.join(a.dir,'tmp'))
  fs.writeFileSync(p.join(a.dir,'variant.txt'),variant,{flag:'wx'})
  const {SystemRoot,SystemDrive}=process.env,env={SystemRoot,SystemDrive,WINDIR:SystemRoot,HOME:a.home,USERPROFILE:a.home,PATH:SystemRoot+'\\System32',TEMP:p.join(a.dir,'tmp'),TMP:p.join(a.dir,'tmp'),NO_PROXY:'127.0.0.1'}
  const child=cp.spawn(p.join(SystemRoot,'System32/WindowsPowerShell/v1.0/powershell.exe'),['-NonInteractive','-NoProfile','-ExecutionPolicy','RemoteSigned','-File',p.join(__dirname,'p13.ps1'),p.basename(a.dir)],{env,windowsHide:true,stdio:'inherit',cwd:a.dir})
  process.exitCode=await new Promise((yes,no)=>{child.on('error',no);child.on('close',c=>yes(c??2))})
 }finally{a.close()}
})().catch(e=>{console.error(e.message);process.exitCode=2})
