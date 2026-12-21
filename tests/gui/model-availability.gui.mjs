/**
 * 「模型下拉只显示真实模型」实机 GUI E2E(Playwright _electron 驱动打包后的应用)。
 *
 * 真链路:真实应用 + 真实 preload/IPC + 真实宿主进程(UtilityProcess) + 真实 provider HTTP
 * 请求 → 本脚本内置的本地 mock 供应商服务器。替身只有「供应商」这一个外部依赖(不花真实 key),
 * 其余全部真实:真实回合、真实探测请求、过滤发生在真实渲染进程、断言读真实 DOM。
 *
 * 场景(对应实测事实:GET /models 非穷尽、别名可用、假模型名被 400 拒绝):
 *   1. 在首页输入框发一条真实消息 → 经 mock 供应商 SSE 回合 → 输入坞出现(含真实 ModelSelector)。
 *   2. mock 供应商:GET /v1/models 只列 real-model;alias-model 不在列表但 POST 200(别名);
 *      fake-model 被 POST 400 拒绝(不存在的模型名)。
 *   3. anthropic 未配置 key、ollama 本地服务未运行 → 整组应隐藏。
 * 期望:下拉只剩 real-model 与 alias-model,并显示「已隐藏 3 个」;列表只请求 1 次,
 *      且只对未命中列表的 2 个模型各 ping 1 次(命中列表的不再 ping)。
 *
 * 运行:node tests/gui/model-availability.gui.mjs(需先 npm run build)
 */
import { _electron as electron } from 'playwright-core'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer } from 'node:http'

const OUT = join(process.cwd(), 'docs', 'evidence', 'model-availability')
mkdirSync(OUT, { recursive: true })
const results = []
const ok = (name, pass, extra = '') => {
  results.push({ name, pass })
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}${extra ? '  — ' + extra : ''}`)
}

// ---- 本地 mock 供应商(OpenAI 兼容:探测 ping 走 JSON,真实回合走 SSE) ----
let listCalls = 0
const pingedModels = []
const server = createServer((req, res) => {
  if (req.method === 'GET' && (req.url || '').endsWith('/models')) {
    listCalls++
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ object: 'list', data: [{ id: 'real-model', object: 'model' }] }))
    return
  }
  let body = ''
  req.on('data', (c) => { body += c })
  req.on('end', () => {
    let parsed = {}
    try { parsed = JSON.parse(body || '{}') } catch { /* ignore */ }
    const model = parsed.model || ''
    // 探测 ping:单条 'ping' 消息、max_tokens=1、非流式
    const isProbe = !parsed.stream && parsed.max_tokens === 1 &&
      Array.isArray(parsed.messages) && parsed.messages.length === 1 && parsed.messages[0]?.content === 'ping'
    if (isProbe) pingedModels.push(model)
    if (model === 'fake-model') {
      // 与 api.deepseek.com 实测文案同形(不存在的模型名)
      res.writeHead(400, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({
        error: { message: 'The supported API model names are real-model, but you passed fake-model.' }
      }))
      return
    }
    // 别名:请求 alias-model,供应商解析为 real-model
    const resolved = model === 'alias-model' ? 'real-model' : model
    if (parsed.stream) {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' })
      res.write(`data: ${JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', model: resolved, choices: [{ index: 0, delta: { role: 'assistant', content: 'pong' } }] })}\n\n`)
      res.write(`data: ${JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', model: resolved, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`)
      res.write('data: [DONE]\n\n')
      res.end()
      return
    }
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({
      id: 'c1', object: 'chat.completion', model: resolved,
      choices: [{ index: 0, message: { role: 'assistant', content: 'pong' }, finish_reason: 'stop' }]
    }))
  })
})
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
const port = server.address().port
console.log(`INFO  mock 供应商监听 127.0.0.1:${port}`)

const userData = mkdtempSync(join(tmpdir(), 'nexus-model-avail-'))
writeFileSync(
  join(userData, 'agent-config.json'),
  JSON.stringify({
    activeProviderId: 'mock',
    activeModelId: 'alias-model',
    temperature: 0.2,
    providers: [
      {
        id: 'mock',
        name: 'Mock Provider',
        group: 'custom',
        enabled: true,
        baseURL: `http://127.0.0.1:${port}/v1`,
        apiKey: 'sk-mock',
        apiFormat: 'chat_completions',
        models: [
          { id: 'real-model', name: 'real-model', tags: ['1M'], enabled: true },
          { id: 'alias-model', name: 'alias-model', tags: ['1M'], enabled: true },
          { id: 'fake-model', name: 'fake-model', tags: ['1M'], enabled: true }
        ]
      },
      {
        id: 'anthropic',
        name: 'Anthropic',
        group: 'preset',
        enabled: true,
        baseURL: 'https://api.anthropic.com',
        apiKey: '',
        apiFormat: 'anthropic_messages',
        models: [
          { id: 'claude-3-7-sonnet-20250219', name: 'Claude Sonnet 3.7', tags: ['Thinking'], enabled: true },
          { id: 'claude-3-5-sonnet-20241022', name: 'Claude Sonnet 3.5', tags: ['High'], enabled: true },
          { id: 'claude-3-5-haiku-20241022', name: 'Claude Haiku 3.5', tags: ['Medium'], enabled: true }
        ]
      },
      {
        id: 'ollama',
        name: 'Ollama (Local)',
        group: 'preset',
        enabled: true,
        baseURL: 'http://localhost:11434/v1',
        apiKey: 'ollama',
        apiFormat: 'chat_completions',
        models: [
          { id: 'llama3.2', name: 'Llama 3.2', tags: ['Local'], enabled: true },
          { id: 'qwen2.5-coder', name: 'Qwen 2.5 Coder', tags: ['Local'], enabled: true }
        ]
      }
    ]
  }, null, 2)
)

const app = await electron.launch({
  args: ['out/main/index.js'],
  cwd: process.cwd(),
  env: { ...process.env, NEXUS_TEST_USERDATA: userData }
})
const win = await app.firstWindow()
win.on('pageerror', (e) => console.log('[pageerror]', String(e).slice(0, 200)))
await win.waitForLoadState('domcontentloaded')

try {
  // G0 真实回合:空态输入框发消息 → mock 供应商 SSE → 输入坞出现(含真实 ModelSelector)
  const composer = win.locator('[data-testid^="chat-pane-"] textarea').first()
  await composer.waitFor({ state: 'visible', timeout: 30000 })
  await composer.fill('hello from gui e2e')
  await composer.press('Enter')
  await win.waitForSelector('text=pong', { timeout: 30000 })
  ok('G0 真实回合完成(mock 供应商 SSE)且输入坞渲染', true)

  await win.waitForSelector('[data-testid="model-selector-trigger"]', { timeout: 30000 })
  await win.locator('[data-testid="model-selector-trigger"]').first().click()
  await win.waitForSelector('[data-testid="model-selector-menu"]', { timeout: 10000 })
  // 校验落地后不可用项才从 DOM 消失:等 fake-model 消失(而不是等某个提示出现)
  await win.waitForFunction(
    () => !(document.querySelector('[data-testid="model-selector-menu"]')?.textContent || '').includes('fake-model'),
    undefined,
    { timeout: 30000 }
  )
  await win.waitForTimeout(300)

  const menuText = await win.locator('[data-testid="model-selector-menu"]').first().innerText()
  const rowText = (await win.locator('[data-testid="model-selector-menu"] button').allInnerTexts()).join('\n')

  ok('G1 确证可用的模型出现(列表命中)', rowText.includes('real-model'), rowText.replace(/\n/g, ' | '))
  ok('G2 别名模型保留(不在列表但真实可调用)', rowText.includes('alias-model'))
  ok('G3 被供应商拒绝的模型名不出现(HTTP 400)', !menuText.includes('fake-model'))
  ok('G4 未配置 key 的供应商整组不出现', !menuText.includes('Anthropic'))
  ok('G5 未运行的本地服务整组不出现', !menuText.includes('Ollama'))
  // 对齐 ZCode:列表只呈现可用项,不堆「已隐藏 N 个」计数,也没有重试入口
  ok(
    'G6 无「已隐藏 N 个」汇总提示与重试入口',
    !menuText.includes('已隐藏') && !menuText.includes('重新校验'),
    menuText.replace(/\n/g, ' | ')
  )

  ok('G7 列表端点只请求 1 次(命中即确证 + 宿主缓存)', listCalls === 1, `listCalls=${listCalls}`)
  ok(
    'G8 只对未命中列表的模型逐个 ping',
    JSON.stringify([...pingedModels].sort()) === JSON.stringify(['alias-model', 'fake-model']),
    pingedModels.join(',')
  )

  await win.screenshot({ path: join(OUT, 'dropdown.png') })
  console.log('INFO  截图 → docs/evidence/model-availability/dropdown.png')
} catch (err) {
  ok(`异常: ${String(err).slice(0, 300)}`, false)
  await win.screenshot({ path: join(OUT, 'failure.png') }).catch(() => undefined)
} finally {
  await app.close().catch(() => undefined)
  server.close()
  rmSync(userData, { recursive: true, force: true })
}

const failed = results.filter((r) => !r.pass)
console.log(`\n${results.length - failed.length}/${results.length} PASS`)
process.exit(failed.length > 0 ? 1 : 0)
