import React, { useEffect, useRef, useState } from 'react'
import type { AgentStatus, TodoItem } from '@shared/types'

/**
 * 会话任务清单面板（1:1 用户样例图，契约见 docs/契约-TodoWrite对齐Claude官方.md）：
 *
 * 结构（按用户口径）：
 * - **无大外框**：只有「✻ + 回合计时」状态行 + 一张清单卡，底即页面底色。
 * - 位置：对话正文**下方左侧**（内联在对话流末尾，左对齐）。
 * - 清单卡比正文窄（样例实测约占可视内容宽度 92%，宽屏上限 62rem），左对齐留出右侧空白。
 * - 条目保持原始顺序；图标三态：进行中=空心圆环（图一）/ 待办=虚线圆圈（图二三四）/
 *   完成=勾选；进行中显示 activeForm。
 * - 空列表（状态源显式清空）时整块不渲染；数据经 todo_updated 事件维护。
 *
 * 两态（按运行状态区分）：
 * - 运行中（thinking / tool_executing / awaiting_confirmation）：✻ 黑色脉动，计时逐秒走动；
 *   每次由终态进入运行中会重置计时（"本次操作已运行多久"）。
 * - 已结束（completed / error / idle）：✻ 停转变灰，计时**定格**在最终值。
 */
const TERMINAL_STATUSES: AgentStatus[] = ['completed', 'error', 'idle']

function TodoStatusCircle({ kind, running = false }: { kind: 'in_progress' | 'pending'; running?: boolean }) {
  const pending = kind === 'pending'
  return (
    <svg
      data-testid={`todo-${kind}-icon`}
      className={`block w-5 h-5 ${running ? 'animate-spin' : ''}`}
      viewBox="0 0 20 20"
      fill="none"
      aria-hidden
    >
      <circle
        cx="10"
        cy="10"
        r="8"
        stroke={pending ? '#a5a5a5' : '#c8c8c8'}
        strokeWidth={pending ? 1.75 : 1.6}
        strokeLinecap="round"
        strokeDasharray={pending ? '3 3.4' : running ? '34 16' : undefined}
      />
    </svg>
  )
}

export const TodoCard: React.FC<{ todos: TodoItem[]; status?: AgentStatus }> = ({
  todos,
  status = 'idle',
}) => {
  // The session status drives the header timer. The active row itself is
  // driven by its todo status, so it can spin before a status_change event.
  const running = !TERMINAL_STATUSES.includes(status)
  const [elapsed, setElapsed] = useState(0)
  const wasRunning = useRef(running)

  // 新一次运行开始（终态 → 运行中）：计时归零
  useEffect(() => {
    if (running && !wasRunning.current) setElapsed(0)
    wasRunning.current = running
  }, [running])

  // 仅运行中走秒；结束后定时器停止 → 计时定格
  useEffect(() => {
    if (!running) return
    const timer = setInterval(() => setElapsed((s) => s + 1), 1000)
    return () => clearInterval(timer)
  }, [running])

  if (!todos.length) return null

  return (
    // .chat-content：与对话正文同宽同对齐（84rem 上限 + 居中 + 面板级 gutter）
    <div data-testid="todo-card" data-running={running} className="chat-content pt-1 pb-2 select-none">
      {/* 工作状态行：✻ + 回合计时（左对齐，无外框） */}
      <div className="flex items-center gap-2 pb-3" data-testid="todo-card-header">
        <span
          className={`text-[15px] leading-none ${running ? 'text-[#111111] animate-pulse dark:text-neutral-100' : 'text-[#111111] dark:text-neutral-300'}`}
          aria-hidden
        >
          ✻
        </span>
        <span
          className={`text-[13px] tabular-nums ${running ? 'text-[#777777] dark:text-neutral-400' : 'text-[#8a8a8a] dark:text-neutral-500'}`}
          data-testid="todo-card-timer"
        >
          {Math.floor(elapsed / 60)}m {elapsed % 60}s
        </span>
      </div>
      {/* 清单卡：左对齐、比正文窄（无背景色，仅边框） */}
      <ul
        data-testid="todo-card-list"
        className="w-[92%] max-w-[62rem] min-w-0 rounded-[15px] border border-[#eeeeee] dark:border-[#26282a] px-5 py-4 space-y-1.5"
      >
        {todos.map((todo, index) => (
          <li
            key={`${index}-${todo.content}`}
            data-testid={`todo-item-${index}`}
            data-status={todo.status}
            className="flex items-start gap-2.5 text-[16px] leading-6 font-medium"
          >
              <span className="w-5 shrink-0 mt-[2px] flex items-center justify-center" aria-hidden>
                {todo.status === 'in_progress' ? (
                  /* 进行中行由任务状态驱动旋转；不等待父级 status_change */
                  <TodoStatusCircle kind="in_progress" running />
                ) : todo.status === 'pending' ? (
                /* 图二三四：点划圆圈（未开始） */
                <TodoStatusCircle kind="pending" />
              ) : (
                /* 完成：浅灰圆底 + 深灰勾选 */
                <span
                  data-testid="todo-complete-icon"
                  className="flex w-[18px] h-[18px] items-center justify-center rounded-full bg-[#bdbfc1] text-[#323436] dark:bg-[#bdbfc1] dark:text-[#323436]"
                >
                  <svg
                    data-testid="todo-complete-check"
                    className="w-[11px] h-[11px]"
                    viewBox="0 0 12 12"
                    fill="none"
                    aria-hidden
                  >
                    <path
                      d="M3 6.5 5 8.5 9 4.5"
                      stroke="currentColor"
                      strokeWidth="1.8"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    />
                  </svg>
                </span>
              )}
            </span>
            <span
              className={`min-w-0 break-words ${
                todo.status === 'completed'
                  ? 'text-[#a8a094] dark:text-[#ededed]'
                  : 'text-[#1f1d19] dark:text-[#ecebe8]'
              }`}
            >
              {todo.status === 'in_progress' && todo.activeForm ? todo.activeForm : todo.content}
            </span>
          </li>
        ))}
      </ul>
    </div>
  )
}

export default TodoCard
