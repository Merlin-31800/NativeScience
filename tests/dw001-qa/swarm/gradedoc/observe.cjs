// Passive, bounded disk observer. Run alongside the real foreground app, never backfill versions.
const fs = require('node:fs')
const path = require('node:path')
const { createHash } = require('node:crypto')
const { strict: assert } = require('node:assert')
const sha = bytes => createHash('sha256').update(bytes).digest('hex')
const base = path.resolve(__dirname, '../../../../../oneshot/.tmp')
const root = path.resolve(process.argv[2] || '.')
const original = path.join(root, 'workspace', '终稿.docx')

function safeFile(f) {
  const stat = fs.lstatSync(f)
  assert(!path.relative(f, fs.realpathSync.native(f)) && stat.isFile() && stat.nlink === 1)
  return stat
}
function start() {
  assert(!path.relative(base, path.dirname(root)) && /^dw001-loopback-[a-z0-9]{6}$/i.test(path.basename(root)))
  const launch = path.join(root, 'launch.json'), observation = path.join(root, 'process-observation.json')
  safeFile(launch)
  safeFile(observation)
  const info = JSON.parse(fs.readFileSync(launch))
  const hash = sha(fs.readFileSync(observation))
  const proof = require('./pBboGX.process.json')
  assert.equal(hash, proof.observationSha256)
  assert.equal(info.orig['draft.docx'], sha(fs.readFileSync(path.join(__dirname,'../onedata/draft.docx'))))
  assert.equal(info.filePath, path.join(root, 'workspace', 'size.docx'))
  const dir = path.resolve(__dirname,'../../../../.tmp/gradedoc-observation')
  fs.mkdirSync(dir, { recursive: true })
  assert(!path.relative(dir, fs.realpathSync.native(dir)))
  const output = path.join(dir, hash + '.jsonl')
  const emit = (data, flag = 'a') => fs.writeFileSync(output, JSON.stringify({at:Date.now(),...data})+'\n', {flag})
  emit({event:'begin', observationSha256:hash, launchSha256:sha(fs.readFileSync(launch))},'wx')
  console.log(output)
  let prev, count = 0, missed = 0, terminal
  const deadline = Date.now() + 30 * 60000
  const timer = setInterval(() => {
    try {
      const s = safeFile(original)
      if (s.size > 0 && s.size < 100*1024*1024 && (!prev || prev.size !== s.size || prev.mtimeMs !== s.mtimeMs || prev.ino !== s.ino)) {
        const bytes = fs.readFileSync(original)
        const after = safeFile(original)
        if (bytes.length === s.size && bytes.readUInt32LE() === 0x04034b50 && after.mtimeMs === s.mtimeMs &&
            after.ino === s.ino && after.size === s.size) {
          const digest = sha(bytes)
          if (digest !== prev?.digest) {
            emit({event:'version', sha256:digest, bytes:s.size, modifiedMs:s.mtimeMs})
            count++
          }
          prev = {size:s.size, mtimeMs:s.mtimeMs, ino:s.ino, digest}
        }
      }
    } catch (e) { if (e?.code !== 'ENOENT' || prev) missed++ }
    if (fs.existsSync(path.join(root, 'result.json'))) terminal ??= Date.now()
    if (Date.now() >= deadline || (terminal && Date.now() - terminal > 5000)) {
      clearInterval(timer)
      emit({event:'end', count, missed})
      console.log({count, missed})
    }
  },350)
}
try { start() } catch { console.error('Isolated version observer could not start. Existing logs are retained.'); process.exitCode = 1 }
