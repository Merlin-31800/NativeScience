import { test, expect, _electron as electron } from '@playwright/test'
import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync, existsSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'

test('background host attaches the desktop without starting a second host', async () => {
  const root = mkdtempSync(join(tmpdir(),'ns-background-'))
  const cwd = join(root,'project')
  mkdirSync(cwd)
  const entry = fileURLToPath(new URL('../out/main/index.js',import.meta.url))
  const env = {...process.env,NEXUS_TEST_USERDATA:root,NEXUS_HOST_SMOKE:'1',NEXUS_CONFIG_DIR:join(root,'.nexus')}
  const app = await electron.launch({args:[entry,'--native-science-background'],cwd,env})
  try {
    await expect.poll(()=>existsSync(join(root,'workspaces','workspace-catalog.json'))).toBe(true)
    expect(app.windows()).toHaveLength(0)
    const hostPid = () => app.evaluate(async()=> (globalThis as any).__nexusHostTestClient.call('health').then((r:any)=>r.pid))
    const pid = await hostPid()
    const binary = createRequire(import.meta.url)('electron') as string
    const second = spawn(binary,[entry],{env,cwd,stdio:'ignore',windowsHide:true})
    try {
      await expect.poll(()=>second.exitCode).toBe(0)
      const window = await app.firstWindow({timeout:15000})
      await expect.poll(()=>window.evaluate(()=>window.electronAPI.workspaceCatalog?.().then(c=>c.workspaces.length))).toBe(1)
      expect(await hostPid()).toBe(pid)
      await app.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()[0].close())
      await expect.poll(()=>app.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()[0]?.isVisible())).toBe(false)
      expect(await hostPid()).toBe(pid)
    } finally { if (second.exitCode===null) second.kill() }
  } finally {
    await app.evaluate(({app})=>app.quit()).catch(()=>undefined)
    await app.close().catch(()=>undefined)
    rmSync(root,{recursive:true,force:true,maxRetries:10,retryDelay:150})
  }
})
