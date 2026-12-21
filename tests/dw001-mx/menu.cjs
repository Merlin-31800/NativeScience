// Integration slice. Extract the actual host functions to avoid booting the desktop.
// Menu.popup is intercepted, so no physical menu or input is involved.
const path=require('node:path')
const fs=require('node:fs')
const assert=require('node:assert/strict')
const hash=f=>require('node:crypto').createHash('sha256').update(fs.readFileSync(f)).digest('hex')
if(process.env.ELECTRON_RUN_AS_NODE==='1'){
  const dir=fs.mkdtempSync(path.resolve('.tmp/dw001-menu-'))
  console.log(dir)
  const ts=require('typescript'), build=require('esbuild').buildSync
  const file='src/main/index.ts'
  const ast=ts.createSourceFile(file,fs.readFileSync(file,'utf8'),ts.ScriptTarget.Latest,true)
  const slice=ast.statements.filter(s=>ts.isFunctionDeclaration(s)&&['hasWritingSession','registerWritingMenu','requestTransition'].includes(s.name?.text))
  assert.equal(slice.length,3)
  const product=build({stdin:{contents:`
    import {Menu,ipcMain,app} from 'electron'
    import {basename} from 'node:path'
    import {writingMenuState,writingRecentFiles,registerDocxIpc,guardDocxTransition,recordRecentFile} from './src/main/docx/docxIpc'
    export {recordRecentFile}
    import {DOCX_WRITING_CHANNELS} from './src/shared/docxWriting'
    export {guardDocxTransition}
    export function install(mainWindow,root,agentHost) {
      let currentWorkspaceId='w',currentWorkspace=root,quitting=false,transitionPending=false,activationRevision=0
      let shutdownStarted=false,revokes=0
      const revokeWriting=()=>revokes++
      const logger={error(){throw new Error('transition threw')}}
      ${slice.map(s=>s.getText(ast)).join('\n')}
      registerDocxIpc(()=>mainWindow,()=>({root,workspaceId:currentWorkspaceId}))
      registerWritingMenu()
      return {hasWritingSession,switch:()=>activationRevision++,requestTransition,revokes:()=>revokes}
    }`,resolveDir:process.cwd(),loader:'ts'},format:'esm',platform:'node',packages:'external',bundle:true,metafile:true,
    banner:{js:"import { createRequire as mxRequire } from 'node:module';const require=mxRequire(import.meta.url);"},outfile:path.join(dir,'menu.mjs')})
  const preload=build({entryPoints:['src/preload/index.ts'],bundle:true,platform:'node',external:['electron'],metafile:true,outfile:path.join(dir,'preload.cjs')})
  const files=Object.keys({...product.metafile.inputs,...preload.metafile.inputs,[file]:true}).filter(f=>fs.existsSync(f))
  fs.writeFileSync(path.join(dir,'inputs.json'),JSON.stringify(Object.fromEntries(files.map(f=>[f,hash(f)])),null,2))
  const env={...process.env,DW_MENU:dir}
  delete env.ELECTRON_RUN_AS_NODE
  const r=require('node:child_process').spawnSync(process.execPath,[__filename],{env,windowsHide:true,timeout:30000,encoding:'utf8'})
  fs.writeFileSync(path.join(dir,'log.txt'),String(r.stdout)+String(r.stderr))
  if(r.status!==0)console.error(r.error,r.stderr)
  assert.equal(r.status,0)
  console.log(fs.readFileSync(path.join(dir,'result.json'),'utf8'))
}else{
  const {app,BrowserWindow,Menu,session,dialog}=require('electron')
  const dir=process.env.DW_MENU
  for(const k of ['userData','sessionData','crashDumps'])app.setPath(k,dir)
  app.disableHardwareAcceleration()
  async function check(){
    await app.whenReady()
    session.defaultSession.webRequest.onBeforeRequest((r,cb)=>cb({cancel:!r.url.startsWith('file:')}))
    const mod=await import(require('node:url').pathToFileURL(path.join(dir,'menu.mjs')).href)
    const win=new BrowserWindow({show:false,webPreferences:{preload:path.join(dir,'preload.cjs'),contextIsolation:true,sandbox:false}})
    let menu
    Menu.prototype.popup=function(o){assert.equal(o.window,win);menu=this}
    const state={sessionWorkspaces:{s:'w',other:'b'},workspaces:[{id:'w',path:dir,projectId:'p'}],projects:[{id:'p'}]}
    const api=mod.install(win,dir,{ensureStarted:async()=>{},call:async method=>{assert.equal(method,'workspace.catalog');return state}})
    assert.equal(await api.hasWritingSession('s'),true)
    for(const id of ['other','constructor','','missing'])assert.equal(await api.hasWritingSession(id),false)
    state.projects[0].archivedAt=1
    assert.equal(await api.hasWritingSession('s'),false)
    delete state.projects[0].archivedAt
    const pending=api.hasWritingSession('s')
    api.switch()
    assert.equal(await pending,false)
    const file=path.join(dir,'case.docx')
    fs.copyFileSync('tests/dw001-qa/shared/repeat.docx',file)
    const before=hash(file)
    fs.writeFileSync(path.join(dir,'blank.html'),'<!doctype html><title>test</title>')
    await win.loadFile(path.join(dir,'blank.html'))
    const js=s=>win.webContents.executeJavaScript(s)
    await js(`
      window.trace=[]
      window.w=desktop.docxWriting
      desktop.onMenuCommand(()=>trace.push('removed'))()
      desktop.onTeardown(()=>trace.push('removed'))()
      desktop.onMenuCommand((cmd,arg)=>trace.push(arg ? [cmd,arg] : cmd))
      desktop.onTeardown(()=>trace.push('teardown'))
      window.dirty=true
      window.checks=0
      window.saves=0
      window.saved=false
      desktop.onCloseCheck(()=>{checks++;desktop.reportCloseCheck({dirty,autoSave:false})})
      desktop.onCloseSaveRequest(()=>{saves++;desktop.reportCloseSaveResult(saved)})
      window.pop=(section,doc,dirty=false,canSelectData=true)=>w.menu({section,doc,dirty,canSelectData})
      void 0`)
    const enabled=()=>menu.items.map(i=>i.enabled)
    assert.equal((await js("pop('file',null)")).ok,true)
    assert.deepEqual(enabled().slice(5),Array(8).fill(false))
    assert.equal(menu.items[3].submenu.items[0].enabled,false)
    const recent=()=>menu.items[3].submenu.items
    const popup=()=>js("pop('file',doc)")
    const ready=await js(`(async()=>{
      const opened=await w.open({mode:'path',path:${JSON.stringify(file)},requestId:'open',workspaceId:'w',sessionId:'s'})
      if(!opened.ok)return opened
      window.doc={requestId:'r',ref:opened.ref,grantId:opened.grantId}
      return w.activate({...doc,action:'activate'})
    })()`)
    assert.equal(ready.ok,true,ready.code)
    assert.equal((await js("pop('file',null)")).ok,false)
    assert.equal((await js("pop('file',{...doc,grantId:'bad'})")).ok,false)
    assert.equal((await js("pop('file',doc,true)")).ok,true)
    assert.deepEqual(enabled().slice(5),[true,true,true,false,false,true,true,true])
    assert.equal(menu.items[10].checked,false)
    assert.equal((await js("w.menu({section:'file',doc,dirty:false,canSelectData:false,readOnlyRecommended:'yes'})")).ok,false)
    assert.equal((await js("w.menu({section:'file',doc,dirty:false,canSelectData:false,readOnlyRecommended:true})")).ok,true)
    assert.equal(menu.items[10].checked,true)
    const first=path.join(dir,'one','same.docx'),second=path.join(dir,'two','same.docx')
    mod.recordRecentFile(second)
    mod.recordRecentFile(first)
    mod.recordRecentFile(path.resolve(dir,'..','outside.docx'))
    await popup()
    assert.deepEqual(recent().slice(0,2).map(i=>i.label),['same.docx','same.docx'])
    assert.deepEqual(await js('desktop.getRecentFiles()'),[first,second,file])
    const stale=recent()[0]
    await popup()
    stale.click()
    recent()[1].click()
    recent()[1].click()
    await popup()
    const expired=recent()[1]
    for(let i=0;i<12;i++)mod.recordRecentFile(path.join(dir,i+'.docx'))
    expired.click()
    await popup()
    assert.equal(recent().length,12) // 10 files, separator, More
    recent().at(-1).click()
    await popup()
    const lateSave=menu.items[6]
    assert.equal((await js("w.activate({...doc,action:'view'})")).ok,true)
    lateSave.click()
    await popup()
    assert.deepEqual(enabled().slice(5),[true,false,false,false,false,false,false,true])
    assert.equal((await js("w.activate({...doc,action:'edit'})")).ok,true)
    for(const n of [0,1,2,5,6,7,8,9,10,11,12]){
      await popup()
      assert.equal(menu.items[n].enabled,true)
      menu.items[n].click()
      menu.items[n].click()
    }
    await js("pop('edit',doc,false,false)")
    assert.deepEqual(enabled(),[false])
    await js("pop('edit',doc)")
    assert.deepEqual(enabled(),[true])
    menu.items[0].click()
    await js("pop('edit',doc)")
    api.switch()
    menu.items[0].click()
    // Never present a native dialog or actually reload. Exercise the production
    // host guard against real preload responses and the current storage owner.
    let prompts=0,reloads=0
    const choices=[1,0,0]
    dialog.showMessageBox=async owner=>{
      assert.equal(owner,win)
      prompts++
      return {response:choices.shift()}
    }
    win.webContents.reload=()=>{reloads++}
    await Promise.all([api.requestTransition('reload'),api.requestTransition('reload')])
    assert.equal(prompts,1)
    assert.equal((await popup()).ok,true)
    await api.requestTransition('reload') // incomplete receipt
    assert.equal((await popup()).ok,true)
    await js('saved=true')
    await api.requestTransition('reload') // new dirty input after save
    assert.equal((await popup()).ok,true)
    assert.deepEqual([api.revokes(),reloads,prompts],[0,0,3])
    await js('dirty=false')
    await Promise.all([api.requestTransition('reload'),api.requestTransition('reload')])
    const transition=await js('({checks,saves})')
    assert.deepEqual(transition,{checks:5,saves:2})
    assert.deepEqual([api.revokes(),reloads],[1,1])
    assert.equal((await popup()).ok,false)
    const trace=await js('trace')
    assert.deepEqual(trace,[['open-path',second],'open','new','file-new-from-template','open','file-close','save','save-as','file-move','file-rename','file-always-read-only','file-reduce-size','file-properties','edit-select-data','teardown'])
    assert.equal(hash(file),before)
    assert.equal(win.isVisible(),false)
    fs.writeFileSync(path.join(dir,'result.json'),JSON.stringify({trace,transition,prompts,reloads,revokes:api.revokes(),before,after:hash(file),visible:win.isVisible(),version:process.versions.electron}))
    win.destroy()
  }
  check().then(()=>app.exit(0),e=>{console.error(e);app.exit(1)})
}
