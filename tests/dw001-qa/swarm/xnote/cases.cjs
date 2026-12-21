const test = require('../notedesk/cases.cjs').find(t => t.name === 'edit_note')
const { kind, ...args } = test.args
module.exports = { test, edits: [
  { key: 'ambiguous', args, reject: true, prompt: '将注释 1 中的 seed 换成 updated。', reason: /pass kind/ },
  { key: 'absent', args: { ...test.args, find: 'absent' }, reject: true,
    prompt: '将尾注 1 中不存在的 absent 换成 updated。', reason: /does not contain/ },
  { key: 'endnote', args: test.args, reject: false, prompt: test.prompt },
] }
