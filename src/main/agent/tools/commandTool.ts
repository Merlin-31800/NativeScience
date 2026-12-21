import { spawn } from 'child_process'
import fs from 'fs'
import path from 'path'
import { randomUUID } from 'crypto'
import { z } from 'zod'
import { AgentTool } from './ToolRegistry'
import { registerChildProcess, terminateProcessTree } from '../runtime/ProcessSupervisor'
import { recordFileRead, peekFileReadRecord } from './fileState'
import { getToolResultsDir } from './ToolResultStorage'
import { buildShellEnvironment } from './shellEnvironment'

// Codex unified_exec 同款收集层护栏：每流最多保留 1 MiB；模型可见截断仍由下方
// 30K 结果面处理，超过收集上限时落盘提示必须如实标注为 partial。
const MAX_STREAM_BUFFER_BYTES = 1 * 1024 * 1024

/** Codex core/exec.rs aggregate_output 同款：stdout+stderr 聚合结果也不超过 1MiB。 */
function capAggregatedBuffers(stdout: Buffer, stderr: Buffer): { stdout: Buffer; stderr: Buffer; truncated: boolean } {
  const total = stdout.byteLength + stderr.byteLength
  if (total <= MAX_STREAM_BUFFER_BYTES) return { stdout, stderr, truncated: false }

  const stdoutWant = Math.min(stdout.byteLength, Math.floor(MAX_STREAM_BUFFER_BYTES / 3))
  const stderrWant = Math.min(stderr.byteLength, MAX_STREAM_BUFFER_BYTES - stdoutWant)
  const remaining = MAX_STREAM_BUFFER_BYTES - stdoutWant - stderrWant
  const stdoutTake = stdoutWant + Math.min(remaining, stdout.byteLength - stdoutWant)
  return {
    stdout: stdout.subarray(0, stdoutTake),
    stderr: stderr.subarray(0, stderrWant),
    truncated: true
  }
}

// read-state 回填的单文件大小上限（ZCode MAX_BASH_READ_STATE_FILE_BYTES）
const MAX_BACKFILL_FILE_BYTES = 10 * 1024 * 1024
const CODEX_DEFAULT_TIMEOUT_MS = 10_000

export function resolveCommandTimeout(
  rawArgs: Record<string, unknown>,
  env: Record<string, string | undefined> = process.env
): number {
  const requested = Number(rawArgs.timeout_ms ?? rawArgs.timeout ?? rawArgs.timeoutMs ?? env.BASH_DEFAULT_TIMEOUT_MS ?? CODEX_DEFAULT_TIMEOUT_MS)
  const timeout = Number.isFinite(requested) && requested > 0 ? requested : CODEX_DEFAULT_TIMEOUT_MS
  const configuredMax = Number(env.BASH_MAX_TIMEOUT_MS ?? 600000)
  const maxTimeout = Number.isFinite(configuredMax) && configuredMax > 0 ? configuredMax : 600000
  return Math.min(timeout, maxTimeout)
}

/** 持久 cwd 落盘文件（仅成功命令回写，ZCode wrapper 同款约定） */
export function persistedCwdFile(workspaceRoot: string): string {
  return path.join(workspaceRoot, '.nexus', 'bash-cwd')
}

/** 读取持久 cwd；不存在/失效/**逃出 workspaceRoot**（A-1 安全钳制）时回退 workspaceRoot */
export function resolveEffectiveCwd(workspaceRoot: string): string {
  try {
    const saved = fs
      .readFileSync(persistedCwdFile(workspaceRoot), 'utf-8')
      .replace(/^\uFEFF/, '')
      .trim()
    if (saved && path.isAbsolute(saved) && fs.statSync(saved).isDirectory()) {
      // 钳制：bash-cwd 是工作区内模型可写的固定路径，不钳制即被种植为
      // 工作区外目录后，后续相对路径命令可免审批越界读写
      const rel = path.relative(workspaceRoot, saved)
      if (rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))) return saved
    }
  } catch {
    // 无记录或不可读
  }
  return workspaceRoot
}

export type ShellFlavor = 'posix' | 'powershell' | 'cmd'

/** shell 选择：NEXUS_BASH_SHELL 覆盖（按 basename 判型），默认 Windows powershell / POSIX bash */
export function resolveShellConfig(override?: string): { shell: string; flavor: ShellFlavor } {
  if (override && override.trim()) {
    const base = path.basename(override.trim()).toLowerCase()
    const flavor: ShellFlavor = base.includes('powershell') || base.includes('pwsh')
      ? 'powershell'
      : base === 'cmd.exe' || base === 'cmd'
        ? 'cmd'
        : 'posix'
    return { shell: override.trim(), flavor }
  }
  return process.platform === 'win32'
    ? { shell: 'powershell.exe', flavor: 'powershell' }
    : { shell: '/bin/bash', flavor: 'posix' }
}

/**
 * 命令成功（退出码 0）时回写 pwd——cd 跨调用持久。
 * POSIX 分支与 ZCode 宿主 `__zcode_status` wrapper 同形（`; status=$?; if 0; pwd -P > f; exit`）；
 * PowerShell 分支为无基准锚点的等价实现（ZCode 方言枚举无 powershell）；
 * cmd 无可靠包装，声明不持久。已知限制：Windows 下以 POSIX 方言（git-bash）覆盖时
 * Windows 风格路径进重定向会失败，持久化静默失效（A-2，已声明）。
 */
export function buildCwdPersistWrapper(
  command: string,
  cwdFile: string,
  flavor: ShellFlavor
): string {
  if (flavor === 'cmd') return command // cmd.exe 无可靠包装，声明不持久
  if (flavor === 'powershell') {
    const file = cwdFile.replace(/'/g, "''")
    return `${command}\nif ($?) { [IO.File]::WriteAllText('${file}', (Get-Location).ProviderPath, [Text.Encoding]::UTF8) }`
  }
  const file = cwdFile.replace(/'/g, `'\\''`)
  return `${command}; __nexus_status=$?; if [ "$__nexus_status" -eq 0 ]; then pwd -P > '${file}'; fi; exit $__nexus_status`
}

/**
 * read-state 回填解析（ZCode bash-read-file-sources 的保守子集，按 shell 方言收窄）：
 * 仅识别无管道/重定向/链式/命令替换的单命令读形态——
 * posix：cat [-n] file、head/tail [-n N|-N] file、sed -n 'Np'|'N,Mp' file（拒绝 -i/-e）；
 * powershell：cat/type file（Get-Content 别名，不支持 -n；head/tail/sed 不存在）；
 * cmd：type file。
 * 命中即按 mtime/size 记录（等价范围读启发式档，无内容哈希）。
 */
export function parseSimpleReadCommand(
  cmd: string,
  flavor: ShellFlavor = 'posix'
): { file: string } | null {
  const s = cmd.trim()
  if (/[|<>]|\$\(|&&|\|\||;|`/.test(s)) return null
  const tokens = s.split(/\s+/)
  const name = (tokens[0] || '').toLowerCase()
  const rest = tokens.slice(1)
  if (rest.length === 0) return null

  if (flavor === 'powershell') {
    if (name !== 'cat' && name !== 'type') return null
    if (rest.length !== 1 || /^-[A-Za-z]/.test(rest[0])) return null
    return { file: rest[0] }
  }
  if (flavor === 'cmd') {
    return name === 'type' && rest.length === 1 && !/^-[A-Za-z]/.test(rest[0])
      ? { file: rest[0] }
      : null
  }

  if (name === 'cat') {
    const files: string[] = []
    for (const t of rest) {
      if (t === '-n' || t === '--number') continue
      if (/^-[A-Za-z]/.test(t)) return null // 其他旗标不识别（对齐 ZCode 遇未知旗标即放弃）
      files.push(t)
    }
    return files.length === 1 ? { file: files[0] } : null
  }

  if (name === 'head' || name === 'tail') {
    const files: string[] = []
    for (let i = 0; i < rest.length; i++) {
      const t = rest[i]
      if (t === '-n' || t === '--lines') {
        i++ // -n N 两 token 形态：跳过跟随的行数
        continue
      }
      if (/^-[0-9]+$/.test(t) || /^-n[0-9]+$/.test(t) || /^--lines=[0-9]+$/.test(t)) continue
      if (/^-[A-Za-z]/.test(t)) return null
      files.push(t)
    }
    return files.length === 1 ? { file: files[0] } : null
  }

  if (name === 'sed') {
    if (rest.length !== 3 || rest[0] !== '-n') return null
    if (rest[1].startsWith('-')) return null // -i/-e 等其他旗标一律不识别
    if (!/^\d+(,\d+)?p$/.test(rest[1].replace(/['"]/g, ''))) return null
    return { file: rest[2] }
  }

  return null
}

function backfillReadState(
  command: string,
  effectiveCwd: string,
  totalLen: number,
  exitCode: number | null,
  stdoutText: string,
  flavor: ShellFlavor
): void {
  // C-1 门：仅成功命令（退出码 0）且模型可见到读出内容时回填——
  // 命令不存在的 shell（如 PS 下的 head）失败零输出不得伪造"已读"
  if (exitCode !== 0) return
  if (!stdoutText.trim()) return
  if (totalLen >= 30_000) return // 输出被截断时不回填（ZCode 契约）
  try {
    const parsed = parseSimpleReadCommand(command, flavor)
    if (!parsed) return
    const target = path.isAbsolute(parsed.file)
      ? path.normalize(parsed.file)
      : path.normalize(path.join(effectiveCwd, parsed.file))
    // C-2：已有记录不降级——整读哈希档不被 cat 回填覆写为启发式档
    if (peekFileReadRecord(target)) return
    const st = fs.statSync(target)
    if (st.isFile() && st.size <= MAX_BACKFILL_FILE_BYTES) {
      recordFileRead(target, st.mtimeMs, { size: st.size })
    }
  } catch {
    // 回填失败不影响命令结果
  }
}

export const runCommandTool: AgentTool = {
  // 1:1 cc 命名（R5）；旧名 run_command 等保留为别名兼容既有规则/会话
  name: 'Bash',
  aliases: ['run_command', 'bash', 'powershell', 'exec', 'sh'],
  description:
    'Execute a shell command in the workspace. Streams output and captures stdout/stderr. The working directory persists across Bash calls (cd carries over).',
  searchHint: 'execute terminal shell command in powershell or bash',
  interruptBehavior: () => 'cancel',
  maxResultSizeChars: 50_000,
  alwaysLoad: true,
  getActivityDescription: (args) => args?.command ? `Running "${args.command.slice(0, 40)}${args.command.length > 40 ? '...' : ''}"` : 'Running command',
  getToolUseSummary: (args) => args?.command ? `$ ${args.command}` : null,
  toAutoClassifierInput: (args) => args?.command || '',
  parameters: z.object({
    command: z.string().describe('The command line string to execute'),
    timeout_ms: z
      .number()
      .int()
      .positive()
      .optional()
      .describe('Maximum command runtime in milliseconds (Codex default: 10000)'),
    timeout: z
      .number()
      .int()
      .positive()
      .optional()
      .describe('Legacy alias for timeout_ms'),
    timeoutMs: z
      .number()
      .int()
      .positive()
      .optional()
      .describe('Legacy camelCase alias for timeout_ms'),
    description: z
      .string()
      .optional()
      .describe('Clear, concise description of what this command does (5-10 words)'),
    run_in_background: z
      .boolean()
      .optional()
      .describe('Run the command in the background without blocking (poll via BackgroundTaskOutput)'),
    dangerouslyDisableSandbox: z
      .boolean()
      .optional()
      .describe('Accepted for cc compatibility; no OS-level sandbox is enforced by this tool'),
  }),
  requiresApproval: () => true,
  execute: async (rawArgs, context) => {
    if (context.signal?.aborted) throw new Error('Command aborted before invocation')
    // Codex exec_command canonical 参数：timeout_ms，默认 10s；旧 timeout/timeoutMs 保留兼容。
    const command = String(rawArgs.command)
    const effectiveTimeout = resolveCommandTimeout(rawArgs)

    // run_in_background：转后台任务注册表（1:1 cc），立即返回 taskId
    if (rawArgs.run_in_background) {
      const { startBackgroundTask } = await import('./taskTools')
      const hasExplicitTimeout = rawArgs.timeout_ms !== undefined || rawArgs.timeout !== undefined || rawArgs.timeoutMs !== undefined
      const backgroundTimeout = hasExplicitTimeout ? effectiveTimeout : undefined
      const started = startBackgroundTask(command, context.workspaceRoot, rawArgs.description, context.sessionId, backgroundTimeout)
      return `Background task started: ${started.id}
Command: ${command}
Use BackgroundTaskOutput with taskId "${started.id}" to read output.`
    }

    // P1-11：持久 cwd（成功命令回写 pwd，下次 spawn 从该目录起）；shell 可用 NEXUS_BASH_SHELL 覆盖
    const effectiveCwd = resolveEffectiveCwd(context.workspaceRoot)
    const { shell, flavor } = resolveShellConfig(process.env.NEXUS_BASH_SHELL)
    const cwdFile = persistedCwdFile(context.workspaceRoot)
    try {
      fs.mkdirSync(path.dirname(cwdFile), { recursive: true })
    } catch {
      // .nexus 不可建则该次不持久化（wrapper 写入会静默失败）
    }
    const wrapped = buildCwdPersistWrapper(command, cwdFile, flavor)
    const shellArgs =
      flavor === 'powershell'
        ? ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', wrapped]
        : flavor === 'cmd'
          ? ['/c', wrapped]
          : ['-c', wrapped]

    return new Promise((resolve, reject) => {
      // P0-4：按 Buffer 累计、收流后一次性解码——多字节字符不再被 chunk 边界截裂；
      // 模型可见面仍 30K 截断，超限落盘内容取收集层缓冲（每流上限 1MiB，如实标注）
      const stdoutChunks: Buffer[] = []
      const stderrChunks: Buffer[] = []
      let stdoutBuffered = 0
      let stderrBuffered = 0
      let stdoutObserved = 0
      let stderrObserved = 0
      let killed = false

      const child = spawn(shell, shellArgs, {
        cwd: effectiveCwd,
        env: buildShellEnvironment(process.env, { PAGER: 'cat' }),
        windowsHide: true
      })
      registerChildProcess(child, { kind: 'shell', sessionId: context.sessionId })

      const stopChild = () => {
        if (child.pid) void terminateProcessTree(child.pid)
      }

      const timer = setTimeout(() => {
        killed = true
        stopChild()
        reject(new Error(`Command timed out after ${effectiveTimeout}ms: "${command}"`))
      }, effectiveTimeout)

      const onAbort = () => {
          killed = true
          clearTimeout(timer)
          stopChild()
          reject(new Error(`Command aborted by user: "${command}"`))
      }
      if (context.signal) {
        context.signal.addEventListener('abort', onAbort, { once: true })
        if (context.signal.aborted) onAbort()
      }

      child.stdout.on('data', (data: Buffer) => {
        if (killed) return
        stdoutObserved += data.length
        context.emitTerminalOutput?.(data.toString('utf-8'))
        if (stdoutBuffered < MAX_STREAM_BUFFER_BYTES) {
          stdoutChunks.push(data)
          stdoutBuffered += data.length
        }
      })

      child.stderr.on('data', (data: Buffer) => {
        if (killed) return
        stderrObserved += data.length
        context.emitTerminalOutput?.(data.toString('utf-8'))
        if (stderrBuffered < MAX_STREAM_BUFFER_BYTES) {
          stderrChunks.push(data)
          stderrBuffered += data.length
        }
      })

      child.on('error', (err) => {
        clearTimeout(timer)
        context.signal?.removeEventListener('abort', onAbort)
        if (!killed) {
          reject(new Error(`Failed to start command: ${err.message}`))
        }
      })

      child.on('close', (code) => {
        clearTimeout(timer)
        context.signal?.removeEventListener('abort', onAbort)
        if (killed) return

        // 一次性解码（多字节安全）；缓冲截流时如实标注
        const capped = capAggregatedBuffers(Buffer.concat(stdoutChunks), Buffer.concat(stderrChunks))
        const stdoutText = capped.stdout.toString('utf-8')
        const stderrText = capped.stderr.toString('utf-8')
        const streamCapped =
          stdoutObserved > stdoutBuffered || stderrObserved > stderrBuffered || capped.truncated

        // P1-12：非零退出走正常结果通道（ZCode bash-model-content 语义）——
        // 首行 Exit code: N，模型直接看到失败而不再污染 error 事件/统计
        let output = `${
          code === null || code === undefined
            ? 'Command exited due to signal'
            : `Exit code: ${code}`
        }\n`
        if (stdoutText.trim()) {
          output += `STDOUT:\n${stdoutText.trim()}\n`
        }
        if (stderrText.trim()) {
          output += `STDERR:\n${stderrText.trim()}\n`
        }
        if (!stdoutText.trim() && !stderrText.trim()) {
          output += '(Command produced no output)\n'
        }

        // R7 大输出落盘（1:1 cc persisted-output）：超 30K 写入可回读文件而非丢失
        const totalLen = stdoutText.length + stderrText.length
        if (totalLen >= 30_000 && (context as { suppressOutputPersistence?: boolean }).suppressOutputPersistence) {
          output = output.slice(0, 30_000) + '\n[Output truncated; memory maintenance does not persist shell output]'
        } else if (totalLen >= 30_000) {
          try {
            const outDir = getToolResultsDir(context.workspaceRoot, context.sessionId)
            fs.mkdirSync(outDir, { recursive: true })
            const outFile = path.join(outDir, `bash-${randomUUID()}.log`)
            fs.writeFileSync(outFile, `STDOUT:\n${stdoutText}\nSTDERR:\n${stderrText}`, 'utf-8')
            output = output.slice(0, 30_000)
            output += streamCapped
              ? `\n\n[Output truncated at 30000 of ${totalLen} characters (stream buffer capped at ${MAX_STREAM_BUFFER_BYTES} bytes per stream; ${stdoutObserved + stderrObserved} bytes observed). Partial output persisted to: ${outFile}]`
              : `\n\n[Output truncated at 30000 of ${totalLen} characters. Full output persisted to: ${outFile}]`
          } catch {
            output += `\n[Warning: Output exceeded 30000 characters and was truncated]`
          }
        }

        // P1-13：cat/head/tail/sed 单文件读回填 read-state（免随后 Edit 的强制重读）
        backfillReadState(command, effectiveCwd, totalLen, code, stdoutText, flavor)

        resolve(output)
      })
    })
  }
}
