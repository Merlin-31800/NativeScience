/**
 * 只读会话的 Bash/命令写检测（2026-11-02 Batch 1，R1 修复）。
 *
 * 设计（fail-closed 白名单）：
 * - 静态分析不可能完备（编码/解释器/别名/未知工具无限多），因此语义是
 *   「整条命令的每个部分都可证只读才放行；其余一律拒绝」。
 * - 覆盖：直接写命令、重定向（>/>>/2>/&>/>|/<>）、命令链（; && || | & 换行）、
 *   命令替换 $() 与反引号（递归校验）、环境变量前缀、引号包裹、
 *   Windows 形态（cmd /c、powershell -Command 属解释器一律拒）。
 * - 已知放行例外：重定向到 NUL//dev/null（丢弃输出）、fd 复制 2>&1。
 * - 诚实边界：heredoc 体（<<EOF…EOF）不执行、不扫；头命令过白名单已足够保守；
 *   不做 base64/hex 解码——携带它们的管道命令本身不在白名单，天然拒绝。
 */

/** 可证只读的命令首词（Git Bash/POSIX + PowerShell/CMD 读取面）。
 * 刻意不收：解释器（node/python/pwsh/cmd…）、certutil（有编码/安装用途）、
 * awk/sed（有 system()/w/-i 写形态）、sort（-o）、find 的 GNU 变体单独管参数。 */
const READONLY_HEADS = new Set([
  // 文件读取/目录
  'cat', 'type', 'head', 'tail', 'less', 'more', 'ls', 'dir', 'tree', 'stat', 'file', 'wc',
  'get-content', 'gc', 'get-childitem', 'gci', 'get-item', 'gi', 'get-location',
  // 文本检索/处理（无写形态）
  'grep', 'egrep', 'fgrep', 'rg', 'findstr', 'find', 'cut', 'uniq', 'comm', 'cmp', 'diff',
  'select-string', 'sls', 'compare-object', 'measure-object', 'out-string',
  // 路径/元信息
  'pwd', 'readlink', 'realpath', 'basename', 'dirname', 'which', 'where', 'where.exe',
  'md5sum', 'sha1sum', 'sha256sum', 'cksum',
  // 输出/信息类（刻意不收 env：可为元执行器运行任意命令；只读打印用 printenv）
  'echo', 'printf', 'write-host', 'write-output', 'date', 'cal', 'seq', 'true', 'false',
  'whoami', 'hostname', 'uname', 'systeminfo', 'ver', 'vol', 'printenv',
  'tasklist', 'netstat', 'ipconfig', 'ping', 'tracert', 'pathping', 'nslookup', 'driverquery',
  'get-process', 'ps', 'get-service', 'get-netadapter', 'test-path', 'get-random'
])

/** git 只读子命令 */
const GIT_READONLY_SUBS = new Set([
  'log', 'show', 'diff', 'status', 'blame', 'rev-parse', 'ls-files', 'ls-tree', 'describe',
  'shortlog', 'reflog', 'cat-file', 'rev-list', 'grep', 'whatchanged', 'merge-base',
  'range-diff', 'version', 'help', 'diff-files', 'diff-index', 'diff-tree', 'verify-commit',
  'verify-tag', 'symbolic-ref', 'var', 'count-objects', 'fsck', 'bundled'
])
/** git 双用途子命令：仅带只读旗标形态放行 */
const GIT_DUAL_USE = new Set(['branch', 'tag', 'config', 'remote', 'worktree', 'stash'])
/** git 一律视为写的子命令（未列出的子命令同样 fail-closed 拒绝） */
const GIT_WRITE_SUBS = new Set([
  'commit', 'push', 'pull', 'merge', 'rebase', 'checkout', 'switch', 'restore', 'clean',
  'stash-pop', 'apply', 'add', 'rm', 'mv', 'reset', 'revert', 'cherry-pick', 'init', 'clone',
  'fetch', 'gc', 'prune', 'filter-branch', 'filter-repo', 'notes', 'replace', 'am', 'cherry',
  'repack', 'rerere', 'sparse-checkout', 'update-index', 'update-ref', 'annotate', 'archive',
  'bisect', 'submodule', 'p4', 'svn', 'fast-import', 'instaweb', 'send-email', 'daemon',
  'http-backend', 'imap-send', 'bundle', 'format-patch', 'maintenance', 'multi-pack-index',
  'commit-graph', 'hook', 'set-up', 'insta'
])

/** 重定向豁免目标：丢弃输出 */
const NULL_REDIRECT_TARGETS = new Set(['nul', '/dev/null', '>$null'])

interface ScanState {
  violation: string | null
}

function deny(state: ScanState, reason: string): void {
  if (!state.violation) state.violation = reason
}

/** 判断 index 处的 `>` 形重定向是否豁免（fd 复制 2>&1 / 丢弃到 NUL） */
function redirectExempt(command: string, gtPos: number): boolean {
  // `>&1` 形态：目标以 & 开头（fd 复制），先剥掉再取目标词
  const raw = command.slice(gtPos + 1).replace(/^&/, '')
  // 目标词 = 到空白/语句分隔/右括号为止；注意 / 是路径的一部分，不是分隔符
  const target = raw.trim().split(/[\s;|)]/)[0]?.toLowerCase() ?? ''
  if (target === '1' || target === '2' || target === '$null' || NULL_REDIRECT_TARGETS.has(target)) return true
  return false
}

/** 递归校验命令替换体 */
function scanSubstitution(state: ScanState, body: string, start: number, close: string): number {
  let depth = 1
  let i = start
  while (i < body.length && depth > 0) {
    const ch = body[i]
    if (close === ')' && ch === '(') depth++
    if (close === ')' && ch === ')') depth--
    i++
  }
  scanCommand(state, body.slice(start, i - 1))
  return i
}

/** 单段命令分析：头命令白名单 + 重定向扫描（引号外） */
function scanSegment(state: ScanState, segment: string): void {
  let i = 0
  const len = segment.length
  let inSingle = false
  let inDouble = false

  while (i < len) {
    const ch = segment[i]
    // 引号内的内容不可能是重定向/替换运算符
    if (!inSingle && ch === '"') inDouble = !inDouble
    else if (!inDouble && ch === "'") inSingle = !inSingle
    else if (!inSingle && !inDouble) {
      // P2-2：引号外反斜杠转义（`\"`=字面引号）——与边界扫描器同口径，防状态失步漏检重定向
      if (ch === '\\') { i += 2; continue }
      if (ch === '$' && segment[i + 1] === '(') {
        i = scanSubstitution(state, segment, i + 2, ')')
        continue
      }
      if (ch === '`') {
        const end = segment.indexOf('`', i + 1)
        scanCommand(state, segment.slice(i + 1, end === -1 ? len : end))
        if (end === -1) return
        i = end + 1
        continue
      }
      // 重定向族（含 fd 前缀 2>/2>>、&>、>|、<>）；<< 是 heredoc 输入不是写
      if (ch === '>' || (ch === '<' && segment[i + 1] === '>')) {
        if (!redirectExempt(segment, i)) {
          deny(state, `重定向写 ${segment.slice(i, i + 12).trim()}`)
          return
        }
      } else if (ch === '&' && segment[i + 1] === '>') {
        if (!redirectExempt(segment, i + 1)) {
          deny(state, '重定向写 &>')
          return
        }
      } else if (ch === '<' && segment[i + 1] === '(') {
        // 进程替换 <(...)：内容递归
        i = scanSubstitution(state, segment, i + 2, ')')
        continue
      }
    }
    i++
  }

  // 头命令白名单判定（剥引号与环境变量前缀）
  const tokens = segment.trim().split(/\s+/).map((t) => t.replace(/^["']|["']$/g, ''))
  let idx = 0
  while (idx < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*(=.*)?$/.test(tokens[idx]) && tokens[idx].includes('=')) idx++
  // 头词可能是绝对/相对路径：取 basename 归一
  const rawHead = (tokens[idx] ?? '').toLowerCase()
  const head = rawHead.split(/[\\/]/).pop() ?? rawHead
  const args = tokens.slice(idx + 1).map((t) => t.toLowerCase())

  if (head === 'git') {
    // 定位子命令：跳过旗标；-C/-c/--git-dir 等带值旗标连同值一起跳过
    const GIT_VALUE_FLAGS = new Set(['-c', '-C', '--git-dir', '--work-tree', '--namespace', '--super-prefix'])
    let sub: string | undefined
    let subIdx = -1
    for (let k = 0; k < args.length; k++) {
      const tok = args[k]
      if (GIT_VALUE_FLAGS.has(tok)) { k++; continue }
      if (tok.startsWith('-')) continue
      sub = tok
      subIdx = k
      break
    }
    if (!sub) return // 裸 git（版本/用法）无副作用
    if (GIT_WRITE_SUBS.has(sub)) {
      deny(state, `git ${sub} 会写仓库`)
      return
    }
    if (GIT_READONLY_SUBS.has(sub)) return
    if (GIT_DUAL_USE.has(sub)) {
      const rest = args.slice(subIdx + 1)
      const readForm =
        (sub === 'branch' && rest.some((a) => a === '-a' || a === '--all' || a === '--list' || a === '-l')) ||
        (sub === 'tag' && (rest.length === 0 || rest.some((a) => a === '-l' || a === '--list'))) ||
        (sub === 'config' && rest.some((a) => a === '--get' || a === '--get-regexp' || a === '--list' || a === '-l')) ||
        (sub === 'remote' && rest.some((a) => a === '-v' || a === '--verbose')) ||
        (sub === 'worktree' && rest.some((a) => a === 'list')) ||
        (sub === 'stash' && rest.some((a) => a === 'list' || a === 'show'))
      if (!readForm) deny(state, `git ${sub} 仅只读旗标形态放行`)
      return
    }
    deny(state, `git ${sub} 不在只读白名单`)
    return
  }

  if (!READONLY_HEADS.has(head)) {
    deny(state, `命令 "${head}" 不在只读白名单（解释器/未知命令 fail-closed）`)
    return
  }
  // 白名单命令的已知写形态参数
  if (head === 'find' && args.some((a) => a === '-delete' || a === '-exec' || a === '-ok' || a.startsWith('-fprint'))) {
    deny(state, 'find 含 -delete/-exec/-fprint 写形态')
  }
}

/** 顶层扫描：按引号外分隔符切分命令链后逐段分析 */
export function findBashWriteViolation(command: string): string | null {
  const state: ScanState = { violation: null }
  scanCommand(state, command)
  return state.violation
}

// ============ AUTO-005：cron allow 档写入边界的命令写目标提取 ============
// 与只读扫描（findBashWriteViolation）同一套分词规则（引号感知/链切分/命令替换递归），
// 平行实现——漂移由两侧测试锚定（automationReadonlyGate + cronWriteBoundary）。
// 策略差异：只读=整段 fail-closed 白名单；边界=只对「可静态提取的直接写目标」
// （重定向族目标、tee 文件参数）逐个路径判定，越出宿主下发根集才拒绝。
// 诚实边界：解释器内嵌写（node -e/fs.writeFileSync）、cp/mv 目标等不可静态判定
// 的写形态不在本闸覆盖内（残余由产出目录指令+事后审计兜底）——见 AUTO-005 交付报告。

interface BoundaryScanState {
  violation: string | null
  isOutside: (raw: string) => boolean
}

function boundaryDeny(state: BoundaryScanState, reason: string): void {
  if (!state.violation) state.violation = reason
}

/** 提取重定向目标词：剥操作符与引号，到空白/语句分隔/右括号为止 */
function redirectTarget(segment: string, opPos: number): string | null {
  const raw = segment.slice(opPos).replace(/^[<>&|]+/, '').trim()
  if (!raw) return null
  const first = raw.split(/[\s;|)]/)[0] ?? ''
  const target = first.replace(/^["']|["']$/g, '')
  if (!target) return null
  if (target.startsWith('&')) return null // fd 复制 2>&1
  const low = target.toLowerCase()
  if (low === '1' || low === '2' || low === '$null' || NULL_REDIRECT_TARGETS.has(low)) return null
  return target
}

function boundaryScanSegment(state: BoundaryScanState, segment: string): void {
  let i = 0
  const len = segment.length
  let inSingle = false
  let inDouble = false
  while (i < len) {
    const ch = segment[i]
    if (!inSingle && ch === '"') inDouble = !inDouble
    else if (!inDouble && ch === "'") inSingle = !inSingle
    else if (!inSingle && !inDouble) {
      // P2-2：引号外反斜杠转义（bash 语义 `\"`=字面引号）——跳过下一字符，
      // 否则转义引号使状态失步、真实重定向被吞（既有只读扫描器同构缺陷一并修复）
      if (ch === '\\') { i += 2; continue }
      if (ch === '$' && segment[i + 1] === '(') {
        i = boundaryScanSubstitution(state, segment, i + 2, ')')
        continue
      }
      if (ch === '`') {
        const end = segment.indexOf('`', i + 1)
        // F1：非配对反引号=静态解析不可能可靠（PS 把反引号当转义符，变异命令仍可真实执行
        // ——Reviewer 经 PS Parser+WhatIf 实证）——fail-closed 拒绝整段，绝不静默跳过头部检查。
        // 兼容性影响（如实登记）：边界会话中 PowerShell 反引号转义写法（如 `n）会被拒绝，
        // 须改用引号包裹等可解析形态。
        if (end === -1) {
          boundaryDeny(state, '命令含非配对反引号（静态不可解析），已拒绝')
          return
        }
        boundaryScanCommand(state, segment.slice(i + 1, end))
        i = end + 1
        continue
      }
      // P1-4：进程替换 >(...) 与 <(...) 同为独立 shell，体必须递归（在通用 > 重定向分支之前）
      if ((ch === '>' || ch === '<') && segment[i + 1] === '(') {
        i = boundaryScanSubstitution(state, segment, i + 2, ')')
        continue
      }
      // 重定向族（>/>>/2>/2>>/&>/>|/<>）；<< 是 heredoc 输入不是写
      if (ch === '>' || (ch === '<' && segment[i + 1] === '>')) {
        const target = redirectTarget(segment, i)
        if (target) {
          // shell 展开字符（~/$/%/反引号）使目标静态不可解析：字面解析会误判为
          // 工作区内相对路径而实际落点在外（`> ~/x`、`> $HOME/x`）——fail-closed 拒绝
          if (/[~$%`]/.test(target)) {
            boundaryDeny(state, `重定向目标含 shell 展开字符（静态不可判定）：${target}`)
            return
          }
          if (state.isOutside(target)) {
            boundaryDeny(state, `重定向写越界：${target}`)
            return
          }
        }
      }
    }
    i++
  }

  // 头命令级判定（最小集，按段独立判定——括号分组已被上层切分为独立段）：
  // P1-1 cd/pushd/popd 禁头：相对目标的静态解析基准是 workspaceRoot，cd 改变真实
  // shell cwd 后两者脱节（真实执行已证落盘越界）——结构性消灭该机制而非解析 cwd。
  // P1-3 tee 参数与重定向目标同一展开字符口径。P1-5 建链形态 fail-closed。
  // 诚实边界：source/. 执行脚本、cp/mv/dd、解释器内嵌写等不透明形态不在本闸覆盖内。
  const tokens = segment.trim().split(/\s+/).map((t) => t.replace(/^["']|["']$/g, ''))
  let idx = 0
  while (idx < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*(=.*)?$/.test(tokens[idx]) && tokens[idx].includes('=')) idx++
  let head = (tokens[idx] ?? '').toLowerCase().split(/[\\/]/).pop() ?? (tokens[idx] ?? '').toLowerCase()
  let args = tokens.slice(idx + 1)
  // N4/F2：builtin/command 前缀连续剥壳——剥出最终命令后，全部头部级检查（位置族/tee/
  // new-item/ln/mklink）以最终命令为键（单层 find 曾使 `command tee <越界>` 写穿）。
  // 深度上限 8+1 防异常输入；裸 command/builtin=无操作。
  let wrappers = 0
  while ((head === 'builtin' || head === 'command') && wrappers < 8) {
    wrappers++
    if (args.length === 0) return // 裸 command/builtin：无副作用
    while (args.length && args[0].startsWith('-')) args = args.slice(1) // 包装层旗标（-p/-v）
    if (args.length === 0) return // 只有旗标：无副作用
    head = (args[0] ?? '').toLowerCase().split(/[\\/]/).pop() ?? (args[0] ?? '').toLowerCase()
    args = args.slice(1)
  }
  if (head === 'builtin' || head === 'command') {
    boundaryDeny(state, 'builtin/command 前缀堆叠超深（静态不可解析，N4 fail-closed）')
    return
  }
  // N2：位置变更全族禁头——bash(cd/pushd/popd) + PowerShell(Set-Location/sl/chdir/Push-Location/Pop-Location)。
  // 静态扫描不宣称覆盖所有 PS 语法；不透明形态（脚本内 cd、变量间接）为已披露残余。
  if (['cd', 'pushd', 'popd', 'set-location', 'sl', 'chdir', 'push-location', 'pop-location'].includes(head)) {
    boundaryDeny(state, `边界会话禁止位置变更 ${head}（相对路径解析基准保护，P1-1/N2）`)
    return
  }
  // N4 旧单层剥壳块已由上方连续剥壳替代（F2：tee/new-item/ln/mklink 检查现以最终命令为键）。
  if (head === 'tee') {
    for (const a of args) {
      if (a.startsWith('-')) continue
      // P1-3：与重定向分支同一展开字符口径（静态不可解析 → fail-closed）
      if (/[~$%`]/.test(a)) {
        boundaryDeny(state, `tee 目标含 shell 展开字符（静态不可判定）：${a}`)
        return
      }
      if (state.isOutside(a)) {
        boundaryDeny(state, `tee 写越界：${a}`)
        return
      }
    }
  }
  // P1-5：Windows 默认 shell=powershell，建链主路径 New-Item/ni（-ItemType 可省略时默认
  // File/Directory 合法；链接形态与不可解析值 fail-closed）
  if (head === 'new-item' || head === 'ni') {
    // P1-5/N3：PowerShell 参数名前缀缩写（-ItemTy/-i → -ItemType）与 -Param:Value 内联冒号形态
    //（-ItemType:Junction 单 token）均须识别；链接形态与不可解析值 fail-closed
    for (let ai = 0; ai < args.length; ai++) {
      const low = args[ai].toLowerCase()
      if (!low.startsWith('-') || low.length < 2) continue
      const isTypeFlag = '-itemtype'.startsWith(low) || '-type'.startsWith(low)
      const ci = low.indexOf(':')
      const inlineColon = ci > 0 && ('-itemtype'.startsWith(low.slice(0, ci)) || '-type'.startsWith(low.slice(0, ci)))
      let value: string | undefined
      if (inlineColon) value = args[ai].slice(low.indexOf(':') + 1)
      else if (isTypeFlag) value = args[ai + 1]
      else continue
      // N3 收敛：冒号内联值可带引号/反引号（-ItemType:"Junction" / :'Junction' / :`Junction`
      // 真实建链已证）——剥离首尾引包后按规范化值判定；剥离后仍含引包字符=静态不可解析 fail-closed
      let hadWrap = false
      if (value !== undefined && /["'`]/.test(value)) {
        hadWrap = true
        value = value.replace(/^["'`]+/, '').replace(/["'`]+$/, '')
        if (/["'`]/.test(value)) hadWrap = true
      }
      value = (value ?? '').toLowerCase()
      if (
        !value ||
        ['symboliclink', 'junction', 'hardlink'].includes(value) ||
        /^[~$%]/.test(value) ||
        (hadWrap && !['file', 'directory'].includes(value))
      ) {
        boundaryDeny(state, `边界会话禁止创建链接/特殊项（New-Item -ItemType ${value || '<不可解析>'}，P1-5/N3）`)
        return
      }
      if (inlineColon) continue
      ai++ // 旗标形态：值在下一 token，跳过
    }
  }
  if (head === 'ln' && args.some((a) => a === '-s' || a === '--symbolic')) {
    boundaryDeny(state, '边界会话禁止创建符号链接（逃逸向量，fail-closed）')
    return
  }
  if (head === 'mklink') {
    boundaryDeny(state, '边界会话禁止创建符号链接（逃逸向量，fail-closed）')
    return
  }
}

function boundaryScanSubstitution(state: BoundaryScanState, body: string, start: number, close: string): number {
  let depth = 1
  let i = start
  while (i < body.length && depth > 0) {
    const ch = body[i]
    if (close === ')' && ch === '(') depth++
    if (close === ')' && ch === ')') depth--
    i++
  }
  boundaryScanCommand(state, body.slice(start, i - 1))
  return i
}

function boundaryScanCommand(state: BoundaryScanState, command: string): void {
  if (state.violation) return
  let i = 0
  let start = 0
  let inSingle = false
  let inDouble = false
  const len = command.length
  const emit = (end: number, sepLen = 1) => {
    const seg = command.slice(start, end)
    if (seg.trim()) boundaryScanSegment(state, seg)
    start = end + sepLen
  }
  while (i < len) {
    const ch = command[i]
    if (!inSingle && ch === '"') inDouble = !inDouble
    else if (!inDouble && ch === "'") inSingle = !inSingle
    else if (!inSingle && !inDouble) {
      // P2-2：引号外反斜杠转义（同 boundaryScanSegment）
      if (ch === '\\') { i += 2; continue }
      if (ch === '$' && command[i + 1] === '(') {
        i = boundaryScanSubstitution(state, command, i + 2, ')')
        continue
      }
      if (ch === ';') { emit(i); i++; continue }
      if (ch === '&' && command[i + 1] === '&') { emit(i, 2); i += 2; continue }
      if (ch === '|' && command[i + 1] === '|') { emit(i, 2); i += 2; continue }
      if (ch === '|' || ch === '&') {
        if (command[i - 1] === '>' || command[i + 1] === '>') { i++; continue }
        emit(i); i++; continue
      }
      // P1-1：括号分组/子 shell/花括号组切分为独立段——组内命令获得独立头判定
      //（cd 藏在 ( … ) 或 { …; } 内不再随前段漏判）
      if (ch === '(' || ch === ')' || ch === '{' || ch === '}') { emit(i); i++; continue }
      if (ch === '\n') { emit(i); i++; continue }
    }
    i++
  }
  if (!state.violation) emit(len)
}

/**
 * AUTO-005：命令中是否存在越出根集的直接写目标。
 * isOutside 收原始目标词（相对路径由调用方按工作区解析），返回 true=越界。
 */
export function findCommandOutsideWrite(command: string, isOutside: (raw: string) => boolean): string | null {
  const state: BoundaryScanState = { violation: null, isOutside }
  boundaryScanCommand(state, command)
  return state.violation
}

function scanCommand(state: ScanState, command: string): void {
  if (state.violation) return
  let i = 0
  let start = 0
  let inSingle = false
  let inDouble = false
  const len = command.length
  const emit = (end: number, sepLen = 1) => {
    const seg = command.slice(start, end)
    if (seg.trim()) scanSegment(state, seg)
    start = end + sepLen
  }
  while (i < len) {
    const ch = command[i]
    if (!inSingle && ch === '"') inDouble = !inDouble
    else if (!inDouble && ch === "'") inSingle = !inSingle
    else if (!inSingle && !inDouble) {
      // P2-2：引号外反斜杠转义（同 scanSegment）
      if (ch === '\\') { i += 2; continue }
      if (ch === '$' && command[i + 1] === '(') {
        i = scanSubstitution(state, command, i + 2, ')')
        continue
      }
      if (ch === ';') { emit(i); i++; continue }
      if (ch === '&' && command[i + 1] === '&') { emit(i, 2); i += 2; continue }
      if (ch === '|' && command[i + 1] === '|') { emit(i, 2); i += 2; continue }
      if (ch === '|' || ch === '&') {
        // 2>&1 / >| 等重定向构造的组成部分：不当分隔符，留给段内重定向扫描
        if (command[i - 1] === '>' || command[i + 1] === '>') { i++; continue }
        emit(i); i++; continue
      }
      if (ch === '\n') { emit(i); i++; continue }
    }
    i++
  }
  if (!state.violation) emit(len)
}
