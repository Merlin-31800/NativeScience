import React, { useEffect, useRef, useState } from "react";
import { Pressable, StyleSheet, View } from "react-native";
import { Text } from "./Typography";
import {
  chatReducer,
  createInitialChatState,
} from "../../../src/shared/chatReducer";
import type { AgentEvent } from "../../../src/shared/types";
import { Conversation } from "./Conversation";

const split = (
  type: "thinking_delta" | "message_delta",
  text: string,
): AgentEvent[] =>
  Array.from({ length: Math.ceil(text.length / 7) }, (_, i) => ({
    type,
    delta: text.slice(i * 7, i * 7 + 7),
  }));
const sequence: Array<AgentEvent | null> = [
  ...split(
    "thinking_delta",
    "正在检查工作区和任务状态。这里是界面演示数据，不会执行真实命令。",
  ),
  ...split(
    "message_delta",
    "我会先检查测试结果，再整理结论。\n\n正在运行 `npm run test:remote`，你可以展开下面的工具卡片查看进度。\n\n",
  ),
  {
    type: "tool_call_start",
    toolCall: {
      id: "stream-tool",
      name: "run_command",
      description: "运行工作区测试（模拟）",
      arguments: { command: "npm run test:remote" },
    },
  },
  ...Array<null>(12).fill(null),
  {
    type: "tool_call_complete",
    result: {
      toolCallId: "stream-tool",
      name: "run_command",
      isError: false,
      output: "模拟测试输出：所有示例检查通过。",
    },
  },
  ...split(
    "message_delta",
    "### 测试已结束\n\n- 正文随事件逐步出现。\n- 工具执行状态同步更新。\n- 向上翻阅时不会强制拉回底部。\n\n下面继续生成较长的内容，方便你检查自动滚动：\n\n" +
      "手机收到的是电脑上的同一条回复。暂时离开页面，电脑仍会继续执行任务；恢复连接后，手机重新读取快照和待审批状态。\n\n".repeat(
        3,
      ) +
      "```typescript\nconst result = await remote.request(request);\n```\n\n**本次界面演示已完成。**",
  ),
  { type: "status_change", status: "completed" },
];
export function StreamingPreview() {
  const [chat, setChat] = useState(createInitialChatState);
  const [status, setStatus] = useState<
    "ready" | "running" | "stopped" | "completed"
  >("ready");
  const cursor = useRef(0);
  const timerRef = useRef<ReturnType<typeof setInterval> | undefined>(
    undefined,
  );
  const [draft, setDraft] = useState("");
  useEffect(() => {
    if (status !== "running") return;
    const timer = setInterval(() => {
      const event = sequence[cursor.current++];
      if (event) setChat((previous) => chatReducer(previous, event));
      if (cursor.current >= sequence.length) {
        clearInterval(timer);
        setStatus("completed");
      }
    }, 100);
    timerRef.current = timer;
    return () => clearInterval(timer);
  }, [status]);
  function start() {
    cursor.current = 0;
    setChat(
      chatReducer(createInitialChatState(), {
        type: "turn_started",
        runId: "demo-stream",
        userMessageId: "demo-user",
        assistantMessageId: "demo-assistant",
        prompt: "检查测试结果，展示流式回复。",
        timestamp: Date.now(),
      }),
    );
    setStatus("running");
  }
  function stop() {
    clearInterval(timerRef.current);
    setStatus("stopped");
    setChat((previous) =>
      chatReducer(previous, { type: "status_change", status: "idle" }),
    );
  }
  return (
    <View style={s.area}>
      {status !== "running" && (
        <View style={s.controls}>
          <Text style={s.caption}>
            {status === "completed"
              ? "演示已完成"
              : status === "stopped"
                ? "已停止模拟任务"
                : "用真实聊天组件演示逐步回复，不执行任务"}
          </Text>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="开始流式演示"
            style={s.button}
            onPress={start}
          >
            <Text style={s.buttonText}>
              {status === "ready" ? "开始流式演示" : "重新演示"}
            </Text>
          </Pressable>
        </View>
      )}
      <Conversation
        messages={chat.messages}
        status={
          status === "running"
            ? "thinking"
            : status === "completed"
              ? "completed"
              : "idle"
        }
        online
        simulation
        approvals={[]}
        draft={draft}
        setDraft={setDraft}
        selectModel={() => {}}
        stop={stop}
        respond={() => {}}
        send={() => {
          setDraft("");
          start();
        }}
      />
    </View>
  );
}
const s = StyleSheet.create({
  area: { flex: 1, minHeight: 0 },
  controls: { paddingHorizontal: 16, paddingVertical: 8, gap: 8 },
  caption: { fontSize: 12, lineHeight: 20, color: "#657963" },
  button: {
    alignSelf: "flex-start",
    minHeight: 44,
    justifyContent: "center",
    borderRadius: 10,
    paddingHorizontal: 12,
    backgroundColor: "#e7eee2",
  },
  buttonText: { color: "#35543d", fontSize: 13 },
});
