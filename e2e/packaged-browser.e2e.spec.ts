import { test, expect, _electron as electron } from '@playwright/test'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const packagedExe = join(process.cwd(), 'release', 'win-unpacked', 'NEXUS-AGENT.exe')

test('packaged app starts the bundled sidecar', async () => {
  test.skip(!existsSync(packagedExe), 'packaged app not built')

  const userDataDir = mkdtempSync(join(tmpdir(), 'nexus-packaged-ud-'))
  const workspaceDir = mkdtempSync(join(tmpdir(), 'nexus-packaged-ws-'))
  const app = await electron.launch({
    executablePath: packagedExe,
    cwd: workspaceDir,
    env: { ...process.env, NEXUS_TEST_USERDATA: userDataDir },
  })

  try {
    const win = await app.firstWindow()
    await win.waitForLoadState('domcontentloaded')
    await win.waitForTimeout(2500)

    const state = await win.evaluate(() => ((window as any).electronAPI)?.browser?.state())
    expect(state).toBeTruthy()
    expect((state as any).error ?? '').toBe('')
  } finally {
    await app.close().catch(() => undefined)
    rmSync(userDataDir, { recursive: true, force: true })
    rmSync(workspaceDir, { recursive: true, force: true })
  }
})
