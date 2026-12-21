import { describe, it, expect, beforeEach, afterEach } from 'bun:test'
import * as fs from 'fs'
import * as path from 'path'
import * as os from 'os'
import { redactSecrets, redactMemoryItemFields, REDACTED_SECRET } from '../src/main/agent/memory/redactSecrets'
import { MemoryExtractor } from '../src/main/agent/memory/MemoryExtractor'
import { MemoryManager } from '../src/main/agent/memory/MemoryManager'

describe('redactSecrets (Codex phase1 redact_secrets 对齐)', () => {
  it('redacts common credential forms', () => {
    expect(redactSecrets('key is sk-proj-abcdefghijklmnopqrst0123')).toBe(`key is ${REDACTED_SECRET}`)
    expect(redactSecrets('token ghp_abcdefghijklmnopqrstuvwxyz123456 leaked')).toContain(REDACTED_SECRET)
    expect(redactSecrets('AKIAIOSFODNN7EXAMPLE')).toBe(REDACTED_SECRET)
    expect(redactSecrets('AIzaSyA1234567890abcdefghijklmnopqrstuvw')).toBe(REDACTED_SECRET)
    expect(redactSecrets('xoxb-1234567890abcDEF-0987654321zyxWVU')).toBe(REDACTED_SECRET)
    expect(redactSecrets('Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.sig'))
      .toBe(`Authorization: Bearer ${REDACTED_SECRET}`)
    expect(redactSecrets('password=hunter2secret')).toBe(`password=${REDACTED_SECRET}`)
    expect(redactSecrets('client_secret: "super-hidden-value-123"')).toBe(`client_secret: ${REDACTED_SECRET}`)
    expect(redactSecrets('deadbeefdeadbeefdeadbeefdeadbeef')).toBe(REDACTED_SECRET)
    expect(redactSecrets('-----BEGIN RSA PRIVATE KEY-----\nMIIEow...\n-----END RSA PRIVATE KEY-----')).toBe(REDACTED_SECRET)
  })

  it('leaves ordinary prose (incl. Chinese) untouched', () => {
    const text = '用户偏好：中文回答，测试用 bun test；架构决策记录在 docs/报告.md，路径 src/main/agent'
    expect(redactSecrets(text)).toBe(text)
    expect(redactSecrets('the task took 25 minutes and 30 seconds')).toBe('the task took 25 minutes and 30 seconds')
  })

  it('redacts all fields of a memory item', () => {
    const item = redactMemoryItemFields({
      name: 'deploy key ghp_abcdefghijklmnopqrstuvwxyz123456',
      description: 'uses sk-abcdefghijklmnopqrstuvwx',
      content: 'run with api_key=abcdef1234567890abcdef'
    })
    expect(item.name).toContain(REDACTED_SECRET)
    expect(item.description).toContain(REDACTED_SECRET)
    expect(item.content).toContain(REDACTED_SECRET)
    expect(item.content).not.toContain('abcdef1234567890abcdef')
  })
})

describe('MemoryExtractor 落盘前统一脱敏', () => {
  let root: string
  let memoryDir: string
  beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-redact-')); memoryDir = path.join(root, 'memory') })
  afterEach(() => { try { fs.rmSync(root, { recursive: true, force: true }) } catch {} })

  it('regex fallback path persists redacted content only', async () => {
    const manager = new MemoryManager({ workspaceRoot: root, customMemoryDir: memoryDir })
    const extractor = new MemoryExtractor({ memoryManager: manager, mode: 'regex' })
    const secret = 'sk-regexfallbacksecret01'
    const saved = await extractor.extractFromTurn([
      { role: 'user', content: `记住 我们的 staging api_key=${secret} 不要写进文档` }
    ])
    expect(saved.length).toBeGreaterThan(0)
    const onDisk = fs.readFileSync(path.join(memoryDir, saved[0].filename), 'utf8')
    expect(onDisk).toContain(REDACTED_SECRET)
    expect(onDisk).not.toContain(secret)
  })
})
