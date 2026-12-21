# Codex(openai/codex)子代理系统全链路源码分析

> **本文所有结论均附源码证据**(文件路径:行号 + 逐字代码摘录),证明来自 openai/codex 仓库本体。
>
> - 仓库:https://github.com/openai/codex
> - 调研基线:main 分支 commit **`2681f8cba2831ef72bca2c0672b2e49d5f690745`**(2026-10-29 经 GitHub API 获取)
> - 本地证据快照:`D:/codex-research/`(1063 个文件,内容与该 commit 逐字节一致,行号与 GitHub 一致;见 `D:/codex-research/PROVENANCE.md`)
> - 永久链接:`https://github.com/openai/codex/blob/2681f8cba2831ef72bca2c0672b2e49d5f690745/<路径>#L<行号>`
> - 调研方法:三个独立子代理分区调研(定义/配置、生成/通信、上下文/权限/预算),另取 `agent-roles`、内置资产、测试与 schema 补充核验;最终由三个独立子代理复核。
> - 本文中 `codex-rs/` 前缀路径均相对仓库根。

---

## 0. 总览:两代多代理系统

Codex 的子代理(subagent)系统在 Rust 核心(`codex-rs/`)中实现,存在**两代并存**的工具面,由 feature flag 切换:

| | MAv1(`multi_agent` feature,**默认开**) | MAv2(`multi_agent_v2` feature,默认关) |
|---|---|---|
| 工具命名空间 | 固定 `multi_agent_v1` | 可配置(默认 `collaboration`) |
| 工具集 | spawn_agent / send_input / wait_agent / resume_agent / close_agent | spawn_agent / send_message / followup_task / wait_agent / interrupt_agent / list_agents |
| 代理标识 | 不透明 agent_id(ThreadId) | 规范任务名 AgentPath(`/root/task1/task_3`) |
| 初始输入 | UserInput | InterAgentCommunication(消息即邮箱投递) |
| 结果回传 | 状态订阅 + SubagentNotification 注入 | queue-only FINAL_ANSWER 邮件 |
| 并发控制 | 注册表计数(默认 6) | 执行限流 + 驻留 LRU(默认 4-1=3) |
| 递归深度 | 默认 max_depth=1(不许孙代理) | 无显式 depth 检查,靠容量约束 |

版本三态枚举:

`codex-rs/protocol/src/protocol.rs:3321-3325`
```rust
pub enum MultiAgentVersion {
    Disabled,
    V1,
    V2,
}
```

feature 默认值(v1 默认启用、v2 默认关闭):

`codex-rs/features/src/lib.rs:1574-1585`
```rust
    FeatureSpec {
        id: Feature::Collab,
        key: "multi_agent",
        stage: Stage::Stable,
        default_enabled: true,
    },
    FeatureSpec {
        id: Feature::MultiAgentV2,
        key: "multi_agent_v2",
        stage: Stage::Stable,
        default_enabled: false,
    },
```

核心心智模型:**每个子代理 = 一个独立的 CodexThread(新 ThreadId、独立 rollout、独立会话历史)+ 一个 role(agent_type)+ 可选的父历史 fork**;一棵代理树共享一个 `LocalAgentRuntime`(注册表、邮箱、驻留、预算、service tier)。

---

## 1. 子代理如何定义:role(内置 + 用户 TOML)

### 1.1 内置 role:default / explorer / worker

内置 role 硬编码于 `role.rs` 的 `built_in` 模块,以 `LazyLock` 静态缓存:

`codex-rs/core/src/agent/role.rs:344-352`
```rust
mod built_in {
    use super::*;
    /// Returns the cached built-in role declarations defined in this module.
    pub(super) fn configs() -> &'static BTreeMap<String, AgentRoleConfig> {
        static CONFIG: LazyLock<BTreeMap<String, AgentRoleConfig>> = LazyLock::new(|| {
            BTreeMap::from([
```

省略 `agent_type` 时使用 `default` role:

`codex-rs/core/src/agent/role.rs:32-33`
```rust
/// The role name used when a caller omits `agent_type`.
pub const DEFAULT_ROLE_NAME: &str = "default";
```

`explorer` 是快速只读型代码库问答角色(描述原文:"Use `explorer` for specific codebase questions. Explorers are fast and authoritative.",role.rs:362-368);`worker` 是执行型角色(强调所有权划分,role.rs:374-386);`awaiter` 已从内置表移除,但其配置文件仍在(`core/assets/agent/builtins/awaiter.toml`,内容含 `model_reasoning_effort = "low"` 与"只等待任务完成并汇报、不得修改任务"的行为规则,awaiter.toml:1-3)。内置 role 的 TOML 经 `include_str!` 编译期内联:

`codex-rs/core/src/agent/role.rs:411-415`
```rust
    pub(super) fn config_file_contents(path: &Path) -> Option<&'static str> {
        const EXPLORER: &str = include_str!("../../assets/agent/builtins/explorer.toml");
        const AWAITER: &str = include_str!("../../assets/agent/builtins/awaiter.toml");
```

细节:该 commit 下 `explorer.toml` 是**空文件**(tree.json 中 blob `"size":0`),即 explorer 角色只有描述、无任何配置覆盖。

### 1.2 用户自定义 role:纯 TOML 文件(非 AGENTS.md/frontmatter 风格)

权威定义在 `codex-rs/agent-roles` crate:

`codex-rs/agent-roles/src/agent_role_config.rs:10-17`(节选)
```rust
pub struct AgentRoleConfig {
    /// Human-facing role documentation used in spawn tool guidance.
    pub description: Option<String>,
    /// Path to a role-specific config layer.
    pub config_file: Option<PathBuf>,
    /// Candidate nicknames for agents spawned with this role.
    pub nickname_candidates: Option<Vec<String>>,
}
```

role 文件本体 = 元数据(name/description/nickname_candidates)+ `#[serde(flatten)]` 的任意 `ConfigToml` 配置层(`RawAgentRoleFileToml`,agent_role_config.rs:20-27),即角色文件里可写任何合法配置键(model、sandbox_mode、developer_instructions 等)。

role 能覆盖的字段白名单(且**只能收权、不能扩权**——features/skills 仅可关闭):

`codex-rs/core/src/agent/role.rs:36-48`
```rust
#[derive(Default, Serialize)]
struct AgentRoleOverrides {
    developer_instructions: Option<String>,
    model: Option<String>,
    model_reasoning_effort: Option<ReasoningEffort>,
    model_reasoning_summary: Option<ReasoningSummary>,
    model_verbosity: Option<Verbosity>,
    personality: Option<Personality>,
    service_tier: Option<String>,
    #[serde(skip_serializing_if = "BTreeMap::is_empty")]
    features: BTreeMap<String, bool>,
    skills: Option<SkillsConfig>,
}
```

文件头注释明确安全边界:

`codex-rs/core/src/agent/role.rs:1-5`(节选)
```rust
//! Roles may customize the child or reduce its capabilities, but never replace the parent session's authority.
```

解析优先级:用户配置优先于内置:

`codex-rs/core/src/agent/role.rs:164-172`
```rust
pub(crate) fn resolve_role_config<'a>(
    config: &'a Config,
    role_name: &str,
) -> Option<&'a AgentRoleConfig> {
    config
        .agent_roles
        .get(role_name)
        .or_else(|| built_in::configs().get(role_name))
}
```

未知 role 的报错文案直接使用 `agent_type` 术语——**role 内部名与工具参数名 `agent_type` 是同一概念**:

`codex-rs/core/src/agent/role.rs:57-59`
```rust
    let role = resolve_role_config(config, role_name)
        .cloned()
        .ok_or_else(|| format!("unknown agent_type '{role_name}'"))?;
```

---

## 2. 命名与标识:ThreadId / AgentPath / nickname / agent_type

### 2.1 四层身份

`codex-rs/core/src/agent/types.rs:11-19`(节选)
```rust
/// Registry identity shared by loaded and unloaded agents.
#[derive(Clone, Debug, Default)]
pub struct AgentMetadata {
    pub agent_id: Option<ThreadId>,
    pub agent_path: Option<AgentPath>,
    pub agent_nickname: Option<String>,
    pub agent_role: Option<String>,
}
```

- **agent_id = ThreadId,UUIDv7**(`codex-rs/protocol/src/thread_id.rs:13-17`:"Codex-generated thread IDs are UUIDv7"),无层级语义;
- **agent_path = AgentPath**,类文件系统层级路径;
- **agent_nickname** 展示名;
- **agent_role** 即 `agent_type`。

### 2.2 AgentPath:层级命名树

`codex-rs/protocol/src/agent_path.rs:15-29`
```rust
pub struct AgentPath(String);

impl AgentPath {
    pub const ROOT: &str = "/root";
    pub const MORPHEUS: &str = "/morpheus";
    const ROOT_SEGMENT: &str = "root";
```

每段命名仅允许小写字母/数字/下划线,`root`/`.`/`..` 为保留字:

`codex-rs/protocol/src/agent_path.rs:125-146`(节选)
```rust
fn validate_agent_name(agent_name: &str) -> Result<(), String> {
    if agent_name == AgentPath::ROOT_SEGMENT {
        return Err("agent_name `root` is reserved".to_string());
    }
    ...
    if !agent_name
        .chars()
        .all(|ch| ch.is_ascii_lowercase() || ch.is_ascii_digit() || ch == '_')
```

父子拼接与相对/绝对寻址(`join`/`resolve`,agent_path.rs:54-72):子路径 = 父路径 join 子名;`resolve` 以调用者自身路径为基准解析相对引用,以 `/` 开头则为绝对引用——这是 V2 工具按名寻址的基础。

### 2.3 nickname:候选池 + 序数保唯一

昵称池来源:role 的 `nickname_candidates` > 编译期内置名单(`core/assets/agent/agent_names.txt`):

`codex-rs/core/src/agent/control/spawn.rs:29,58-78`(节选)
```rust
const AGENT_NAMES: &str = include_str!("../../../assets/agent/agent_names.txt");
...
pub(super) fn agent_nickname_candidates(config: &Config, role_name: Option<&str>) -> Vec<String> {
    let role_name = role_name.unwrap_or(DEFAULT_ROLE_NAME);
    if let Some(candidates) =
        resolve_role_config(config, role_name).and_then(|role| role.nickname_candidates.clone())
    {
        return candidates;
    }
```

池耗尽重用后加英文序数("Plato the 2nd"),`used_agent_nicknames: HashSet<String>` 保证会话内不重复:

`codex-rs/core/src/agent/registry.rs:62-79`(节选)
```rust
fn format_agent_nickname(name: &str, nickname_reset_count: usize) -> String {
    match nickname_reset_count {
        0 => name.to_string(),
        reset_count => {
            ...
            format!("{name} the {value}{suffix}")
```

### 2.4 agent_type 的持久化载体

子会话来源 `SessionSource::SubAgent(SubAgentSource::ThreadSpawn{..})` 记录父线程、深度、路径、昵称、role,其中 `agent_role` 的 serde 别名即 `agent_type`:

`codex-rs/protocol/src/protocol.rs:3146-3157`
```rust
pub enum SubAgentSource {
    Review,
    Compact,
    ThreadSpawn {
        parent_thread_id: ThreadId,
        depth: i32,
        #[serde(default)]
        agent_path: Option<AgentPath>,
        #[serde(default)]
        agent_nickname: Option<String>,
        #[serde(default, alias = "agent_type")]
        agent_role: Option<String>,
    },
```

TS schema(生成物)与之一致:

`codex-rs/app-server-protocol/schema/typescript/SubAgentSource.ts:7`
```typescript
export type SubAgentSource = "review" | "compact" | { "thread_spawn": { parent_thread_id: ThreadId, depth: number, agent_path: AgentPath | null, agent_nickname: string | null, agent_role: string | null, } } | "memory_consolidation" | { "other": string };
```

**`agent_type` 的取值集合 = role 名集合** = 内置(default/explorer/worker)+ `config.agent_roles` 的任意用户键。它是纯字符串,无 Rust enum;spawn 工具描述会动态列出可用清单("Available roles:",用户定义在前、内置在后,role.rs:274-298,调用点 `spec_plan.rs:847`)。

---

## 3. 发现与注册

### 3.1 role 的加载:Config 启动时一次性发现

`codex-rs/core/src/config/mod.rs:4032-4033`
```rust
        let agent_roles =
            load_agent_roles(fs, &cfg, &config_layer_stack, &mut startup_warnings).await?;
```

`load_agent_roles` 的两个来源(codex-rs/agent-roles/src/loader.rs):
- 配置层声明:`[agents.<role>]` TOML 表(`agents_toml.roles`,agent-roles/src/loader.rs:47);
- 目录发现:每个配置层的 `<config_folder>/agents/` 目录(agent-roles/src/loader.rs:78),递归收集 `*.toml`(agent-roles/src/discovery.rs:31 `extension == "toml"`,排序保证确定性)。

### 3.2 运行时注册:AgentRegistry,预留-提交两段式

`codex-rs/core/src/agent/registry.rs:21-31`
```rust
/// This structure is used to add some limits on the multi-agent capabilities for Codex. In
/// the current implementation, it limits:
/// * Total number of sub-agents (i.e. threads) per user session
#[derive(Default)]
pub(crate) struct AgentRegistry {
    active_agents: Mutex<ActiveAgents>,
    total_count: AtomicUsize,
}
```

spawn 先 `reserve_spawn_slot(max_threads)` 占并发名额(超限报 `AgentLimitReached`,registry.rs:98-118),`SpawnReservation` 是 RAII guard(Drop 回滚名额与预留的 path/昵称),成功后 `commit` 正式登记(registry.rs:387-392);路径重复在预留期即被拒(registry.rs:309-313 `"agent path ... already exists"`)。

### 3.3 external-agent-migration:从 Claude Code / Cursor 导入子代理定义

该 crate 把 Claude Code(`.claude/agents/*.md`)与 Cursor(`.cursor/agents/*.md`)的 frontmatter 子代理文件转换为 Codex role TOML:

`codex-rs/external-agent-migration/src/subagents.rs:200-224`(节选)
```rust
pub(crate) fn agent_metadata(document: &ParsedDocument) -> Option<AgentMetadata> {
    if document.frontmatter_error.is_some() || document.body.trim().is_empty() {
        return None;
    }
    let name = document.frontmatter.get("name") ...;
    let description = document.frontmatter.get("description") ...;
    Some(AgentMetadata {
        name,
        description,
        permission_mode: frontmatter_string(&document.frontmatter, "permissionMode"),
        effort: frontmatter_string(&document.frontmatter, "effort"),
    })
}
```

字段映射(subagents.rs:226-259、284-302):frontmatter `name`→`name`、`description`→`description`、`effort`→`model_reasoning_effort`(`max`→`xhigh`)、`permissionMode`→`sandbox_mode`(`acceptEdits`→`workspace-write`、`readOnly`→`read-only`),Markdown 正文→`developer_instructions`;文本经 RewriteProfile 做"claude/cursor→codex"术语改写(source/cla.rs:19-33)。

目录映射(service.rs:654-668):home 范围 `~/.claude(或 .cursor)/agents` → `~/.codex/agents`;repo 范围 `<repo>/<.claude|.cursor>/agents` → `<repo>/.codex/agents`。迁移产物被 `load_agent_roles` 读入后,即成为新的 role 名,间接扩大 `agent_type` 取值集合。

---

## 4. spawn 链路:工具 → 控制层

### 4.1 V1 工具 schema(逐字段)

`multi_agent_v1.spawn_agent` 参数(multi_agents_spec.rs:610-647):
- `message`:纯文本初始任务(与 items 二选一);
- `items`:结构化输入(text/image/local_image/audio/local_audio/skill/mention);
- `agent_type`:角色覆盖("Agent type override for the new agent. Omit to inherit the parent agent type with a full-history fork; otherwise, `default` is used.",spec 21 行);
- `fork_context`:bool("True forks the current thread history into the new agent...");
- `model` / `reasoning_effort`。无必填字段。

`send_input` 参数:target(必填)、message/items、`interrupt`(true=中断当前任务立即处理,false=排队)。`wait_agent`:targets 数组 + timeout_ms(默认 30s,钳制 [10s,1h])。`close_agent`/`resume_agent`:单个 agent id。

### 4.2 V2 工具 schema

`spawn_agent` **必填 `task_name` + `message`**;`fork_context` 改为字符串 `fork_turns`:

`codex-rs/core/src/tools/handlers/multi_agents_spec.rs:133-139`
```rust
    properties.insert(
        "task_name".to_string(),
        JsonSchema::string(Some(
            "Task name for the new agent. Use lowercase letters, digits, and underscores."
                .to_string(),
        )),
    );
```

工具描述明示层级寻址语义(spec 801-808):

> "If your current task is `/root/task1` and you spawn_agent with task_name "task_3" the agent will have canonical task name `/root/task1/task_3`. ... The spawned agent will have the same tools as you and the ability to spawn its own subagents."

`send_message`(QueueOnly,"Does not trigger a new turn")与 `followup_task`(TriggerTurn,"trigger a turn if it is idle")是 V1 send_input 的拆分;`wait_agent` 无 targets,等待自身邮箱任意更新;`interrupt_agent` 打断 turn 但保留代理;`list_agents` 列 live 代理。V2 无 close/resume 工具。

fork_turns 解析(拒绝 fork_context,只有 none/all 两种实际效果):

`codex-rs/core/src/tools/handlers/multi_agents_v2/spawn.rs:213-239`(节选)
```rust
        if self.fork_context.is_some() {
            return Err(FunctionCallError::RespondToModel(
                "fork_context is not supported in MultiAgentV2; use fork_turns instead".to_string(),
            ));
        }
        ...
        if fork_turns.eq_ignore_ascii_case("none") {
            return Ok(None);
        }
        // Accept legacy turn counts without limiting the inherited history.
        if fork_turns.eq_ignore_ascii_case("all") || fork_turns.parse::<NonZeroUsize>().is_ok() {
            return Ok(Some(SpawnAgentForkMode::FullHistory));
```

### 4.3 控制层八步(spawn_agent_internal)

`codex-rs/core/src/agent/control/spawn.rs:609-638`(入口)+ 全流程:
1. `admit_start()` 取树成员资格(树关闭中则拒绝);
2. MAv2 执行容量检查 `ensure_execution_capacity`;
3. V2 驻留名额 `reserve_v2_residency_slot`;
4. `registry.reserve_spawn_slot(max_threads)`;
5. fork 时 `prepare_forked_history` 复制父历史;
6. `spawn_child_thread` 建线程;
7. 投递初始输入;
8. `reservation.commit` + `notify_thread_created`。

初始输入两型(V2 的 spawn 初始 prompt 本身就是一条邮箱消息):

`codex-rs/core/src/agent/control/spawn.rs:838-848`(节选)
```rust
        match initial_input {
            SpawnInitialInput::UserInput(input) => {
                self.send_input(new_thread.thread_id, input, start_options) ...
            }
            SpawnInitialInput::InterAgentCommunication(communication, context) => {
                self.send_inter_agent_communication_after_capacity_check( ...
```

V2 子路径 = 父路径.join(task_name):

`codex-rs/core/src/thread_spawn.rs:156-168`(节选)
```rust
    let task_name = turn
        .session_source
        .get_agent_path()
        .unwrap_or_else(AgentPath::root)
        .join(&task_name)
        .map_err(ThreadSpawnError::Preparation)?;
    let spawn_source = SessionSource::SubAgent(SubAgentSource::ThreadSpawn {
        parent_thread_id: session.thread_id,
        depth: next_thread_spawn_depth(&turn.session_source),
        agent_path: Some(task_name.clone()),
```

V1 深度超限直接报错(默认 max_depth=1,即 V1 默认不允许子代理再生子代理):

`codex-rs/core/src/tools/handlers/multi_agents/spawn.rs:75-80`
```rust
    if exceeds_thread_spawn_depth_limit(child_depth, max_depth) {
        return Err(FunctionCallError::RespondToModel(
            "Agent depth limit reached. Solve the task yourself.".to_string(),
        ));
    }
```

---

## 5. 上下文模式:独立上下文 vs 继承父上下文

### 5.1 子代理 = 独立 thread

- 新 ThreadId 由 runtime 生成(thread_manager.rs:2412-2418);
- 每个子代理独立 rollout 持久化;父→子 spawn 边写入 agent-graph-store(`upsert_thread_spawn_edge(..., Open)`,control.rs:656-664);
- **session_id 全树共享(=根线程 ID),thread_id 每个子代理独立**:

`codex-rs/core/src/session/session.rs:993-1002`
```rust
        // session_id is equal to the root thread's ID.
        let session_id = resumed_session_id.unwrap_or_else(|| {
            if session_configuration.session_source.is_non_root_agent() {
                agent_control.control().identity()
            } else {
                SessionId::from(thread_id)
            }
        });
```

thread-store 侧同样区分(`StoredThread.parent_thread_id`:"This will only be set if this thread is a subagent",types.rs:627-630)。历史注脚:旧版曾把父 rollout 全量复制进每个子 rollout,现有专门迁移模块做有界恢复(thread-store/src/local/rollout_migration/subagent.rs:1-9)。

### 5.2 模式载体:SpawnAgentOptions.fork_mode

`codex-rs/core/src/agent/types.rs:21-42`(节选)
```rust
pub enum SpawnAgentForkMode {
    FullHistory,
}

#[derive(Clone, Debug, Default)]
pub struct SpawnAgentOptions {
    pub fork_parent_spawn_call_id: Option<String>,
    pub fork_mode: Option<SpawnAgentForkMode>,
    ...
```

- `fork_turns=none` / V1 `fork_context=false` → `fork_mode=None` → `InitialHistory::New`:**独立上下文**,子代理只有初始任务;
- `fork_turns=all` / V1 `fork_context=true` → `FullHistory` → `prepare_forked_history` 复制父模型上下文:**带父上下文模式**。

### 5.3 fork 的内容加工(不是简单复制)

`codex-rs/core/src/agent/history.rs:162-483`:
- flush 父 rollout 后取**父模型上下文**(不是原始历史);
- 复制的 user/assistant 消息打 `inherited_user_message = true`("Resume must not recapture copied parent messages as local authorization.",history.rs:279-289);
- 追加身份重置提示:

`codex-rs/core/src/agent/history.rs:434-440`
```rust
            MultiAgentUsageHint::new(
                "You are now a newly spawned child agent. The preceding conversation is inherited parent context. Follow your own role, identity, and task below; earlier identities, tasks, and action-specific approvals belong to your ancestors. Inherited tool calls are historical records; live tool sessions and process handles are not inherited. Report your result to your parent.",
            )
```

- **显式剔除**:父的 token 用量记录("Child threads inherit model context, not the parent's cumulative usage state.",history.rs:83-84)与 guardian 审查历史("Parent-local review evidence must not become the child's authorization.",history.rs:396-403)。

### 5.4 父注入子的上下文清单(独立模式下也注入的部分)

1. **Config 快照 + 发起 turn 的运行时策略**(model/provider/effort/developer_instructions/审批策略/cwd/沙箱,见 §6/§7);
2. **AGENTS.md 指令**:user 与 thread 指令继承,thread provider 仅在显式 `share_with_subagents` 时继承(agents_md_manager.rs:172-183);
3. **执行环境快照**(workspace roots/权限绑定):`inherited_environment_snapshot`(session/mod.rs:2190-2202,`SubagentThreadEnvironments` flag 下改用配置快照);
4. **插件选择**:省略时继承父的 `disabled_plugin_ids`(control/spawn.rs:676-689);
5. **exec policy**:同源配置时直接共享父的 `ExecPolicyManager`(control.rs:669-689);
6. **prompt cache key 策略**(见 §9)。

注意:`session/inject.rs` 是**同一会话内**往活动 turn 注入输入的原语(inject.rs:11-38),不是父子通道;V1 的 SubagentNotification 落地走的就是它的 `inject_no_new_turn` 路径(codex_thread.rs:890-895)。

---

## 6. 模型配置:继承基线 + 三层覆盖链

### 6.1 默认逐字继承"发起 spawn 的那个 step"的模型

`codex-rs/core/src/agent/child_config.rs:103-122`(doc 注释)
```rust
/// Builds the base config snapshot for a newly spawned sub-agent.
///
/// The returned config starts from the parent's effective config and then refreshes the
/// model selection and reasoning settings captured for the invoking step, plus the turn's
/// runtime approval policy, sandbox, and cwd. Role-specific overrides are layered
/// after this step; ...
```

`codex-rs/core/src/agent/child_config.rs:132-165`(节选)
```rust
    config.model = Some(turn.model_info().slug.clone());
    config.model_provider = turn.provider.info().clone();
    config.model_reasoning_effort = turn
        .reasoning_effort()
        .or(turn.model_info().default_reasoning_level.as_ref())
        .cloned();
```

### 6.2 覆盖优先级:spawn 参数 → `[agents].default_subagent_model` → role 锁定

`codex-rs/core/src/agent/child_config.rs:204-215`(节选)
```rust
async fn apply_requested_spawn_agent_model_overrides(...) -> Result<(), String> {
    ...
    let requested_model = requested_model.or(turn.config.agent_default_subagent_model.as_deref());
    let requested_reasoning_effort = requested_reasoning_effort
        .or_else(|| turn.config.agent_default_subagent_reasoning_effort.clone());
```

处理顺序(prepare_agent_spawn_config,child_config.rs:52-100):继承基线 → (V1 全量 fork 时**禁止 agent_type 覆盖**:"Full-history forked agents inherit the parent agent type; omit agent_type, or spawn without a full-history fork.",child_config.rs:167-173)→ 显式模型覆盖 → **role 覆盖(role 的 model 锁定优先级最高,可再覆盖显式参数)** → service tier → 运行时策略。

模型合法性:必须在模型列表中且未被标记禁用多代理(`model_supports_multi_agent_backend`,child_config.rs:23-29);effort 须在所选模型 supported_reasoning_levels 内(child_config.rs:353-373)。

### 6.3 相关配置段

`[agents]`(config/mod.rs:4106-4129):`enabled`(默认 true)、`max_concurrent_threads_per_session`(≥1)、`max_depth`(默认 `DEFAULT_AGENT_MAX_DEPTH = 1`,config/mod.rs:270)、`default_subagent_model`、`default_subagent_reasoning_effort`。V1 默认并发 `DEFAULT_AGENT_MAX_THREADS = Some(6)`(config/mod.rs:260)。

`[multi_agent_v2]`(MultiAgentV2Config,config/mod.rs:1390-1410):并发数(默认 4)、wait 超时三档、根/子代理分别的 usage hint、`subagent_developer_instructions`、`preserve_fork_prefix`、`tool_namespace`、`hide_spawn_agent_metadata`、`wait_agent_enabled`、`message_board_*` 等。

系统提示拼装(prompts/src/multi_agent_instructions.rs:10-18)告知模型:"Full-history forks (`fork_turns` omitted or `\"all\"`) inherit the parent model and reasoning effort and do not accept overrides..."、"All agents share the same directory...edits made by one agent are immediately visible to all other agents."

---

## 7. 权限与审批

### 7.1 审批策略/沙箱/cwd:强制继承发起 turn,不可 spawn 覆盖

`codex-rs/core/src/agent/child_config.rs:175-187`(doc 注释 + 代码)
```rust
/// Copies runtime-only turn state onto a child config before it is handed to `AgentControl`.
///
/// These values are chosen by the live turn rather than persisted config, so leaving them stale can
/// make a child agent disagree with its parent about approval policy, cwd, or sandboxing.
fn apply_spawn_agent_runtime_overrides(config: &mut Config, turn: &TurnContext) -> Result<(), String> {
    config
        .permissions
        .approval_policy
        .set(turn.approval_policy())
```

即:**子代理不能通过 spawn 参数获得比父 turn 更宽的审批策略**;role 也只能收权(§1.2)。resume 时先套 role 再回填运行时策略(control/spawn.rs:332-368);reload 拒绝父 exec policy 变化后的恢复(spawn.rs:393-398)。

### 7.2 Guardian:子代理审查的"有界根证据"

Guardian 是宿主持有的同步安全审查者(决策在专属线程 `codex-approval-review` 执行,guardian/decision.rs:17-39)。对子代理的关键机制是 `root_user_authorization`:

`codex-rs/core/src/agent/control/user_authorization.rs:252-257`
```rust
impl LocalAgentControl {
    /// Returns bounded root conversation and authorization state for a MultiAgent V2 worker.
    pub(crate) async fn root_user_authorization(
        &self,
        thread_id: ThreadId,
    ) -> Option<GuardianRootSnapshot> {
```

`root_handoff.rs` 负责把根证据裁剪到"与该 worker 相关的交接窗口"(扫描 spawn_agent/send_message/followup_task 调用,root_handoff.rs:81-103);fork 时剥离父的 guardian 历史(§5.3);父证据变化即授权失效(StaleAuthorization,review_request.rs:53-98);Guardian 连续拒绝触发安全停并以专门消息上报父(completion.rs:92-99)。

### 7.3 递归与并发限制

- V1:深度默认 1(§4.3);并发默认 6(`effective_agent_max_threads`,config/mod.rs:1716-1730,注册表计数,已完成的代理未 close 也占额度——工具描述:"Completed agents remain open and count toward the concurrency limit until closed")。
- V2:无 depth 检查;**执行限流**(`AgentExecutionLimiter`,限同时在跑 turn 的子代理数,execution.rs:33-61)+ **驻留容量**(`max_concurrent_threads_per_session - 1`,默认 3,LRU 驱逐,residency.rs:186-223)。

### 7.4 hooks:SubagentStart / SubagentStop 时机

- SubagentStart:子代理**自身首个 turn 开始**时派发(fork 与全新启动都派发,内部子会话跳过,hook_runtime.rs:131-137);
- SubagentStop:子代理 turn 结束且无需 follow-up 时,携带子自身与父的 transcript 路径(hook_runtime.rs:375-421);
- hook 上下文带 `agent_id`(子 ThreadId)与 `agent_type`(role,缺省 default)(hook_runtime.rs:1095-1102);生成 schema 证实载荷字段:`subagent-start.command.input.schema.json:13-31` 含 `agent_id`、`agent_type`、`model`、`permission_mode`、`hook_event_name: "SubagentStart"`。

### 7.5 spawn_guard:半成品子代理不泄漏

`PendingSpawn` 在 spawn 结果可无 yield 返回前持有子线程与树成员资格;若中途被取消,Drop 兜底:停线程、丢弃持久化、等 Open 边写完后标 Closed("Owns a provisional child until the spawn result can be returned without yielding.",spawn_guard.rs:1-2、93-101)。

---

## 8. 通信:邮箱(mailbox)、消息板(message board)与投递语义

### 8.1 统一消息结构 InterAgentCommunication

`codex-rs/protocol/src/protocol.rs:960-976`(节选)
```rust
pub struct InterAgentCommunication {
    pub author: AgentPath,
    pub recipient: AgentPath,
    #[serde(default)]
    pub other_recipients: Vec<AgentPath>,
    pub content: String,
    ...
    pub encrypted_content: Option<String>,
    ...
    pub trigger_turn: bool,
}
```

明文消息渲染为 `Message Type: NEW_TASK | MESSAGE\nTask name: ...\nSender: ...\nPayload: ...` 的 analysis-channel 文本(类型映射在 delivery.rs:11-44,格式串出处 `context/inter_agent_message.rs:66`;提示词 prompts/src/model_messages/multi_agent.rs:17-24);加密消息端到端透传。`PendingAgentMessage` 是其排队包装(agent_communication.rs:105-119),克隆共享一个逻辑投递,只有历史提交才消费("Only history commitment consumes mail",agent_communication.rs:2)。

### 8.2 主→子:三种投递语义

1. **V1 send_input** → `start_or_steer_turn`:空闲开新 turn,忙则 steer 并入当前 turn(control.rs:137-164);`interrupt=true` 先 Op::Interrupt 再排队(send_input.rs:68-79)。
2. **V2 send_message(QueueOnly)**:不唤醒空闲代理;收件人未加载时**直接进全局邮箱**(control.rs:276-296):
```rust
                    if !communication.trigger_turn && !threads.contains_key(&agent_id) {
                        ...
                        self.runtime.mailboxes.enqueue(
                            agent_id,
                            Some(submission_id.clone()),
                            vec![crate::PendingAgentMessage::new(communication, delivery)],
                        )?;
```
3. **V2 followup_task(TriggerTurn)**:空闲则触发新 turn;运行中在**采样消息边界**投递(session/handlers.rs:75-94:仅 trigger_turn、`wake_on_agent_messages` 实验开关或 durable sleep 才唤醒)。

**运行中的 turn 如何消费排队消息**:在每次构造模型请求前 drain pending input(session/turn.rs:470-494);turn 记录终态回答后切到 `NextTurn` 相位,迟到的子消息留给下一 turn(state/turn.rs:40-56 MailboxDeliveryPhase 状态机);**只有真实用户输入会中断采样**(input_queue.rs:298-318 watch_user_input),代理消息不中断。

### 8.3 双层邮箱与会话队列

- **全局(树级)`Mailboxes`**(control/mailbox.rs:1-15):"Retains queue-only mail while local sessions are unloaded. Eviction transfers mail before releasing the recipient's residency guard."——每个 ThreadId 一个 Mailbox(待取列表 + 非空 watch 标志);
- **会话级 `InputQueue.mailbox_pending_mails`**(input_queue.rs:99-110):FIFO,turn 间暂存;`enqueue_mailbox_communication` 保证"卸载期间保留的邮件先于新提交"(input_queue.rs:210-224);
- **驱逐转存**:子代理被驻留驱逐时,先优雅停机、物化 rollout,再把会话邮箱倒灌回全局 mailbox(residency.rs:60-79),重载时 `read_mailbox` 取回(input_queue.rs:140-153)——**消息永不因卸载丢失**;
- **容量**:无上限,仅 `core.mailbox.pending` gauge 观测(agent_communication.rs:19-20);丢弃只发生在 close(代理)/树关闭/代理死亡三种情况。

### 8.4 message board:频道/帖子/订阅式讨论区(实验)

独立 crate `codex-rs/message-board`(SQLite 本地/内存/远端三后端,lib.rs:1-4),模型工具 11 个:create_channel、upsert_channel、get_channels、list_threads、search_posts、read_thread、read_post、subscribe、unsubscribe、post(通知收件人)、append(静默写)(tools/selection.rs:6-21)。

与邮箱的关键差异(host.rs:21-33 契约):通知**不启动新 turn、不重开已完成回答**;只在收件代理活跃 turn 可收邮箱时投递,否则跳过不排队;内容持久在板上,通知只带有限预览(远端 1024 字节预算),全文用 read_post 拉取。core 侧桥接把通知构造成 `trigger_turn=false` 的 InterAgentCommunication 直塞当前 turn pending_input(agent_message_board.rs:243-292)。启用条件:MAv2 + `agent_message_board` feature(默认关)+ 持久化存储(agent_message_board.rs:66-75)。

### 8.5 子→主:结果回传

**V2**:子 turn 终态 → `turn_finished`(session/mod.rs:2651-2665)→ `notify_parent_of_terminal_turn` 构造 FINAL_ANSWER 消息投父邮箱(completion.rs:92-128):

`codex-rs/core/src/context/inter_agent_completion_message.rs:43-46`(节选)
```rust
        input_text(format!(
            "Message Type: FINAL_ANSWER\nTask name: {}\nSender: {}\nPayload:\n{}",
            self.task_name, self.sender, self.payload,
        ))
```

同时向任务发起者发 `SubAgentActivityItem(kind=Completed)` 活动事件。

**V1**:spawn 后启动 detached completion watcher 订阅子状态(control.rs:439-470);终态时向父历史注入 `SubagentNotification` 片段(control.rs:558-563):

```rust
            parent_thread
                .inject_fragment_without_turn(
                    SubagentNotification::new(child_reference.as_str(), status)
                        .with_metadata(ContentItemMetadata::tool(namespace)),
                )
                .await;
```

`SubagentNotification` 是带 `<subagent_notification>` 标记的上下文片段,JSON 体含 agent_path 与 status(context/subagent_notification.rs:23-48),在历史重建中被识别为"隐藏运行时上下文而非用户授权"。

**wait 的差异**:V1 wait_agent 订阅各 target 状态流,任一终态即返回**并带回终态内容**(含 Completed(last_agent_message),wait.rs:175-192、207-219);V2 wait_agent 只监听自身邮箱活动(Mailbox|Steer|超时),返回摘要不带内容(v2/wait.rs:71-96)。

---

## 9. 缓存

1. **Prompt cache key 继承**:子代理继承父的 `prompt_cache_key_policy`(SessionDerived 默认/Custom/Omit,thread_manager.rs:2223-2243);SessionDerived 时 key = session_id(子代理即根线程 ID),内部会话用 `"{source}:{parent_thread_id}"`(client.rs:703-726)——**同一棵树的请求共享缓存亲和**。
2. **Full-history fork 的前缀保持**:fork 保留 TurnContext/WorldState 基线以命中父的缓存前缀("Full-history forks preserve the cached prompt prefix...",history.rs:80-82);`multi_agent_v2.preserve_fork_prefix`(默认 true)开启时不再逐项过滤、只追加身份重置提示(history.rs:266-278)。
3. **mailbox 暂存即缓存语义**:跨 turn、跨卸载的邮件暂存(§8.3)。
4. **model_catalog 上下文快照**:spawn 可选模型放在 append-only 上下文而非工具 schema,内容哈希差分、变化才重发("Keeps spawn model choices in append-only context instead of the tool schema.",context/world_state/model_catalog.rs:1-4)。
5. **AGENTS.md 加载缓存**(agents_md_manager.rs:151-167)、**被驱逐环境缓存**(EvictedEnvironments,registry.rs:41-60)、guardian 审查会话的专用 cache key 覆盖(session/session.rs:1873-1877)。

---

## 10. 资源预算与驻留

### 10.1 RolloutBudget:整树共享的加权 token 预算

`core/src/rollout_budget.rs:18-20`("Shared accounting and reminder state for one root-thread session tree");加权公式优先用服务端 `codex_rollout_budget_units`,否则 `output_tokens * sampling_token_weight + non_cached_input * prefill_token_weight`(rollout_budget.rs:44-75);超限返回 `SessionBudgetExceeded`;按剩余阈值分级提醒。`control/budget.rs` 是其薄封装。**管 token,不管消息数**;审查者的输入/请求级 token 预算另在 guardian 的 input_budget/request_budget。

### 10.2 Residency:LRU 常驻与驱逐

V2 子代理运行时按 LRU(`VecDeque<ThreadId>` + touch)驻留,容量 = 并发配置减一(默认 3);满员时驱逐一个"可卸载"idle 子代理,全部忙则报 `AgentLimitReached`(residency.rs:186-223)。可卸载条件(residency.rs:323-337):状态 ∈ {PendingInit, Completed, Errored, Interrupted} 且无活动 turn、无 durable sleep、**无 trigger_turn 待唤醒邮件**(待唤醒任务不会被驱逐);但容量驱逐循环会显式跳过 PendingInit、保留未启动的 worker("retaining unstarted workers",residency.rs:254-259)。驱逐 = 停机 + rollout 物化 + 邮箱倒灌(§8.3)+ 环境存 EvictedEnvironments;重载 `ensure_v2_agent_loaded` 校验父所有权并恢复历史/角色/模型(control/spawn.rs:227-607)。

### 10.3 Service tier:根所有、全树共享

`codex-rs/core/src/agent/control/service_tier.rs:6-15`
```rust
impl LocalAgentControl {
    /// Returns the latest user-selected tier for this root and all its descendants.
    pub(crate) fn root_service_tier(&self) -> Option<String> {
```

存在 runtime 的 ArcSwap,不修改子会话自身配置;spawn 时校验子模型对 tier 的支持性(child_config.rs:263-289),配置更新经 `propagate_config_update` 广播。

---

## 11. 观测与通知

- **状态机**:AgentStatus 由 turn 事件推导(Running/Completed/Errored/Interrupted/Shutdown 等,agent/status.rs:6-31),watch 通道发布,`subscribe_status` 合并流供上层订阅消费(watch.rs:14-65);
- **活动事件**:`emit_sub_agent_activity`(ItemStarted/ItemCompleted,control.rs:190-237)与 spawn 的 `SubAgentActivityKind::Started`(multi_agents_v2/spawn.rs:165-171);
- **通信可观测性**:`codex.agent_communication` trace 事件(send/receive,agent_communication.rs:69-103);spawn 遥测分段计时(control/spawn.rs:897-910);
- **持久化图**:spawn 边 Open/Closed 写 agent-graph-store;重启后 `restore_v2_agent_metadata` 只恢复身份元数据、消息触发懒加载(spawn.rs:100-119、api.rs:145-153)。

---

## 12. 生命周期语义速查

| 操作 | 语义 | 证据 |
|---|---|---|
| v1 close_agent | 持久化 spawn 边 Closed → 关闭自身及全部 live 后代;已完成的代理也占并发额度直到 close | legacy.rs:52-74、spec:347 |
| v1 resume_agent | runtime 缺失时从 rollout 恢复(BFS 恢复 Open 后代),工具层检查深度 | resume.rs:14-36 |
| v2 interrupt_agent | 打断当前 turn、返回先前状态、代理仍可用;不能打断 root 与自己 | interrupt.rs:14-51 |
| v2 驻留驱逐 | idle 子代理 LRU 卸载,邮箱/环境转存,消息可再触发懒加载 | residency.rs:36-111 |
| spawn 取消 | PendingSpawn Drop 兜底拆除半成品子代理 | spawn_guard.rs:1-115 |

## 13. 数据流图(文字版)

```
[v1] spawn_agent(msg) ─▶ AgentControl::spawn ─▶ UserInput ─▶ send_input ─▶ start_or_steer_turn ─▶ 子 turn
[v1] 结果:completion watcher(status watch)─▶ SubagentNotification ─▶ inject_fragment_without_turn(父历史)
[v1] wait_agent(targets) ─▶ 订阅子状态流 ─▶ 终态(含 Completed(last_agent_message))

[v2] spawn_agent(task_name,msg) ─▶ thread_spawn::spawn ─▶ AgentControl::spawn
      └ AgentInput::Message{TriggerTurn} ─▶ InterAgentCommunication(trigger=true)
           ─▶ Op::InterAgentCommunication ─▶ 子 input_queue ─▶ 唤醒开 turn
[v2] send_message(QueueOnly): 子已卸载?─▶ 全局 mailbox;已加载 ─▶ Op ─▶ input_queue(不唤醒)
[v2] followup_task(TriggerTurn): 确保容量+懒加载 ─▶ Op ─▶ input_queue ─▶ 空闲则开 turn
[v2] 子完成 ─▶ turn_finished ─▶ notify_parent_of_terminal_turn ─▶ FINAL_ANSWER(QueueOnly)─▶ 父邮箱
[v2] wait_agent() ─▶ 监听自身 input_queue activity(Mailbox|Steer|超时)
[v2] 空闲驱逐 ─▶ shutdown ─▶ 会话邮箱倒灌全局 mailbox ─▶ 释放驻留;消息触发懒加载取回
[板] post(agents_to_notify) ─▶ host.notify ─▶ InterAgentCommunication(QueueOnly)─▶ 仅活跃 turn 的 pending_input
```

---

## 14. 存疑与未覆盖

1. `codex-guardian-reviewer`、`codex-guardian-context` crate 未收录快照:`routes_approval_policy_to_guardian`、`prompt_cache_key_override_for_review_session` 内部实现未核实;
2. V2 是否存在隐式深度限制:快照范围内 V2 spawn 路径未见 depth 检查,实际边界是 registry/驻留/执行容量与 AgentPath 层级;
3. `wake_on_agent_messages`、`defer_mailbox_preemption` 实验开关只读到开关节点,采样抢占细节未逐行追;
4. v1 completion watcher 中对 V2 子代理的分支像 resume/旧数据兜底,未找到调用侧确证;
5. 邮箱无容量上限的结论基于 mailbox.rs/input_queue.rs 未见容量检查;若存在全局背压在未读文件中,未覆盖;
6. `agent_message_board_client`(远端板)与 `ext/agent-message-board` 扩展已收录但只做了局部阅读(工具注册入口 tools.rs:50-82)。

## 15. 复核声明

本文由三个独立上下文子代理(R1:定义/配置,R2:生成/通信,R3:上下文/权限/预算)分区调研汇总而成;随后由另外三个独立上下文子代理(V1/V2/V3)对全部引用做了交叉复核:**共核对 187 条引用**(行号、逐字引文、语义一致性),复核发现的 3 处行号错误与若干措辞/路径瑕疵均已修正合入正文;复核中 9 处在线抽查(经 GitHub API 取该 commit 的 blob 与本地快照比对)**全部逐字节一致**。所有行号钉定于 commit `2681f8cba2831ef72bca2c0672b2e49d5f690745`。
