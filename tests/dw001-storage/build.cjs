const { buildSync } = require('esbuild'),
  fs = require('fs'),
  path = require('path')
const story = process.argv.includes('--wr4')
const name = 'h' + Date.now(),
  parent = path.resolve('.tmp/dw001-storage-7527048a-wr4'),
  dir = path.join(parent, name)
fs.mkdirSync(path.join(dir, 'profile'), { recursive: true })
fs.writeFileSync(path.join(parent, 'current'), name)
if (story) fs.writeFileSync(path.join(dir, 'wr4'), '1')
const opts = {
  bundle: true,
  tsconfig: 'tsconfig.node.json',
  define: { 'process.env.NODE_ENV': '"production"' },
}
buildSync({
  ...opts,
  entryPoints: ['tests/dw001-storage/hidden.ts'],
  platform: 'node',
  packages: 'external',
  outfile: dir + '/host.cjs',
})
buildSync({
  ...opts,
  entryPoints: ['src/preload/index.ts'],
  platform: 'node',
  external: ['electron'],
  outfile: dir + '/preload.cjs',
})
buildSync({
  ...opts,
  entryPoints: ['tests/dw001-storage/editor.ts'],
  platform: 'browser',
  external: ['fs/promises', 'path'],
  outfile: dir + '/ui.js',
})
fs.writeFileSync(
  dir + '/index.html',
  '<!doctype html><meta charset=utf-8><button>Save</button><div id="editor"></div><script src="ui.js"></script>',
)
