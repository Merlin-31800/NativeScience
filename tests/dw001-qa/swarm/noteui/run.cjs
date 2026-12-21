// From the worktree root: node tests/dw001-qa/swarm/noteui/run.cjs
const { execFileSync } = require('node:child_process')
const { resolve, join } = require('node:path')
const fs = require('node:fs')
const assert = require('node:assert/strict')
const { makeFixture } = require('../notes.cjs')
async function main() {
  const base = resolve('.tmp/noteui')
  fs.mkdirSync(base, { recursive: true })
  const root = fs.mkdtempSync(join(base, 'run-'))
  console.log(root)
  const data = await makeFixture()
  fs.writeFileSync(join(root, 'story.docx'), data, { flag: 'wx' })
  function check(path = '') {
    execFileSync(
      process.execPath,
      ['node_modules/vitest/vitest.mjs', 'run', '--config', join(__dirname, 'vitest.config.mjs')],
      {
        env: { ...process.env, DW_TOOLS_DIR: root, NOTE_REOPEN: path },
        stdio: 'inherit',
      },
    )
  }
  check()
  const live = require(join(root, 'live.json'))
  check(live.path)
  await require('./pair.cjs')(root, data, live)
  assert.notEqual(live.pid, require(join(root, 'cold.json')).pid)
}
main().catch((e) => {
  console.error(e)
  process.exitCode = 1
})
