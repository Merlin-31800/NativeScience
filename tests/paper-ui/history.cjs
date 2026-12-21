const fs = require('node:fs'),
  path = require('node:path'),
  assert = require('node:assert/strict')
const hash = (file) => require('node:crypto').createHash('sha256').update(fs.readFileSync(file)).digest('hex')
const folder = 'private-paper-v1'
const sample = 'sample.pdf'
const rows = process.argv.includes('--rows')
const third = rows || process.argv.includes('--from3')
const repeat = (third && !rows) || process.argv.includes('--repeat')
const original = path.resolve(
  '.tmp/pr001-front-9db7d541',
  rows ? 'test11' : third ? 'test28' : repeat ? 'test26' : 'test3',
)
const delay = (ms) => new Promise((r) => setTimeout(r, ms))
exports.prepare = (user, lib) => {
  const source = path.join(original, 'library', sample)
  assert.equal(
    hash(source),
    rows
      ? '381876c2b6de32704b1600b180023b5d69dc85df78cae977017479cb1342b34f'
      : third
        ? '590a7a8ae676b2b2eb7e12b51e9cf0f82d2225a45961dd426e22a0577a9cbb3c'
        : repeat
          ? '1fdc2471ddb1cbce08957bc291a3163fdc8c76f8eea44b4eb2788dc4f32f158a'
          : 'f735371830e40464f35d2282051a19662162a9d8bb0f117d967b270442e3750f',
  )
  for (const name of [sample, 'other.pdf']) fs.copyFileSync(source, path.join(lib, name))
  fs.cpSync(path.join(original, folder), path.join(user, folder), { recursive: true })
}
exports.check = async ({ js, wait, log, user, events, control }) => {
  const dir = path.join(user, folder, fs.readdirSync(path.join(user, folder))[0])
  const files = fs.readdirSync(dir)
  const stamp = () => files.map((f) => hash(path.join(dir, f)))
  const before = stamp()
  const old = JSON.parse(
    fs.readFileSync(
      path.join(
        dir,
        files.find((f) => f.endsWith('snapshot')),
      ),
    ),
  )
  const note = JSON.parse(
    fs
      .readFileSync(
        path.join(
          dir,
          files.find((f) => f.endsWith('jsonl')),
        ),
        'utf8',
      )
      .trim()
      .split('\n')[0],
  ).event.note
  assert.equal(old.layout, third ? 'native3' : 'native2')
  assert.equal(old.raw, 'A11')
  assert.equal(note.body, 'fixture')
  const click = async (s) => {
    await wait(s)
    await js(s + '.click()')
  }
  const open = async (name = 'sample') => {
    const row = `$('[data-testid="library-entry-${name}.pdf"]')`
    await wait(row)
    await js(row + ".dispatchEvent(new MouseEvent('dblclick',{bubbles:true}))")
    await wait("$('.pr-hit')")
    await click("btn('笔记')")
    await wait("!btn('正在读取…')&&btn('刷新')")
    await delay(160)
  }
  const close = async () => {
    await click("$('.pr-root header button')")
    await wait("!$('.pr-root')")
    await delay(120)
  }
  await open()
  await wait("$('.pr-history details')")
  await click("$('.pr-history summary')")
  if (rows) {
    const first = "document.querySelectorAll('.pr-old > button')[0]"
    const second = "document.querySelectorAll('.pr-old > button')[1]"
    assert.equal(await js("document.querySelectorAll('.pr-old').length"), 6)
    await click(first)
    await wait("$('.pr-review pre')")
    const a = await js("$('.pr-review pre:last-of-type').textContent")
    control.lag = 'readHistory'
    await click(first)
    await wait("$('.pr-review')?.innerText.includes('正在')")
    for (let i = 0; i < 50 && control.lag; i++) await delay(10)
    assert(!control.lag)
    assert(!(await js("!!$('.pr-review pre')")))
    await click(second)
    await wait("$('.pr-review pre')")
    const b = await js("$('.pr-review pre:last-of-type').textContent")
    assert.notEqual(a, b)
    await delay(620)
    assert.equal(await js("$('.pr-review pre:last-of-type').textContent"), b)
    assert(await js("document.querySelectorAll('.pr-old')[1].contains($('.pr-review'))"))
    control.restrict = true
    await click(first)
    await wait("$('.pr-review')?.innerText.includes('限制访问')")
    assert(await js("!$('.pr-review pre')&&!btn('使用当前选区重绑')"))
    assert.deepEqual(stamp(), before)
    const writes = events.filter((e) => ['ask', 'resolve', 'copy', 'rebind', 'saveNote'].includes(e.op)).length
    assert.equal(writes, 0)
    log('switched history rows', { a, b, delay: 500, restricted: true, writes })
    await close()
    return
  }
  await click("btn('核对旧笔记')")
  await wait("$('.pr-review')?.innerText.includes('未核验')")
  assert(await js("$('.pr-review').innerText.includes('不可见的文字')&&btn('使用当前选区重绑').disabled"))
  assert(
    await js(
      "(()=>{const e=new Event('copy',{bubbles:true,cancelable:true});$('.pr-review pre').dispatchEvent(e);return e.defaultPrevented})()",
    ),
  )
  const history = await js(
    `(()=>{let h=$('.pr-history');return {id:h.textContent.includes('${note.noteId.slice(0, 10)}'),quote:h.textContent.includes('A11'),body:h.textContent.includes('fixture'),page:h.textContent.includes('第 1 页'),auto:!!$('.pr-flash')}})()`,
  )
  log(old.layout + ' history', { history, old: old.layout, revision: old.revision.slice(0, 10) })
  assert(history.id && !history.auto && history.body && history.quote && history.page)
  assert(await js("!$('.pr-review .pr-ref')&&!btn('复制')&&!btn('放入 Chat')"))
  fs.writeFileSync(
    path.join(user, 'history.png'),
    (await require('electron').BrowserWindow.getAllWindows()[0].webContents.capturePage()).toPNG(),
  )
  assert(!events.some((e) => e.op === 'resolve' || e.op === 'copy' || e.op === 'ask'))
  assert(await js("$('.pr-history details').innerText.includes('原句可能重复')"))
  control.expire = true
  await click("btn('核对旧笔记')")
  await wait("$('.pr-review')?.innerText.includes('失效')")
  assert(await js("!$('.pr-review pre')&&!btn('使用当前选区重绑')"))
  await click("btn('核对旧笔记')")
  await wait("$('.pr-review')?.innerText.includes('未核验')")
  const begin = async () => {
    if (repeat) await click(`$('nav button[aria-label="第 2 页"]')`)
    await click(repeat ? `$('[data-page="1"] .pr-hit')` : "$('.pr-hit')")
    await wait("$('.pr-preview')")
    await click("btn('使用当前选区重绑')")
    await wait("$('.pr-compose textarea')")
    assert.equal(await js("$('.pr-compose textarea').value"), '')
  }
  await begin()
  await click("btn('放弃')")
  assert.deepEqual(stamp(), before)
  assert(!events.some((e) => e.op === 'rebind'))
  await click("btn('核对旧笔记')")
  await wait("$('.pr-review')?.innerText.includes('未核验')")
  await begin()
  await js(
    `(()=>{let t=$('.pr-compose textarea');Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(t,'confirmed');t.dispatchEvent(new Event('input',{bubbles:true}))})()`,
  )
  await click("btn('确认重绑并保存')")
  await wait("$('.pr-history article')?.innerText.includes('confirmed')")
  await close()
  await open()
  await wait("$('.pr-history article')?.innerText.includes('confirmed')")
  assert(await js("$('.pr-history article').innerText.includes('A11')"))
  control.fault = 'resolve'
  await click("$('.pr-history article button')")
  await wait("$('.pr-toast')?.innerText.includes('歧义')")
  assert(!(await js("!!$('.pr-flash')")))
  await click("$('.pr-history article button')")
  await wait("$('.pr-flash')")
  const page = await js("$('.pr-flash').closest('.pr-sheet').dataset.page")
  assert.equal(page, repeat ? '1' : '0')
  log('confirmed destination', { repeat, page0: Number(page) })
  await close()
  await open('other')
  assert(await js("!$('.pr-history article')&&!$('.pr-history details')"))
  assert.deepEqual(stamp(), before)
  log(old.layout + ' preservation', {
    oldHashes: before,
    rebind: events.filter((e) => e.op === 'rebind').length,
    otherEmpty: true,
  })
  await close()
}
