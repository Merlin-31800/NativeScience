const path = require('node:path'),
  fs = require('node:fs'),
  assert = require('node:assert/strict')
const { app } = require('electron')
const delay = (ms) => new Promise((r) => setTimeout(r, ms))
exports.samples = async (lib) => {
  const { make, text, pdf } = require(path.resolve('tests/pr001-qa/gold.cjs'))
  make(lib)
  fs.writeFileSync(
    path.join(lib, 'long.pdf'),
    pdf(
      Array.from({ length: 30 }, (_, i) => [text(45, 720, 'Page ' + (i + 1) + ' result') + text(45, 80, 'tail')]),
    ),
  )
  fs.writeFileSync(path.join(lib, 'read.txt'), 'fixture text')
}
exports.bench = async ({ js, wait, events, log }) => {
  const memory = () => app.getAppMetrics().reduce((n, p) => n + p.memory.workingSetSize, 0) / 1024
  const runs = []
  for (let i = 0; i < 20; i++) {
    const first = events.length,
      start = performance.now(),
      before = await js('window.paintCount||0')
    await js(
      `$('[data-testid="library-entry-sample.pdf"]').dispatchEvent(new MouseEvent('dblclick',{bubbles:true}))`,
    )
    await wait("$('.pr-sheet img')?.naturalWidth")
    const loaded = performance.now() - start
    await delay(150)
    const rss = memory()
    await js("$('.pr-hit').click()")
    await wait("$('.pr-preview')")
    await js("btn('放入 Chat').click()")
    await wait("$('.pr-compose pre')")
    const chat = performance.now(),
      paint = await js('paintCount')
    await js("btn('发送').click()")
    await wait("$('.pr-ref')")
    const response = performance.now() - chat
    const commits = await js('paintCount')
    await js("$('.pr-root header button').click()")
    await wait("!$('.pr-root')")
    await delay(450)
    const memoryByType = app.getAppMetrics().map((p) => [p.type, p.memory.workingSetSize / 1024])
    const req = events.slice(first).filter((e) => e.op)
    runs.push({
      memoryByType,
      loaded,
      response,
      commits: commits - before,
      chatCommits: commits - paint,
      requests: req.length,
      errors: req.filter((e) => e.status !== 'ok').map((e) => e.status),
      rss,
      after: memory(),
    })
  }
  log('bench', { runs })
  assert(runs.every((x) => x.chatCommits === 0))
}
exports.run = async ({ win, js, wait, events, log, user, control, open, close, key, click, snap, ops, drag }) => {
  const wc = win.webContents
  const named = (t) => click("btn('" + t + "')")
  const input = async (val) => {
    await js(
      `(()=>{let el=$('aside textarea');Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(el,${JSON.stringify(val)});el.dispatchEvent(new Event('input',{bubbles:true}))})()`,
    )
  }
  const coord = async (x, y, n = 0) =>
    js(
      `(()=>{let r=$('[data-page="${n}"]').getBoundingClientRect();return [r.x+r.width*${x},r.y+r.height*${y}]})()`,
    )
  const origin = async (name) => {
    await js(`$('[data-testid="library-entry-${name}.pdf"]').focus()`)
    await key('Enter')
  }
  await origin('fake')
  await wait("$('.pr-root').innerText.includes('损坏')||$('.pr-root').innerText.includes('权限')")
  await named('返回资料库')
  await wait("!$('.pr-root')")
  await origin('denied')
  await wait("$('.pr-root input')")
  await js("$('.pr-root input').value='wrong';btn('解锁').click()")
  await wait("$('.pr-root input')&&$('.pr-root').innerText.includes('错误')")
  await js("$('.pr-root input').value='qa-reader';btn('解锁').click()")
  await wait("$('.pr-sheet img')")
  assert(await js("!$('.pr-hit')&&!$('.pr-root aside')&&!btn('框选')"))
  log('restricted', { open: ops('open') })
  await close()
  await open('scan')
  const touch = (type, point) =>
    wc.debugger.sendCommand('Input.dispatchTouchEvent', {
      type,
      touchPoints: point ? [{ x: point[0], y: point[1], id: 1 }] : [],
    })
  await touch('touchStart', await coord(0.48, 0.63))
  await touch('touchMove', await coord(0.17, 0.52))
  await touch('touchEnd')
  await wait("btn('添加手记')")
  assert(await js("!btn('复制')&&!btn('放入 Chat')&&$('.pr-preview').innerText.includes('视觉模型未配置')"))
  await snap('region')
  await named('添加手记')
  await wait("$('.pr-compose textarea')")
  await input('note-area')
  control.save = true
  await named('保存')
  await wait("btn('重试')")
  assert(await js("$('.pr-compose textarea').value==='note-area'&&!$('.pr-history article')"))
  await named('重试')
  await wait("$('.pr-history article')")
  await close()
  await open('scan')
  await named('笔记')
  await wait("$('.pr-history article button')")
  assert.equal(await js("document.querySelectorAll('.pr-history article').length"), 1)
  await click("$('.pr-history article button')")
  await wait("$('.pr-flash')")
  const area = await js(
    `(()=>{const b=$('.pr-flash').getBoundingClientRect(),s=$('.pr-sheet').getBoundingClientRect();return [(b.x-s.x)/s.width,(b.y-s.y)/s.height,b.width/s.width,b.height/s.height]})()`,
  )
  assert(area.every((v, i) => Math.abs(v - [0.17, 0.52, 0.31, 0.11][i]) < 0.003))
  log('touch and reopen', { area })
  await click("$('.pr-history article button')")
  await delay(200)
  await click("$('.pr-history article button')")
  await delay(1300)
  assert.equal(await js("getComputedStyle($('.pr-flash')).opacity"), '1')
  await delay(400)
  const opacity = await js("Number(getComputedStyle($('.pr-flash')).opacity)")
  assert(opacity > 0 && opacity < 1)
  await wait("!$('.pr-flash')")
  log('fade', { opacity })
  await click("$('.pr-history article button')")
  await wait("$('.pr-flash')")
  await wc.debugger.sendCommand('Input.dispatchMouseEvent', {
    type: 'mouseWheel',
    x: 500,
    y: 410,
    deltaX: 0,
    deltaY: 110,
  })
  await wait("!$('.pr-flash')")
  await named('Chat')
  await named('整篇速读')
  await wait("$('.pr-history article')")
  assert(await js("!$('.pr-ref')&&$('.pr-history').innerText.includes('没有可核验证据')"))
  await close()
  fs.copyFileSync(path.join(user, 'library', 'sample.pdf'), path.join(user, 'library', 'scan.pdf'))
  await open('scan')
  await named('笔记')
  await wait("$('.pr-history details')")
  assert(await js("!$('.pr-history article')&&!$('.pr-flash')"))
  await click("$('.pr-hit')")
  await wait("$('.pr-preview')")
  await click("$('.pr-history summary')")
  await named('核对旧笔记')
  await wait("$('.pr-review')?.innerText.includes('文件内容已变化')")
  assert(!(await js("$('.pr-review').innerText.includes('note-area')")))
  await named('使用当前选区重绑')
  await input('new edition')
  await named('确认重绑并保存')
  await wait("$('.pr-history article')")
  log('rebind', { count: ops('rebind') })
  await close()
  await open('blind')
  await click('$(\'nav button[aria-label="第 2 页"]\')')
  await wait(`$('[data-page="1"] img')`)
  await delay(120)
  await drag(await coord(37 / 600, 115 / 800, 1), await coord(82 / 600, 175 / 800, 1))
  await wait("$('.pr-preview pre')")
  const west = await js("$('.pr-preview pre').textContent")
  log('third column', { west })
  assert.equal(west, 'WEST0\nWEST1\nWEST2')
  await click("$('.pr-preview button[aria-label=清除选择]')")
  await click('$(\'nav button[aria-label="第 3 页"]\')')
  await wait(`$('[data-page="2"] img')`)
  await delay(120)
  const cell = await coord(0.46, 0.405, 2)
  await drag(cell, cell)
  await named('整表')
  await wait("$('.pr-preview pre')?.innerText.includes('Birch')")
  await named('放入 Chat')
  await input('17 时差值？')
  await named('发送')
  await wait("$('.pr-history article')")
  assert.equal(await js("document.querySelectorAll('.pr-ref').length"), 2)
  await click("$('.pr-ref')")
  await click("document.querySelectorAll('.pr-ref')[1]")
  await wait("$('.pr-flash')")
  await delay(150)
  const final = await js(
    `(()=>{let b=$('.pr-flash').getBoundingClientRect(),p=$('.pr-flash').closest('.pr-sheet').getBoundingClientRect();return (b.x-p.x)/p.width})()`,
  )
  assert(Math.abs(final - 380 / 600) < 0.002)
  log('last citation', { final })
  await close()
  await open('long')
  await delay(200)
  const before = ops('cancel')
  await named('整篇速读')
  await wait("btn('取消')")
  await named('取消')
  await delay(150)
  assert(!(await js("!!$('.pr-history article')")))
  assert(ops('cancel') > before)
  await named('整篇速读')
  await wait("$('.pr-history article')")
  assert.equal(await js("document.querySelectorAll('.pr-history details div').length"), 30)
  await js("$('.pr-scroll').scrollTop=18000")
  await delay(350)
  const count = await js("document.querySelectorAll('.pr-sheet').length")
  assert(count < 5)
  log('cancel and scroll', { count, cancel: ops('cancel') - before })
  await close()
  await open('sample')
  await click('$(\'nav button[aria-label="第 2 页"]\')')
  await wait("$('.pr-state')?.innerText.includes('空白')")
  await close()
  await js(`$('[data-testid="library-entry-read.txt"]').focus()`)
  await key('Enter')
  await wait(`$('[data-testid="library-editor-textarea"]')?.value==='fixture text'`)
  await click(`$('[data-testid="library-editor-close"]')`)
  log('text return', { read: events.filter((e) => e.name === 'library:read').length })
  await click(`$('[data-testid="library-import"]')`)
  await wait(`$('[data-testid="library-entry-imported.pdf"]')`)
  await click(`$('[data-testid="library-reveal-imported.pdf"]')`)
  await delay(150)
  assert(events.some((e) => e.name === 'library:reveal' && e.status === 'ok'))
  assert(events.some((e) => e.name === 'verified reveal path'))
}
