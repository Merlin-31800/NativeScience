import { spawn, execFile } from 'node:child_process'
import { createRequire } from 'node:module'
import { mkdtemp, readFile, mkdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
const root = path.resolve(import.meta.dirname, '..')
const require = createRequire(import.meta.url)
const dir = await mkdtemp(path.join(tmpdir(), 'nexus-host-'))
const report = path.join(dir, 'report.json')
const executable = process.argv[2] || require('electron')
const args = process.argv[2] ? [] : [path.join(root, 'out/main/index.js')]
const env = { ...process.env, NEXUS_TEST_USERDATA: dir, NEXUS_CONFIG_DIR: path.join(dir, '.nexus'), NEXUS_HOST_SMOKE: '1', NEXUS_HOST_SMOKE_REPORT: report }
delete env.ELECTRON_RUN_AS_NODE
const child = spawn(executable, args, { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
let output = ''
child.stdout.on('data', d => { output += String(d) })
child.stderr.on('data', d => { output += String(d) })
const timeout = setTimeout(() => execFile('taskkill', ['/pid', String(child.pid), '/t', '/f'], { windowsHide: true }, () => {}), process.env.NEXUS_DEPLOYED_HOST_SMOKE === '1' ? 300000 : 120000)
const code = await new Promise((resolve, reject) => { child.on('error', reject); child.on('exit', resolve) })
clearTimeout(timeout)
await mkdir(path.join(root, 'docs/agent-host/evidence'), { recursive: true })
const name = process.argv[3] || 'development'
await writeFile(path.join(root, `docs/agent-host/evidence/${name}.log`), output)
try {
  const result = JSON.parse(await readFile(report, 'utf8'))
  await writeFile(path.join(root, `docs/agent-host/evidence/${name}.json`), JSON.stringify(result, null, 2))
  console.log(JSON.stringify({ ...result, report }, null, 2))
  if (code !== 0 || !result.passed) process.exitCode = 1
} catch (error) { console.error(output.slice(-6000), error); process.exitCode = 1 }
