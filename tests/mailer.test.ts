import { describe, it, expect, beforeEach, afterEach } from 'bun:test'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import {
  loadMailConfig,
  saveMailConfig,
  mailConfigured,
  buildCronRunMail,
  collectOutputAttachments,
  MAIL_ATTACH_MAX_FILES,
  sendCronRunEmail,
  sendTestEmail,
  setTransporterFactory,
  type TransporterLike,
  type SendMailPayload
} from '../src/main/notifications/mailer'
import type { CronRun, MailerConfig } from '../src/shared/types'
import { validateNativeQqMailConfig } from '../src/shared/qqMailConfig'

/**
 * 自动化邮件通知：配置读写（userData/mailer.json）、主题正文构造、
 * transporter 注入后的成功/失败路径。失败必须吞掉（邮件是旁路，不影响主链路）。
 */

let dir = ''
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-mailer-'))
})
afterEach(() => {
  setTransporterFactory(null)
  fs.rmSync(dir, { recursive: true, force: true })
})

const fullConfig: MailerConfig = {
  host: 'smtp.qq.com',
  port: 465,
  secure: true,
  user: 'sender@qq.com',
  authCode: 'abcdoauthcode',
  to: '3415964030@qq.com',
  enabled: true
}

const run: CronRun = {
  runId: 'run-1',
  cronId: 'cron_a',
  trigger: 'cron',
  sessionId: 'cron-cron_a',
  status: 'failed',
  startedAt: '2026-11-01T08:00:00.000Z',
  finishedAt: '2026-11-01T08:01:30.000Z',
  durationMs: 90_000,
  error: 'Provider timeout after 60s'
}

function captureTransporter(sent: SendMailPayload[]): TransporterLike {
  return { sendMail: async (mail) => { sent.push(mail) } }
}

describe('mailer — 配置读写', () => {
  it('roundtrip：save 后 load 原样读回；无文件/坏 JSON 返回 null', () => {
    expect(loadMailConfig(dir)).toBeNull()
    expect(saveMailConfig(dir, fullConfig)).toBe(true)
    expect(loadMailConfig(dir)).toEqual(fullConfig)
    fs.writeFileSync(path.join(dir, 'mailer.json'), '{oops', 'utf-8')
    expect(loadMailConfig(dir)).toBeNull()
  })

  it('mailConfigured：enabled/host/user/authCode/to 缺一不可', () => {
    expect(mailConfigured(fullConfig)).toBe(true)
    expect(mailConfigured(null)).toBe(false)
    expect(mailConfigured({ ...fullConfig, enabled: false })).toBe(false)
    expect(mailConfigured({ ...fullConfig, authCode: '' })).toBe(false)
    expect(mailConfigured({ ...fullConfig, to: '' })).toBe(false)
  })

  it('mailConfigured 与共享 validateNativeQqMailConfig 判等（J2AE）', () => {
    const cases: Array<MailerConfig | null> = [
      fullConfig,
      null,
      { ...fullConfig, enabled: false },
      { ...fullConfig, host: '' },
      { ...fullConfig, user: '' },
      { ...fullConfig, authCode: '' },
      { ...fullConfig, to: '' },
      { ...fullConfig, host: 'not a host', port: 0, user: 'not-an-email', to: 'also-not-an-email' },
    ]
    for (const config of cases) {
      expect(mailConfigured(config)).toBe(validateNativeQqMailConfig(config).ok)
    }
  })
})

describe('mailer — 邮件内容构造（2026-11-05：恢复触发方式/执行耗时/会话）', () => {
  it('失败 run：正文=任务名称+元数据+错误（text 与 html 一致）', () => {
    const mail = buildCronRunMail(run, '依赖巡检')
    expect(mail.subject).toBe('自动化 · 依赖巡检 · 执行失败')
    expect(mail.text).toContain('任务：依赖巡检')
    expect(mail.text).toContain('触发方式：定时执行')
    expect(mail.text).toContain('执行耗时：1 分 30 秒')
    expect(mail.text).toContain('会话：cron-cron_a')
    expect(mail.text).toContain('执行结果：')
    expect(mail.text).toContain('执行失败：Provider timeout')
    expect(mail.html).toContain('触发方式：定时执行')
    expect(mail.html).toContain('执行耗时：1 分 30 秒')
    expect(mail.html).toContain('会话：cron-cron_a')
    expect(mail.html).toContain('执行失败：Provider timeout')
  })

  it('手动 run：触发方式显示手动执行', () => {
    const mail = buildCronRunMail({ ...run, trigger: 'manual' }, '周报')
    expect(mail.text).toContain('触发方式：手动执行')
  })

  it('无 sessionId：不生成会话行（可选字段缺失不生成错误内容）', () => {
    const mail = buildCronRunMail({ ...run, sessionId: undefined, trigger: 'manual' }, '周报')
    expect(mail.text).not.toContain('会话：')
    expect(mail.html).not.toContain('会话：')
    expect(mail.text).toContain('任务：周报')
  })

  it('成功 run 无 summary → 提示无文本产出；skipped → 提示跳过', () => {
    const ok = buildCronRunMail({ ...run, status: 'succeeded', error: undefined, summary: undefined }, '周报')
    expect(ok.text).toContain('（本次执行无文本产出）')
    const skip = buildCronRunMail({ ...run, status: 'skipped', error: undefined }, '周报')
    expect(skip.text).toContain('本次被跳过')
  })
})

describe('mailer — 发送路径（注入 transporter）', () => {
  it('已配置：sendCronRunEmail 用配置的 from/to/主题发送', async () => {
    saveMailConfig(dir, fullConfig)
    const sent: SendMailPayload[] = []
    setTransporterFactory(() => captureTransporter(sent))
    await sendCronRunEmail(dir, run, '依赖巡检')
    expect(sent).toHaveLength(1)
    expect(sent[0].to).toBe('3415964030@qq.com')
    expect(sent[0].from).toBe('sender@qq.com')
    expect(sent[0].subject).toBe('自动化 · 依赖巡检 · 执行失败')
  })

  it('未配置/未启用：不创建 transporter 也不发送', async () => {
    const sent: SendMailPayload[] = []
    setTransporterFactory(() => captureTransporter(sent))
    await sendCronRunEmail(dir, run, '依赖巡检')
    saveMailConfig(dir, { ...fullConfig, enabled: false })
    await sendCronRunEmail(dir, run, '依赖巡检')
    expect(sent).toHaveLength(0)
  })

  it('发送失败：sendCronRunEmail 吞错不抛；sendTestEmail 返回 {ok:false,error}', async () => {
    saveMailConfig(dir, fullConfig)
    setTransporterFactory(() => ({ sendMail: async () => { throw new Error('SMTP 535 auth failed') } }))
    await sendCronRunEmail(dir, run, '依赖巡检')
    const test = await sendTestEmail(dir)
    expect(test.ok).toBe(false)
    expect(test.error).toContain('535')
  })

  it('sendTestEmail 成功与未配置路径', async () => {
    const sent: SendMailPayload[] = []
    setTransporterFactory(() => captureTransporter(sent))
    expect(await sendTestEmail(dir)).toEqual({ ok: false, error: expect.stringContaining('尚未配置') })
    saveMailConfig(dir, fullConfig)
    expect(await sendTestEmail(dir)).toEqual({ ok: true })
    expect(sent).toHaveLength(1)
    expect(sent[0].subject).toContain('测试')
  })
})

describe('mailer — 产出目录附件', () => {
  it('collectOutputAttachments：只取 run 开始后的新文件，新者优先，上限 5 个，目录不存在返回空', () => {
    const out = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-attach-'))
    try {
      const since = Date.now() - 1000
      fs.writeFileSync(path.join(out, 'old.txt'), 'before run', 'utf-8')
      fs.utimesSync(path.join(out, 'old.txt'), new Date(since - 60_000), new Date(since - 60_000))
      fs.writeFileSync(path.join(out, 'b.md'), 'second', 'utf-8')
      fs.writeFileSync(path.join(out, 'a.md'), 'first', 'utf-8')
      fs.mkdirSync(path.join(out, 'sub')) // 子目录不递归

      const { files, skippedCount } = collectOutputAttachments(out, since)
      expect(files.map((f) => f.name).sort()).toEqual(['a.md', 'b.md'])
      expect(skippedCount).toBe(0)
      expect(collectOutputAttachments(path.join(out, 'missing'), since).files).toEqual([])
    } finally {
      fs.rmSync(out, { recursive: true, force: true })
    }
  })

  it('collectOutputAttachments：超出 5 个截断并计数 skipped', () => {
    const out = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-attach-cap-'))
    try {
      for (let i = 1; i <= 7; i++) fs.writeFileSync(path.join(out, `f${i}.txt`), String(i), 'utf-8')
      const { files, skippedCount } = collectOutputAttachments(out, Date.now() - 1000)
      expect(files).toHaveLength(MAIL_ATTACH_MAX_FILES)
      expect(skippedCount).toBe(2)
    } finally {
      fs.rmSync(out, { recursive: true, force: true })
    }
  })

  it('勾选附件后：sendCronRunEmail 带上 attachments 并在正文列出；未勾选不带附件', async () => {
    saveMailConfig(dir, fullConfig)
    const out = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-attach-send-'))
    try {
      fs.writeFileSync(path.join(out, 'report.md'), '# 报告', 'utf-8')
      const sent: SendMailPayload[] = []
      setTransporterFactory(() => captureTransporter(sent))

      await sendCronRunEmail(dir, run, '依赖巡检', { outputDir: out, attachOutputs: true })
      expect(sent).toHaveLength(1)
      expect(sent[0].attachments).toEqual([{ filename: 'report.md', path: path.join(out, 'report.md') }])
      expect(sent[0].text).toContain('附件（1 个）')
      expect(sent[0].text).toContain('report.md')

      sent.length = 0
      await sendCronRunEmail(dir, run, '依赖巡检')
      expect(sent[0].attachments).toBeUndefined()
      expect(sent[0].text).not.toContain('附件（')
    } finally {
      fs.rmSync(out, { recursive: true, force: true })
    }
  })
})


describe('buildCronRunMail — 执行结果摘要（Batch 6）', () => {
  const base: CronRun = {
    runId: 'r',
    cronId: 'c',
    trigger: 'cron',
    sessionId: 'cron-c',
    status: 'succeeded',
    startedAt: '2026-11-02T00:00:00.000Z'
  }

  it('带 summary → 正文含执行结果段', () => {
    const mail = buildCronRunMail({ ...base, summary: '今日 AI 新闻：\n1. …\n2. …' }, '每日简报')
    expect(mail.text).toContain('执行结果')
    expect(mail.text).toContain('今日 AI 新闻')
  })

  it('无 summary 的成功 run → 提示无文本产出', () => {
    const mail = buildCronRunMail(base, '每日简报')
    expect(mail.text).toContain('执行结果：')
    expect(mail.text).toContain('（本次执行无文本产出）')
    expect(mail.text).not.toContain('今日 AI 新闻')
  })

  it('失败 run 无 summary → 执行结果段展示错误', () => {
    const mail = buildCronRunMail({ ...base, status: 'failed', error: 'Provider timeout after 60s' }, '每日简报')
    expect(mail.text).toContain('执行结果：')
    expect(mail.text).toContain('执行失败：Provider timeout after 60s')
  })
})
