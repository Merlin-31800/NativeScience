import { describe, expect, it } from 'bun:test'
import type { CdpTransport } from '../../src/main/browser/cdp'
import { CdpMirror } from '../../src/main/browser/cdpMirror'
import type { BrowserFrame } from '../../src/main/browser/types'

class FakeCdp implements CdpTransport {
  sent: Array<{ method: string; params: any }> = []
  evaluateResult: unknown = 'ok'
  private listeners = new Set<(method: string, params: any) => void>()

  async send<T = any>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    this.sent.push({ method, params })
    if (method === 'Runtime.evaluate') return { result: { value: this.evaluateResult } } as T
    if (method === 'Page.captureScreenshot') return { data: 'jpeg-data' } as T
    return {} as T
  }

  onEvent(listener: (method: string, params: any) => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  close(): void {
    this.listeners.clear()
  }

  emit(method: string, params: any): void {
    for (const listener of this.listeners) listener(method, params)
  }
}

describe('CdpMirror', () => {
  it('starts screencast, forwards frames and acks them', async () => {
    const cdp = new FakeCdp()
    const mirror = new CdpMirror(cdp)
    const frames: BrowserFrame[] = []

    await mirror.start((frame) => frames.push(frame))
    expect(cdp.sent.map((entry) => entry.method)).toEqual([
      'Page.enable',
      'Page.startScreencast',
    ])

    cdp.emit('Page.screencastFrame', {
      data: 'frame-data',
      metadata: { deviceWidth: 1280 },
      sessionId: 7,
    })

    expect(frames).toEqual([{ data: 'frame-data', metadata: { deviceWidth: 1280 } }])
    expect(cdp.sent).toContainEqual({
      method: 'Page.screencastFrameAck',
      params: { sessionId: 7 },
    })

    await mirror.stop()
    expect(cdp.sent.map((entry) => entry.method)).toContain('Page.stopScreencast')

    cdp.emit('Page.screencastFrame', { data: 'late', sessionId: 8 })
    expect(frames).toHaveLength(1)
  })

  it('dispatches click, key and wheel with CDP parameters', async () => {
    const cdp = new FakeCdp()
    const mirror = new CdpMirror(cdp)

    await mirror.dispatchInput({ type: 'click', x: 10, y: 20 })
    await mirror.dispatchInput({ type: 'key', key: 'Enter', code: 'Enter' })
    await mirror.dispatchInput({ type: 'wheel', x: 1, y: 2, deltaY: 300 })

    const mouse = cdp.sent.filter((entry) => entry.method === 'Input.dispatchMouseEvent')
    expect(mouse.map((entry) => entry.params.type)).toEqual([
      'mousePressed',
      'mouseReleased',
      'mouseWheel',
    ])
    const key = cdp.sent.filter((entry) => entry.method === 'Input.dispatchKeyEvent')
    expect(key.map((entry) => entry.params.type)).toEqual(['keyDown', 'keyUp'])
    expect(key[0].params).toMatchObject({
      key: 'Enter',
      windowsVirtualKeyCode: 13,
      nativeVirtualKeyCode: 13,
      text: '\r',
    })

    await mirror.dispatchInput({ type: 'key', key: 'Backspace', code: 'Backspace' })
    const backspace = cdp.sent.filter((entry) => entry.method === 'Input.dispatchKeyEvent').slice(-2)
    expect(backspace[0].params).toMatchObject({ type: 'rawKeyDown', windowsVirtualKeyCode: 8 })
    expect(backspace[0].params.text).toBeUndefined()
  })

  it('reports page-opened windows', async () => {
    const cdp = new FakeCdp()
    const mirror = new CdpMirror(cdp)
    const opened: string[] = []
    mirror.onWindowOpen = (url) => opened.push(url)
    await mirror.start(() => undefined)

    cdp.emit('Page.windowOpen', { url: 'https://news.example.test/' })
    expect(opened).toEqual(['https://news.example.test/'])
  })

  it('notifies main-frame navigations but not child frames', async () => {
    const cdp = new FakeCdp()
    const mirror = new CdpMirror(cdp)
    let navigations = 0
    mirror.onPageNavigated = () => { navigations += 1 }
    await mirror.start(() => undefined)

    cdp.emit('Page.frameNavigated', { frame: { parentId: 'iframe-parent' } })
    expect(navigations).toBe(0)
    cdp.emit('Page.frameNavigated', { frame: { url: 'https://a.test/' } })
    expect(navigations).toBe(1)
    cdp.emit('Page.loadEventFired', {})
    expect(navigations).toBe(2)
  })

  it('evaluates and screenshots', async () => {    const cdp = new FakeCdp()
    const mirror = new CdpMirror(cdp)
    expect(await mirror.evaluate('1+1')).toBe('ok')
    expect(await mirror.screenshot()).toBe('jpeg-data')
  })

  it('resolves selectors and sets select values', async () => {
    const cdp = new FakeCdp()
    const originalSend = cdp.send.bind(cdp)
    cdp.send = async <T = any>(method: string, params: Record<string, unknown> = {}): Promise<T> => {
      if (method === 'Runtime.evaluate') {
        const expression = String(params.expression ?? '')
        cdp.sent.push({ method, params })
        if (expression.includes('getBoundingClientRect')) {
          return { result: { value: { x: 12, y: 34, tag: 'BUTTON', text: 'Go' } } } as T
        }
        if (expression.includes('dispatchEvent')) return { result: { value: true } } as T
      }
      return originalSend<T>(method, params)
    }

    const mirror = new CdpMirror(cdp)
    await expect(mirror.resolveSelector('#btn')).resolves.toEqual({ x: 12, y: 34, tag: 'BUTTON', text: 'Go' })
    await expect(mirror.selectOption('#country', 'CN')).resolves.toBeUndefined()
  })

  it('sets the page viewport to the pane size and repaints the frame', async () => {
    const cdp = new FakeCdp()
    const mirror = new CdpMirror(cdp)
    const frames: BrowserFrame[] = []
    await mirror.start((frame) => frames.push(frame))

    await mirror.setViewport(1000, 700, 1.5)
    expect(cdp.sent).toContainEqual({
      method: 'Emulation.setDeviceMetricsOverride',
      params: { width: 1000, height: 700, deviceScaleFactor: 1.5, mobile: false },
    })
    expect(cdp.sent).toContainEqual({
      method: 'Page.captureScreenshot',
      params: { format: 'jpeg', quality: 75, fromSurface: true },
    })
    expect(frames.at(-1)?.data).toBe('jpeg-data')
  })

  it('sets download behavior and auto-handles dialogs', async () => {
    const cdp = new FakeCdp()
    const mirror = new CdpMirror(cdp)
    const dialogs: any[] = []

    await mirror.setDownloadBehavior('C:\\downloads')
    expect(cdp.sent).toContainEqual({
      method: 'Page.setDownloadBehavior',
      params: { behavior: 'allow', downloadPath: 'C:\\downloads' },
    })

    mirror.enableDialogs((dialog) => dialogs.push(dialog))
    cdp.emit('Page.javascriptDialogOpening', { type: 'alert', message: 'hi', url: 'https://x' })
    expect(dialogs).toEqual([{ type: 'alert', message: 'hi', url: 'https://x' }])
    expect(cdp.sent).toContainEqual({
      method: 'Page.handleJavaScriptDialog',
      params: { accept: true },
    })

    mirror.disableDialogs()
    cdp.emit('Page.javascriptDialogOpening', { type: 'alert', message: 'late' })
    expect(dialogs).toHaveLength(1)
  })

  it('refuses password and OTP fields but allows ordinary inputs', async () => {
    const cdp = new FakeCdp()
    const mirror = new CdpMirror(cdp)

    cdp.evaluateResult = { type: 'password', name: 'pw', id: 'pw', placeholder: '' }
    await expect(mirror.assertSafeToType('#pw')).rejects.toThrow('credentials')

    cdp.evaluateResult = {
      type: 'text',
      autocomplete: 'one-time-code',
      name: 'code',
      id: 'code',
      placeholder: '',
    }
    await expect(mirror.assertSafeToType('#code')).rejects.toThrow('credentials')

    cdp.evaluateResult = { type: 'text', name: 'email', id: 'email', placeholder: 'Email' }
    await expect(mirror.assertSafeToType('#email')).resolves.toBeUndefined()
  })
})
