import { describe, expect, it } from 'vitest'
import { translateCatsText, type CatsTextFn, type CatsTextKey } from '../../src/renderer/src/i18n/cats'

const zh: CatsTextFn = (key, vars) => translateCatsText('zh', key, vars)
const zhTW: CatsTextFn = (key, vars) => translateCatsText('zh-TW', key, vars)
const en: CatsTextFn = (key, vars) => translateCatsText('en', key, vars)

describe('J2AB (NEW-02): Cats UI i18n keys for Workbench / NewCatModal / MessageRow / HandoffModal', () => {
  it('maps every J2AB key to the exact Chinese copy and falls back to the English source key', () => {
    const expectedZh: Array<[CatsTextKey, string]> = [
      ['No Cats yet', '还没有 Cat'],
      ['+ New Cat', '+ 新建 Cat'],
      ['Copy message', '复制消息'],
      ['Change avatar', '更换头像'],
      ['Who it is and what it does', '它是谁，负责做什么'],
      ['Fork source: Cat "{name}"', 'Fork 来源：Cat「{name}」'],
      ['Fork source: existing Cat', 'Fork 来源：已有 Cat'],
      [
        'The prior conversation below will seed the new Cat as its first message. Review, trim, or clear it before creating.',
        '以下对话前文将作为新 Cat 的首条种子消息；创建前可审阅、裁剪或清空。',
      ],
      ['Initial Seed Context', '初始继承上下文 / Seed Context'],
      ['Edit or clear the inherited context…', '可编辑或清空继承的上下文…'],
      ['Loading available models…', '正在加载可用模型…'],
      [
        'Model catalog unavailable. You can create the Cat now and configure a model later.',
        '模型目录不可用，可先创建 Cat，稍后再配置模型。',
      ],
      [
        'No available models found. You can create the Cat now and configure a model later.',
        '暂未发现可用模型，可先创建 Cat，稍后再配置模型。',
      ],
      ['Branch into a new chat', '从此消息前文创建新普通会话'],
      ['Branch · new chat session', 'Branch · 新普通会话'],
      ['Fork into a new Cat', '交给新 Cat 分支继续'],
      ['Fork · continue in a new Cat', 'Fork · 新 Cat 继续'],
      [
        'Message sent (Run started), but the ledger item could not be created. Click retry to create it: {detail}',
        '消息已发送（Run 已启动），台账创建失败，可点击重试建账：{detail}',
      ],
      [
        'Cannot create an isolated worktree: the target Cat has no bound workspace',
        '无法创建隔离 Worktree：目标 Cat 未绑定工作区',
      ],
      ['Failed to prepare an isolated worktree: {detail}', '无法准备隔离 Worktree：{detail}'],
      ['Run in an isolated worktree', '在隔离 Worktree 中执行'],
      [
        'No active Cat in this group to execute the handoff.',
        '该群组中没有可执行交接的活跃 Cat。',
      ],
      ['Create task from message', '从消息创建任务'],
      ['Task title', '任务标题'],
      ['Task description', '任务描述'],
      ['Owner: Group', '所有者：群组'],
      ['Retry create task', '重试创建任务'],
      ['Create task', '创建任务'],
      ['Hand off task', '交接任务'],
    ]
    for (const [key, value] of expectedZh) {
      expect(zh(key)).toBe(value)
      expect(zhTW(key)).toBe(value)
      expect(en(key)).toBe(key)
      // Every new key must actually differ from English in zh (guards against copy-paste stubs).
      expect(value).not.toBe(key)
    }
  })

  it('interpolates placeholders in both languages for the templated J2AB keys', () => {
    expect(zh('Fork source: Cat "{name}"', { name: 'Alpha Scholar' })).toBe(
      'Fork 来源：Cat「Alpha Scholar」'
    )
    expect(en('Fork source: Cat "{name}"', { name: 'Alpha Scholar' })).toBe(
      'Fork source: Cat "Alpha Scholar"'
    )
    expect(
      zh(
        'Message sent (Run started), but the ledger item could not be created. Click retry to create it: {detail}',
        { detail: 'ledger 503' }
      )
    ).toBe('消息已发送（Run 已启动），台账创建失败，可点击重试建账：ledger 503')
    expect(
      en(
        'Message sent (Run started), but the ledger item could not be created. Click retry to create it: {detail}',
        { detail: 'ledger 503' }
      )
    ).toBe(
      'Message sent (Run started), but the ledger item could not be created. Click retry to create it: ledger 503'
    )
    expect(zh('Failed to prepare an isolated worktree: {detail}', { detail: 'disk full' })).toBe(
      '无法准备隔离 Worktree：disk full'
    )
    expect(en('Failed to prepare an isolated worktree: {detail}', { detail: 'disk full' })).toBe(
      'Failed to prepare an isolated worktree: disk full'
    )
  })

  it('reuses existing catalog keys for shared labels instead of duplicating them', () => {
    expect(zh('New Cat')).toBe('新建 Cat')
    expect(zh('Name')).toBe('名称')
    expect(zh('Computer')).toBe('电脑')
    expect(zh('Local Windows')).toBe('本地 Windows')
    expect(zh('Agent')).toBe('智能体')
    expect(zh('Template')).toBe('模板')
    expect(zh('Create')).toBe('创建')
    expect(en('Local Windows')).toBe('Local Windows')
  })
})