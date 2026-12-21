import { EventEmitter } from 'node:events'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { BrowserWindow, WebContents, WebFrameMain, IpcMainInvokeEvent } from 'electron'
import { registerSourceFileIpc } from '../../src/main/workspaces/sourceFileIpc'

const handlers = vi.hoisted(() => new Map<string, (event:IpcMainInvokeEvent, input:unknown) => Promise<unknown>>())
vi.mock('electron', ()=>({ ipcMain: { handle:(name:string, fn:never) => handlers.set(name,fn) }}))

let workspace:string
let sender:WebContents
let event:IpcMainInvokeEvent
const send = vi.fn()
const git = vi.hoisted(()=>({desktopStatus: vi.fn(), desktopDiff:vi.fn()}))
const mutate = vi.hoisted(() => vi.fn())
vi.mock('../../src/main/workspaces/gitMutationService', () => ({
  GitMutationService: class { mutate = mutate }
}))
vi.mock('../../src/main/remote/WorkspaceGitService',()=>({WorkspaceGitService:class {
  desktopStatus = git.desktopStatus
  desktopDiff = git.desktopDiff
}}))
let workspaceId: string | undefined
const invoke = (channel:string, input:unknown) => handlers.get('source-file:' + channel)!(event,input)
beforeEach(async()=>{
  await mkdir(resolve('.tmp'),{recursive:true})
  workspace = await mkdtemp(resolve('.tmp/source-ipc-'))
  vi.stubEnv('ELECTRON_RENDERER_URL','http://localhost:5173')
  const mainFrame = { url: 'http://localhost:5173/' } as WebFrameMain
  sender = Object.assign(new EventEmitter(),{mainFrame, isDestroyed:()=>false, send}) as unknown as WebContents
  event = { sender, senderFrame:mainFrame } as IpcMainInvokeEvent
  const win = {isDestroyed:()=>false,webContents:sender} as BrowserWindow
  workspaceId = 'A'
  registerSourceFileIpc(()=>win,()=>workspace,()=>workspaceId)
})
afterEach(async()=>{
  sender.emit('destroyed')
  await rm(workspace,{recursive:true,force:true})
  handlers.clear()
  vi.unstubAllEnvs()
  vi.clearAllMocks()
})

it('allows only the current main frame, directory, workspace and comparison mode to read Git', async()=>{
  const input = {workspace,workspaceId:'A',mode:'base',base:'topic'}
  git.desktopStatus.mockResolvedValue({changes:[],branch:'work'})
  const result = await invoke('git-status',input)
  expect(result).toMatchObject({ok:true,value:{branch:'work'}})
  expect(git.desktopStatus).toHaveBeenCalledWith({workspace},'base','topic')
  for(const denied of [{workspaceId:'B'},{workspace:resolve(workspace,'..')},{mode:'arbitrary'},{workspaceId:undefined}]) {
    expect(await invoke('git-status',{...input,...denied})).toMatchObject({ok:false})
  }
  event = {...event,senderFrame:{url:sender.mainFrame.url} as WebFrameMain}
  expect(await invoke('git-status',input)).toEqual({ok:false,error:'FORBIDDEN'})
  expect(git.desktopStatus).toHaveBeenCalledTimes(1)
})

it('sends only a versioned path to Git and refuses a stale reply even for same-path workspace switches', async()=>{
  const change = {path:'notes/a.md',area:'working',version:'a'.repeat(64)}
  git.desktopDiff.mockImplementationOnce(async()=>{workspaceId='B';return {patch:'private'}})
  const input = {workspace,workspaceId:'A',mode:'uncommitted', ...change}
  expect(await invoke('git-diff', input)).toEqual({ok:false,error:'FORBIDDEN'})
  expect(git.desktopDiff).toHaveBeenCalledWith({workspace,...change},'uncommitted',undefined)
  expect(await invoke('git-diff',{...input,workspaceId:'B',path:'../secret.txt'})).toMatchObject({ok:false})
  expect(git.desktopDiff).toHaveBeenCalledTimes(1)
})

it('only accepts scoped, versioned Git mutations from the active main frame', async()=>{
  const input = {workspace,workspaceId:'A',action:'restore',change:{path:'src/a.ts',area:'working',version:'a'.repeat(64)}}
  mutate.mockResolvedValue({})
  expect(await invoke('git-mutate',input)).toEqual({ok:true,value:{}})
  expect(mutate).toHaveBeenCalledWith(input,expect.any(Function))
  for (const extra of [{workspaceId:'B'}, {workspace:'different'}, {action:'push'}, {force:true},
    {change:{...input.change,path:'../outside'}},{change:{...input.change,version:''}},
    {action:'commit',message:'oops',staged:[]}, {change:{...input.change,area:'untracked'}}]) {
    expect(await invoke('git-mutate',{...input,...extra})).toMatchObject({ok:false})
  }
  const {senderFrame}=event
  event={...event,senderFrame:{url:sender.mainFrame.url} as WebFrameMain}
  expect(await invoke('git-mutate',input)).toEqual({ok:false,error:'FORBIDDEN'})
  event={...event,senderFrame}
  expect(mutate).toHaveBeenCalledTimes(1)
  mutate.mockImplementationOnce(async (_input,verify)=>{ workspaceId='B'; verify(); return {} })
  expect(await invoke('git-mutate',input)).toEqual({ok:false,error:'FORBIDDEN'})
})

it('exposes no write to child frames, other windows, or a navigated renderer',async()=>{
  const input = {workspace,path:'test.md',baseline:null,content:'new'}
  const forbidden = {ok:false,error:'FORBIDDEN'}
  event = {...event, senderFrame:{url:sender.mainFrame.url} as WebFrameMain}
  expect(await invoke('save',input)).toEqual(forbidden)
  event = {...event,senderFrame:sender.mainFrame,sender:{} as WebContents}
  expect(await invoke('save',input)).toEqual(forbidden)
  event = {...event,sender}
  Object.assign(sender.mainFrame,{url:'https://other.test/'})
  expect(await invoke('save',input)).toEqual(forbidden)
  Object.assign(sender.mainFrame,{url:'http://localhost:5173/'})
  expect(await invoke('save',input)).toMatchObject({ok:true,value:{content:'new'}})
})

it('emits one active directory event with no file contents and releases the subscription on renderer navigation',async()=>{
  const target = {workspace,path:''}
  await invoke('watch',{id:'old',target})
  await invoke('watch',{id:'new',target})
  await invoke('unwatch','old')
  await writeFile(join(workspace,'one.txt'),'private')
  await vi.waitFor(()=>expect(send).toHaveBeenCalledWith('source-file:changed','new'),{timeout:2500})
  expect(send).not.toHaveBeenCalledWith('source-file:changed','old')
  expect(sender.listenerCount('destroyed')).toBe(1)
  sender.emit('did-start-navigation',{isMainFrame:false,isSameDocument:false})
  expect(sender.listenerCount('destroyed')).toBe(1)
  sender.emit('did-start-navigation',{isMainFrame:true,isSameDocument:false})
  expect(sender.listenerCount('destroyed')).toBe(0)
})
