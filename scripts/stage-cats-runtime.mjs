import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

// Stage a self-contained Cats runtime for packaged Electron builds:
//   <out>/python/python.exe     minimal CPython (stdlib + extension DLLs)
//   <out>/site-packages/        third-party deps copied from the cats venv
//   <out>/cats/                 the cats Python package source
//   <out>/pyproject.toml        package metadata (if present)
//
// Default <out> is <repo>/sidecar/cats-runtime (shipped through
// electron-builder extraResources as resources/cats-runtime). STAGE_OUT_DIR
// overrides the destination (useful for verification without touching the repo).
// CATS_REPO_PATH overrides the read-only upstream checkout path.

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const catsRepo = path.resolve(process.env.CATS_REPO_PATH || 'D:\\workspace\\nexuscode\\cats')
const out = process.env.STAGE_OUT_DIR
  ? path.resolve(process.env.STAGE_OUT_DIR)
  : path.join(repoRoot, 'sidecar', 'cats-runtime')
const venv = path.join(catsRepo, '.venv')

const startedAt = Date.now()
const cfgPath = path.join(venv, 'pyvenv.cfg')
if (!fs.existsSync(cfgPath)) {
  throw new Error(`cats venv missing: ${cfgPath} (set CATS_REPO_PATH to the cats checkout)`)
}
const cfg = fs.readFileSync(cfgPath, 'utf8')
const home = /^home\s*=\s*(.+)$/m.exec(cfg)?.[1]?.trim()
if (!home) throw new Error(`pyvenv.cfg has no home: ${cfgPath}`)
if (!fs.existsSync(path.join(home, 'python.exe'))) {
  throw new Error(`python home from pyvenv.cfg is missing python.exe: ${home}`)
}
const catsPkg = path.join(catsRepo, 'cats')
if (!fs.existsSync(path.join(catsPkg, '__init__.py'))) {
  throw new Error(`cats package missing: ${catsPkg}`)
}

const skip = (source) =>
  !source.includes(`${path.sep}__pycache__`) &&
  !source.endsWith('.pyc') &&
  !source.endsWith('.pyo') &&
  !source.endsWith('.pdb')

fs.rmSync(out, { recursive: true, force: true })
fs.mkdirSync(path.join(out, 'python'), { recursive: true })

// Minimal CPython runtime: launcher, core DLLs, stdlib and extension DLLs.
for (const name of fs.readdirSync(home)) {
  if (/^(python\d*\.dll|pythonw?\.exe|vcruntime140(_1)?\.dll)$/i.test(name)) {
    fs.copyFileSync(path.join(home, name), path.join(out, 'python', name))
  }
}
for (const dir of ['DLLs', 'Lib']) {
  fs.cpSync(path.join(home, dir), path.join(out, 'python', dir), {
    recursive: true,
    filter: (source) => skip(source) && !source.endsWith(`${path.sep}site-packages`),
  })
}

const venvSite = path.join(venv, 'Lib', 'site-packages')
if (!fs.existsSync(venvSite)) throw new Error(`cats venv site-packages missing: ${venvSite}`)
fs.cpSync(venvSite, path.join(out, 'site-packages'), { recursive: true, filter: skip })

fs.cpSync(catsPkg, path.join(out, 'cats'), { recursive: true, filter: skip })
const pyproject = path.join(catsRepo, 'pyproject.toml')
if (fs.existsSync(pyproject)) fs.copyFileSync(pyproject, path.join(out, 'pyproject.toml'))

// Make the staged layout importable without relying on the caller's env:
// the launcher's own Lib/site-packages (created here) gets a .pth that adds
// <out> (so `import cats` works) and <out>/site-packages (fastapi/uvicorn/...).
const stagedPythonSite = path.join(out, 'python', 'Lib', 'site-packages')
fs.mkdirSync(stagedPythonSite, { recursive: true })
fs.writeFileSync(
  path.join(stagedPythonSite, '_cats_runtime.pth'),
  ['../../../site-packages', '../../..', ''].join('\n'),
  'utf8'
)

const python = path.join(out, 'python', 'python.exe')
if (!fs.existsSync(python)) throw new Error(`staged python missing: ${python}`)

// Smoke check from a neutral cwd with a stripped PYTHONPATH to prove the
// staged runtime is self-contained (cats + core web dependencies import).
const smokeCode = [
  'import fastapi, pydantic, uvicorn, cats',
  'from cats.app import create_app',
  'print("cats-runtime-smoke-ok")',
].join('; ')
const childEnv = { ...process.env }
delete childEnv.PYTHONPATH
delete childEnv.PYTHONHOME
const smoke = spawnSync(python, ['-c', smokeCode], {
  cwd: os.tmpdir(),
  env: childEnv,
  encoding: 'utf8',
  timeout: 60_000,
  windowsHide: true,
})
if (smoke.status !== 0 || !String(smoke.stdout).includes('cats-runtime-smoke-ok')) {
  const detail = `${smoke.error ? smoke.error.message : ''}\n${smoke.stdout ?? ''}\n${smoke.stderr ?? ''}`
  throw new Error(`staged cats runtime smoke import failed (exit=${smoke.status}): ${detail}`)
}

function dirSize(dir) {
  let total = 0
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) total += dirSize(full)
    else if (entry.isFile()) total += fs.statSync(full).size
  }
  return total
}

const sizeMb = (dirSize(out) / (1024 * 1024)).toFixed(1)
console.log(`staged cats runtime at ${out} (${sizeMb} MB, ${Date.now() - startedAt}ms)`)