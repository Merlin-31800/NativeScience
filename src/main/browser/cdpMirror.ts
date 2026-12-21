import type { CdpTransport } from './cdp'
import type { BrowserFrame, BrowserInputEvent } from './types'

export interface ScreencastOptions {
  format?: 'jpeg' | 'png'
  quality?: number
  maxWidth?: number
  maxHeight?: number
}

const KEY_CODES: Record<string, number> = {
  Enter: 13,
  Backspace: 8,
  Tab: 9,
  Escape: 27,
  Delete: 46,
  ArrowLeft: 37,
  ArrowUp: 38,
  ArrowRight: 39,
  ArrowDown: 40,
  PageUp: 33,
  PageDown: 34,
  Home: 36,
  End: 35,
}

// Enter needs a text payload for Chrome to run the default action (form submit).
const KEY_TEXT: Record<string, string> = { Enter: '\r' }

export class CdpMirror {
  private onFrame: ((frame: BrowserFrame) => void) | undefined
  private offEvent: (() => void) | undefined
  private dialogOff: (() => void) | undefined
  /** The page opened a new window/tab; the host decides whether to follow it. */
  onWindowOpen: ((url: string) => void) | undefined
  /** Main-frame navigation finished; the host refreshes URL/title/favicon. */
  onPageNavigated: (() => void) | undefined

  constructor(
    private readonly cdp: CdpTransport,
    private readonly options: ScreencastOptions = {}
  ) {}

  async start(onFrame: (frame: BrowserFrame) => void): Promise<void> {
    this.onFrame = onFrame
    this.offEvent = this.cdp.onEvent(this.handleEvent)
    await this.cdp.send('Page.enable')
    await this.cdp.send('Page.startScreencast', {
      format: this.options.format ?? 'jpeg',
      quality: this.options.quality ?? 75,
      maxWidth: this.options.maxWidth ?? 3840,
      maxHeight: this.options.maxHeight ?? 2160,
      everyNthFrame: 1,
    })
  }

  async setViewport(width: number, height: number, deviceScaleFactor = 1): Promise<void> {
    const w = Math.max(320, Math.min(3840, Math.round(width)))
    const h = Math.max(240, Math.min(2160, Math.round(height)))
    const scale = Math.max(1, Math.min(3, deviceScaleFactor))
    await this.cdp.send('Emulation.setDeviceMetricsOverride', {
      width: w,
      height: h,
      deviceScaleFactor: scale,
      mobile: false,
    })
    // A viewport override alone does not repaint a static page, so the
    // screencast may keep the previous aspect ratio until the next paint.
    const shot = await this.cdp.send<{ data?: string }>('Page.captureScreenshot', {
      format: 'jpeg',
      quality: 75,
      fromSurface: true,
    })
    if (shot.data) this.onFrame?.({ data: shot.data })
  }

  async stop(): Promise<void> {
    this.offEvent?.()
    this.offEvent = undefined
    this.disableDialogs()
    try {
      await this.cdp.send('Page.stopScreencast')
    } catch {
      // the connection may already be gone
    }
  }

  async setDownloadBehavior(downloadPath: string): Promise<void> {
    await this.cdp.send('Page.setDownloadBehavior', { behavior: 'allow', downloadPath })
  }

  enableDialogs(onDialog?: (dialog: { type: string; message: string; url?: string }) => void): void {
    this.disableDialogs()
    this.dialogOff = this.cdp.onEvent((method, params: any) => {
      if (method !== 'Page.javascriptDialogOpening') return
      onDialog?.({
        type: String(params?.type ?? ''),
        message: String(params?.message ?? ''),
        url: params?.url,
      })
      void this.cdp.send('Page.handleJavaScriptDialog', { accept: true }).catch(() => undefined)
    })
  }

  disableDialogs(): void {
    this.dialogOff?.()
    this.dialogOff = undefined
  }

  async navigate(url: string): Promise<void> {
    await this.cdp.send('Page.navigate', { url })
  }

  async reload(): Promise<void> {
    await this.cdp.send('Page.reload', { ignoreCache: true })
  }

  async goBack(): Promise<void> {
    await this.evaluate('history.back()')
  }

  async goForward(): Promise<void> {
    await this.evaluate('history.forward()')
  }

  async getPageInfo(): Promise<{ url: string; title: string; iconUrl?: string }> {
    return this.evaluate<{ url: string; title: string; iconUrl?: string }>(
      `(() => {
        const size = (el) => {
          const match = String(el.getAttribute('sizes') || '').match(/(\\d+)x(\\d+)/);
          return match ? Number(match[1]) : 0;
        };
        const icons = Array.from(
          document.querySelectorAll('link[rel~="icon" i], link[rel~="apple-touch-icon" i]')
        ).sort((a, b) => size(b) - size(a));
        return {
          url: location.href,
          title: document.title,
          iconUrl: icons.length ? icons[0].href : undefined
        };
      })()`
    )
  }

  async evaluate<T = unknown>(expression: string): Promise<T> {
    const result = await this.cdp.send<{
      result?: { value?: T }
      exceptionDetails?: { text?: string }
    }>('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
    if (result.exceptionDetails) {
      throw new Error(result.exceptionDetails.text ?? 'Runtime.evaluate failed')
    }
    return result.result?.value as T
  }

  async screenshot(): Promise<string> {
    const result = await this.cdp.send<{ data?: string }>('Page.captureScreenshot', {
      format: 'jpeg',
      quality: 60,
    })
    if (!result.data) throw new Error('Page.captureScreenshot returned no data')
    return result.data
  }

  async resolveSelector(selector: string): Promise<{ x: number; y: number; tag: string; text: string } | null> {
    return this.evaluate<{ x: number; y: number; tag: string; text: string } | null>(
      `(() => {
        const el = document.querySelector(${JSON.stringify(selector)});
        if (!el) return null;
        const r = el.getBoundingClientRect();
        return {
          x: Math.round(r.left + r.width / 2),
          y: Math.round(r.top + r.height / 2),
          tag: String(el.tagName || ''),
          text: String(el.textContent || '').slice(0, 80)
        };
      })()`
    )
  }

  /** Set a file input's files; an empty selector targets the first file input on the page. */
  async setFileInputFiles(selector: string, files: string[]): Promise<void> {
    if (!files.length) throw new Error('no files to upload')
    const doc = await this.cdp.send<{ root?: { nodeId?: number } }>('DOM.getDocument', { depth: 1 })
    const rootId = doc.root?.nodeId
    if (!rootId) throw new Error('DOM.getDocument returned no root')
    let nodeId: number | undefined
    if (selector) {
      const found = await this.cdp.send<{ nodeId?: number }>('DOM.querySelector', { nodeId: rootId, selector })
      nodeId = found.nodeId || undefined
    } else {
      const all = await this.cdp.send<{ nodeIds?: number[] }>('DOM.querySelectorAll', {
        nodeId: rootId,
        selector: 'input[type="file"]',
      })
      nodeId = all.nodeIds?.[0]
    }
    if (!nodeId) throw new Error(selector ? `file input not found: ${selector}` : 'no file input on the page')
    await this.cdp.send('DOM.setFileInputFiles', { files, nodeId })
  }

  /** Refuse to fill credential/OTP fields from an approved plan; the user must take over. */
  async assertSafeToType(selector: string): Promise<void> {
    const info = await this.evaluate<{
      type?: string
      autocomplete?: string
      name?: string
      id?: string
      placeholder?: string
    } | null>(
      `(() => {
        const el = document.querySelector(${JSON.stringify(selector)});
        if (!el) return null;
        return {
          type: String(el.type || ''),
          autocomplete: String(el.getAttribute('autocomplete') || ''),
          name: String(el.getAttribute('name') || ''),
          id: String(el.getAttribute('id') || ''),
          placeholder: String(el.getAttribute('placeholder') || '')
        };
      })()`
    )
    if (!info) throw new Error(`target not found: ${selector}`)
    const type = String(info.type || '').toLowerCase()
    const autocomplete = String(info.autocomplete || '').toLowerCase()
    const hint = `${info.name} ${info.id} ${info.placeholder}`.toLowerCase()
    if (
      type === 'password' ||
      /current-password|new-password|one-time-code/.test(autocomplete) ||
      /password|passwd|otp|verification.?code|验证码|密码/.test(hint)
    ) {
      throw new Error('refusing to fill credentials or a verification code; ask the user to take over')
    }
  }

  async selectOption(selector: string, value: string): Promise<void> {
    const ok = await this.evaluate<boolean>(
      `(() => {
        const el = document.querySelector(${JSON.stringify(selector)});
        if (!el) return false;
        el.value = ${JSON.stringify(value)};
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
        return true;
      })()`
    )
    if (!ok) throw new Error(`select target not found: ${selector}`)
  }

  async dispatchInput(input: BrowserInputEvent): Promise<void> {
    switch (input.type) {
      case 'click': {
        const button = input.button ?? 'left'
        const clickCount = input.clickCount ?? 1
        await this.cdp.send('Input.dispatchMouseEvent', {
          type: 'mousePressed',
          x: input.x,
          y: input.y,
          button,
          clickCount,
        })
        await this.cdp.send('Input.dispatchMouseEvent', {
          type: 'mouseReleased',
          x: input.x,
          y: input.y,
          button,
          clickCount,
        })
        return
      }
      case 'move':
        await this.cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: input.x, y: input.y })
        return
      case 'wheel':
        await this.cdp.send('Input.dispatchMouseEvent', {
          type: 'mouseWheel',
          x: input.x,
          y: input.y,
          deltaX: input.deltaX ?? 0,
          deltaY: input.deltaY ?? 0,
        })
        return
      case 'key': {
        const text = input.text ?? KEY_TEXT[input.key]
        const keyCode = KEY_CODES[input.key]
        const base = {
          key: input.key,
          ...(input.code ? { code: input.code } : {}),
          ...(input.modifiers !== undefined ? { modifiers: input.modifiers } : {}),
          ...(keyCode ? { windowsVirtualKeyCode: keyCode, nativeVirtualKeyCode: keyCode } : {}),
        }
        await this.cdp.send('Input.dispatchKeyEvent', {
          type: text ? 'keyDown' : 'rawKeyDown',
          ...base,
          ...(text ? { text, unmodifiedText: text } : {}),
        })
        await this.cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', ...base })
        return
      }
      case 'text':
        await this.cdp.send('Input.insertText', { text: input.text })
        return
      default:
        throw new Error(`Unknown browser input: ${(input as { type?: string }).type}`)
    }
  }

  private handleEvent = (method: string, params: any): void => {
    if (method === 'Page.windowOpen') {
      const url = String(params?.url ?? '')
      if (url) this.onWindowOpen?.(url)
      return
    }
    if (method === 'Page.frameNavigated') {
      if (!params?.frame?.parentId) this.onPageNavigated?.()
      return
    }
    if (method === 'Page.loadEventFired') {
      this.onPageNavigated?.()
      return
    }
    if (method !== 'Page.screencastFrame') return
    const frame: BrowserFrame = {
      data: String(params?.data ?? ''),
      metadata: params?.metadata ?? undefined,
    }
    this.onFrame?.(frame)
    if (params?.sessionId !== undefined) {
      void this.cdp.send('Page.screencastFrameAck', { sessionId: params.sessionId }).catch(() => undefined)
    }
  }
}
