import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { imageSize } from 'image-size'
import { chromium } from '@playwright/test'
import { spawnSync } from 'node:child_process'
import { query } from '../../src/agent/core/query'
import { ToolOrchestrator } from '../../src/agent/core/ToolOrchestrator'
import { closeMcpConnections, connectMcpServers } from '../../src/main/agent/mcp'
import type { ILLMProvider } from '../../src/main/agent/providers/LLMProvider'
import { ToolRegistry } from '../../src/main/agent/tools/ToolRegistry'

const directory = import.meta.dir
const manual = process.argv.includes('--current-profile')
const workspace = await mkdtemp(path.join(tmpdir(), 'nexus-chrome-smoke-'))
const evidenceName = manual ? 'chrome-agent-current-profile.jpg' : 'chrome-agent-chromium.jpg'
const output = path.resolve(directory, '../../test-results', evidenceName)
const token = randomBytes(32).toString('hex')
const registry = new ToolRegistry()
const extension = path.join(directory, 'extension')
const extensionId = 'fokhhfcfamibabjofcakfkkhhaeifmda'
const fixture = await readFile(path.join(directory, 'fixture.html'))
const site = createServer((_request, response) => {
  response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
  response.end(fixture)
})
const prefix = 'mcp__chrome__'
let browser: Awaited<ReturnType<typeof chromium.launchPersistentContext>> | undefined
let observedUrl: string

try {
  await new Promise<void>((resolve, reject) => {
    site.once('error', reject)
    site.listen(0, '127.0.0.1', resolve)
  })
  const address = site.address()
  assert.ok(address && typeof address === 'object')
  const url = 'http://127.0.0.1:' + address.port
  observedUrl = url + '/'
  await mkdir(path.join(workspace, '.nexus'))
  await writeFile(path.join(workspace, '.nexus/mcp.json'), JSON.stringify({
    mcpServers: { chrome: {
      command: 'node', args: [path.join(directory, 'server.mjs')],
      env: { NEXUS_CHROME_PAIR_TOKEN: token }, alwaysLoad: true
    } }
  }))
  const connected = await connectMcpServers(workspace, registry)
  assert.deepEqual(connected.connected, ['chrome'], JSON.stringify(connected.failed))
  assert.equal(connected.tools.length, 3)
  assert.equal(registry.getTool(prefix + 'click')?.requiresApproval?.({}), true)
  const direct = (tool: string, args: Record<string, unknown> = {}) =>
    registry.getTool(prefix + tool)!.execute(args, { workspaceRoot: workspace })
  await assert.rejects(direct('read_page'), /pair the target tab first/i)

  const connect = (origin: string) => new WebSocket('ws://127.0.0.1:17361/chrome-agent', { origin })
  // Node ws can set Origin and exposes the rejected upgrade status.
  const authCheck = `
    import assert from 'node:assert/strict'
    import WebSocket from 'ws'
    const endpoint = 'ws://127.0.0.1:17361/chrome-agent'
    await new Promise((resolve, reject) => {
      const socket = new WebSocket(endpoint, { origin: 'http://127.0.0.1' })
      socket.on('error', reject)
      socket.on('open', () => reject(new Error('Unexpected upgrade')))
      socket.on('unexpected-response', (_request, response) => {
        response.resume()
        if (response.statusCode === 403) resolve()
        else reject(new Error('Expected HTTP 403'))
      })
    })
    await new Promise((resolve, reject) => {
      const socket = new WebSocket(endpoint, { origin: 'chrome-extension://' + process.argv[1] })
      socket.on('error', reject)
      socket.on('open', () => socket.send(JSON.stringify({ token: '0'.repeat(64) })))
      socket.on('message', () => reject(new Error('Unexpected pairing response')))
      socket.on('close', (code) => {
        if (code === 1008) resolve()
        else reject(new Error('Expected pairing rejection'))
      })
    })
  `
  const auth = spawnSync('node', ['--input-type=module', '-e', authCheck, extensionId], {
    cwd: directory, encoding: 'utf8', timeout: 4000
  })
  assert.equal(auth.status, 0, auth.stderr || String(auth.error))
  console.log('Rejected foreign origin and invalid pairing token.')

  if (manual) {
    console.log('Open ' + url + ' in your usual Chrome profile.')
    console.log('Open the NEXUS Chrome Agent toolbar popup, paste this token and click Pair this tab.')
    console.log(token)
    const deadline = Date.now() + 300000
    for (;;) {
      try {
        await direct('read_page')
        break
      } catch (error) {
        if (!String(error).includes('pair the target tab first') || Date.now() > deadline) throw error
        await Bun.sleep(1000)
      }
    }
  } else {
    const testExtension = path.join(workspace, 'extension')
    await cp(extension, testExtension, { recursive: true })
    // Headless Chromium has no toolbar. Grant the disposable extension access
    // to the loopback fixture so the popup can be exercised as an extension page.
    const manifestPath = path.join(testExtension, 'manifest.json')
    const manifest = JSON.parse(await readFile(manifestPath, 'utf8'))
    manifest.host_permissions = ['http://127.0.0.1/*']
    await writeFile(manifestPath, JSON.stringify(manifest))
    browser = await chromium.launchPersistentContext(path.join(workspace, 'profile'), {
      channel: 'chromium', headless: true,
      args: ['--disable-extensions-except=' + testExtension, '--load-extension=' + testExtension]
    })
    const tab = browser.pages()[0] ?? await browser.newPage()
    await tab.goto(url)
    await tab.bringToFront()
    const popup = await browser.newPage()
    await popup.goto('chrome-extension://' + extensionId + '/pair.html')
    await popup.locator('#token').fill(token)
    await tab.bringToFront()
    await popup.locator('#pair').evaluate((button: HTMLElement) => button.click())
    await popup.getByText('Paired with ' + url, { exact: true }).waitFor({ timeout: 7000 })
  }

  let calls = 0
  let approvals = 0
  const provider: ILLMProvider = {
    async chatStream(messages, tools) {
      const getTool = (name: string) => {
        const call = messages.flatMap((message) => message.tool_calls ?? [])
          .findLast((tool) => tool.function.name === prefix + name)
        assert.ok(call)
        const result = messages.findLast((message) => message.role === 'tool' && message.tool_call_id === call.id)
        assert.ok(result, 'Expected tool result for ' + name)
        return result
      }
      const use = (name: string, args: Record<string, unknown> = {}) => {
        assert.ok(tools.some((tool) => tool.name === prefix + name))
        return { fullThinking: '', fullContent: '', toolCalls: [{ id: 'smoke-' + calls, name: prefix + name, arguments: args }] }
      }
      switch (++calls) {
        case 1: return use('read_page')
        case 2: {
          const page = JSON.parse((getTool('read_page').content ?? '').split('\n', 1)[0])
          assert.equal(page.url, observedUrl)
          assert.match(page.text, /Awaiting click/)
          const locator = page.controls.find((control: { label: string }) => control.label === 'Verify click')
          assert.ok(locator)
          await assert.rejects(direct('click', { ...locator, label: 'Wrong label' }), /target changed/i)
          return use('click', locator)
        }
        case 3: return use('read_page')
        case 4:
          assert.match(getTool('read_page').content ?? '', /Click verified/)
          return use('screenshot')
        default: {
          const image = getTool('screenshot').toolContent?.find((block) => block.type === 'image')
          assert.ok(image, 'Screenshot must reach the provider as a typed image')
          assert.equal(image.mimeType, 'image/jpeg')
          const bytes = Buffer.from(image.dataUrl.split(',')[1], 'base64')
          const size = imageSize(bytes)
          assert.ok(size.width >= 300 && size.height >= 200)
          await mkdir(path.dirname(output), { recursive: true })
          await writeFile(output, bytes)
          return { fullThinking: '', fullContent: 'Click verified and captured.', toolCalls: [] }
        }
      }
    }
  }

  const turn = query({
    provider, toolRegistry: registry, orchestrator: new ToolOrchestrator(registry),
    workspaceRoot: workspace, messages: [{ role: 'user', content: 'Read the test page, click Verify click, then capture a screenshot.' }],
    onApprovalRequired: async (request) => {
      assert.equal(request.toolName, prefix + 'click')
      approvals++
      return true
    }
  })
  for await (const event of turn) {
    if (event.type === 'error') throw new Error(event.message)
    if (event.type === 'tool_call_complete') {
      assert.ok(!event.result.isError, event.result.error)
      console.log(event.result.name + ' passed')
    }
  }
  assert.equal(calls, 5)
  assert.equal(approvals, 1)

  if (browser) {
    const tab = browser.pages().find((page) => page.url() === observedUrl)!
    await tab.reload()
    await assert.rejects(direct('read_page'), /document|frame|access|pair the target tab first/i)
    console.log('Reload invalidated the paired document.')
  }
  console.log('Saved ' + output)
} finally {
  await browser?.close()
  await closeMcpConnections(registry)
  site.close()
  // Only remove the freshly allocated test directory inside the system temp directory.
  const relative = path.relative(tmpdir(), workspace)
  if (/^nexus-chrome-smoke-[a-zA-Z0-9]+$/.test(relative)) {
    await rm(workspace, { recursive: true, force: true, maxRetries: 3 })
  }
}
