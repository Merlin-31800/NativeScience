import { spawn } from 'node:child_process'
import { createRequire } from 'node:module'
import { writeFile } from 'node:fs/promises'
const require = createRequire(import.meta.url)
const env = { ...process.env }
delete env.ELECTRON_RUN_AS_NODE
const child = spawn(require('electron'), ['scripts/run-session-index-electron-smoke.cjs'], { env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
let output = ''
child.stdout.on('data', value => { output += value })
child.stderr.on('data', value => { output += value })
const code = await new Promise((resolve, reject) => { child.on('error', reject); child.on('exit', resolve) })
await writeFile('docs/agent-host/evidence/sqlite-native.log', output)
console.log(output.trim())
process.exitCode = Number(code)
