const assert = require('node:assert/strict')
const delay = (ms) => new Promise((r) => setTimeout(r, ms))
module.exports = async ({ win, js, wait, log, user }) => {
  const wc = win.webContents
  wc.debugger.attach('1.3')
  const key = async (key, mods = 0) => {
    for (const type of ['keyDown', 'keyUp'])
      await wc.debugger.sendCommand('Input.dispatchKeyEvent', {
        type,
        key,
        code: key,
        modifiers: mods,
        windowsVirtualKeyCode: { Enter: 13, Escape: 27, Tab: 9 }[key],
      })
  }
  const click = async (s) => {
    await wait(s)
    await js(s + '.click()')
  }
  const open = async () => {
    await js(`$('[data-testid="library-entry-sample.pdf"]').focus()`)
    await key('Enter')
    await wait("$('.pr-hit')")
  }
  const close = async () => {
    await click("$('.pr-root header button')")
    await wait("!$('.pr-root')")
    await delay(100)
  }
  await open()
  for (let n = 2; n <= 6; n++) {
    await click("$('.pr-hit')")
    await click("btn('添加笔记')")
    await wait("$('textarea[aria-label=笔记正文]')")
    await js(
      `(()=>{let input=$('textarea[aria-label=笔记正文]');Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(input,'test${n}');input.dispatchEvent(new Event('input',{bubbles:true}))})()`,
    )
    await wait("!btn('保存').disabled")
    await click("btn('保存')")
    await wait("document.querySelectorAll('aside article').length===" + n)
  }
  await close()
  win.setContentSize(390, 844)
  await delay(180)
  await open()
  assert.equal(await js('innerWidth'), 390)
  await click("$('.pr-sidebtn')")
  await click("btn('笔记')")
  await wait("document.querySelectorAll('aside article').length===6")
  await js(
    `window.notes=()=>[...document.querySelectorAll('aside article')].map(e=>e.querySelector('button'));window.active=()=>{let a=document.activeElement;return a.closest('aside')?[...document.querySelectorAll('aside button:not(:disabled)')].indexOf(a):'outside:'+a.className};window.background=0;for(let e of document.querySelectorAll('.pr-view, .pr-root header'))for(let type of ['pointerdown','keydown'])e.addEventListener(type,()=>window.background++,true);true`,
  )
  const cycle = async (count, mod = 0) => {
    const trail = [await js('active()')]
    for (let n = 0; n < count; n++) {
      await key('Tab', mod)
      trail.push(await js('active()'))
    }
    return trail
  }
  for (const index of [0, 3, 5]) {
    await click('notes()[' + index + ']')
    await wait("$('.pr-flash')")
    await click("$('.pr-return')")
    await delay(110)
    assert(await js('document.activeElement===notes()[' + index + ']'))
    const count = await js("document.querySelectorAll('aside button:not(:disabled)').length")
    const forward = await cycle(Math.max(count, 8)),
      reverse = await cycle(count, 8)
    log('focus', { index, count, forward, reverse, background: await js('background') })
    assert([...forward, ...reverse].every((n) => Number.isInteger(n) && n >= 0))
    assert.equal(new Set(forward).size, count)
    assert.equal(new Set(reverse).size, count)
    assert.equal(forward[0], forward.at(-1))
    assert.equal(reverse[0], reverse.at(-1))
  }
  require('node:fs').writeFileSync(user + '/drawer.png', (await wc.capturePage()).toPNG())
  await js("$('.pr-scroll').focus()")
  assert(await js("!!document.activeElement.closest('aside')"))
  await key('Escape')
  await delay(100)
  const returned = await js("document.activeElement===$('.pr-sidebtn')")
  assert(returned)
  await click("$('.pr-sidebtn')")
  await delay(90)
  for (const type of ['mousePressed', 'mouseReleased'])
    await wc.debugger.sendCommand('Input.dispatchMouseEvent', {
      type,
      x: 12,
      y: 20,
      button: 'left',
      clickCount: 1,
    })
  await wait("!!$('aside').hidden")
  const hits = await js('background')
  assert.equal(hits, 0)
  await click("$('.pr-sidebtn')")
  await click('notes()[0]')
  await wait("$('.pr-return')")
  await click("$('.pr-sidebtn')")
  await click("$('aside button')")
  await key('Escape')
  await click("$('.pr-return')")
  await delay(120)
  const fallback = await js("document.activeElement===$('aside button[aria-pressed=true]')")
  log('fallback', { fallback })
  assert(fallback)
  await key('Escape')
  await delay(90)
  await click("$('.pr-sidebtn')")
  await delay(100)
  win.setContentSize(1280, 844)
  await wait("innerWidth>=960&&!$('.pr-view').inert&&!$('aside').hidden")
  await delay(110)
  await js("$('.pr-scroll').focus()")
  const wide = await js("document.activeElement===$('.pr-scroll')&&!$('.pr-view').inert&&!$('aside').hidden")
  log('wide focus', {
    wide,
    status: await js("[innerWidth,document.activeElement.className,$('.pr-view').inert,$('aside').hidden]"),
  })
  assert(wide)
  await key('Tab', 8)
  assert(await js("!!document.activeElement.closest('.pr-bar')"))
  win.setContentSize(390, 844)
  await wait("innerWidth===390&&$('aside').hidden")
  await delay(100)
  assert(await js("$('aside').hidden&&!$('.pr-view').inert"))
  log('QA04', { returned, hits, wide })
  await close()
  await wait(`document.activeElement===$('[data-testid="library-entry-sample.pdf"]')`)
  assert(await js(`document.activeElement===$('[data-testid="library-entry-sample.pdf"]')`))
  wc.debugger.detach()
  win.setContentSize(1440, 930)
  await delay(150)
}
