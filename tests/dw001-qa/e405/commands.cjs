// Integration slice. Extract the actual host functions to avoid booting the desktop.
// Menu.popup is intercepted, so no physical menu or input is involved.
const path=require('node:path')
const fs=require('node:fs')
const assert=require('node:assert/strict')
const hash=f=>require('node:crypto').createHash('sha256').update(fs.readFileSync(f)).digest('hex')

const q=path.resolve('../dw001-mx-3a85edbe/PAIR3'),dir=path.resolve('commands')
const manifest=JSON.parse(fs.readFileSync(path.resolve('../dw001-menu-NY2jEf/inputs.json'),'utf8').replace(/^\uFEFF/,''))
assert.equal(Object.keys(manifest).length,66)
for(const [f,h] of Object.entries(manifest))assert.equal(hash(path.join(q,f)),h)
fs.mkdirSync(dir)
  const ts=require('typescript'), build=require('esbuild').buildSync
  const file='src/main/index.ts'
  const ast=ts.createSourceFile(file,fs.readFileSync(path.join(q,file),'utf8'),ts.ScriptTarget.Latest,true)
  const slice=ast.statements.filter(s=>ts.isFunctionDeclaration(s)&&['hasWritingSession','registerWritingMenu'].includes(s.name?.text))
  assert.equal(slice.length,2)
  const product=build({absWorkingDir:q,stdin:{contents:`
    import {Menu,ipcMain} from 'electron'
    import {basename} from 'node:path'
    import {writingMenuState,writingRecentFiles,registerDocxIpc,guardDocxTransition,recordRecentFile} from './src/main/docx/docxIpc'
    export {recordRecentFile}
    import {DOCX_WRITING_CHANNELS} from './src/shared/docxWriting'
    export {guardDocxTransition}
    export function install(mainWindow,root,agentHost) {
      let currentWorkspaceId='w',currentWorkspace=root,quitting=false,transitionPending=false,activationRevision=0
      ${slice.map(s=>s.getText(ast)).join('\n')}
      registerDocxIpc(()=>mainWindow,()=>({root,workspaceId:currentWorkspaceId}))
      registerWritingMenu()
      return {hasWritingSession,switch:()=>activationRevision++}
    }`,resolveDir:q,loader:'ts'},format:'esm',platform:'node',packages:'external',bundle:true,metafile:true,
    banner:{js:"import { createRequire as mxRequire } from 'node:module';const require=mxRequire(import.meta.url);"},outfile:path.join(dir,'menu.mjs')})
  const preload=build({absWorkingDir:q,entryPoints:['src/preload/index.ts'],bundle:true,platform:'node',external:['electron'],metafile:true,outfile:path.join(dir,'preload.cjs')})
  const files=Object.keys({...product.metafile.inputs,...preload.metafile.inputs,[file]:true}).filter(f=>fs.existsSync(path.join(q,f)))

assert.deepEqual(files.sort(),Object.keys(manifest).sort())
for(const [f,h] of Object.entries(manifest))assert.equal(hash(path.join(q,f)),h)
const out={files:Object.fromEntries(['menu.mjs','preload.cjs'].map(f=>[f,hash(path.join(dir,f))])),inputs:manifest}
fs.writeFileSync(path.join(dir,'manifest.json'),JSON.stringify(out,null,2))
console.log(out.files)
