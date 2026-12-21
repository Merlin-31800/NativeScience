const endpoint = 'ws://127.0.0.1:17361/chrome-agent'
let session
let pairing = false
let busy = false

// Serialized by Chrome and executed in the paired main document's isolated world.
function interact(action, selector, label) {
  const controlSelector = 'button, a[href], [role="button"]'
  const labelOf = (element) => (
    element.getAttribute('aria-label') || element.innerText || element.getAttribute('title') || ''
  ).trim().replace(/\s+/g, ' ').slice(0, 160)
  const selectorOf = (element) => {
    if (element.id) {
      const id = '#' + CSS.escape(element.id)
      if (document.querySelectorAll(id).length === 1) return id
    }
    const segments = []
    for (let current = element; current !== document.body; current = current.parentElement) {
      const index = Array.prototype.indexOf.call(current.parentElement.children, current) + 1
      segments.unshift(':nth-child(' + index + ')')
    }
    return 'body > ' + segments.join(' > ')
  }
  const actionable = (element) => element instanceof HTMLElement && !element.matches(':disabled') &&
    !element.closest('[aria-disabled="true"], [inert]') &&
    element.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })
  if (action === 'probe') return location.href
  if (action === 'read') {
    const controls = []
    for (const element of document.body?.querySelectorAll(controlSelector) ?? []) {
      const name = labelOf(element)
      if (!name || !actionable(element)) continue
      const locator = selectorOf(element)
      if (locator.length <= 300) controls.push({ selector: locator, label: name })
      if (controls.length === 80) break
    }
    return {
      controls,
      title: document.title,
      url: location.href,
      text: (document.body?.innerText ?? '').slice(0, 12000)
    }
  }

  let matches
  try {
    matches = document.querySelectorAll(selector)
  } catch {
    return { error: 'Invalid CSS selector' }
  }
  if (matches.length !== 1) return { error: 'Click selector must match exactly one element' }
  const target = matches[0]
  if (!target.matches(controlSelector) || !actionable(target) || labelOf(target) !== label) {
    return { error: 'Click target changed or is not visible and enabled. Read the page again.' }
  }
  target.scrollIntoView({ block: 'center', inline: 'center' })
  const bounds = target.getBoundingClientRect()
  const hit = document.elementFromPoint(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2)
  if (!hit || !target.contains(hit)) return { error: 'Click target is covered or outside the viewport' }
  target.click()
  return { clicked: true }
}

async function inDocument(binding, action, selector, label) {
  const target = { tabId: binding.tabId, documentIds: [binding.documentId] }
  const [entry] = await chrome.scripting.executeScript({ target, func: interact, args: [action, selector ?? null, label ?? null] })
  if (!entry || entry.documentId !== binding.documentId || entry.frameId !== 0 || entry.result == null) {
    throw new Error('The paired document changed. Pair the tab again.')
  }
  if (entry.result.error) throw new Error(entry.result.error)
  return entry.result
}

async function capture(binding) {
  const target = { tabId: binding.tabId }
  await inDocument(binding, 'probe')
  await chrome.debugger.attach(target, '1.3')
  try {
    await inDocument(binding, 'probe')
    const { data } = await chrome.debugger.sendCommand(target, 'Page.captureScreenshot', {
      format: 'jpeg', quality: 75, fromSurface: true
    })
    await inDocument(binding, 'probe')
    return { data, mimeType: 'image/jpeg' }
  } finally {
    await chrome.debugger.detach(target).catch(() => {})
  }
}

function disconnect() {
  const previous = session
  session = undefined
  if (previous) {
    clearInterval(previous.heartbeat)
    previous.socket.close()
  }
}

async function handleCommand(binding, socket, message) {
  if (session?.socket !== socket || typeof message.id !== 'string') return
  const reply = (payload) => {
    if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ id: message.id, ...payload }))
  }
  if (busy) {
    reply({ error: 'A Chrome operation is still running' })
    return
  }
  busy = true
  try {
    let result
    switch (message.action) {
      case 'read':
        result = await inDocument(binding, 'read')
        break
      case 'click':
        if (typeof message.selector !== 'string' || !message.selector.trim() || message.selector.length > 300) {
          throw new Error('Provide a CSS selector of at most 300 characters')
        }
        if (typeof message.label !== 'string' || !message.label.trim() || message.label.length > 160) {
          throw new Error('Provide the label returned by read_page')
        }
        result = await inDocument(binding, 'click', message.selector, message.label)
        break
      case 'screenshot':
        result = await capture(binding)
        break
      default:
        throw new Error('Unknown Chrome operation')
    }
    reply({ result })
  } catch (error) {
    reply({ error: error.message })
  } finally {
    busy = false
  }
}

async function connect(tabId, token) {
  if (pairing || busy) throw new Error('A Chrome operation is still running')
  if (!Number.isInteger(tabId) || !/^[a-f0-9]{64}$/.test(token)) {
    throw new Error('Select an HTTP(S) tab and enter the 64-character pairing token')
  }
  pairing = true
  try {
    const [entry] = await chrome.scripting.executeScript({
      target: { tabId }, func: interact, args: ['probe', null]
    })
    if (!entry?.documentId || entry.frameId !== 0 || !/^https?:\/\//.test(entry.result)) {
      throw new Error('Only an HTTP(S) main document can be paired')
    }
    disconnect()
    const binding = { tabId, documentId: entry.documentId }
    const socket = new WebSocket(endpoint)
    try {
      await new Promise((resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error('NEXUS pairing timed out')), 5000)
        socket.addEventListener('open', () => socket.send(JSON.stringify({ token })), { once: true })
        socket.addEventListener('error', () => reject(new Error('Could not reach the local NEXUS MCP server')), { once: true })
        socket.addEventListener('close', () => reject(new Error('NEXUS rejected the connection. Check the token and server.')), { once: true })
        socket.addEventListener('message', (event) => {
          if (event.data === '{"paired":true}') resolve()
          else reject(new Error('Unexpected pairing response'))
        }, { once: true })
        socket.addEventListener('close', () => clearTimeout(timeout), { once: true })
        socket.addEventListener('message', () => clearTimeout(timeout), { once: true })
      })
    } catch (error) {
      socket.close()
      throw error
    }

    session = {
      socket, binding,
      heartbeat: setInterval(() => {
        if (socket.readyState === WebSocket.OPEN) socket.send('{"heartbeat":true}')
      }, 20000)
    }
    socket.addEventListener('message', (event) => void handleCommand(binding, socket, JSON.parse(event.data)))
    socket.addEventListener('close', () => {
      if (session?.socket === socket) disconnect()
    })
    return new URL(entry.result).origin
  } finally {
    pairing = false
  }
}

chrome.tabs.onRemoved.addListener((tabId) => {
  if (session?.binding.tabId === tabId) disconnect()
})
chrome.tabs.onUpdated.addListener((tabId, change) => {
  if (session?.binding.tabId === tabId && change.status === 'loading') disconnect()
})
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (sender.url !== chrome.runtime.getURL('pair.html')) return
  if (message.action === 'pair') {
    void connect(message.tabId, message.token).then(
      (origin) => sendResponse({ message: 'Paired with ' + origin }),
      (error) => sendResponse({ message: error.message })
    )
    return true
  }
  if (message.action === 'disconnect') disconnect()
  sendResponse({ message: session ? 'Connected to the paired tab' : 'No tab paired' })
})
