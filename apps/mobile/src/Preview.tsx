import React, { useEffect, useRef, useState } from "react";
import { Platform, Pressable, StyleSheet, View } from "react-native";
import { Text } from "./Typography";
import { SafeAreaProvider, SafeAreaView } from "react-native-safe-area-context";
import { t } from "./mobileText";
import { Conversation } from "./Conversation";
import { usePhoneViewport } from "./usePhoneViewport";
import { StreamingPreview } from "./StreamingPreview";
import type {
  RemoteModelCatalog,
  RemoteModelSelection,
} from "../../../src/shared/remoteProtocol";
import type {
  ChatMessage,
  MessageBlock,
  PermissionMode,
} from "../../../src/shared/types";

const text =
  "规格已经明确，我先核对 `test:vitest` 和 `bun test tests/`。随后比较 `main` 与 `origin/main`，确认 `git pull` 的影响。日志保存在 `logs/`，演示任务编号是 `cron_demo_weekday_0900`。\n\n长路径也应正常换行：`packages/agent-host/src/session/remote-command-idempotency.ts`。\n\n### 验证结果\n\n- 普通正文和**加粗文字**保持清晰。\n- 行内代码应跟随文字换行，不遮挡相邻行。\n- 工具结果可以展开查看。";
const blocks: MessageBlock[] = [
  {
    type: "thinking",
    id: "thinking",
    content: "先核对当前会话，再检查请求是否已执行。这里是模拟思考内容。",
  },
  { type: "text", id: "intro", content: text },
  {
    type: "tool",
    id: "tool-1",
    status: "completed",
    toolCall: {
      id: "tool-1",
      name: "run_command",
      description: "检查测试结果",
      arguments: { command: "npm run test:remote" },
    },
    result: {
      toolCallId: "tool-1",
      name: "run_command",
      isError: false,
      output: "12 tests passed\n0 failed\n所有检查通过。",
    },
  },
  {
    type: "text",
    id: "code",
    content:
      '代码片段可左右滚动：\n\n```typescript\nconst request = { commandId: crypto.randomUUID(), sessionId: "demo-session", prompt: "检查工作区" };\nawait client.request({ method: "turn.send", params: request });\n```\n\n| 场景 | 显示结果 |\n| --- | --- |\n| 请求重试 | 复用原任务 |\n| 手机断线 | 电脑继续执行 |',
  },
];
const sample: ChatMessage = {
  id: "demo",
  role: "assistant",
  content: text,
  timestamp: Date.now(),
  blocks,
};
const previewModels: RemoteModelCatalog = {
  defaultModel: { providerId: "demo-a", modelId: "demo-fast" },
  models: [
    {
      providerId: "demo-a",
      providerName: "示例供应商 A",
      modelId: "demo-fast",
      modelName: "快速模型（示例）",
    },
    {
      providerId: "demo-a",
      providerName: "示例供应商 A",
      modelId: "demo-reasoning",
      modelName: "深度思考（示例）",
    },
    {
      providerId: "demo-b",
      providerName: "示例供应商 B",
      modelId: "demo-code",
      modelName: "代码模型（示例）",
    },
  ],
};
const longHistory: ChatMessage[] = Array.from({ length: 200 }, (_, index) => ({
  id: `history-${index}`,
  role: index % 2 ? "assistant" : "user",
  content:
    index % 2
      ? `第 ${Math.floor(index / 2) + 1} 个任务的回复。\n\n这是模拟历史，用于检查按需展开和阅读位置，完整内容仍保留在会话中。`
      : `**任务 ${Math.floor(index / 2) + 1}**\n请原样保留命令里的 * 和 _，检查这一轮的结果。`,
  timestamp: Date.now() - (200 - index) * 60000,
}));
export default function Preview() {
  const viewport = usePhoneViewport();
  const [scene, setScene] = useState(() => {
    let saved = "";
    try {
      saved =
        Platform.OS === "web"
          ? decodeURIComponent(window.location.hash.slice(1))
          : "";
    } catch {
      /* malformed preview fragment */
    }
    return ["消息", "流式", "审批", "长输出", "长会话"].includes(saved)
      ? saved
      : "消息";
  });
  function selectScene(value: string) {
    setScene(value);
    if (Platform.OS === "web")
      window.history.replaceState(null, "", "#" + encodeURIComponent(value));
  }
  const [draft, setDraft] = useState("");
  const [sent, setSent] = useState("");
  const [decision, setDecision] = useState("");
  const [model, setModel] = useState<RemoteModelSelection>();
  const [permission, setPermission] = useState<PermissionMode>();
  const [updating, setUpdating] = useState(false);
  const checking = useRef(false);
  useEffect(() => {
    if (Platform.OS !== "web") return;
    const version = document
      .querySelector('meta[name="nexus-preview-version"]')
      ?.getAttribute("content");
    if (!version) return;
    const timer = setInterval(() => {
      if (checking.current) return;
      checking.current = true;
      void fetch("/preview-version.json", { cache: "no-store" })
        .then((r) => (r.ok ? r.json() : null))
        .then((value) => {
          if (value?.version && value.version !== version) {
            setUpdating(true);
            window.location.reload();
          }
        })
        .catch(() => {})
        .finally(() => {
          checking.current = false;
        });
    }, 2500);
    return () => clearInterval(timer);
  }, []);
  const long: ChatMessage = {
    ...sample,
    blocks: [
      {
        type: "tool",
        id: "long",
        status: "error",
        toolCall: {
          id: "long",
          name: "run_command",
          description: "长输出与失败状态",
          arguments: { command: "demo-command --verbose" },
        },
        result: {
          toolCallId: "long",
          name: "run_command",
          isError: true,
          error:
            "模拟：任务执行失败，未标记为成功。\n" +
            "这一行用于检查长日志折叠、换行和滚动。\n".repeat(800),
        },
      },
    ],
  };
  return (
    <SafeAreaProvider>
      <SafeAreaView style={[s.safe, viewport]}>
        <View style={s.header}>
          <View>
            <Text style={s.brand}>{t("Native Science")}</Text>
            <Text style={s.caption}>手机设计预览 · 模拟数据</Text>
          </View>
          <Text style={s.live}>
            {updating ? "正在更新…" : "实时预览已开启"}
          </Text>
        </View>
        <View style={s.previewBanner}>
          <Text style={s.bannerText}>设计预览：这里的消息不会发送到电脑。</Text>
          <Pressable
            accessibilityRole="link"
            accessibilityLabel="进入真实聊天"
            onPress={() => {
              if (Platform.OS === "web") window.location.assign("/");
            }}
            style={s.realChat}
          >
            <Text style={s.realChatText}>进入真实聊天 →</Text>
          </Pressable>
        </View>
        <View style={s.tabs}>
          {["消息", "流式", "审批", "长输出", "长会话"].map((value) => (
            <Pressable
              key={value}
              accessibilityRole="button"
              onPress={() => selectScene(value)}
              style={[s.tab, scene === value && s.selected]}
            >
              <Text style={scene === value ? s.selectedText : s.tabText}>
                {value}
              </Text>
            </Pressable>
          ))}
        </View>
        {scene === "流式" ? (
          <StreamingPreview />
        ) : (
          <Conversation
            key={scene}
            simulation
            messages={
              scene === "审批"
                ? []
                : scene === "长输出"
                  ? [long]
                  : scene === "长会话"
                    ? longHistory
                    : [
                        {
                          id: "demo-user",
                          role: "user",
                          content: "核对配置并总结测试结果。",
                          timestamp: Date.now() - 60000,
                        },
                        sample,
                        ...(sent
                          ? [
                              {
                                id: "preview-sent",
                                role: "user" as const,
                                content: sent,
                                timestamp: Date.now(),
                              },
                              {
                                id: "preview-feedback",
                                role: "assistant" as const,
                                content:
                                  "这条消息仅用于展示排版，没有发送到电脑。要让 Agent 回复，请点击上方“进入真实聊天”，登录并连接你的电脑。",
                                timestamp: Date.now(),
                              },
                            ]
                          : []),
                      ]
            }
            status={
              scene === "审批" && !decision
                ? "awaiting_confirmation"
                : "completed"
            }
            online
            workspace="示例工作区"
            approvals={
              scene === "审批" && !decision
                ? [
                    {
                      id: "demo-approval",
                      toolCallId: "demo-tool",
                      toolName: "运行工作区测试",
                      promptMessage:
                        "准备在你已开放的工作区运行测试命令，是否允许此次操作？",
                      arguments: {
                        command: "npm run test:remote",
                        workspace: "示例工作区",
                      },
                      timestamp: 0,
                    },
                  ]
                : []
            }
            respond={(_, value) =>
              setDecision(value ? "已允许此次模拟操作" : "已拒绝此次模拟操作")
            }
            draft={draft}
            setDraft={setDraft}
            model={model}
            permission={{
              mode: permission,
              options: ["plan", "ask", "guarded", "bypass"],
              desktopMode: "bypass",
              onSelect: setPermission,
            }}
            selectModel={setModel}
            catalog={previewModels}
            send={() => {
              if (draft.trim()) {
                setSent(draft.trim());
                setDraft("");
                selectScene("消息");
              }
            }}
            stop={() => setDecision("已停止模拟任务")}
          />
        )}
        {!!decision && scene === "审批" && (
          <Text accessibilityLiveRegion="polite" style={s.decision}>
            {decision}
          </Text>
        )}
      </SafeAreaView>
    </SafeAreaProvider>
  );
}
const s = StyleSheet.create({
  decision: { padding: 12, color: "#202126", fontSize: 13 },
  safe: { flex: 1, backgroundColor: "#fff" },
  header: {
    padding: 14,
    borderBottomWidth: 1,
    borderColor: "#e4e4e9",
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
  },
  brand: {
    color: "#17181c",
    fontSize: 18,
    fontWeight: "600",
    letterSpacing: -0.35,
  },
  caption: { fontSize: 11, lineHeight: 18, color: "#666973" },
  live: { fontSize: 11, color: "#202126" },
  previewBanner: {
    paddingHorizontal: 14,
    paddingVertical: 10,
    gap: 5,
    backgroundColor: "#fff0cd",
  },
  bannerText: { color: "#765315", fontSize: 13, lineHeight: 20 },
  realChat: { alignSelf: "flex-start", paddingVertical: 4 },
  realChatText: { color: "#202126", fontSize: 14, fontWeight: "700" },
  tabs: { flexDirection: "row", padding: 10, gap: 8 },
  tab: {
    flex: 1,
    paddingVertical: 10,
    borderRadius: 9,
    alignItems: "center",
    backgroundColor: "#edeff5",
  },
  selected: { backgroundColor: "#202126" },
  tabText: { color: "#666973", fontSize: 13 },
  selectedText: { color: "white", fontSize: 13, fontWeight: "600" },
});
