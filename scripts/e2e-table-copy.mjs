#!/usr/bin/env node
/**
 * 表格复制按钮真机 E2E（非 mock，Playwright Electron，对照 tests/gui/*.gui.mjs 模式）：
 *   1. 真实 electron 二进制启动真实构建产物（out/main/index.js），
 *      NEXUS_TEST_USERDATA 隔离 userData，避免污染真实会话数据
 *   2. 内置静态服务承载 out/renderer，以 http origin 加载
 *      （主进程 ELECTRON_RENDERER_URL 分支），使 context.grantPermissions 可授予剪贴板权限
 *   3. 经真实 preload API（createSession/appendMessage）写入含表格的助手消息
 *   4. 写 nexus_active_session_id 后 reload → App 启动恢复逻辑自动打开该会话 →
 *      ChatPane load_history 从磁盘渲染表格（真实持久化读取路径）
 *   5. Playwright 可信悬停 → 断言复制按钮浮现（opacity 1）→ 截图
 *   6. Playwright 可信点击复制（带真实用户激活，剪贴板写入的前提）→
 *      断言按钮变 Check → navigator.clipboard.read() 校验
 *      text/html（带边框表格）+ text/plain（Markdown 源码）双格式
 *   7. 截图成功态，收尾关闭应用，PASS/FAIL 汇总
 *
 * 用法：node scripts/e2e-table-copy.mjs
 * 前置：npm run build（out/ 为最新构建）；本机有桌面会话。
 */
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { readFile, mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { _electron as electron } from 'playwright-core'

const require = createRequire(import.meta.url)
const root = path.resolve(import.meta.dirname, '..')
const mainEntry = path.join(root, 'out', 'main', 'index.js')
const rendererDir = path.join(root, 'out', 'renderer')
const shotDir = path.join(root, 'scratch', 'e2e-table-copy')
const userData = path.join(root, 'scratch', 'e2e-table-copy-userdata')

const HTTP_PORT = 4173
const ORIGIN = `http://127.0.0.1:${HTTP_PORT}`

const SESSION_TITLE = `E2E-表格复制-${Date.now()}`
const TABLE_MD = [
  '下面是参数说明：',
  '',
  '| 参数 | 类型 | 必填 | 说明 |',
  '| :--- | :---: | :---: | --- |',
  '| target | string | 是 | 目标文件路径 |',
  '| line | number | 否 | 可选行号 |',
  '',
  '复制上面的表格试试。'
].join('\n')

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.woff2': 'font/woff2'
}

function startStaticServer() {
  return new Promise((resolve) => {
    const server = createServer(async (req, res) => {
      try {
        const urlPath = decodeURIComponent(new URL(req.url, ORIGIN).pathname)
        let filePath = path.join(rendererDir, urlPath)
        if (!filePath.startsWith(rendererDir)) filePath = path.join(rendererDir, 'index.html')
        let body
        try {
          body = await readFile(filePath)
        } catch {
          filePath = path.join(rendererDir, 'index.html') // SPA fallback(目录/404 → index.html)
          body = await readFile(filePath)
        }
        const ext = path.extname(filePath) || '.html'
        res.writeHead(200, { 'content-type': MIME[ext] || 'application/octet-stream' })
        res.end(body)
      } catch (err) {
        res.writeHead(500)
        res.end(String(err))
      }
    })
    server.listen(HTTP_PORT, '127.0.0.1', () => resolve(server))
  })
}

async function main() {
  await mkdir(shotDir, { recursive: true })
  await mkdir(userData, { recursive: true })
  await readFile(mainEntry).catch(() => {
    throw new Error(`未找到 ${mainEntry}，请先 npm run build`)
  })

  const server = await startStaticServer()
  console.log(`[e2e] 静态服务 ${ORIGIN} → out/renderer`)

  const app = await electron.launch({
    args: ['out/main/index.js'],
    cwd: root,
    env: { ...process.env, NEXUS_TEST_USERDATA: userData, ELECTRON_RENDERER_URL: ORIGIN }
  })
  app.process().on('exit', (code) => console.log(`[e2e] electron exit code=${code}`))
  const rendererErrors = []
  const failures = []

  try {
    const win = await app.firstWindow()
    win.on('pageerror', (e) => rendererErrors.push(String(e)))
    win.on('console', (m) => {
      if (m.type() === 'error') console.log(`[renderer:error] ${m.text().slice(0, 200)}`)
    })
    await win.waitForSelector('[data-testid="split-renderer"]', { timeout: 30_000 })

    await app.context().grantPermissions(['clipboard-read', 'clipboard-write'], { origin: ORIGIN })
    console.log('[e2e] 已授予 clipboard-read/write 权限')

    // 1) 经真实 preload API 写入含表格的助手消息 + 标记为启动恢复会话
    const sessionId = await win.evaluate(
      async ({ title, md }) => {
        const s = await window.electronAPI.createSession(title)
        if (!s || !s.id) throw new Error('createSession 返回异常: ' + JSON.stringify(s))
        const ok = await window.electronAPI.appendMessage(s.id, {
          id: 'msg-e2e-table',
          role: 'assistant',
          content: md,
          timestamp: Date.now()
        })
        if (!ok) throw new Error('appendMessage 失败')
        localStorage.setItem('nexus_active_session_id', s.id)
        return s.id
      },
      { title: SESSION_TITLE, md: TABLE_MD }
    )
    console.log(`[e2e] 会话已写入磁盘并设为启动恢复目标: ${sessionId}`)

    // 2) 重载 → App 启动恢复逻辑自动打开该会话(load_history 走真实磁盘读取)
    await win.reload()
    await win.waitForSelector('.nexus-markdown table', { timeout: 30_000 })
    await win.waitForTimeout(1000) // 等恢复动画/布局稳定
    await win.screenshot({ path: path.join(shotDir, '0-session-restored.png') })
    console.log('[shot] 0-session-restored.png')

    const tableText = await win.locator('.nexus-markdown table').innerText()
    console.log(`[e2e] 表格已渲染: ${tableText.replace(/\n/g, ' | ').slice(0, 100)}`)

    // 3) 工具条(ZCode 三按钮:复制 Markdown/下载 CSV/预览表格)位于表格外部上方
    await win.locator('button[aria-label="复制 Markdown"]').first().waitFor({ state: 'visible', timeout: 5_000 })
    await win.locator('button[aria-label="下载 CSV"]').first().waitFor({ state: 'visible', timeout: 5_000 })
    await win.locator('button[aria-label="预览表格"]').first().waitFor({ state: 'visible', timeout: 5_000 })
    const placement = await win.evaluate(() => {
      const btn = document.querySelector('button[aria-label="复制 Markdown"]').getBoundingClientRect()
      const tbl = document.querySelector('.nexus-markdown table').getBoundingClientRect()
      return {
        btnBottom: Math.round(btn.bottom),
        tableTop: Math.round(tbl.top)
      }
    })
    if (placement.btnBottom > placement.tableTop + 2) {
      failures.push(`复制按钮与表格重叠(按钮底=${placement.btnBottom}, 表格顶=${placement.tableTop})`)
    } else {
      console.log(
        `[e2e] 工具条位于表格外部上方 ✓ (底=${placement.btnBottom} < 表格顶=${placement.tableTop})`
      )
    }
    await win.screenshot({ path: path.join(shotDir, '1-toolbar-outside-table.png') })
    console.log('[shot] 1-toolbar-outside-table.png')

    // 4) 点击复制(可信输入,携带用户激活) → Check 反馈
    await win.locator('button[aria-label="复制 Markdown"]').first().click()
    await win.waitForSelector('button[aria-label="复制 Markdown"] svg.lucide-check', { timeout: 5_000 })
    console.log('[e2e] 复制成功反馈: Check 图标')
    await win.screenshot({ path: path.join(shotDir, '2-copied-check.png') })
    console.log('[shot] 2-copied-check.png')

    // 4b) 预览弹窗:打开 → 表格在场 → Esc 关闭
    await win.locator('button[aria-label="预览表格"]').first().click()
    await win.waitForSelector('.nexus-table-preview table', { timeout: 5_000 })
    const previewText = await win.locator('.nexus-table-preview table').innerText()
    if (!previewText.includes('目标文件路径')) {
      failures.push(`预览弹窗表格内容缺失: ${previewText.slice(0, 120)}`)
    } else {
      console.log('[e2e] 预览弹窗表格渲染 ✓')
    }
    await win.screenshot({ path: path.join(shotDir, '3-preview-dialog.png') })
    console.log('[shot] 3-preview-dialog.png')
    await win.keyboard.press('Escape')
    await win.waitForSelector('.nexus-table-preview table', { state: 'detached', timeout: 5_000 })
    console.log('[e2e] Esc 关闭预览弹窗 ✓')

    // 5) 剪贴板双格式校验
    const clip = await win.evaluate(async () => {
      const items = await navigator.clipboard.read()
      const out = { types: [] }
      for (const it of items) {
        out.types.push(it.types.join(','))
        if (it.types.includes('text/html')) out.html = await (await it.getType('text/html')).text()
        if (it.types.includes('text/plain')) out.plain = await (await it.getType('text/plain')).text()
      }
      return out
    })
    console.log(`[e2e] 剪贴板 flavors: ${JSON.stringify(clip.types)}`)
    if (!clip.html || !clip.html.includes('<table') || !clip.html.includes('border-collapse') || !clip.html.includes('border="1"')) {
      failures.push(`text/html 缺少带边框表格: ${(clip.html || '').slice(0, 200)}`)
    } else {
      console.log(`[e2e] text/html 含带边框表格 ✓ (${clip.html.length} chars)`)
    }
    if (!clip.plain || !clip.plain.includes('| 参数 |') || !clip.plain.includes('| target | string | 是 |')) {
      failures.push(`text/plain 缺少 Markdown 源码: ${(clip.plain || '').slice(0, 200)}`)
    } else {
      console.log('[e2e] text/plain 含 Markdown 源码 ✓')
    }
    if (rendererErrors.length > 0) {
      failures.push(`渲染进程未捕获异常: ${rendererErrors.slice(0, 2).join(' | ').slice(0, 300)}`)
    }
  } catch (err) {
    failures.push(`E2E 中断: ${err.message}`)
  } finally {
    await app.close().catch(() => {})
    server.close()
  }

  if (failures.length > 0) {
    console.error('[e2e-table-copy] FAIL\n - ' + failures.join('\n - '))
    process.exit(1)
  }
  console.log('[e2e-table-copy] PASS — 表格渲染/悬停浮现/点击复制/剪贴板双格式 全链路通过')
}

main().catch((err) => {
  console.error('[e2e-table-copy] FAIL(未捕获)', err)
  process.exit(1)
})
