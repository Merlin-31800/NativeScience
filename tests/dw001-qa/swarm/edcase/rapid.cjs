'use strict'
// Same real two-step test, but no screenshot fence before the second model response.
// Only assert the final scene, physical writes, undo/redo and cold reopen in this mode.
const fs = require('fs'),
  path = require('path'),
  file = path.join(__dirname, 'run.cjs')
const source = fs.readFileSync(file, 'utf8')
require('node:assert/strict').equal(
  require('node:crypto').createHash('sha256').update(source).digest('hex'),
  'e52bfaadfac83b5f78cec7de62a623273c9d549a42acca6ded522eecd86d1770',
)
const src = source
  .replace('index === 1 && awaiting', 'false')
  .replace(
    "fs.readFileSync(path.join(__dirname, 'ui.txt'), 'utf8')",
    "fs.readFileSync(path.join(__dirname, 'ui.txt'), 'utf8').replace('await poll(1)','')",
  )
  .replace('of [1, 2]', 'of [2]')
  .replace(
    "sha(fs.readFileSync(path.join(dir, 'version-1.docx')))",
    'draft.sha',
  )
  .replace(
    'assert.notEqual(versions[0].sha256, versions[1].sha256)',
    'assert.notEqual(versions[0].sha256, draft.sha)',
  )
  .replace(
    'offline scripted model, native desktop and editor',
    'rapid ungated second call with final state and history checks only',
  )
  .replace("'report.json'", "'ungated-report.json'")
require('vm').compileFunction(src, ['require', '__dirname'], {
  filename: file,
})(require, __dirname)
