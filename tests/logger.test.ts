import { describe, it, expect, beforeAll } from 'bun:test'
import { logger, maskSensitiveData } from '../src/main/utils/logger'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'

// 测试隔离:重定向到临时目录,避免读写真实 logs/nexus-agent.log
// (曾因真实日志累积 10GB 导致 readFileSync ENOMEM)
beforeAll(() => {
  logger.setLogDir(fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-logger-test-')))
})

describe('Logger & Observability — TDD: 结构化日志系统', () => {
  it('masks sensitive API keys in strings and nested objects', () => {
    // 合成的同形状假 key（sk- + 32 hex）— 脱敏逻辑只依赖形状，严禁用真实凭据做测试输入
    const rawApiKey = 'sk-0f1e2d3c4b5a69788796a5b4c3d2e1f0'
    const masked = maskSensitiveData(rawApiKey)
    expect(masked).not.toContain('0f1e2d3c4b5a69788796a5b4c3d2e1f0')
    expect(masked).toContain('***')

    const obj = { apiKey: rawApiKey, model: 'deepseek-chat', prompt: 'test' }
    const maskedObj = maskSensitiveData(obj)
    expect(maskedObj.apiKey).toContain('***')
    expect(maskedObj.model).toBe('deepseek-chat')
  })

  it('writes structured log entries with level, module, and timestamp to log file', () => {
    logger.info('TestModule', 'Hello observability test log message', { count: 42 })

    const logPath = logger.getLogFilePath()
    expect(fs.existsSync(logPath)).toBe(true)

    const content = fs.readFileSync(logPath, 'utf-8')
    expect(content).toContain('[INFO]')
    expect(content).toContain('[TestModule]')
    expect(content).toContain('Hello observability test log message')
    expect(content).toContain('42')
  })

  it('handles error objects with full stack traces', () => {
    const err = new Error('Simulated LLM API failure')
    logger.error('LLMProvider', 'Request failed', err)

    const logPath = logger.getLogFilePath()
    const content = fs.readFileSync(logPath, 'utf-8')
    expect(content).toContain('[ERROR]')
    expect(content).toContain('Simulated LLM API failure')
  })

  it('rotates the log file when it exceeds the size cap', () => {
    // 小阈值触发轮转:超过 1KB 后的下一次写入应把当前文件轮转到 .1
    logger.setMaxLogBytes(1024)
    for (let i = 0; i < 30; i++) {
      logger.info('RotationTest', `filler line ${i} ${'x'.repeat(64)}`)
    }

    const logPath = logger.getLogFilePath()
    expect(fs.existsSync(logPath + '.1')).toBe(true)

    const rotated = fs.readFileSync(logPath + '.1', 'utf-8')
    const current = fs.readFileSync(logPath, 'utf-8')
    // .1 为轮转前的历史内容(可能被多次轮转覆盖,只断言含填充行);
    // 最新行必在当前文件,且不出现在轮转备份中(新旧分离)
    expect(rotated).toContain('filler line')
    expect(current).toContain('filler line 29')
    expect(rotated).not.toContain('filler line 29')
    // 当前文件不超过阈值(单行 + 一次余量)
    expect(Buffer.byteLength(current, 'utf-8')).toBeLessThan(1024 + 512)

    // 恢复默认阈值,避免影响后续用例
    logger.setMaxLogBytes(10 * 1024 * 1024)
  })
})
