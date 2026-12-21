import fs from 'node:fs'
import path from 'node:path'

const root = path.resolve('sidecar')
const out = path.join(root, 'runtime')
const venv = path.join(root, '.venv')
const cfg = fs.readFileSync(path.join(venv, 'pyvenv.cfg'), 'utf8')
const home = /^home\s*=\s*(.+)$/m.exec(cfg)?.[1]?.trim()
if (!home) throw new Error('pyvenv.cfg has no home')

const skip = (source) =>
  !source.includes(`${path.sep}__pycache__`) &&
  !source.endsWith('.pyc') &&
  !source.endsWith('.pyo') &&
  !source.endsWith('.pdb')

fs.rmSync(out, { recursive: true, force: true })
fs.mkdirSync(path.join(out, 'python'), { recursive: true })

// Minimal CPython runtime: stdlib, extension DLLs and the launcher.
for (const name of fs.readdirSync(home)) {
  if (/^(python(3\.dll|312\.dll)?|pythonw?\.exe|vcruntime140(_1)?\.dll)$/i.test(name)) {
    fs.copyFileSync(path.join(home, name), path.join(out, 'python', name))
  }
}
for (const dir of ['DLLs', 'Lib']) {
  fs.cpSync(path.join(home, dir), path.join(out, 'python', dir), {
    recursive: true,
    filter: (source) => skip(source) && !source.endsWith(`${path.sep}site-packages`),
  })
}

const site = path.join(venv, 'Lib', 'site-packages')
fs.cpSync(site, path.join(out, 'site-packages'), {
  recursive: true,
  filter: (source) => skip(source) && !source.endsWith('_editable_impl_nexus_browser_service.pth'),
})

fs.cpSync(path.join(root, 'src'), path.join(out, 'src'), { recursive: true, filter: skip })

const python = path.join(out, 'python', 'python.exe')
if (!fs.existsSync(python)) throw new Error(`staged python missing: ${python}`)
console.log(`staged sidecar runtime at ${out}`)
