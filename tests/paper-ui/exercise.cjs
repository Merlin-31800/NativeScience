const fs = require('node:fs'),
  path = require('node:path'),
  assert = require('node:assert/strict')
const {
  PDFDocument,
  TextRenderingMode,
  beginText,
  endText,
  setTextRenderingMode,
  setFontAndSize,
  showText,
  moveText,
} = require('pdf-lib')
const root = 'docs/product/PR-001/fixtures'
const expected = JSON.parse(fs.readFileSync(root + '/expected.json'))
const ink = JSON.parse(fs.readFileSync(root + '/ink.json')).views.find((v) => v.zoom === 2 && v.rotation === 90)
const delay = (ms) => new Promise((r) => setTimeout(r, ms))
exports.samples = async (lib) => {
  const data = fs.readFileSync(root + '/layout.pdf')
  assert.equal(
    require('crypto').createHash('sha256').update(data).digest('hex'),
    'd08f650dce56ca6d9e6929949c1e57887a02b5501bd0ec8b8416cadbbe488485',
  )
  fs.writeFileSync(path.join(lib, 'layout.pdf'), data)
  const visibility = Buffer.from(require(path.resolve('tests/pr001-qa/visibility.cjs')), 'latin1')
  assert(require('crypto').createHash('sha256').update(visibility).digest('hex').startsWith('d8b2c7ad'))
  fs.writeFileSync(path.join(lib, 'visibility.pdf'), visibility)
  const doc = await PDFDocument.create(),
    page = doc.addPage([600, 800]),
    font = await doc.embedFont('Helvetica')
  page.drawText('Visible proof', { x: 40, y: 700, size: 20, font })
  const key = page.node.newFontDictionary(font.name, font.ref)
  page.pushOperators(
    beginText(),
    setFontAndSize(key, 20),
    setTextRenderingMode(TextRenderingMode.Invisible),
    moveText(40, 600),
    showText(font.encodeText('SECRET_RESULT')),
    endText(),
  )
  fs.writeFileSync(path.join(lib, 'hidden.pdf'), await doc.save())
}
exports.exercise = async ({ win, js, wait, events, log, user, control, extraOnly }) => {
  const wc = win.webContents
  wc.debugger.attach('1.3')
  const dispatch = (type, x, y, buttons) =>
    wc.debugger.sendCommand('Input.dispatchMouseEvent', {
      type,
      x,
      y,
      button: 'left',
      buttons,
      clickCount: type === 'mouseMoved' ? 0 : 1,
    })
  const key = async (key, code = key, mods = 0) => {
    for (const type of ['keyDown', 'keyUp'])
      await wc.debugger.sendCommand('Input.dispatchKeyEvent', {
        type,
        key,
        code,
        modifiers: mods,
        windowsVirtualKeyCode: { Enter: 13, Escape: 27, Tab: 9, c: 67 }[key],
      })
  }
  const click = async (s) => {
    await wait(s)
    await js(s + '.click()')
  }
  const open = async (name) => {
    const row = '$(' + JSON.stringify('[data-testid="library-entry-' + name + '.pdf"]') + ')'
    await wait(row)
    await js(row + '.focus()')
    await key('Enter')
    await wait("$('.pr-sheet img')")
    await delay(150)
  }
  const close = async () => {
    await click("$('.pr-root header button')")
    await wait("!$('.pr-root')")
    await delay(100)
  }
  async function fit(w) {
    win.setContentSize(440, 1090)
    await delay(170)
    const size = await js("[$('.pr-scroll').clientWidth,innerWidth]")
    win.setContentSize(size[1] + w + 28 - size[0], 1090)
    await delay(200)
  }
  const point = async (n, x, y) =>
    js(
      `(()=>{let b=$('[data-page="${n}"]').getBoundingClientRect();return [b.x+b.width*${x}/400,b.y+b.height*(1-${y}/350)]})()`,
    )
  const drag = async (a, b) => {
    await dispatch('mousePressed', ...a, 1)
    for (let i = 1; i <= 12; i++)
      void dispatch('mouseMoved', a[0] + ((b[0] - a[0]) * i) / 12, a[1] + ((b[1] - a[1]) * i) / 12, 1)
    await dispatch('mouseReleased', ...b, 0)
  }
  const preview = "$('.pr-preview pre')?.textContent"
  const ops = (op) => events.filter((x) => x.op === op).length
  const snap = async (tag) => fs.writeFileSync(path.join(user, tag + '.png'), (await wc.capturePage()).toPNG())
  if (process.argv.includes('--visibility')) {
    await open('visibility')
    const point = (i, x, y) =>
      js(
        `(()=>{let b=$('[data-page="${i}"]').getBoundingClientRect();return [b.x+b.width*${x}/600,b.y+b.height*(1-${y}/800)]})()`,
      )
    for (const [i, mode] of ['7Tr', 'clip', 'occluded', 'alpha0'].entries()) {
      await click(`$('nav button[aria-label="第 ${i + 1} 页"]')`)
      await wait(`$('[data-page="${i}"] img')?.naturalWidth`)
      await delay(130)
      await snap(mode)
      const before = ops('freeze')
      await drag(await point(i, 61, 505), await point(i, 142, 505))
      await delay(100)
      const blocked = await js(
        "!$('.pr-preview')&&!btn('放入 Chat')&&!btn('替换附件')&&!btn('添加笔记')&&!btn('复制')&&!!$('.pr-toast')",
      )
      assert(blocked)
      assert.equal(ops('freeze'), before)
      const p = await point(i, 79, 725)
      await drag(p, p)
      await wait(preview)
      assert.equal(await js(preview), 'Visible: 21 mg')
      await click(i ? "btn('替换附件')" : "btn('放入 Chat')")
      await wait("$('.pr-compose pre')?.textContent==='Visible: 21 mg'")
      await click("btn('发送')")
      await wait("document.querySelectorAll('.pr-ref').length===" + (i + 1))
      const visible = await js(
        "$('.pr-history article:last-child').innerText.includes('Visible: 21 mg')&&!$('.pr-root').outerHTML.includes('Gain 777 mg')",
      )
      assert(visible)
      log('QA05', { mode, hiddenFreeze: 0, blocked, visible, refs: i + 1 })
    }
    await click("btn('整篇速读')")
    await wait("document.querySelectorAll('.pr-history article').length===5")
    const summary = await js(
      `(()=>{const a=$('.pr-history article:last-child');return {text:a.innerText,refs:a.querySelectorAll('.pr-ref').length,exposed:$('.pr-root').outerHTML.includes('Gain 777 mg')}})()`,
    )
    log('QA05 summary', summary)
    assert(
      !summary.exposed &&
        summary.text.includes('Visible: 21 mg') &&
        summary.text.includes('部分覆盖') &&
        summary.refs > 0 &&
        summary.refs <= 4,
    )
    await close()
    wc.debugger.detach()
    return
  }
  if (!extraOnly) {
    const row = await js(
      `(()=>{const r=$('[data-testid="library-entry-layout.pdf"]').getBoundingClientRect();return [r.left+40,r.top+r.height/2]})()`,
    )
    const startOpen = performance.now()
    for (let clickCount = 1; clickCount <= 2; clickCount++)
      for (const type of ['mousePressed', 'mouseReleased'])
        await wc.debugger.sendCommand('Input.dispatchMouseEvent', {
          type,
          x: row[0],
          y: row[1],
          button: 'left',
          clickCount,
        })
    await wait(
      "document.querySelectorAll('.pr-sheet img').length===2&&document.querySelectorAll('.pr-root nav img').length===2",
    )
    await wait("[...document.querySelectorAll('.pr-root img')].every(i=>i.complete&&i.naturalWidth)")
    const beforeDrag = await js(`[...document.querySelectorAll('.pr-root img')].map(i=>{
 const c=document.createElement('canvas');c.width=i.naturalWidth;c.height=i.naturalHeight;const ctx=c.getContext('2d');ctx.drawImage(i,0,0)
 const pixels=ctx.getImageData(0,0,c.width,c.height).data;let dark=0
 for(let k=0;k<pixels.length;k+=4)if(pixels[k]<192)dark++
 return {thumb:!!i.closest('nav'),w:c.width,h:c.height,dark}
 })`)
    log('QA03', { beforeDrag, msAfterDoubleClick: performance.now() - startOpen })
    assert.equal(beforeDrag.length, 4)
    assert(beforeDrag.every((x) => x.dark > 5))
    await snap('loaded')
    await fit(400)
    await wait("document.querySelectorAll('.pr-sheet img').length===2")
    await delay(160)
    await snap('before')
    for (const test of expected.cases.slice(0, 3)) {
      const [s, t] = test.order.map((i) => expected.lines.find((l) => l.id === i))
      const a = await point(s.page0, s.rect[0] + 1, s.baseline[1] + 5),
        b = await point(t.page0, t.rect[2] - 1, t.baseline[1] + 5)
      for (const reverse of [false, true]) {
        const start = performance.now()
        await drag(...(reverse ? [b, a] : [a, b]))
        const released = performance.now()
        await wait(preview)
        const raw = await js(preview)
        log('drag', {
          test: test.id,
          reverse,
          raw,
          expected: test.raw,
          start,
          releaseMs: performance.now() - released,
        })
        assert.equal(raw, test.raw)
      }
    }
    await click("btn('放入 Chat')")
    await click("btn('发送')")
    await wait("document.querySelectorAll('.pr-ref').length===2")
    await click("$('aside button[aria-label=收起]')")
    await click("$('button[aria-label=顺时针旋转]')")
    for (let i = 0; i < 4; i++) {
      await click("$('button[aria-label=放大]')")
      await delay(80)
    }
    await fit(350)
    await wait("$('.pr-sheet img')?.naturalWidth===700")
    for (const [idx, target] of ['ENDONE', 'STARTTWO'].entries()) {
      await click("$('.pr-sidebtn')")
      await click("document.querySelectorAll('.pr-ref')[" + idx + ']')
      await wait("$('.pr-flash')")
      await delay(120)
      await snap('jump' + idx)
      const data = await js(`(()=>{
 const el=$('.pr-flash'),sheet=el.closest('.pr-sheet'),r=el.getBoundingClientRect(),s=sheet.getBoundingClientRect(),img=sheet.querySelector('img')
 const cv=document.createElement('canvas');cv.width=img.naturalWidth;cv.height=img.naturalHeight
 const ctx=cv.getContext('2d');ctx.drawImage(img,0,0)
 const pixels=ctx.getImageData(0,0,cv.width,cv.height).data,pts=[]
 for(let i=0;i<pixels.length;i+=4)if(pixels[i]+pixels[i+1]+pixels[i+2]<=384)pts.push(i/4)
 return {bounds:[r.x-s.x,r.y-s.y,r.right-s.x,r.bottom-s.y],width:s.width,height:s.height,n:Number(sheet.dataset.page),pts,style:getComputedStyle(el).outlineStyle,visible:r.x<innerWidth&&r.right>0&&r.bottom>0&&r.top<innerHeight}
 })()`)
      const {
        bounds: [l, t, r, b],
        pts,
        n,
        ...rest
      } = data
      assert.equal(n, idx)
      assert.equal(data.width, 700)
      assert.equal(data.height, 800)
      assert.equal(data.style, 'dashed')
      assert(data.visible)
      const counters = () => ({ target: 0, miss: 0, beyond1: 0, other: 0, extra: 0 })
      const mask = counters(),
        actual = counters()
      function count(c, id, x, y) {
        const delta = Math.max(l - x, x - r, t - y, y - b)
        if (id === target) {
          c.target++
          if (delta > 0) c.miss++
          if (delta > 1) c.beyond1++
        } else {
          c.other++
          if (delta <= 0) c.extra++
        }
      }
      for (const line of expected.lines.filter((x) => x.page0 === idx)) {
        for (const [y, x, end] of ink.runs[line.id])
          for (let i = x; i < end; i++) count(mask, line.id, i + 0.5, y + 0.5)
        const [x0, y0, x1, y1] = line.inkZone
        for (const p of pts) {
          const x = (p % 700) + 0.5,
            y = Math.floor(p / 700) + 0.5
          if (x >= y0 * 2 && x < y1 * 2 && y >= x0 * 2 && y < x1 * 2) count(actual, line.id, x, y)
        }
      }
      const gold = expected.cases.at(-1).cssRects[idx]
      for (const c of [mask, actual]) {
        c.missRate = c.miss / c.target
        c.extraRate = c.extra / c.other
      }
      log('ink', {
        target,
        bounds: data.bounds,
        gold,
        error: data.bounds.map((v, i) => v - gold[i]),
        mask,
        actual,
        ...rest,
      })
      assert(mask.target > 100 && actual.target > 100)
      assert.equal(mask.miss + actual.miss + mask.extra + actual.extra, 0)
      assert(data.bounds.every((v, i) => Math.abs(v - gold[i]) <= 1))
      await click("$('.pr-return')")
      await delay(100)
      assert(await js("document.activeElement===document.querySelectorAll('.pr-ref')[" + idx + ']'))
      await key('Escape')
    }
    await close()
    win.setContentSize(1440, 930)
    await delay(160)
    await open('layout')
    const start = await point(0, 31, 245),
      end = await point(0, 77, 215),
      right = await point(0, 286, 245)
    const chooseA = async () => {
      await drag(start, end)
      await wait(preview + "==='LEFT1\\nLEFT2'")
    }
    // Courier's advance is 9.6 PDF units. Half-open [1,4) is EFT.
    const p1 = await point(0, 39.6, 245),
      p2 = await point(0, 68.4, 245)
    for (const [a, b] of [
      [p1, p2],
      [p2, p1],
    ]) {
      await drag(a, b)
      await wait(preview + "==='EFT'")
    }
    log('character selection', { range: [1, 4] })
    const copies = ops('copy')
    const cp = await js("(()=>{let r=btn('复制').getBoundingClientRect();return [r.x+10,r.y+r.height/2]})()")
    await dispatch('mousePressed', ...cp, 1)
    await dispatch('mouseReleased', ...cp, 0)
    await wait("$('.pr-toast')?.innerText==='已复制'")
    assert.equal(ops('copy'), copies + 1)
    assert.equal(events.filter((e) => e.name === 'clipboard sink').length, 1)
    await chooseA()
    await click("btn('放入 Chat')")
    await wait("$('.pr-compose pre')")
    const before = ops('copy') + ops('ask') + ops('saveNote')
    async function clear(tag) {
      await key('c', 'KeyC', 2)
      const state = await js(
        `(()=>{let ev=new Event('copy',{bubbles:true,cancelable:true});document.activeElement.dispatchEvent(ev);return {blocked:ev.defaultPrevented,preview:!!$('.pr-preview'),attachment:$('.pr-compose pre')?.textContent,actions:!!(btn('复制')||btn('替换附件')||btn('添加笔记'))}})()`,
      )
      const triggers = ops('copy') + ops('ask') + ops('saveNote') - before
      log('isolation', { tag, ...state, triggers })
      assert.equal(triggers, 0)
      assert.equal(state.attachment, 'LEFT1\nLEFT2')
      assert(!state.actions && state.blocked && !state.preview)
    }
    await chooseA()
    await drag(start, right)
    await clear('column boundary')
    await chooseA()
    control.fault = 'freeze'
    await drag(start, start)
    await wait("$('.pr-toast')?.innerText.includes('注入')")
    await clear('freeze error')
    await chooseA()
    control.lag = 'freeze'
    await drag(right, right)
    await clear('in flight')
    await chooseA()
    await delay(600)
    assert.equal(await js(preview), 'LEFT1\nLEFT2')
    await click("btn('发送')")
    await wait("$('.pr-ref')")
    assert(
      await js("$('.pr-history').innerText.includes('LEFT1')&&!$('.pr-history').innerText.includes('RIGHT1')"),
    )
    log('late reply ignored', { ask: ops('ask'), copy: ops('copy') })
    await click("btn('锁栏')")
    await drag(start, right)
    await wait(preview + "?.includes('RIGHT1')")
    await click("btn('续栏')")
    await drag(start, start)
    await wait(preview + "==='LEFT1'")
    await click("btn('追加')")
    await drag(right, right)
    await wait(preview + "==='LEFT1\\nRIGHT1'")
    log('continue and append')
    await close()
    if (process.argv.includes('--scroll')) {
      await open('layout')
      await fit(400)
      win.setContentSize(await js('innerWidth'), 520)
      await delay(300)
      const [s, t] = ['ENDONE', 'STARTTWO'].map((id) => expected.lines.find((l) => l.id === id))
      await js("$('.pr-scroll').scrollTop=75")
      await delay(90)
      const a = await point(0, s.rect[0] + 1, s.baseline[1] + 5)
      const bottom = await js("$('.pr-scroll').getBoundingClientRect().bottom")
      const y0 = await js("$('.pr-scroll').scrollTop")
      await dispatch('mousePressed', ...a, 1)
      await dispatch('mouseMoved', a[0], bottom - 14, 1)
      await wait("$('.pr-scroll').scrollTop>" + (y0 + 118))
      const b = await point(1, t.rect[2] - 1, t.baseline[1] + 5)
      await dispatch('mouseMoved', ...b, 1)
      await dispatch('mouseReleased', ...b, 0)
      await wait(preview)
      const raw = await js(preview)
      log('scroll selection', { a, b, bottom, y0, y: await js("$('.pr-scroll').scrollTop"), raw })
      assert.equal(raw, 'ENDONE\nSTARTTWO')
      await close()
      win.setContentSize(1280, 930)
      await delay(200)
    }
    await open('hidden')
    await js("$('.pr-hit').focus()")
    await wc.debugger.sendCommand('Input.dispatchKeyEvent', {
      type: 'keyDown',
      key: 'Enter',
      code: 'Enter',
      text: '\r',
      windowsVirtualKeyCode: 13,
    })
    await wc.debugger.sendCommand('Input.dispatchKeyEvent', {
      type: 'keyUp',
      key: 'Enter',
      code: 'Enter',
      windowsVirtualKeyCode: 13,
    })
    await wait("btn('放入 Chat')")
    await click("btn('放入 Chat')")
    await click("btn('发送')")
    await wait("$('.pr-ref')")
    await click("btn('整篇速读')")
    await wait("document.querySelectorAll('.pr-history article').length===2")
    const hidden = await js(
      `({exposed:$('.pr-root').outerHTML.includes('SECRET_RESULT'),refs:document.querySelectorAll('.pr-ref').length,visible:$('.pr-history').innerText.includes('Visible proof')})`,
    )
    log('hidden text', hidden)
    assert(!hidden.exposed && hidden.visible && hidden.refs === 2)
    await close()
  }
  await require('./extra.cjs').run({
    win,
    js,
    wait,
    events,
    log,
    user,
    control,
    open,
    close,
    key,
    click,
    snap,
    ops,
    drag,
  })
  wc.debugger.detach()
}
