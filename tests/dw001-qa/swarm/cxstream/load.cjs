const fs = require('node:fs')
const { buildSync } = require('esbuild')
const { join, resolve } = require('node:path')
const tmp = resolve('.tmp/cxstream')
fs.mkdirSync(tmp, { recursive: true })
const file = join(fs.mkdtempSync(join(tmp, 'run-')), 'provider.cjs')
buildSync({
  entryPoints: ['src/packages/ai-provider/codex-app-server.ts'],
  outfile: file,
  bundle: true,
  platform: 'node',
  format: 'cjs',
})
const provider = require(file)
module.exports = provider
