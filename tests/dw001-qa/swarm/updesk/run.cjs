const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict')
const {build,sha}=require('./build.cjs')
const {chromium}=require('playwright')
const base='https://docs.invalid/'
function setup({name,prompt,args,hash,writerHtml,image,newDoc}) {
  localStorage.setItem('aidocs.showAi','1')
  const stream=new Set()
  const settings={provider:'openai',providers:{openai:{apiKey:'fixture',model:'gpt-4o'}},gskToolsEnabled:false}
  if(name==='analyze_media')settings.media={analysisProvider:'custom',providers:{custom:{baseUrl:'https://offline.invalid/v1',analysisModel:'fixture'}}}
  if(name==='generate_image'&&window.provideImage)settings.media={imageProvider:'custom',providers:{custom:{baseUrl:'https://offline.invalid/v1',imageModel:'fixture'}}}
  const record=window.fixture={turns:[],saves:[],start:performance.now()}
  const idle=()=>()=>{}
  const empty=async()=>[]
  const bool=async()=>false
  const call={id:'fixture-'+name,name,input:args}
  window.desktop={
    getLanguage:async()=>'zh',getTheme:async()=>'light',getDocumentTheme:async()=>'follow',
    onLanguageChanged:idle,listTemplates:empty,listThemes:empty,onThemeChanged:idle,getRecentFiles:empty,getAiSettings:async()=>settings,onAiSettingsChanged:idle,
    aiGskStatus:async()=>({loggedIn:false}),skillsList:empty,
    docPasswordIntentRevision:async()=>0,discardDocPasswordIntents:async()=>{},onLinkSourceMark:idle,onKeyOverridesChanged:idle,getKeyOverrides:async()=>({}),onOpenDocx:idle,onRenamedDocx:idle,onMenuCommand:idle,onPastePlain:idle,onMcpCommand:idle,
    onZoteroRequest:idle,onGskLoginLanded:idle,
    consumeNewBlankDoc:async()=>!!newDoc,consumeAiDocContent:async()=>newDoc||null,consumeHeadlessExport:async()=>null,
    consumePendingOpenDocx:async()=>newDoc?null:({path:'D:/DW001-Fixture/input.docx',name:'input.docx',dataUrl:location.origin+'/input.docx',hash}),
    onAiStream:callback=>{stream.add(callback);return ()=>stream.delete(callback)},
    aiStream:async({requestId,tools,messages})=>{
      const at=performance.now()
      const result=messages.filter(m=>m.role==='tool').flatMap(m=>m.results)
      record.turns.push({requestId,at,tools:tools.map(t=>t.name),result,messages})
      const emit=e=>stream.forEach(f=>f({requestId,...e}))
      if(record.turns.length===1){
        if(!tools.some(t=>t.name===name)||!messages.some(m=>m.role==='user'&&m.text.includes(prompt)))throw Error('unoffered tool or missing prompt')
        emit({type:'tool-call',toolCall:call})
      }else if(name==='write_document'&&record.turns.length===2&&!result.length){
        emit({type:'delta',text:writerHtml||'<p>First result.</p><p>Second result.</p>'})
      }else emit({type:'delta',text:'DW001-RECEIPT'})
      emit({type:'done'})
    },
    aiGenerateImage:window.provideImage,
    createDocument:window.openCreated,
    saveDocxNew:async(file,data)=>{
      await window.saveNewBytes(file,new Uint8Array(data).toBase64())
      record.newSaved=true
      return {ok:true,path:'D:/DW001-Fixture/'+file}
    },
    webSearch:window.searchWeb,imageSearch:window.searchImage,analyzeMedia:window.analyze,
    fetchImage:async url=>{if(!image||!url.startsWith('https://fixture.invalid/'))throw Error('unknown image');return {base64:image}},
    aiStreamCancel:async()=>{record.cancel=true},
    saveDocx:async(file,data,auto)=>{
      const at=performance.now()
      await window.saveBytes(file,new Uint8Array(data).toBase64())
      record.saves.push({file,auto,at,done:performance.now()})
      return {ok:true}
    }
  }
}
async function createDriver(){
  fs.mkdirSync('.tmp/updesk',{recursive:true})
  const {meta,files}=await build()
  const dir=fs.mkdtempSync('.tmp/updesk/run-')
  const write=(file,data)=>fs.writeFileSync(file,JSON.stringify(data,null,2))
  const browser=await chromium.launch({channel:'chrome',headless:true})
  write(path.join(dir,'build.json'),{...meta,browser:browser.version()})
  async function run({name,prompt,args,before,selection,writerHtml,imageBytes,providers={}}){
    assert(/^[a-z_]+$/.test(name))
    const readOnly=/^(read_|get_document_context|list_styles|analyze_media|web_search|image_search|generate_mindmap)/.test(name)
    const out=fs.mkdtempSync(path.join(dir,name+'-'))
    console.log(out)
    let after=before
    const image=imageBytes&&Buffer.from(imageBytes).toString('base64')
    const errors=[],unhandled=[]
    async function host(bytes){
    const page=await browser.newPage({viewport:{width:1440,height:960},locale:'zh-CN',offline:true,serviceWorkers:'block'})
    page.setDefaultTimeout(12000)
    page.on('pageerror',e=>{errors.push(String(e.stack||e));console.log('error',String(e.stack).slice(0,320))})
    page.on('console',m=>{if(m.type()==='error')console.log(m.text().slice(0,240))})
    await page.route('**/*',route=>{
      const url=route.request().url()
      const key=url.startsWith(base)&&url.slice(base.length)
      const file=key==='input.docx'?bytes:({'main.tsx':files['main.js'],'parse-worker.ts':files['parse-worker.js']})[key]||files[key]
      if(!file){unhandled.push(url);return route.abort()}
      const type=({html:'text/html',css:'text/css',tsx:'text/javascript',ts:'text/javascript',ttf:'font/ttf',png:'image/png'})[key.split('.').pop()]||'application/octet-stream'
      return route.fulfill({contentType:type,body:Buffer.from(file)})
    })
    return page
    }
    const page=await host(before)
    let created
    if(name==='create_document')await page.exposeFunction('openCreated',async({type,title,content})=>{
      assert.equal(type,'docx')
      assert.equal(title,args.title)
      assert.equal(content,args.content)
      assert(!created)
      created=await host(null)
      await created.exposeFunction('saveNewBytes',(file,data)=>{
        assert.equal(file,title+'.docx')
        assert.equal(after,before)
        after=Buffer.from(data,'base64')
        fs.writeFileSync(path.join(out,'saved.docx'),after)
      })
      await created.addInitScript(setup,{newDoc:{title,html:content}})
      await created.goto(base+'index.html')
      await created.waitForFunction(()=>window.fixture.newSaved)
      assert.notEqual(before,after)
      await created.screenshot({path:path.join(out,'created.png')})
      return {ok:true,path:'D:/DW001-Fixture/'+title+'.docx'}
    })
    await page.exposeFunction('saveBytes',(file,data)=>{
      assert(!readOnly&&name!=='create_document')
      assert.equal(file,'D:/DW001-Fixture/input.docx')
      after=Buffer.from(data,'base64')
      fs.writeFileSync(path.join(out,'saved.docx'),after)
    })
    if(providers.aiGenerateImage)await page.exposeFunction('provideImage',providers.aiGenerateImage)
    if(providers.webSearch)await page.exposeFunction('searchWeb',providers.webSearch)
    if(providers.imageSearch)await page.exposeFunction('searchImage',providers.imageSearch)
    if(providers.analyzeMedia)await page.addInitScript('window.analyze=('+providers.analyzeMedia.toString()+')')
    await page.addInitScript(setup,{name,prompt,args,hash:sha(before),image,writerHtml})
    try{
      await page.goto(base+'index.html')
      await page.locator('.ProseMirror[contenteditable=true]').first().waitFor()
      const composer=page.locator('.ai-composer textarea:visible').first()
      await page.waitForFunction(()=>document.body.innerText.includes('已打开 input.docx'))
      if(selection){
        await page.locator('.doc-page[contenteditable=true]').first().evaluate((el,s)=>{
          el.focus()
          const view=el.editor?.view
          if(!view)throw Error('editor view not present')
          const a=view.domAtPos(s.anchor??s.from),b=view.domAtPos(s.head??s.to)
          window.getSelection().setBaseAndExtent(a.node,a.offset,b.node,b.offset)
          if(s.text&&window.getSelection().toString()!==s.text)throw Error('selection mismatch')
        },selection)
        await page.waitForFunction(s=>{
          const sel=document.querySelector('.doc-page').editor?.state.selection
          return sel?.anchor===(s.anchor??s.from)&&sel?.head===(s.head??s.to)
        },selection)
      }
      await composer.fill(prompt)
      const source=await page.locator('.doc-page').first().innerText()
      const sent=await page.evaluate(()=>performance.now())
      await composer.press('Enter')
      await page.waitForFunction(()=>window.fixture.turns.some(t=>t.result.length))
      await page.getByText('DW001-RECEIPT',{exact:true}).first().waitFor()
      const visible=await page.evaluate(()=>new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(()=>done(performance.now())))))
      const {turns}=await page.evaluate(()=>window.fixture)
      const final=turns.find(t=>t.result.length)
      const result=final.result[0]
      assert.equal(final.result.length,1)
      assert.equal(result.id,'fixture-'+name)
      assert.equal(result.name,name)
      assert(!result.isError,result.output)
      assert(result.output.trim())
      const body=await page.locator('.doc-page').first().innerText()
      if(created) assert.equal(body,source)
      else if(!readOnly){
        await page.keyboard.press('Control+s')
        await page.waitForFunction(()=>window.fixture.saves.length>0)
        assert(!before.equals(after),'no file change')
      }else assert.equal(body,source,'unexpected read mutation')
      const {saves}=await page.evaluate(()=>window.fixture)
      assert.equal(saves.length,readOnly||created?0:1)
      let reopenedBody
      if(!readOnly){
        const copy=fs.readFileSync(path.join(out,'saved.docx'))
        assert.deepEqual(copy,after)
        const again=await host(copy)
        try{
          await again.addInitScript(setup,{hash:sha(copy)})
          await again.goto(base+'index.html')
          await again.waitForFunction(()=>document.body.innerText.includes('已打开 input.docx'))
          reopenedBody=await again.locator('.doc-page').first().innerText()
          assert.equal(await again.evaluate(()=>window.fixture.saves.length),0)
          await again.screenshot({path:path.join(out,'reopened.png')})
        }finally{await again.close()}
      }
      assert.deepEqual(errors,[])
      assert.deepEqual(unhandled,[])
      const info={name,reopenedBody,output:result.output,source,body,sent,visibleMs:visible-sent,receiptMs:final.at-sent,save:saves[0],input:sha(before),saved:sha(after),out}
      write(path.join(out,'summary.json'),info)
      return {...info,after}
    } finally{
      const debug=await page.evaluate(()=>({record:window.fixture,body:document.body.innerText.slice(-1400),inputs:[...document.querySelectorAll('textarea,[contenteditable=true]')].map(x=>[x.className,x.placeholder,x.innerText?.slice(0,60)])}))

      write(path.join(out,'result.json'),{debug,errors,unhandled})
      await page.screenshot({path:path.join(out,'screen.png')})
      await created?.close()
      await page.close()
    }
  }
  return {run,close:()=>browser.close(),dir}
}
module.exports={createDriver}
if(require.main===module)(async()=>{
  const driver=await createDriver()
  try{
    const before=fs.readFileSync(process.argv[2])
    const tests=[
      {name:'read_blocks',prompt:'请读取中间段',args:{startBlockIndex:1,endBlockIndex:1}},
      {name:'insert_content',prompt:'请在中间段后插入测试',args:{afterBlockIndex:1,html:'<p>Inserted</p>'}},
    ]
    for(const test of tests){
      const r=await driver.run({...test,before})
      if(test.name==='read_blocks')assert.equal(r.output,'<p><strong>middle</strong></p>')
      else assert.deepEqual(r.body.split(/\s+/),['left','middle','Inserted','right'])
      console.log(r.name,r.output,r.visibleMs)
    }
  }finally{await driver.close()}
})().catch(e=>{console.error(e);process.exitCode=1})