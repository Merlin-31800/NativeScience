import * as fs from 'fs'
import * as path from 'path'
import { createTransport } from 'nodemailer'
import { logger } from '../utils/logger'
import type { CronRun, MailerConfig } from '../../shared/types'
import { validateNativeQqMailConfig } from '../../shared/qqMailConfig'
import { renderMarkdownToHtml, escapeHtml } from './markdown'

/**
 * 自动化 run 邮件通知：配置存 <userData>/mailer.json（QQ 邮箱需 SMTP 授权码）。
 * 发送失败只记日志不抛出——邮件是旁路能力，绝不能影响执行记录/系统通知主链路。
 * dir 全部显式传入，不依赖 electron app，便于单测注入临时目录。
 */

export type SendMailPayload = {
  from: string
  to: string
  subject: string
  text: string
  html?: string
  attachments?: Array<{ filename: string; path: string }>
}
export type TransporterLike = { sendMail: (mail: SendMailPayload) => Promise<unknown> }
export type TransporterFactory = (opts: Record<string, unknown>) => TransporterLike

/** 附件上限：QQ SMTP 整封邮件约 50MB，取保守值；单文件超总量上限的直接跳过 */
export const MAIL_ATTACH_MAX_FILES = 5
export const MAIL_ATTACH_MAX_TOTAL_BYTES = 20 * 1024 * 1024

/** 产出目录附件收集：只扫顶层，取 run 开始后修改过的文件，新者优先，超上限截断 */
export function collectOutputAttachments(
  outputDir: string,
  sinceMs: number
): { files: Array<{ name: string; path: string; size: number }>; skippedCount: number } {
  try {
    const candidates: Array<{ name: string; path: string; size: number; mtimeMs: number }> = []
    for (const entry of fs.readdirSync(outputDir, { withFileTypes: true })) {
      if (!entry.isFile()) continue
      const p = path.join(outputDir, entry.name)
      try {
        const st = fs.statSync(p)
        if (st.mtimeMs >= sinceMs && st.size <= MAIL_ATTACH_MAX_TOTAL_BYTES) {
          candidates.push({ name: entry.name, path: p, size: st.size, mtimeMs: st.mtimeMs })
        }
      } catch {
        // 单个文件 stat 失败（被占用/权限）跳过即可
      }
    }
    candidates.sort((a, b) => b.mtimeMs - a.mtimeMs)
    const files: Array<{ name: string; path: string; size: number }> = []
    let total = 0
    for (const f of candidates) {
      if (files.length >= MAIL_ATTACH_MAX_FILES || total + f.size > MAIL_ATTACH_MAX_TOTAL_BYTES) break
      files.push(f)
      total += f.size
    }
    return { files, skippedCount: candidates.length - files.length }
  } catch {
    return { files: [], skippedCount: 0 }
  }
}

const defaultTransporterFactory: TransporterFactory = (opts) =>
  createTransport(opts as Parameters<typeof createTransport>[0])
let transporterFactory: TransporterFactory = defaultTransporterFactory

/** 测试注入假 transporter；传 null 恢复 nodemailer 默认 */
export function setTransporterFactory(factory: TransporterFactory | null): void {
  transporterFactory = factory ?? defaultTransporterFactory
}

export function mailerConfigPath(dir: string): string {
  return path.join(dir, 'mailer.json')
}

export function loadMailConfig(dir: string): MailerConfig | null {
  try {
    const raw = JSON.parse(fs.readFileSync(mailerConfigPath(dir), 'utf-8'))
    return raw && typeof raw === 'object' ? (raw as MailerConfig) : null
  } catch {
    return null
  }
}

export function saveMailConfig(dir: string, config: MailerConfig): boolean {
  try {
    fs.writeFileSync(mailerConfigPath(dir), JSON.stringify(config, null, 2), 'utf-8')
    return true
  } catch (error) {
    logger.error('MainProcess', 'save mailer config failed', error)
    return false
  }
}

export function mailConfigured(config: MailerConfig | null): boolean {
  return validateNativeQqMailConfig(config).status === 'valid'
}

export function cronRunStatusText(status: CronRun['status']): string {
  return status === 'succeeded' ? '执行成功' : status === 'failed' ? '执行失败' : status === 'skipped' ? '已跳过' : '执行中'
}

function formatDuration(ms: number): string {
  const totalSec = Math.round(ms / 1000)
  if (totalSec < 60) return `${totalSec} 秒`
  const min = Math.floor(totalSec / 60)
  const sec = totalSec % 60
  if (min < 60) return sec ? `${min} 分 ${sec} 秒` : `${min} 分`
  const h = Math.floor(min / 60)
  const rm = min % 60
  return rm ? `${h} 小时 ${rm} 分` : `${h} 小时`
}

/** 邮件主题/正文构造（纯函数，供测试断言）。2026-11-05 任务书：恢复触发方式/执行耗时/会话（存在时）
 *  三个有价值字段（text 与 html 语义一致）；2026-11-02 极简瘦身对装饰性元数据（开始时间等）仍然有效 */
export function buildCronRunMail(run: CronRun, taskTitle: string): { subject: string; text: string; html: string } {
  const subject = `自动化 · ${taskTitle} · ${cronRunStatusText(run.status)}`
  const metaLines = [
    `触发方式：${run.trigger === 'manual' ? '手动执行' : '定时执行'}`,
    run.durationMs ? `执行耗时：${formatDuration(run.durationMs)}` : '',
    run.sessionId ? `会话：${run.sessionId}` : ''
  ].filter(Boolean)
  const meta = metaLines.length ? '\n' + metaLines.join('\n') : ''
  const resultText =
    run.summary?.trim() ??
    (run.error ? `执行失败：${run.error.slice(0, 500)}` : undefined) ??
    (run.status === 'skipped' ? '本次被跳过：上一次执行尚未结束' : undefined) ??
    (run.status === 'succeeded' ? '（本次执行无文本产出）' : undefined)
  const result = resultText ? `\n执行结果：\n${resultText.slice(0, 1500)}` : ''
  const text = `任务：${taskTitle}${meta}${result}`
  const metaHtml = metaLines
    .map((l) => `<p style="color:#666;font-size:13px;margin:2px 0">${escapeHtml(l)}</p>`)
    .join('')
  const bodyHtml = resultText
    ? renderMarkdownToHtml(resultText.slice(0, 4000))
    : `<p style="color:#888">（本次执行无文本产出）</p>`
  const html =
    `<div style="font-family:-apple-system,'Segoe UI','Microsoft YaHei',sans-serif;color:#1f2328;max-width:680px">` +
    `<h1 style="font-size:20px;margin:0 0 12px">${escapeHtml(taskTitle)}</h1>` +
    metaHtml +
    bodyHtml +
    `<hr style="border:none;border-top:1px solid #eee;margin:16px 0" />` +
    `<p style="color:#999;font-size:12px;margin:0">本邮件由 Nexus 自动化自动发送，无需回复。</p>` +
    `</div>`
  return { subject, text, html }
}

function createConfiguredTransporter(config: MailerConfig): TransporterLike {
  return transporterFactory({
    host: config.host,
    port: config.port || 465,
    secure: config.secure !== false,
    auth: { user: config.user, pass: config.authCode },
    // SMTP 挂起不能拖死主流程/IPC
    connectionTimeout: 15_000,
    greetingTimeout: 10_000,
    socketTimeout: 30_000
  })
}

export interface CronRunMailOptions {
  /** 任务产出目录；提供且 attachOutputs 时收集 run 期间生成的文件作为附件 */
  outputDir?: string
  attachOutputs?: boolean
}

export async function sendCronRunEmail(
  dir: string,
  run: CronRun,
  taskTitle: string,
  opts?: CronRunMailOptions
): Promise<void> {
  const config = loadMailConfig(dir)
  if (!mailConfigured(config)) return
  const { subject, text, html } = buildCronRunMail(run, taskTitle)
  let attachments: SendMailPayload['attachments']
  let body = text
  if (opts?.attachOutputs && opts.outputDir) {
    const { files, skippedCount } = collectOutputAttachments(opts.outputDir, new Date(run.startedAt).getTime())
    if (files.length) {
      attachments = files.map((f) => ({ filename: f.name, path: f.path }))
      body += `\n\n附件（${files.length} 个）：\n${files.map((f) => `· ${f.name}（${(f.size / 1024).toFixed(1)} KB）`).join('\n')}`
      if (skippedCount > 0) body += `\n（另有 ${skippedCount} 个文件超出附件上限未附带，见产出目录）`
    }
  }
  try {
    const transporter = createConfiguredTransporter(config!)
    await transporter.sendMail({ from: config!.from || config!.user, to: config!.to, subject, text: body, html, attachments })
  } catch (error) {
    logger.error('MainProcess', `cron run email failed (run ${run.runId})`, error)
  }
}

export async function sendTestEmail(dir: string): Promise<{ ok: boolean; error?: string }> {
  const config = loadMailConfig(dir)
  if (!mailConfigured(config)) return { ok: false, error: '邮件尚未配置或未启用（<userData>/mailer.json）' }
  try {
    const transporter = createConfiguredTransporter(config!)
    await transporter.sendMail({
      from: config!.from || config!.user,
      to: config!.to,
      subject: 'NEXUS 自动化邮件测试',
      text: `这是一封测试邮件，来自 NEXUS 自动化邮件通知。\n\n配置：${config!.user} → ${config!.to}\n发送时间：${new Date().toLocaleString('zh-CN')}\n\n收到即说明 SMTP 配置正确，自动化执行结果将发送到此邮箱。`
    })
    return { ok: true }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    logger.error('MainProcess', 'test email failed', error)
    return { ok: false, error: message }
  }
}
