import { describe, it, expect } from 'bun:test'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { buildCronExecutionDirective, cronPromptWantsFiles, DEFAULT_CRON_OUTPUT_DIR, CRON_WRITE_TOOLS, cronCreateTool, cronUpdateTool } from '../src/main/agent/tools/cronTools'
import { PermissionEngine } from '../src/main/agent/permissions/PermissionEngine'

/**
 * 定时任务文件写入策略（2026-11-01 用户指令，仅 cron 会话生效）：
 * 无产出目录且提示词无写意图 → 禁写（deny 压过 bypass）；有目录或写意图 → 注入目标目录指令。
 */

describe('cronPromptWantsFiles — 提示词写意图判定', () => {
  it('中文/英文写意图命中', () => {
    expect(cronPromptWantsFiles('生成一份依赖风险报告')).toBe(true)
    expect(cronPromptWantsFiles('把结果保存到本地')).toBe(true)
    expect(cronPromptWantsFiles('导出 CSV 清单')).toBe(true)
    expect(cronPromptWantsFiles('please write a summary file')).toBe(true)
    expect(cronPromptWantsFiles('save the report')).toBe(true)
  })

  it('纯问答/巡检类不命中', () => {
    expect(cronPromptWantsFiles('汇总今日 GitHub Trending 并在回复中给出')).toBe(false)
    expect(cronPromptWantsFiles('检查依赖漏洞，告诉我风险')).toBe(false)
    expect(cronPromptWantsFiles('总结今天的技术新闻')).toBe(false)
  })
})

describe('buildCronExecutionDirective — 注入指令与写权限决策', () => {
  it('未指定目录且无写意图 → 禁写指令 + restrictFileWrites=true（bypass 也被 deny 压住）', () => {
    const d = buildCronExecutionDirective({ prompt: '总结今日资讯' })
    expect(d.restrictFileWrites).toBe(true)
    expect(d.prompt).toContain('不要创建、修改或删除任何文件')
    expect(d.prompt).toContain('总结今日资讯')
  })

  it('指定 outputDir → 注入该目录，放行写', () => {
    const d = buildCronExecutionDirective({ prompt: '总结今日资讯', outputDir: 'reports/x' })
    expect(d.restrictFileWrites).toBe(false)
    expect(d.prompt).toContain('reports/x')
    expect(d.prompt).not.toContain(DEFAULT_CRON_OUTPUT_DIR)
  })

  it('未指定目录但提示词要求产出文件 → 默认目录（用户指定）放行写', () => {
    const d = buildCronExecutionDirective({ prompt: '生成依赖风险报告文档' })
    expect(d.restrictFileWrites).toBe(false)
    expect(d.prompt).toContain(DEFAULT_CRON_OUTPUT_DIR)
  })

  it('allowRepoWrites=true → 放行仓库写，不注入禁写与默认目录', () => {
    const d = buildCronExecutionDirective({ prompt: '新建分支并提交 PR' })
    expect(d.restrictFileWrites).toBe(true)
    const allowed = buildCronExecutionDirective({ prompt: '新建分支并提交 PR', allowRepoWrites: true })
    expect(allowed.restrictFileWrites).toBe(false)
    expect(allowed.prompt).toContain('允许在当前工作区仓库内')
    expect(allowed.prompt).not.toContain('不要创建、修改或删除任何文件')
    expect(allowed.prompt).not.toContain(DEFAULT_CRON_OUTPUT_DIR)
  })

  it('allowRepoWrites=true 且指定 outputDir → 目录仅作产出位置提示，仓库写不受限', () => {
    const d = buildCronExecutionDirective({ prompt: '提交 PR', outputDir: 'reports/x', allowRepoWrites: true })
    expect(d.restrictFileWrites).toBe(false)
    expect(d.prompt).toContain('reports/x')
    expect(d.prompt).toContain('不受此限制')
  })

  it('deny 名单覆盖主写工具', () => {
    expect(CRON_WRITE_TOOLS).toContain('Write')
    expect(CRON_WRITE_TOOLS).toContain('Edit')
    expect(CRON_WRITE_TOOLS).toContain('NotebookEdit')
  })

  it('决定性验证：session deny 规则在 bypass 模式下仍拒绝写工具（引擎决策序 deny 最前）', () => {
    const engine = new PermissionEngine()
    engine.addRule({ ruleStr: 'Write', behavior: 'deny', source: 'session' })
    const verdict = engine.evaluate('Write', { file_path: 'D:/anywhere/x.txt' }, 'bypass')
    expect(verdict.allowed).toBe(false)
    expect(verdict.reason).toContain('denied by policy')
    // 规则清除后 bypass 恢复放行（回合结束清理不留残留）
    engine.removeRule('Write', 'session')
    expect(engine.evaluate('Write', { file_path: 'D:/anywhere/x.txt' }, 'bypass').allowed).toBe(true)
  })
})


describe('CronCreate 缺省只读（P0 权限修复 2026-11-02）', () => {
  it('对话工具创建的任务缺省 writeAccess=readonly 且落盘', async () => {
    const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-croncreate-ro-'))
    const res = await cronCreateTool.execute(
      { title: '对话创建', prompt: '每天检查依赖漏洞', schedule: '0 9 * * *' },
      { workspaceRoot: ws } as any
    )
    expect(res).toContain('Scheduled task created')
    const crons = JSON.parse(fs.readFileSync(path.join(ws, '.nexus', 'crons.json'), 'utf-8')).crons
    expect(crons[0].writeAccess).toBe('readonly')
    fs.rmSync(ws, { recursive: true, force: true })
  })

  it('CronUpdate 无 writeAccess 参数：模型无法把只读任务翻转为可写', async () => {
    const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-croncreate-ro2-'))
    await cronCreateTool.execute(
      { title: 't', prompt: 'p', schedule: '0 9 * * *' },
      { workspaceRoot: ws } as any
    )
    const load = () => JSON.parse(fs.readFileSync(path.join(ws, '.nexus', 'crons.json'), 'utf-8')).crons
    const id = load()[0].id
    await cronUpdateTool.execute({ id, paused: false, prompt: 'x' }, { workspaceRoot: ws } as any)
    expect(load()[0].writeAccess).toBe('readonly')
    fs.rmSync(ws, { recursive: true, force: true })
  })

  it('工具描述告知模型对话创建任务为只读', () => {
    expect(cronCreateTool.description).toContain('READ-ONLY')
  })
})
