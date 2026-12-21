import * as fs from 'fs'
import * as path from 'path'

export type LogLevel = 'DEBUG' | 'INFO' | 'WARN' | 'ERROR'

export function maskSensitiveData(data: any): any {
  if (typeof data === 'string') {
    return data.replace(/sk-[a-zA-Z0-9_-]{10,}/g, (match) => {
      return match.slice(0, 5) + '***' + match.slice(-4)
    })
  }
  if (data && typeof data === 'object') {
    if (data instanceof Error) {
      return data
    }
    if (Array.isArray(data)) {
      return data.map(item => maskSensitiveData(item))
    }
    const result: Record<string, any> = {}
    for (const [k, v] of Object.entries(data)) {
      if (/key|secret|password|token/i.test(k) && typeof v === 'string') {
        result[k] = v.length > 8 ? v.slice(0, 4) + '***' + v.slice(-4) : '***'
      } else {
        result[k] = maskSensitiveData(v)
      }
    }
    return result
  }
  return data
}

class Logger {
  /** 单文件上限(超出后轮转到 .1,磁盘占用上限 ≈ 2×cap;历史上有过 10GB 无轮转事故) */
  private maxLogBytes = 10 * 1024 * 1024
  private logDir: string
  private logFilePath: string

  constructor() {
    this.logDir = path.resolve(process.cwd(), 'logs')
    try {
      if (!fs.existsSync(this.logDir)) {
        fs.mkdirSync(this.logDir, { recursive: true })
      }
    } catch {
      this.logDir = process.cwd()
    }
    this.logFilePath = path.join(this.logDir, 'nexus-agent.log')
  }

  public getLogFilePath(): string {
    return this.logFilePath
  }

  /** 测试/E2E 重定向日志目录(进程内热切换,避免读写真实运行日志) */
  public setLogDir(dir: string): void {
    try {
      fs.mkdirSync(dir, { recursive: true })
    } catch {
      /* 目录已存在或不可创建 */
    }
    this.logDir = dir
    this.logFilePath = path.join(dir, 'nexus-agent.log')
  }

  /** 调整轮转阈值(测试用小阈值验证轮转;生产默认 10MB) */
  public setMaxLogBytes(bytes: number): void {
    this.maxLogBytes = Math.max(1, bytes)
  }

  /** 超限时轮转:当前文件 → .1(覆盖旧备份)。失败静默,退化为继续追加 */
  private rotateIfNeeded(): void {
    try {
      const size = fs.statSync(this.logFilePath).size
      if (size < this.maxLogBytes) return
      try {
        fs.rmSync(this.logFilePath + '.1', { force: true })
      } catch {
        /* 旧备份不可删则轮转失败,本轮继续追加 */
      }
      fs.renameSync(this.logFilePath, this.logFilePath + '.1')
    } catch {
      /* 文件尚未创建(首次写入)或 stat 失败 → 直接追加 */
    }
  }

  private writeLog(level: LogLevel, moduleName: string, message: string, meta?: any): void {
    const timestamp = new Date().toISOString()
    let metaStr = ''
    if (meta !== undefined) {
      try {
        const masked = maskSensitiveData(meta)
        if (masked instanceof Error) {
          metaStr = '\n' + (masked.stack || masked.message)
        } else if (typeof masked === 'object') {
          metaStr = '\n' + JSON.stringify(masked, null, 2)
        } else {
          metaStr = ' ' + String(masked)
        }
      } catch {
        metaStr = ' [Serialization Error]'
      }
    }

    const logLine = '[' + timestamp + '] [' + level + '] [' + moduleName + '] ' + message + metaStr + '\n'

    if (level === 'ERROR') {
      console.error(logLine.trimEnd())
    } else if (level === 'WARN') {
      console.warn(logLine.trimEnd())
    } else {
      console.log(logLine.trimEnd())
    }

    try {
      this.rotateIfNeeded()
      fs.appendFileSync(this.logFilePath, logLine, 'utf-8')
    } catch (err) {
      console.error('Failed to write to log file:', err)
    }
  }

  public debug(module: string, message: string, meta?: any): void {
    this.writeLog('DEBUG', module, message, meta)
  }

  public info(module: string, message: string, meta?: any): void {
    this.writeLog('INFO', module, message, meta)
  }

  public warn(module: string, message: string, meta?: any): void {
    this.writeLog('WARN', module, message, meta)
  }

  public error(module: string, message: string, errorOrMeta?: any): void {
    this.writeLog('ERROR', module, message, errorOrMeta)
  }
}

export const logger = new Logger()
