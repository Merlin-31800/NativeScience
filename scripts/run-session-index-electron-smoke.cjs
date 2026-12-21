const { app, utilityProcess } = require('electron')
const { mkdtempSync, rmSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { join, resolve, sep, basename } = require('node:path')

const root = mkdtempSync(join(tmpdir(), 'nexus-native-index-smoke-'))
app.setPath('userData', join(root, 'electron-user-data'))
let child
let finished = false
function finish(code, result) {
  if (finished) return
  finished = true
  clearTimeout(timeout)
  if (result) console.log(JSON.stringify(result))
  child?.kill()
  // All data belongs to the fresh fixture directory created above.
  setTimeout(() => {
    const target = resolve(root)
    if (target.startsWith(resolve(tmpdir()) + sep) && basename(target).startsWith('nexus-native-index-smoke-')) rmSync(target, { recursive: true, force: true })
    app.exit(code)
  }, 150)
}
const timeout = setTimeout(() => finish(1, { ok: false, error: 'UtilityProcess SQLite fixture timed out' }), 25000)
app.whenReady().then(() => {
  const entry = resolve(process.argv[2] || 'node_modules/.cache/session-index-smoke.mjs')
  child = utilityProcess.fork(entry, [], { serviceName: 'Nexus SQLite Smoke', stdio: 'pipe',
    env: { ...process.env, NEXUS_INDEX_SMOKE_ROOT: root } })
  child.stdout?.on('data', (data) => process.stdout.write(data))
  child.stderr?.on('data', (data) => process.stderr.write(data))
  child.on('message', (result) => finish(result.ok ? 0 : 1, result))
  child.on('exit', (code) => { if (!finished) finish(1, { ok: false, error: `UtilityProcess exited early (${code})` }) })
}).catch((error) => finish(1, { ok: false, error: error.stack }))
