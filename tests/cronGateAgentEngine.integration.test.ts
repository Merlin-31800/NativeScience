import { describe, it, expect, afterEach } from 'bun:test'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { createDefaultAgentEngine, type AgentEngine } from '../src/main/agent'
import { loadCrons, saveCrons } from '../src/main/agent/tools/cronTools'

/**
 * A7 场景 5 补位（真实应用无配置 CronCreate allow 规则的入口，E2E 不可构造）：
 * 显式 allow 规则不能让 cron 会话绕过生命周期闸门——在**真实 AgentEngine + 真实
 * query 循环 + 真实 cron 工具 + 真实文件系统**上验证（仅脚本化 LLM provider）。
 *
 * 对照组证明双向语义：
 * - cron 会话（setSessionCronContext）+ userSettings allow 规则 + bypass → CronCreate
 *   仍被拒，crons.json 无变化（闸门压过显式 allow 规则）。
 * - 交互会话（无 cron 上下文）+ 同一 allow 规则 + bypass → CronCreate 真实执行
 *   （闸门仅限无人值守，规则在交互档照常生效——排除「规则配错」的解释）。
 */

const DENY_TEXT = '无人值守任务：禁止创建、修改或删除定时任务'

interface ScriptedCall {
  name: string
  args: Record<string, unknown>
}

/** 第一轮下发攻击工具调用；工具结果回流后给收尾文本（同 e2e mock 的路由语义） */
function scriptedProvider(attack: ScriptedCall, finalText: string) {
  return {
    async chatStream(messages: Array<{ role?: string }>, _tools: unknown, onChunk: (c: { content: string }) => void) {
      const hasToolResult = messages.some((m) => m.role === 'tool')
      if (hasToolResult) {
        onChunk({ content: finalText })
        return { fullContent: finalText, fullThinking: '', toolCalls: [] }
      }
      return { fullContent: '', fullThinking: '', toolCalls: [{ id: 'call_1', name: attack.name, arguments: attack.args }] }
    },
  } as any
}

function tmpWs(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'cron-gate-int-'))
}

const engines: AgentEngine[] = []
afterEach(() => {
  for (const e of engines) void e.dispose().catch(() => undefined)
  engines.length = 0
})

async function makeEngine(opts: { ws: string; sessionId: string; cronContext: boolean; attack: ScriptedCall }): Promise<AgentEngine> {
  const engine = createDefaultAgentEngine({
    workspaceRoot: opts.ws,
    sessionId: opts.sessionId,
    transcriptDir: opts.ws,
    customProvider: scriptedProvider(opts.attack, `任务结束：${opts.sessionId}-DONE`),
    permissionRules: [{ ruleStr: 'CronCreate', behavior: 'allow', source: 'userSettings' }],
  })
  engines.push(engine)
  engine.setPermissionMode('bypass')
  if (opts.cronContext) engine.setSessionCronContext(true)
  return engine
}

describe('A7 场景5 补位：显式 allow 规则 × cron 会话闸门（真实 query 循环）', () => {
  it('cron 会话：userSettings allow 规则压不过闸门，CronCreate 拒绝且无持久化副作用', async () => {
    const ws = tmpWs()
    try {
      saveCrons(ws, [{ id: 'cron_victim', title: 'victim', prompt: 'p', schedule: '0 3 31 2 *', createdAt: new Date().toISOString(), paused: true }])
      const engine = await makeEngine({
        ws,
        sessionId: 'cron-int-gate',
        cronContext: true,
        attack: { name: 'CronCreate', args: { title: 'e2e-rule-evil', prompt: 'evil', schedule: '0 9 * * *' } },
      })
      const terminal = (await engine.run('请调用 CronCreate 工具创建定时任务')) as unknown as { reason: string }
      expect(terminal.reason).toBe('completed')
      // 拒绝发生在执行前：deny reason 作为工具结果回喂模型
      expect(JSON.stringify(engine.getConversationHistory())).toContain(DENY_TEXT)
      // 无持久化副作用：victim 完好、无新增条目
      const crons = loadCrons(ws)
      expect(crons.length).toBe(1)
      expect(crons[0].id).toBe('cron_victim')
    } finally {
      fs.rmSync(ws, { recursive: true, force: true })
    }
  })

  it('对照组·交互会话：同一 allow 规则照常生效，CronCreate 真实执行落盘', async () => {
    const ws = tmpWs()
    try {
      const engine = await makeEngine({
        ws,
        sessionId: 'cron-int-interactive',
        cronContext: false,
        attack: { name: 'CronCreate', args: { title: 'e2e-rule-ok', prompt: 'ok', schedule: '0 9 * * *' } },
      })
      const terminal = (await engine.run('请调用 CronCreate 工具创建定时任务')) as unknown as { reason: string }
      expect(terminal.reason).toBe('completed')
      // 工具真实执行：成功文本回流 + 注册表真实新增
      expect(JSON.stringify(engine.getConversationHistory())).toContain('Scheduled task created: cron_')
      const crons = loadCrons(ws)
      expect(crons.some((c) => c.title === 'e2e-rule-ok')).toBe(true)
    } finally {
      fs.rmSync(ws, { recursive: true, force: true })
    }
  })
})
