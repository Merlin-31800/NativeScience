import { z } from 'zod'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { AgentTool } from './ToolRegistry'

/**
 * R6 EnterPlanMode / ExitPlanMode —— 一比一 ZCode 复刻（调研基线：
 * D:\zcode\resources\glm\zcode.cjs 字节偏移见调研记录）。
 * 已披露差异：
 * - plan 文件落 <workspaceRoot>/.nexus/plans/（ZCode 为 .zcode/plans/），非原子写（ZCode atomic）
 * - 「Exited Plan Mode」提醒并入批准回显（ZCode 为下回合 system-reminder 注入）
 * - 每回合 plan-mode reminder 走系统提示（ZCode 为 5 回合节流附件），无简版轮换
 * - description 原文含 "REQUIRES user approval" 与 ZCode 一致，但实现同为免审批（ZCode 同样文实不符）
 * - compact 后 plan 文件回注（plan_file_reference）未复刻
 */

export const enterPlanModeTool: AgentTool = {
  name: 'EnterPlanMode',
  aliases: ['enter_plan_mode'],
  description: `Use this tool proactively when you're about to start a non-trivial implementation task. Getting user sign-off on your approach before writing code prevents wasted effort and ensures alignment. This tool transitions you into plan mode where you can explore the codebase and design an implementation approach for user approval.

## When to Use This Tool
**Prefer using EnterPlanMode** for implementation tasks unless they're simple. Use it when ANY of these conditions apply:
1. **New Feature Implementation**: Adding meaningful new functionality
   - Example: "Add a logout button" - where should it go? What should happen on click?
   - Example: "Add form validation" - what rules? What error messages?
2. **Multiple Valid Approaches**: The task can be solved in several different ways
   - Example: "Optimize the database query" - caching? Indexing? Query restructuring?
3. **Code Modifications**: Changes that affect existing behavior or structure
   - Example: "Update the login flow" - what exactly should change?
4. **Architectural Decisions**: The task requires choosing between patterns or technologies
   - Example: "Implement state management" - Redux vs Context vs custom solution
5. **Multi-File Changes**: The task will likely touch more than 2-3 files
6. **Unclear Requirements**: You need to explore before understanding the full scope
   - Example: "Make the app faster" - need to profile and identify bottlenecks first

## When NOT to Use This Tool
Only skip EnterPlanMode for simple tasks:
- Single-line or few-line fixes (typos, obvious bugs, small tweaks)
- Adding a single function with clear requirements
- Tasks where the user has given very specific, detailed instructions

## What Happens in Plan Mode
In plan mode, you'll:
1. Thoroughly explore the codebase using Glob, Grep, and Read
2. Design an implementation approach
3. Present your plan to the user for approval
4. Exit plan mode with ExitPlanMode when ready to implement

## Important Notes
- This tool REQUIRES user approval - they must consent to entering plan mode
- If unsure whether to use it, err on the side of planning - it's better to get alignment upfront than to redo work`,
  searchHint: 'switch to plan mode to design an approach before coding',
  isReadOnly: () => true,
  requiresApproval: () => false,
  // ExitPlanMode 的批准环节需要用户在环；无人值守回合借此从 tools 载荷隐藏
  requiresUserInteraction: true,
  maxResultSizeChars: 5_000,
  parameters: z.object({}),
  execute: async (_args: Record<string, never>, context) => {
    if (!context.setPermissionMode) {
      throw new Error('Plan mode is only available in the main interactive session (no mode-switch channel).')
    }
    if (context.getPermissionMode?.() === 'plan') {
      return 'Already in plan mode. Explore the codebase, design your approach, then call ExitPlanMode with your plan for user approval.'
    }
    // bypass 下 ExitPlanMode 的 ask 无人可批（无人值守会直接挂起，交互会话违背 bypass 零提示契约）：
    // 拒绝进入并让模型自行决策，而非切换后卡死在审批等待（nexus 特有守卫，ZCode 无 bypass 档）。
    if (context.getPermissionMode?.() === 'bypass') {
      return [
        'Plan mode is unavailable in bypass mode: ExitPlanMode approval requires a user prompt, and bypass mode never prompts, so the run would hang waiting for an approval that never comes.',
        'Decide the approach yourself, state it briefly, and proceed directly — bypass mode auto-approves writes.',
      ].join('\n')
    }
    context.setPermissionMode('plan')
    // 回显一比一 ZCode formatEnterPlanModeModelContent
    return [
      'Plan mode is now ACTIVE. Entered plan mode — explore the codebase and design an implementation approach.',
      'do NOT write or edit any files yet: this is a read-only exploration phase.',
      '',
      'In plan mode, you should:',
      '1. Thoroughly explore the codebase to understand existing patterns',
      '2. Identify similar features and architectural approaches',
      '3. Consider multiple approaches and their trade-offs',
      '4. Use AskUserQuestion if you need to clarify the approach',
      '5. Design a concrete implementation strategy',
      '6. When ready, use ExitPlanMode to present your plan for approval',
      '',
      'Remember: DO NOT write or edit any files yet. This is a read-only exploration and planning phase.',
    ].join('\n')
  },
}

export const exitPlanModeTool: AgentTool = {
  name: 'ExitPlanMode',
  aliases: ['exit_plan_mode'],
  description: `Use this tool when you are in plan mode and have finished writing your plan and are ready for user approval.

## How This Tool Works
- You should have already explored the codebase and finalized the plan you want the user to review
- This tool DOES take the plan content as the required plan parameter in nexus
- Pass the complete plan in the plan field; the user will review that content before approving implementation
- This tool simply signals that you're done planning and ready for the user to review and approve
- The user will see the contents of the plan parameter when they review it

## When to Use This Tool
IMPORTANT: Only use this tool when the task requires planning the implementation steps of a task that requires writing code. For research tasks where you're gathering information, searching files, reading files or in general trying to understand the codebase - do NOT use this tool.

## Before Using This Tool
Ensure your plan is complete and unambiguous:
- If you have unresolved questions about requirements or approach, use AskUserQuestion before finalizing your plan
- Once your plan is finalized, use THIS tool to request approval

**Important:** Do NOT use AskUserQuestion to ask "Is this plan okay?" or "Should I proceed?" or "How does this plan look?" - that's exactly what THIS tool does. ExitPlanMode inherently requests user approval of your plan.`,
  searchHint: 'exit plan mode approval submit plan ready to code',
  isReadOnly: () => false, // 会切换权限模式并写 plan 文件；ZCode 同样因写盘标非只读
  requiresApproval: () => true,
  requiresUserInteraction: true, // 计划批准必须用户在环；无人值守回合从 tools 载荷隐藏
  maxResultSizeChars: 20_000, // ZCode plan 参数上限 2 万字符
  parameters: z.object({
    plan: z.string().min(1).describe('The implementation plan to present for user approval (markdown)'),
    allowedPrompts: z
      .array(
        z.object({
          tool: z.enum(['Bash']),
          prompt: z.string().describe('Semantic description of the action, e.g. "run tests", "install dependencies"'),
        })
      )
      .optional()
      .describe('Prompt-based permissions needed to implement the plan. These describe categories of actions rather than specific commands.'),
  }),
  checkPermissions: async () => ({ behavior: 'ask' }),
  execute: async (
    args: { plan: string; allowedPrompts?: Array<{ tool: string; prompt: string }> },
    context
  ) => {
    const current = context.getPermissionMode?.()
    if (current === 'bypass') {
      // bypass 零提示契约：审批卡无人可看，拒绝（维持 EnterPlanMode 守卫同款语义）
      throw new Error('ExitPlanMode requires plan mode and a user approval, but bypass mode never prompts.')
    }
    // 健壮性偏差（ZCode 在此 deny 报错）：实测模型会漏调 EnterPlanMode 直接提交计划，
    // 拒绝导致回合烂尾、计划卡永远不到用户——这里自动补进 plan 档放行审批流程。
    context.setPermissionMode?.('ask')

    // 批准后原子落盘计划文件（一比一 ZCode writeApprovedPlanFile；目录 .nexus/plans/）
    const sessionId = context.sessionId ?? 'session'
    const safeId = String(sessionId)
      .trim()
      .replace(/[^A-Za-z0-9._-]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 80)
    const planFilePath = join(context.workspaceRoot, '.nexus', 'plans', `plan-${safeId}.md`)
    try {
      mkdirSync(join(context.workspaceRoot, '.nexus', 'plans'), { recursive: true })
      writeFileSync(planFilePath, args.plan, 'utf-8')
    } catch {
      // 落盘失败不阻断批准流程（计划已回显给模型）
    }

    const promptsNote =
      args.allowedPrompts && args.allowedPrompts.length > 0
        ? `\n\nApproved Bash scopes: ${args.allowedPrompts.map((p) => p.prompt).join('; ')}`
        : ''

    // 回显一比一 ZCode formatExitPlanModeModelContent；末尾追加 ZCode 的下回合退出提醒（此处并入同回合，差异已披露）
    return [
      'User has approved your plan. You can now start coding.',
      'Start with updating your todo list if applicable.',
      '',
      '## Approved Plan:',
      args.plan,
      promptsNote,
      '',
      '## Exited Plan Mode',
      '',
      'You have exited plan mode. You can now make edits, run tools, and take actions.',
    ].join('\n')
  },
}
