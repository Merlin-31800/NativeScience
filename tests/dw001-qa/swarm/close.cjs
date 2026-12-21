'use strict'
// Run from the project root. The real upstream and local TS functions execute
// with fake Electron dialogs, save results, layout and document bindings.
// No window, filesystem save, real browser interaction or model is involved.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const crypto = require('node:crypto')
const ts = require('typescript')
const es = require('esbuild')
const read = path => fs.readFileSync(path, 'utf8')
const word = 'src/renderer/src/components/word/'
const workspace = 'src/renderer/src/workspace/'
const upstream = read('.tmp/dw001-upstream-0688a850/source/apps/docs/src/main/docs-main.ts')
assert.equal(crypto.createHash('sha256').update(upstream).digest('hex'),
  '04785b379ff5ed55b22b3328f609d89ebc358652cc4321af823de4a09314ea55')

// Extract actual declarations, not copies of guard or precedence logic.
function declarations(source, names) {
  const ast = ts.createSourceFile('input.tsx', source, ts.ScriptTarget.Latest, true)
  const wanted = new Set(names.split(' '))
  const code = []
  function visit(n) {
    if ((ts.isVariableDeclaration(n) || ts.isFunctionDeclaration(n)) && wanted.delete(n.name?.getText())) {
      code.push((ts.isVariableDeclaration(n) ? 'const ' : '') + n.getText().replace(/^export /,'') + ';')
      return
    }
    ts.forEachChild(n, visit)
  }
  visit(ast)
  assert.deepEqual([...wanted], [])
  return code.join('\n')
}
function span(source, from, until) {
  const at = source.indexOf(from), end = source.indexOf(until, at+from.length)
  assert(at >= 0 && end > at, from)
  return source.slice(at,end)
}
function compile(deps, source) {
  const code = es.transformSync(source, { loader:'ts', target:'es2022' }).code
  return new Function(...Object.keys(deps), code)(...Object.values(deps))
}
const upstreamCode = declarations(upstream, 'performDocsClose') + '\nreturn performDocsClose'
const main = read('src/main/docx/docxIpc.ts')
const app = read(word+'App.tsx')
const pane = read(workspace+'pane-content/WordPane.tsx')
const closeTabInLayout = compile({}, declarations(read(workspace+'layout-model.ts'),
  'collectAllPanes mapPane findPaneById findTab countVisiblePanes closePaneInLayout closeTabInLayout')+
  '\nreturn closeTabInLayout')
const localCode = [
  declarations(read('src/shared/docxWriting.ts'), 'DOCX_WRITING_CHANNELS'),
  'const channels = DOCX_WRITING_CHANNELS',
  declarations(main, 'sender tabPrompts transitions'),
  span(main, 'ipcMain.handle(channels.confirmClose', 'ipcMain.handle(channels.activate'),
  'const preload = {' + span(read('src/preload/index.ts'), 'confirmClose: input =>', 'model: input =>') + '}',
  declarations(read(word+'editor/story-revisions.ts'), 'sameVersion'),
  declarations(read(word+'file-actions.ts'),
    'fresh writing uid pendingInput state sameRef getWritingRef getWritingGrant docRequest readyToRelease canLeaveWriting releaseWriting'),
  declarations(read(workspace+'wordHost.tsx'),
    'captureOwner bridge hasUnsavedWordChanges ownsWordDocument requestWordTabClose releaseOwner'),
  declarations(app, 'blocked reportsUnsaved closeWriting requestTabClose'),
  'function guard(tabId) {'+span(pane,'const check = () => {','closeGuards.set(tabId, check)')+'return check()}',
  'return {preload, guard, requestTabClose, closeWriting, reportsUnsaved}'
].join('\n')

const ref = current => ({current})
function environment(options = {}) {
  const events = [], prompts = []
  const status = { closed:false, dirty:!options.clean, active:'A', allowed:true, released:false }
  const editor = {isEditable:true,state:{doc:{}},view:{composing:options.composing},
    setEditable(enabled){this.isEditable = enabled}}
  const ctx = {doc:{filePath:options.blank ? null : 'synthetic.docx'}, editor,
    saveIncompleteRef:ref(false),saveInFlightRef:ref(false),pendingInput:()=>editor.view.composing}
  const binding = {grantId:'g1',body:editor.state.doc,detach(){status.released=true},
    ref:{docId:'one',workspaceId:'workspace',sessionId:'session',revision:2,sideRevision:1,generation:1,diskHash:'old'}}
  const wc = {id:3,mainFrame:{}}, win = {webContents:wc,isDestroyed:()=>false}
  const ev = {sender:wc, senderFrame:options.wrongSender ? {} : wc.mainFrame}
  const handlers = new Map()
  const window = {desktop:{docxWriting:{
    async recovery(q) {
      assert.equal(q.action,'discard')
      events.push('discard')
      if(options.lateEdit) editor.state.doc = {}
      return {ok:!options.recoveryFailure}
    },
    async activate(q) {
      assert.equal(q.action, 'release')
      assert.equal(binding.grantId,q.grantId)
      assert.equal(binding.ref.revision,q.ref.revision)
      return {ok:!options.releaseFailure}
    }
  }}}
  const save = async () => {
    events.push('save')
    if(options.saveFailure || (options.firstFails && events.filter(e=>e==='save').length===1)) return false
    status.dirty = false
    binding.grantId='g2'
    binding.ref.diskHash='saved'
    if(options.editAfterSave) status.dirty=true
    return true
  }
  const dialog = {async showMessageBox(parent, message) {
    assert.equal(parent,win)
    prompts.push(message)
    events.push('prompt')
    if(options.revoke) status.allowed=false
    if(options.edit) editor.state.doc={}
    if(options.renew) binding.grantId='another'
    if(options.rebind) binding.ref.generation++
    if(options.switch) status.active='B'
    if(options.error) throw Error('dialog error')
    return {response:options.response}
  }}
  return {window, save, events, prompts, status, editor, ctx, binding, win, ev, handlers, dialog}
}
function upstreamCase(o) {
  const env=environment(o)
  const invoke=compile({
    closeState:{query:async()=>({dirty:env.status.dirty,autoSave:o.autoSave && !o.blank,filePath:env.ctx.doc.filePath})},
    requestRendererSave:env.save,clearRecoveryCopy:()=>env.events.push('discard'),
    tm:key=>upstream.match(new RegExp('\\b'+key+": '([^']*)'"))[1], dialog:env.dialog
  }, upstreamCode)
  return async()=>{env.status.closed=await invoke(env.win,env.win);return env}
}
function localCase(o) {
  const env=environment(o)
  const {win,ev,handlers,status,ctx,binding,editor,window}=env
  const activeContainer={isConnected:true},hostEl={parentElement:activeContainer}
  const inflight=[]
  const tabs=[{tabId:'A'},{tabId:'B'}]
  if(o.lastPane) tabs.pop()
  const layout={layoutKey:'L',layout:{root:{kind:'pane',pane:{id:'pane',tabs,focusedTabId:'A'}}},closeTab(id){
    assert.equal(id,'A')
    assert.equal(status.active,'A')
    assert.ok(status.released)
    assert.equal(api.guard(id),true)
    assert.deepEqual(closeTabInLayout(layout,id).layout.root.pane.tabs,[{tabId:'B'}])
    status.closed=true
    return true
  }}
  const api=compile({
    crypto,window,activeContainer,hostEl,documentOwner:'A',documentLayoutKey:'L',request:1,closePending:null,closeTabInLayout,
    activeWordTab:()=>({tabId:status.active}), useLayoutStore:{getState:()=>layout},hideWordHost(){},
    fileCtxRef:ref(ctx),openToken:ref(0),liveFlags:ref({}),modeBusy:ref(false),fileBusy:ref(false),
    restoring:ref(false),terminal:ref(false),unknownSave:ref(null),releasing:ref(false),tabClosing:ref(false),
    bindings:new WeakMap([[editor,binding]]),unbindWriting:ref(null),useCallback:f=>f,autoSave:o.autoSave,
    clearReleasedEditor(){ctx.doc=null},filePrompt:null,sideKey:()=>0,isDocDirty:()=>status.dirty,
    isPhasedContentPending:()=>false, save:env.save, setStatus:code=>{status.error=code},
    dialog:env.dialog,app:{getLocale:()=>'zh-CN'},getMainWindow:()=>win,fail:code=>{throw Error(code)},
    store:{menu:(wc,q)=>wc===3 && q.grantId===binding.grantId && status.allowed},
    ipcMain:{handle:(channel,fn)=>handlers.set(channel,fn)},
    ipcRenderer:{invoke:(channel,q)=>handlers.get(channel)(ev,q)},
    t:x=>x,showToast:()=>{status.toast=true}
  },localCode)
  Object.assign(window.desktop.docxWriting,api.preload)
  window.__aidocs={hasUnsavedChanges:api.reportsUnsaved,releaseDocument:()=>api.closeWriting(),
    requestTabClose:()=>{const job=api.requestTabClose();inflight.push(job);return job}}
  return async()=>{
    assert.equal(api.guard('B'),true,'unrelated tab')
    if(o.clean) await api.requestTabClose()
    else {
      assert.equal(api.guard('A'),false)
      if(o.repeat) assert.equal(api.guard('A'),false)
      await Promise.all(inflight)
    }
    assert.equal(status.released,status.closed)
    if(!status.closed) {
      assert.ok(ctx.doc && editor.isEditable)
      assert.ok(status.dirty)
    }
    return env
  }
}

async function run() {
  const timings = { upstream:[],local:[] }
  async function measure(key, action){
    const start=performance.now()
    const result=await action()
    timings[key].push(performance.now()-start)
    return result
  }
  const paired=[
    [{clean:true},true],[{response:2},false],[{response:1},true],[{response:0},true],
    [{response:0,saveFailure:true},false],[{autoSave:true},true],
    [{autoSave:true,firstFails:true,response:0},true],[{autoSave:true,blank:true,response:2},false]
  ]
  for(const [options,expected] of paired) {
    const a=await measure('upstream',upstreamCase(options)), b=await measure('local',localCase(options))
    assert.equal(a.status.closed,expected)
    assert.equal(b.status.closed,expected)
    assert.deepEqual(b.events,a.events)
    assert.deepEqual(b.prompts,a.prompts)
    assert.equal(b.status.error,undefined)
  }
  const retained=['renew','revoke','edit','rebind','switch','error','recoveryFailure','lateEdit','releaseFailure','wrongSender','composing','lastPane']
  for(const name of retained) {
    const r=await localCase({response:1,[name]:true})()
    assert.equal(r.status.closed,false,name)
    if(!['recoveryFailure','lateEdit','releaseFailure'].includes(name)) assert.ok(!r.events.includes('discard'),name)
  }
  const pending=await localCase({response:0,editAfterSave:true})()
  assert.equal(pending.status.closed,false)
  const repeated=await localCase({response:0,repeat:true})()
  assert.deepEqual(repeated.events,['prompt','save'])
  assert.equal(repeated.status.closed,true)
  console.log(JSON.stringify({paired:paired.length,extra:retained.length+2,timingsMs:timings}))
}
run().catch(err=>{console.error(err);process.exitCode=1})
