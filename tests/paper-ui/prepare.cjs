// Run in Electron's Node mode from project root; seal the harness beside a fresh build.
const fs = require('node:fs'),
  path = require('node:path'),
  crypto = require('node:crypto')
const dir = path.resolve(process.argv[2])
if (!dir.startsWith(path.resolve('.tmp') + path.sep) || fs.existsSync(path.join(dir, 'probe')))
  throw Error('Use a new isolated build')
const probe = path.join(dir, 'probe')
fs.mkdirSync(probe)
for (const name of ['run.cjs', 'prepare.cjs', 'exercise.cjs', 'extra.cjs', 'focus.cjs', 'history.cjs'])
  fs.copyFileSync(path.join(__dirname, name), path.join(probe, name))
require('esbuild').buildSync({
  stdin: {
    contents:
      "export {registerPaperIPC} from './src/main/paperReader/ipc';export {LibraryService} from './src/main/library/LibraryService';export {registerLibraryIpc} from './src/main/library/libraryIpc'",
    resolveDir: process.cwd(),
  },
  tsconfig: 'tsconfig.node.json',
  bundle: true,
  platform: 'node',
  format: 'cjs',
  external: ['electron'],
  outfile: path.join(probe, 'ipc.cjs'),
})
const files = {}
function scan(p) {
  for (const x of fs.readdirSync(p, { withFileTypes: true })) {
    const f = path.join(p, x.name)
    if (x.isDirectory()) scan(f)
    else files[path.relative(dir, f)] = crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex')
  }
}
scan(dir)
fs.writeFileSync(path.join(dir, 'seal.json'), JSON.stringify(files, null, 2))
