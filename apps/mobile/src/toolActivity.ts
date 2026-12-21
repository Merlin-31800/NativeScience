import type { ToolBlock } from "./messagePresentation";

const types = [
  ["read", "读取", /^(read|view|cat|get_file|open_file)/],
  [
    "edit",
    "编辑",
    /^(edit|multi_edit|multiedit|replace|patch|apply_patch|update_file|str_replace)/,
  ],
  ["write", "写入", /^(write|create_file|save_file)/],
  [
    "terminal",
    "命令",
    /^(run_command|bash|powershell|exec|terminal|shell|sh$|run_in_background)/,
  ],
  ["search", "搜索", /^(grep|glob|search|find|list|ls$)/],
] as const;

export function describeActivity(block: ToolBlock) {
  const { name, description, arguments: args } = block.toolCall;
  const [icon, action] =
    types.find(([, , pattern]) => pattern.test(name.toLowerCase())) ??
    (["tool", "工具"] as const);
  const path =
    args?.file_path ??
    args?.filePath ??
    args?.path ??
    args?.file ??
    args?.target_file ??
    args?.TargetFile ??
    args?.AbsolutePath;
  const raw = args?.command ?? args?.CommandLine ?? args?.cmd;
  // Keep arguments and output behind disclosure. Only preview familiar command verbs.
  const command =
    typeof raw === "string"
      ? raw
          .trim()
          .match(
            /^(?:git\s+(?:diff|log|show|status|add|commit|branch|fetch)|(?:pnpm|npm|bun|yarn)\s+(?:run\s+)?[\w:.-]+|[\w.-]+)(?=\s|$)/i,
          )?.[0]
      : "";
  const target =
    icon === "terminal"
      ? command
      : typeof path === "string"
        ? path.split(/[\\/]/).filter(Boolean).slice(-2).join("/")
        : "";
  return { icon, action, target: target || description || name };
}

export function summarizeActivities(tools: ToolBlock[]) {
  const counts = new Map<string, number>();
  for (const tool of tools) {
    const { action } = describeActivity(tool);
    counts.set(action, (counts.get(action) ?? 0) + 1);
  }
  return [...counts].map(([name, count]) => name + " " + count).join(" · ");
}
