# Inbox Triage — `D:\Agent` working tree

Date: 2026-10-31 · Branch: `main` (no upstream configured) · HEAD: `bd2a5be`

This is a **read-only catalogue**. Nothing was deleted, staged, or committed to produce it.
Every number below was measured in this session and is reproducible with the command quoted next to it.

---

## 0. Warning: the tree moved during this investigation

The first pass of this triage ran against branch `feat/claude-code-tool-system-alignment`
(HEAD `af8ac53`, 2026-09-21) and measured 206 status entries / 133 modified / 7,694 insertions.
Partway through, the checkout changed to `main` (HEAD `bd2a5be`, 2026-10-31) and that branch no
longer exists locally:

```
git branch -a --list "*claude-code-tool-system*"   # → no output
git log -1 --pretty=format:"%h %ad %s"             # → bd2a5be 10-31 fix(ui): 子代理详情对齐 ZCode 右侧面板语义…
```

**All figures in this document describe `main` only.** Any earlier triage numbers are stale.

---

## 1. Current state

| Measure | Value | Command |
|---|---|---|
| Status entries | 117 | `git status --porcelain` |
| Modified (unstaged) | 56 | same |
| Untracked | 61 | same |
| Deleted | 0 | same |
| Diff size | 2,694 insertions / 447 deletions | `git diff --shortstat` |
| Typecheck node | **0 errors** (exit 0) | `npx tsc --noEmit -p tsconfig.node.json` |
| Typecheck web | **0 errors** (exit 0) | `npx tsc --noEmit -p tsconfig.web.json` |
| Test suite | see §1.1 | `bun test tests/` |

`main` has no upstream (`git status -sb` prints `## main` alone), so "ahead/behind" cannot be
computed — this work is not on any remote and is not backed up by a push.

### 1.1 Test gate

Not yet reported at time of writing — `bun test tests/` was left running in the background.
Fill in the pass/skip/fail counts before acting on §4.

---

## 2. The three piles

### Pile A — ignored but still on disk (~190 MB)

Already covered by `.gitignore` on `main` (see the `Scratch & local evaluation artifacts` block),
so they cannot be committed by accident — they are just consuming space.

| Path | Size | Note |
|---|---|---|
| `scratch/` | **112.75 MB** / 323 files | screenshot/compare experiments |
| `tmp_test_download.zip` | **77.85 MB** | ignored via `*.zip` |
| `capture.trigger` | ~0 MB | trigger file for the debug harness (§3) |
| `eval_result.json` | ~0 MB | output of the debug harness (§3) |
| `start.bat`, `start-app.bat` | ~0 MB | local launchers, `start*.bat` |
| `*.log` at root | — | `renderer_console.log`, `start-app.log`, … |

Reclaimable: **≈190.6 MB**. Safe to delete; none of it is referenced by build or test scripts.

### Pile B — untracked and *not* ignorable (real work, 59 entries)

These are genuinely missing from version control. Two exceptions are junk (see §3.1).

| Theme | Files |
|---|---|
| **Long-term memory** | `src/main/agent/memory/` +7 new (`InstructionResolver`, `instructionFiles`, `memoryBaseline`, `memorySummary`, `memoryReadPathPrompt`, `contextUsage`, `redactSecrets`), `src/main/agent/tools/memoryTools.ts` |
| **Context window / usage** | `src/main/agent/providers/contextWindow.ts`, `src/renderer/src/components/ContextUsagePopover.tsx`, `ContextUsageRing.tsx`, `ContextWindowBadge.tsx`, `src/shared/modelAvailability.ts` |
| **Todo / task list** | `src/main/agent/tools/taskListTools.ts`, `taskStore.ts`, `src/renderer/src/components/TodoCard.tsx` |
| **Library** | `src/main/library/` (dir), `src/shared/library.ts`, `src/renderer/src/components/LibraryView.tsx` |
| **Host / providers** | `src/main/host/providerAvailability.ts`, `providerProbe.ts` |
| **Word** | `src/renderer/src/components/WordWorkbenchView.tsx` |
| **Misc** | `src/main/utils/workspacePath.ts` |
| **Tests** | 34 files: `tests/{context_usage,context_usage_cache,context_window,instruction_resolver,library_service,memoryTools,memory_summary,model_availability,redactSecrets,task_list_tools,todo_engine_e2e,todo_nudge,todo_tools,workspace_path_boundary}.test.ts`, 9 `tests/dom/*.domtest.tsx`, 5 `tests/gui/*.gui.mjs` |
| **Docs** | `docs/EVIDENCE-记忆优化.md`, `契约-TodoWrite对齐Claude官方.md`, `契约-nexus长期记忆对齐Claude官方.md`, `契约-会话分叉对齐Anthropic官方.md`, `契约-记忆优化Codex对齐.md`, `报告-Codex长期记忆机制.md`, `报告-nexus长期记忆机制.md`, `docs/evidence/` (dir) |

**Consequence:** `main` cannot be built from a clean clone — roughly half the memory, context-usage,
todo, and library subsystems exist only in this working directory.

### Pile C — modified, awaiting themed commits (56 files)

| Theme | Count | Files |
|---|---|---|
| Long-term memory | 13 | `src/main/agent/memory/*` (10), `runtime/RestrictedMemoryFork.ts`, `shared/memory.ts`, `components/MemorySettings.tsx` |
| Agent core | 4 | `src/agent/core/query.ts`, `agent/core/AgentEngine.ts`, `agent/index.ts`, `agent/utils/toolSchemas.ts` |
| Context / providers | 3 | `agent/providers/AnthropicProvider.ts`, `providers/LLMProvider.ts`, `shared/models.ts` |
| Subagent / session / chat | 9 | `subagents/SubagentEngine.ts`, `subagents/roles.ts`, `session/sessionStore.ts`, `shared/chatReducer.ts`, `ChatPane.tsx`, `ChatTimeline.tsx`, `FloatingInputDock.tsx`, `Sidebar.tsx`, `App.tsx` |
| Tools / permissions | 4 | `permissions/PermissionEngine.ts`, `tools/commandTool.ts`, `tools/coreTools.ts`, `tools/taskTools.ts` |
| Host | 2 | `host/entry.ts`, `host/providerConnectivity.ts` |
| Word | 1 | `components/word/App.tsx` |
| Renderer misc | 5 | `ModelSelector.tsx`, `MarkdownRenderer.tsx`, `TerminalView.tsx`, `i18n/index.ts`, `index.css` |
| Main / preload | 2 | `src/main/index.ts`, `src/preload/index.ts` |
| Tests | 11 | `agent_memory_e2e`, `chat_reducer`, `coreTools`, `memory_housekeeping`, `memory_paths`, `project_instructions`, `r6Tools`, `r9SubagentManager`, `slash_commands`, `markdown_renderer`, `dom/ModelSettingsAndSelector.domtest.tsx` |
| Docs | 1 | `docs/进度.md` |

---

## 3. P0 — production hazards committed on `main`

### 3.1 Debug harness in shipped main-process code

`src/main/index.ts` still contains an evaluation harness wired into window creation:

| Line | Effect |
|---|---|
| 336 | `captureScreenshot()` defined |
| 340 | writes PNG to `C:\Users\Administrator\.gemini\antigravity\brain\3371312a-6529-4161-a5b3-eea1f122f7a4\current_screen.png` |
| 349 | **fires on every launch** — `did-finish-load` → `setTimeout(captureScreenshot, 1500)` |
| 353 | `fs.watchFile('D:\\Agent\\capture.trigger', { interval: 500 })` |
| 361, 367 | if the trigger starts with `eval:`, runs the rest as `executeJavaScript` and writes `D:\Agent\eval_result.json` |

This means every packaged/launch instance silently screenshots itself into a developer-specific
Antigravity directory, and an arbitrary local file can execute JS inside the renderer. It must not
ship.

### 3.2 Hardcoded absolute paths

8 occurrences of `D:\Agent\…` or `C:\Users\Administrator\…` remain under `src/`:

```
src\main\index.ts:310   appendFileSync('D:\\Agent\\electron_crash.log', …)
src\main\index.ts:315   appendFileSync('D:\\Agent\\electron_crash.log', …)
src\main\index.ts:319   appendFileSync('D:\\Agent\\renderer_console.log', …)
src\main\index.ts:340   writeFile('C:\\Users\\Administrator\\.gemini\\antigravity\\…')
src\main\index.ts:353, 361, 367   D:\Agent\capture.trigger / eval_result.json
src\main\index.ts:397   writeFile('D:\\Agent\\window_status.log', …)
```

On any other machine these either silently fail or throw inside error handlers.

### 3.3 Junk that a `git add .` would swallow

`demo.py` (dice roller) and `hello.py` (greeting script) are untracked and **not** matched by any
`.gitignore` rule — they are throwaway scratch files that would be committed by a blanket add.

### 3.4 Legacy `test/` directory

`D:\Agent\test/` holds 10 files while `D:\Agent\tests/` holds 212. The root `package.json` runs
`bun test tests/` only; the `test/…` references in the earlier grep came from
`apps/control/package.json` and `apps/mobile/package.json`. `test/` is not wired to any root script.

---

## 4. Proposed commit sequence

Each step is independently reviewable and typechecks on its own (both tsconfigs are clean today).

1. **`chore(repo): drop debug harness and hardcoded paths`** — `src/main/index.ts` (§3.1, §3.2).
   Do this **first**: it is the only item that is actively harmful on `main`.
2. **`chore: ignore local scratch artifacts`** — add `demo.py`, `hello.py` to `.gitignore`
   (or delete them), then `git rm -r --cached` nothing (they are untracked already).
3. **`feat(memory): long-term memory subsystem`** — Pile B memory files + Pile C memory files +
   `tests/{memory_*,project_instructions,agent_memory_e2e,redactSecrets,instruction_resolver,memory_summary,memoryTools}.test.ts`.
4. **`feat(context): context-window usage accounting`** — `contextWindow.ts`, `memorySummary.ts`,
   `ContextUsage*.tsx`, `modelAvailability.*`, related tests.
5. **`feat(todo): task list tools and TodoCard`** — `taskListTools.ts`, `taskStore.ts`,
   `TodoCard.tsx`, `todo_*.test.ts`, `task_list_tools.test.ts`.
6. **`feat(library): library view and service`** — `src/main/library/`, `LibraryView.tsx`,
   `shared/library.ts`, `library_service.test.ts`.
7. **`feat(host): provider availability probing`** — `host/entry.ts`, `providerConnectivity.ts`,
   `providerAvailability.ts`, `providerProbe.ts`.
8. **`refactor(agent): core / subagent / session alignment`** — remaining Pile C groups.
9. **`docs: memory & alignment contracts`** — the 7 new `docs/` contracts/reports + `docs/evidence/`
   + the `docs/进度.md` update. Commit last so its numbers describe real code.

Do **not** bundle 1 and 3–9: the harness removal should be reviewable in isolation.

---

## 5. Deletion candidates (needs explicit approval)

| Target | Size | Rationale |
|---|---|---|
| `tmp_test_download.zip` | 77.85 MB | gitignored, no references |
| `scratch/` | 112.75 MB | gitignored experiments |
| `demo.py`, `hello.py` | ~0 MB | throwaway scratch |
| `test/` (10 files) | 0.04 MB | not wired to any root script. Only `contextCompactor` → `tests/context_compactor.test.ts` and `slashCommands` → `tests/slash_commands.test.ts` have direct counterparts; the other 8 (`agentEngine`, `fileTools`, `fileHistoryTracker`, `streamingToolExecutor`, `toolHooks`, `toolRegistry`, `toolResultStorage`, `toolSearch`) have **no same-named equivalent** — review coverage before deleting |
| `capture.trigger`, `eval_result.json` | ~0 MB | artifacts of the harness being removed in step 1 |

Font assets are **not** a candidate: all 13 files in `src/renderer/src/assets/fonts/` are referenced
from `@font-face` rules in `src/renderer/src/index.css` (including `MiSansVF.ttf`).

---

## 6. Not verified in this pass

- Whether every untracked `src/**` file is actually imported (no orphan check was run).
- `eslint` was not run.
- The full `bun test tests/` result (§1.1).
- Whether the 8 non-matching `test/` files have their coverage relocated into `tests/basicTools*`
  or `tests/agent_tool.test.ts` — a same-named comparison found only 2 of 10 pairs (§5).
- `apps/mobile` and `apps/control` were out of scope; their own working state was not inspected.
