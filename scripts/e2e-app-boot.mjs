#!/usr/bin/env node
/**
 * 真机 Electron 启动冒烟 E2E（非 mock）：
 *   1. 用真实 electron 二进制启动真实构建产物（out/main/index.js）
 *   2. 打开 Chromium 远程调试端口，轮询 /json/list
 *   3. 断言 renderer 页面真实加载（URL 指向 out/renderer/index.html 且非 about:blank）
 *   4. 断言主进程无 "A JavaScript error occurred"（主进程崩溃特征）
 *   5. 收尾杀掉 electron 进程树
 *
 * 用法：node scripts/e2e-app-boot.mjs
 * 前置：npm run build（out/ 为最新构建）；本机有桌面会话（窗口可创建）。
 */
import { spawn, execSync } from 'node:child_process'
import { createRequire } from 'node:module'
import path from 'node:path'
import http from 'node:http'

const require = createRequire(import.meta.url)
const electronBin = require('electron')
const root = path.resolve(import.meta.dirname, '..')
const mainEntry = path.join(root, 'out', 'main', 'index.js')
const DEBUG_PORT = 9333
const BOOT_TIMEOUT_MS = 45_000

const child = spawn(electronBin, [mainEntry, `--remote-debugging-port=${DEBUG_PORT}`], {
  cwd: root,
  stdio: ['ignore', 'pipe', 'pipe'],
  windowsHide: false,
})

let stderr = ''
let exited = null
child.stderr.on('data', (d) => {
  stderr += String(d)
})
child.on('exit', (code) => {
  exited = code
})

function killTree() {
  try {
    if (process.platform === 'win32') {
      execSync(`taskkill /pid ${child.pid} /T /F`, { stdio: 'ignore' })
    } else {
      child.kill('SIGKILL')
    }
  } catch {
    /* already gone */
  }
}

function fetchJson(port, pathName) {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port, path: pathName, timeout: 3000 }, (res) => {
      let body = ''
      res.on('data', (d) => (body += d))
      res.on('end', () => {
        try {
          resolve(JSON.parse(body))
        } catch (err) {
          reject(err)
        }
      })
    })
    req.on('error', reject)
    req.on('timeout', () => {
      req.destroy()
      reject(new Error('timeout'))
    })
  })
}

const deadline = Date.now() + BOOT_TIMEOUT_MS
let pages = null
let lastErr = null
while (Date.now() < deadline) {
  if (exited !== null) break
  try {
    const list = await fetchJson(DEBUG_PORT, '/json/list')
    const rendererPages = list.filter(
      (t) =>
        t.type === 'page' &&
        /out[\\/]renderer[\\/]index\.html|localhost/i.test(t.url || '') &&
        !/devtools/i.test(t.url || ''),
    )
    if (rendererPages.length > 0) {
      pages = rendererPages
      break
    }
  } catch (err) {
    lastErr = err
  }
  await new Promise((r) => setTimeout(r, 500))
}

const crashMarker = /A JavaScript error occurred|Cannot find module|Uncaught Exception/i.test(stderr)
let ok = true
const failures = []

if (exited !== null) {
  ok = false
  failures.push(`electron 进程提前退出 code=${exited}`)
}
if (!pages) {
  ok = false
  failures.push(`调试端口未见 renderer 页面（lastErr=${lastErr}）`)
} else {
  console.log(
    `[app-boot-e2e] renderer 已加载: ${pages.map((p) => (p.title || '(无标题)') + ' <' + p.url + '>').join(' | ')}`,
  )
}
if (crashMarker) {
  ok = false
  failures.push(`主进程 stderr 出现崩溃特征: ${stderr.split('\n').filter((l) => /error/i.test(l)).slice(0, 3).join(' | ')}`)
}

killTree()

if (!ok) {
  console.error('[app-boot-e2e] FAIL\n - ' + failures.join('\n - '))
  if (stderr) console.error('[app-boot-e2e] stderr tail:\n' + stderr.slice(-1500))
  process.exit(1)
}
console.log('[app-boot-e2e] PASS — 真实 Electron 启动、renderer 加载、无主进程崩溃')
