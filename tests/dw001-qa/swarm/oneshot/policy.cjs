const test = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')
const { buildSync } = require('esbuild')
const js = buildSync({
  entryPoints: ['src/main/agent/permissions/PermissionEngine.ts'],
  write: false,
  bundle: true,
  platform: 'node',
  format: 'cjs',
}).outputFiles[0].text
const target = {}
require('node:vm').compileFunction(js, ['module', 'require', '__dirname'])(
  target,
  require,
  __dirname,
)
const { PermissionEngine } = target.exports

test('ordinary manuscript images reuse workspace read access only', () => {
  const fs = require('node:fs')
  const base = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'native-pictures-'))
  const root = path.join(base, 'workspace')
  fs.mkdirSync(root)
  const file = path.join(root, 'plate.png')
  fs.writeFileSync(file, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aZ0cAAAAASUVORK5CYII=', 'base64'))
  fs.copyFileSync(file, path.join(base, 'external.png'))
  const check = (name, rules = [], mode = 'ask') => {
    const engine = new PermissionEngine({ rules })
    engine.setWorkspaceRoot(root)
    return engine.evaluate('view_image', { path: name }, mode).behavior
  }
  assert.equal(check('plate.png'), 'allow')
  assert.equal(check(file), 'allow')
  assert.equal(check('plate.png', [], 'plan'), 'deny')
  assert.equal(check('../external.png'), 'ask')
  assert.equal(check(path.join(base, 'external.png')), 'ask')
  assert.equal(check('absent.png'), 'ask')
  assert.equal(check('plate.png', [{source:'session', ruleStr:'Read', behavior:'deny'}]), 'ask')
  assert.equal(check('plate.png', [{source:'session', ruleStr:'view_image', behavior:'ask'}]), 'ask')
  assert.equal(check('plate.png', [{source:'session', ruleStr:'view_image', behavior:'deny'}]), 'deny')
  fs.linkSync(file, path.join(root,'alias.png'))
  assert.equal(check('alias.png'), 'ask')
})

test('discovery is read-only, independent of permission to invoke', () => {
  const engine = new PermissionEngine()
  assert.equal(
    engine.evaluate('tool_search', { query: 'select:docx_export_pdf' })
      .behavior,
    'allow',
  )
  assert.equal(engine.evaluate('unknown', {}).requiresApproval, true)
  assert.equal(engine.evaluate('docx_export_pdf', {}, 'plan').behavior, 'deny')
  engine.setSessionReadOnly(true)
  assert.equal(
    engine.evaluate('docx_export_pdf', {}, 'bypass').behavior,
    'deny',
  )
})

test('PDF edit checks the destination path', () => {
  const root = path.resolve('.tmp', 'synthetic')
  const engine = new PermissionEngine({
    codex: {
      approvalPolicy: 'on-request',
      sandboxMode: 'workspace-write',
      writableRoots: [root],
    },
  })
  engine.setWorkspaceRoot(root)
  const check = (outputPath) =>
    engine.evaluate('docx_export_pdf', {
      filePath: path.join(root, 'x.docx'),
      outputPath,
    })
  assert.equal(check(path.join(root, 'out.pdf')).behavior, 'allow')
  assert.notEqual(check(path.resolve('../outside.pdf')).behavior, 'allow')
})
