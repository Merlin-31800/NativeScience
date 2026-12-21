import { describe, expect, it } from 'vitest'
import {
  translateCatsText,
  type CatsTextFn,
  type CatsTextKey,
} from '../../src/renderer/src/i18n/cats'
import { presentApprovalHistoryItem } from '../../src/renderer/src/components/cats/CatsApprovalHistory'
import type { CatsApprovalHistoryItem } from '../../src/shared/catsApproval'

const zh: CatsTextFn = (key, vars) => translateCatsText('zh', key, vars)
const en: CatsTextFn = (key, vars) => translateCatsText('en', key, vars)

function makeApprovalHistoryItem(
  overrides: Partial<CatsApprovalHistoryItem> & { approval_id: string }
): CatsApprovalHistoryItem {
  return {
    run_id: 'run-1234567890abcdef',
    cat_id: 'cat-abcdef1234567890',
    tool_call_id: `tc-${overrides.approval_id}`,
    tool_name: 'write_file',
    normalized_args_hash: 'hash-1',
    workspace_path: 'D:\\Temp\\workspace',
    permission_mode: 'controlled',
    args_preview: 'path=a.txt (1 bytes)',
    created_at: 1_700_000_000_000,
    expires_at: 1_700_000_120_000,
    status: 'expired',
    ...overrides,
  }
}

describe('J2B: Cats UI i18n catalog (zh/en)', () => {
  it('translates CatItemsPanel ledger/status keys in zh and falls back to English keys', () => {
    const expectedZh: Array<[CatsTextKey, string]> = [
      ['Planned', '待开始'],
      ['Working', '进行中'],
      ['Run completed (awaiting confirmation)', 'Run 已完成（待确认结束）'],
      ['Failed / blocked', '失败/阻塞'],
      ['Blocked', '阻塞'],
      ['Completed', '已完成'],
      ['Canceled', '已取消'],
      ['Work Ledger', '工作台账'],
      ['Work Ledger (Explicit Handoff)', '工作台账（显式 Handoff）'],
      ['No items yet', '还没有事项'],
      ['Complete', '结束/完成'],
      ['Cancel Handoff', '取消 Handoff'],
    ]
    for (const [key, value] of expectedZh) {
      expect(zh(key)).toBe(value)
      expect(en(key)).toBe(key)
    }
    expect(
      zh('When {cat} takes on a task for you, what it is doing and what it needs from you will appear here.', {
        cat: '小A',
      })
    ).toBe('当 小A 为你接手任务时，会在这里显示它正在做什么，以及需要你做什么')
    expect(zh('Source: ')).toBe('来源：')
    expect(zh(' (group)')).toBe('（群组）')
    expect(zh(' (Cat)')).toBe('（Cat）')
  })

  it('translates FeishuOnboardingModal titles/buttons/errors/tips with placeholders', () => {
    expect(zh('Feishu')).toBe('飞书')
    expect(en('Feishu')).toBe('Feishu')
    expect(zh('Connect {catName} to Feishu', { catName: '小A' })).toBe('将 小A 连接到 飞书')
    expect(en('Connect {catName} to Feishu', { catName: 'Milo' })).toBe('Connect Milo to Feishu')
    expect(zh('{catName} connected to {service}', { catName: '小A', service: '飞书' })).toBe(
      '小A 已接入 飞书'
    )
    expect(en('{catName} connected to {service}', { catName: 'Milo', service: 'Feishu' })).toBe(
      'Milo connected to Feishu'
    )
    expect(zh('Step {step} / 4', { step: 2 })).toBe('步骤 2 / 4')
    expect(zh('@{catName} summarize key messages from today for me', { catName: '小A' })).toBe(
      '@小A 帮我总结一下今天的重点消息'
    )
    expect(en('@{catName} summarize key messages from today for me', { catName: 'Milo' })).toBe(
      '@Milo summarize key messages from today for me'
    )
    expect(zh('Authorization was denied. Please scan again.')).toBe('授权已被拒绝，请重新扫码')
    expect(en('Authorization was denied. Please scan again.')).toBe(
      'Authorization was denied. Please scan again.'
    )
    expect(zh('Owner: {owner} · {n} allowed people/groups can ask questions', { owner: '小A', n: 2 })).toBe(
      '所有者：小A · 已允许 2 个人员/群组提问'
    )
    expect(zh('Switch to {region} and scan again', { region: 'Lark（国际版）' })).toBe(
      '切换到 Lark（国际版） 重新扫码'
    )
  })

  it('keeps historical zh labels and supports en labels for presentApprovalHistoryItem', () => {
    const cases: Array<{
      item: Partial<CatsApprovalHistoryItem> & { approval_id: string }
      zhLabel: string
      zhReason: string
      enLabel: string
      enReason: string
    }> = [
      {
        item: { approval_id: 'a1', status: 'expired', expired_reason: 'interrupted' },
        zhLabel: '上次未决已过期 (interrupted)',
        zhReason: '原因：上次进程退出/重启时仍未处理，未自动放行',
        enLabel: 'Previous pending request expired (interrupted)',
        enReason: 'Reason: still unresolved when the previous process exited/restarted; not auto-approved',
      },
      {
        item: { approval_id: 'a2', status: 'expired', expired_reason: 'timeout' },
        zhLabel: '审批超时已过期 (timeout)',
        zhReason: '原因：超过审批时限未处理',
        enLabel: 'Approval timed out and expired (timeout)',
        enReason: 'Reason: approval time limit exceeded without a decision',
      },
      {
        item: { approval_id: 'a3', status: 'expired' },
        zhLabel: '已过期 (expired)',
        zhReason: '原因：审批已失效',
        enLabel: 'Expired (expired)',
        enReason: 'Reason: approval is no longer valid',
      },
      {
        item: { approval_id: 'a4', status: 'rejected', resolved_by: 'cancel_run' },
        zhLabel: '已取消（运行时取消）',
        zhReason: '原因：所属运行已取消，未决请求作废',
        enLabel: 'Cancelled (run cancelled)',
        enReason: 'Reason: the owning run was cancelled; the pending request was voided',
      },
      {
        item: { approval_id: 'a5', status: 'rejected', resolved_by: 'dispose' },
        zhLabel: '已拒绝 (rejected)',
        zhReason: '原因：进程退出时仍未处理',
        enLabel: 'Rejected (rejected)',
        enReason: 'Reason: still unresolved when the process exited',
      },
      {
        item: { approval_id: 'a6', status: 'rejected', resolved_by: 'user' },
        zhLabel: '已拒绝 (rejected)',
        zhReason: '原因：已拒绝',
        enLabel: 'Rejected (rejected)',
        enReason: 'Reason: rejected',
      },
      {
        item: { approval_id: 'a7', status: 'cancelled', cancel_reason: 'run_cancelled' },
        zhLabel: '已取消（运行时取消）',
        zhReason: '原因：所属运行已取消，未决请求作废',
        enLabel: 'Cancelled (run cancelled)',
        enReason: 'Reason: the owning run was cancelled; the pending request was voided',
      },
      {
        item: { approval_id: 'a8', status: 'cancelled', cancel_reason: 'shutdown' },
        zhLabel: '已取消 (cancelled)',
        zhReason: '原因：应用关闭时取消',
        enLabel: 'Cancelled (cancelled)',
        enReason: 'Reason: cancelled when the app closed',
      },
      {
        item: { approval_id: 'a9', status: 'cancelled', cancel_reason: 'interrupted' },
        zhLabel: '已取消 (cancelled)',
        zhReason: '原因：进程中断时取消',
        enLabel: 'Cancelled (cancelled)',
        enReason: 'Reason: cancelled when the process was interrupted',
      },
      {
        item: { approval_id: 'a10', status: 'cancelled', cancel_reason: 'user' },
        zhLabel: '已取消 (cancelled)',
        zhReason: '原因：用户主动取消',
        enLabel: 'Cancelled (cancelled)',
        enReason: 'Reason: the user cancelled',
      },
      {
        item: { approval_id: 'a11', status: 'consumed' },
        zhLabel: '已投递 (consumed)',
        zhReason: '工具调用已拿到结果',
        enLabel: 'Delivered (consumed)',
        enReason: 'The tool call received its result',
      },
      {
        item: { approval_id: 'a12', status: 'approved' },
        zhLabel: '已通过 · 待投递 (approved)',
        zhReason: '已答但尚未投递',
        enLabel: 'Approved · awaiting delivery (approved)',
        enReason: 'Answered but not yet delivered',
      },
    ]

    for (const testCase of cases) {
      const item = makeApprovalHistoryItem(testCase.item)
      expect(presentApprovalHistoryItem(item)).toEqual({
        label: testCase.zhLabel,
        reason: testCase.zhReason,
      })
      expect(presentApprovalHistoryItem(item, zh)).toEqual({
        label: testCase.zhLabel,
        reason: testCase.zhReason,
      })
      expect(presentApprovalHistoryItem(item, en)).toEqual({
        label: testCase.enLabel,
        reason: testCase.enReason,
      })
    }
  })

  it('keeps the historical interrupted fallback for non-zh translation', () => {
    expect(zh('interrupted')).toBe('已中断')
    expect(en('interrupted')).toBe('Interrupted')
  })
})

describe('J2G: active chat/activity UI i18n catalog (zh/en)', () => {
  it('translates CatGroupHomeChat keys in zh and falls back to English keys', () => {
    const expectedZh: Array<[CatsTextKey, string]> = [
      ['Unknown Cat', '未知 Cat'],
      ['All Cats', '所有 Cats'],
      ['Only when mentioned', '仅在被提及时'],
      ['Cats are thinking…', '成员正在思考…'],
      ['Cancel reply', '取消回复'],
      ['Message the group, @ mention a Cat', '给群组发消息，@ 提及 Cat'],
      ['Who replies to your message', '谁来回复你的消息'],
      ['Triggers one reply from every active member', '会给每位活跃成员各触发一次回复'],
      [
        'No Cat is @mentioned. In “Only when mentioned” mode this message will not wake any member. Mention a Cat with @ or choose another reply target.',
        '「仅在被提及时」模式下未检测到有效的 @ 成员，这条消息不会唤醒任何成员。请 @ 提及至少一只 Cat，或切换回复目标。',
      ],
      [
        'Group auto-reply is off: messages are posted, but member Cats will not be triggered. Turn it on in group settings.',
        '群自动回复已关闭：消息会正常发送，但不会触发成员 Cat 回复。可在群设置中重新开启。',
      ],
    ]
    for (const [key, value] of expectedZh) {
      expect(zh(key)).toBe(value)
      expect(en(key)).toBe(key)
    }
    expect(zh('Waiting for {cat}', { cat: 'Beta Coder' })).toBe('正在等待 Beta Coder')
    expect(en('Waiting for {cat}', { cat: 'Beta Coder' })).toBe('Waiting for Beta Coder')
    expect(zh('Reply {author}: {snippet}', { author: 'Beta Coder', snippet: 'Hi' })).toBe(
      '回复 Beta Coder: Hi'
    )
    expect(en('Reply {author}: {snippet}', { author: 'Beta Coder', snippet: 'Hi' })).toBe(
      'Reply Beta Coder: Hi'
    )
    expect(zh('Reply: {target}', { target: '所有 Cats' })).toBe('回复：所有 Cats')
    expect(en('Reply: {target}', { target: 'All Cats' })).toBe('Reply: All Cats')
  })

  it('translates CatHomeChat remaining keys in zh/en', () => {
    expect(zh('[Attachment references]')).toBe('【附件引用】')
    expect(en('[Attachment references]')).toBe('[Attachment references]')
    expect(zh('Snippet')).toBe('代码片段')
    expect(en('Snippet')).toBe('Snippet')
    expect(zh('Summary')).toBe('摘要')
    expect(en('Summary')).toBe('Summary')
    expect(zh('path')).toBe('路径')
    expect(en('path')).toBe('path')
    expect(zh('Image')).toBe('图片')
    expect(en('Image')).toBe('Image')
    expect(zh('Text file')).toBe('文本文件')
    expect(en('Text file')).toBe('Text file')
    expect(zh('{lines} lines, {chars} chars', { lines: 3, chars: 12 })).toBe('3 行，12 字符')
    expect(en('{lines} lines, {chars} chars', { lines: 3, chars: 12 })).toBe('3 lines, 12 chars')
    expect(zh('Cancel')).toBe('取消')
    expect(en('Cancel')).toBe('Cancel')
    expect(zh('Cancelling…')).toBe('取消中…')
    expect(en('Cancelling…')).toBe('Cancelling…')
    expect(zh('Cancelled')).toBe('已取消')
    expect(en('Cancelled')).toBe('Cancelled')
    expect(zh('User')).toBe('用户')
    expect(en('User')).toBe('User')
    expect(zh('System')).toBe('系统')
    expect(en('System')).toBe('System')
    expect(zh('Fork')).toBe('分支')
    expect(en('Fork')).toBe('Fork')
  })

  it('translates CatHomeChat notices/branch/fork keys with placeholders', () => {
    expect(zh('Set up an automation to')).toBe('设置一个自动化，用于')
    expect(en('Set up an automation to')).toBe('Set up an automation to')
    expect(zh('Cancel is unavailable in this environment. Use Approve or Reject instead.')).toBe(
      '当前环境不支持取消审批，请改用通过或拒绝。'
    )
    expect(en('Cancel is unavailable in this environment. Use Approve or Reject instead.')).toBe(
      'Cancel is unavailable in this environment. Use Approve or Reject instead.'
    )
    expect(zh('Request already {status}; cannot cancel', { status: 'approved' })).toBe(
      '该请求已处理（approved），无法取消'
    )
    expect(en('Request already {status}; cannot cancel', { status: 'approved' })).toBe(
      'Request already approved; cannot cancel'
    )
    expect(zh('Failed to cancel. Please retry.')).toBe('取消失败，请稍后重试。')
    expect(en('Failed to cancel. Please retry.')).toBe('Failed to cancel. Please retry.')
    expect(zh('Creating a new chat session is unavailable here.')).toBe('当前环境无法创建新会话。')
    expect(en('Creating a new chat session is unavailable here.')).toBe(
      'Creating a new chat session is unavailable here.'
    )
    expect(zh('Branch')).toBe('分支')
    expect(en('Branch')).toBe('Branch')
    expect(zh('No session id returned')).toBe('未返回新会话 ID')
    expect(en('No session id returned')).toBe('No session id returned')
    expect(zh('Created a new chat session with this context.')).toBe('已创建新普通会话并带入前文。')
    expect(en('Created a new chat session with this context.')).toBe(
      'Created a new chat session with this context.'
    )
    expect(zh('Failed to branch into a new chat: {detail}', { detail: 'boom' })).toBe(
      '创建分支会话失败：boom'
    )
    expect(en('Failed to branch into a new chat: {detail}', { detail: 'boom' })).toBe(
      'Failed to branch into a new chat: boom'
    )
    expect(
      zh('Below is the prior conversation from Cat "{cat}". Please continue from this context:\n\n{transcript}', {
        cat: '小A',
        transcript: '### 用户\nhi',
      })
    ).toBe('以下是来自 Cat「小A」的对话前文，请在此基础上继续：\n\n### 用户\nhi')
    expect(
      en('Below is the prior conversation from Cat "{cat}". Please continue from this context:\n\n{transcript}', {
        cat: 'Milo',
        transcript: '### User\nhi',
      })
    ).toBe('Below is the prior conversation from Cat "Milo". Please continue from this context:\n\n### User\nhi')
  })

  it('translates CatHomeActivityPanel system actor fallback in zh/en', () => {
    expect(zh('system')).toBe('系统')
    expect(en('system')).toBe('system')
  })
})

describe('J2L: CatRightSidebar UI i18n catalog (zh/en)', () => {
  it('translates top-level label tables and Feishu probe warnings', () => {
    const expectedZh: Array<[CatsTextKey, string]> = [
      ['Read only', '只读'],
      ['Controlled', '受控'],
      ['Full access · workspace_write', '完全访问 · workspace_write'],
      ['Low', '低'],
      ['Medium', '中'],
      ['High', '高'],
      ['Max', '最大'],
      ['Active', '运行中'],
      ['Paused', '已暂停'],
      ['Archived', '已归档'],
      ['Unknown', '未知'],
      ['Feishu', '飞书'],
      ['QQ Mail', 'QQ 邮箱'],
      [
        'Feishu app credentials check failed (auth_error): verify App ID / App Secret, or scan/reconnect manually.',
        '飞书应用凭证校验失败（auth_error）：请检查 App ID / App Secret 是否正确，或重新扫码/手动接入。',
      ],
      [
        'Unable to connect to Feishu right now (connect_failed): check your network, then click “Test connectivity” to retry.',
        '暂时无法连接飞书（connect_failed）：请检查网络后点击“测试连通性”重试。',
      ],
      [
        'Feishu permission is waiting for an admin (pending_admin): ask your org admin to grant the app authorization.',
        '飞书权限待管理员开通（pending_admin）：请联系企业管理员完成应用授权。',
      ],
      [
        'Feishu group message permission is waiting for an admin (pending_admin): ask your org admin to grant authorization.',
        '飞书群消息权限待管理员开通（pending_admin）：请联系企业管理员完成授权。',
      ],
    ]
    for (const [key, value] of expectedZh) {
      expect(zh(key)).toBe(value)
      expect(en(key)).toBe(key)
    }
    expect(
      zh('Feishu connection status is unconfirmed ({status}): click “Test connectivity” to check.', {
        status: 'pending',
      })
    ).toBe('飞书连接状态待确认（pending）：请点击“测试连通性”检查。')
    expect(
      en('Feishu group message status is unconfirmed ({status}): check your group chat permissions.', {
        status: 'pending',
      })
    ).toBe('Feishu group message status is unconfirmed (pending): check your group chat permissions.')
  })

  it('translates CatRightSidebar notices and dynamic messages with placeholders', () => {
    expect(zh('Cat resumed')).toBe('Cat 已恢复')
    expect(en('Cat resumed')).toBe('Cat resumed')
    expect(zh('Cat deleted, but metadata cleanup failed: {detail}', { detail: 'locked' })).toBe(
      'Cat 已删除，但清理元数据失败：locked'
    )
    expect(en('Cat deleted, but metadata cleanup failed: {detail}', { detail: 'locked' })).toBe(
      'Cat deleted, but metadata cleanup failed: locked'
    )
    expect(zh('{prefix}: {detail}; {suffix}', { prefix: '保存失败', detail: 'boom', suffix: '请重试' })).toBe(
      '保存失败：boom；请重试'
    )
    expect(zh('Failed to load historical session: {detail}', { detail: '404' })).toBe(
      '历史会话加载失败：404'
    )
    expect(zh('Created a new session (generation {gen})', { gen: 4 })).toBe('已新建会话（第 4 代）')
    expect(en('Created a new session (generation {gen})', { gen: 4 })).toBe(
      'Created a new session (generation 4)'
    )
    expect(zh('Copied path: {path}', { path: 'D:\\repo\\a.txt' })).toBe('已复制路径：D:\\repo\\a.txt')
    expect(zh('Copied root directory path: {path}', { path: 'D:\\repo' })).toBe(
      '已复制根目录路径：D:\\repo'
    )
    expect(zh('Ran “{name}” once: {detail}', { name: '日报', detail: 'ok' })).toBe(
      '已运行一次「日报」：ok'
    )
    expect(en('“{name}” enabled', { name: 'Daily' })).toBe('“Daily” enabled')
    expect(zh('Automation “{name}” deleted', { name: '日报' })).toBe('自动化「日报」已删除')
    expect(zh('Undo {id}', { id: 'm-1' })).toBe('撤销 m-1')
    expect(zh('Current schedule: {expr}', { expr: '30 9 * * *' })).toBe('当前计划：30 9 * * *')
    expect(zh('Delete {name}?', { name: '小A' })).toBe('确认删除 小A？')
    expect(en('Delete {name}?', { name: 'Milo' })).toBe('Delete Milo?')
    expect(zh('This cannot be undone. It removes this Cat and its bound configuration.')).toBe(
      '此操作不可撤销，将移除该 Cat 及其绑定配置。'
    )
    expect(zh('It will be disabled and removed from the sidebar (audit records remain in the backend).')).toBe(
      '将停用并从侧边栏移除该 Cat（后台保留审计记录）。'
    )
    expect(zh('When {name} takes on tasks for you, you will see what it is doing and what it needs from you here', {
      name: 'Milo',
    })).toBe('当 Milo 为你接手任务时，会在这里显示它正在做什么，以及需要你做什么')
    expect(zh('Ask {name} in chat to run tasks on a schedule or when an event happens', { name: 'Milo' })).toBe(
      '在聊天中让 Milo 按计划运行任务，或在某件事发生时运行'
    )
    expect(zh('Delete?')).toBe('确认删除？')
    expect(en('Delete?')).toBe('Delete?')
  })

  it('translates connector, chat history, and file panel labels with placeholders', () => {
    expect(zh('{type} connector updated', { type: '飞书' })).toBe('飞书连接器已更新')
    expect(en('{type} connectivity OK: {detail}', { type: 'QQ Mail', detail: 'ok' })).toBe(
      'QQ Mail connectivity OK: ok'
    )
    expect(zh('After disconnecting, {type} will no longer be able to talk to this Cat.', { type: '飞书' })).toBe(
      '断开后，飞书将无法继续与这个 Cat 对话。'
    )
    expect(zh('{label}: {detail}', { label: '连通性失败', detail: 'timeout' })).toBe(
      '连通性失败：timeout'
    )
    expect(zh('Session · generation {gen}', { gen: 2 })).toBe('会话 · 第 2 代')
    expect(zh('Generation {gen} · history · read-only', { gen: 2 })).toBe('第 2 代 · 历史 · 只读回看')
    expect(zh('{count} messages', { count: 7 })).toBe('7 条消息')
    expect(en('{count} messages', { count: 7 })).toBe('7 messages')
    expect(zh('{count} matches', { count: 3 })).toBe('3 个匹配')
    expect(en('{count} matches', { count: 3 })).toBe('3 matches')
    expect(zh('Cat Home · {path}', { path: 'D:\\repo' })).toBe('Cat Home · D:\\repo')
    expect(en('Cat Home · {path}', { path: 'D:\\repo' })).toBe('Cat Home · D:\\repo')
    const expectedZh: Array<[CatsTextKey, string]> = [
      ['Memory maintenance', '记忆维护'],
      ['Frequency', '频率'],
      ['Current schedule: {expr}', '当前计划：{expr}'],
      ['Who can ask', '谁可以提问'],
      ['Owner only', '仅你'],
      ['All group members', '所有群组成员'],
      ['Bind a project workspace (None (standalone) or bound workspace)', '绑定项目工作区（无（独立）或已绑定工作区）'],
      ['Workspace path, e.g. D:\\repo', '工作区路径，例如 D:\\repo'],
      ['Advanced tools & MCP', '高级工具与 MCP'],
      ['Automations', '自动化'],
      ['In Feishu, DM the bot or @ mention it in a group chat to ask questions.', '在飞书私信机器人，或在群聊中 @ 机器人提问。'],
      ['Search chats and workers', '搜索聊天和工作者'],
      ['Read-only history view; messages will not be sent', '只读回看历史记录，不会发送消息'],
      ['Search files', '搜索文件'],
      ['Toggle “Ledger & Audit” section', '切换「台账与审计」区域'],
      ['File exceeds 256 KB; showing only the first 256 KB', '文件超过 256 KB，仅显示前 256 KB 内容'],
      ['This directory is empty', '此目录为空'],
      ['Activity, ledger & Memory/SOUL editing', '活动、台账与 Memory/SOUL 编辑'],
      ['Collapse', '收起'],
      ['Expand', '展开'],
    ]
    for (const [key, value] of expectedZh) {
      expect(zh(key)).toBe(value)
      expect(en(key)).toBe(key)
    }
  })
})