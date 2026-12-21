import { describe, expect, it } from "vitest";
import { applyMobileEvent, visibleRun } from "../apps/mobile/src/mobileTurn";
import { SessionEventBus } from "../src/renderer/src/utils/sessionEventBus";
import { chatReducer, createInitialChatState } from "../src/shared/chatReducer";
import { turnPage, turnWindowStart } from "../src/shared/turnPages";
import type { AgentEvent, ChatMessage } from "../src/shared/types";

const start = {
  type: "turn_started",
  runId: "run",
  assistantMessageId: "reply",
  userMessageId: "request",
  prompt: "original",
  timestamp: 1,
} as const;
const guide: Extract<AgentEvent, { type: "turn_steered" }> = {
  type: "turn_steered",
  runId: start.runId,
  assistantMessageId: start.assistantMessageId,
  commandId: "first",
  prompt: "focus on this",
  timestamp: 2,
  attachments: [
    { id: "img", type: "image", name: "a.png", size: 5, path: "images/a.png" },
  ],
};
const second = { ...guide, commandId: "second", timestamp: 3 };
const delta = { type: "message_delta", delta: "A" } as const;
const begin = () =>
  [start, delta].reduce(applyMobileEvent, createInitialChatState());

describe("steering in a running turn", () => {
  it("keeps earlier output and running tools on the same assistant across two instructions", () => {
    const open = applyMobileEvent(begin(), {
      type: "tool_call_start",
      toolCall: { id: "tool", name: "read", arguments: {} },
    });
    const original = structuredClone(open);
    const steered = [guide, second].reduce(applyMobileEvent, open);
    expect(open).toEqual(original);
    expect(visibleRun("run", guide, "other")).toBe("run");
    expect(steered.activeTurnId).toBe("reply");
    expect(steered.messages).toEqual([
      open.messages[0],
      {
        role: "user",
        id: "steer_first",
        parentId: "request",
        content: guide.prompt,
        timestamp: 2,
        attachments: guide.attachments,
      },
      {
        role: "user",
        id: "steer_second",
        parentId: "steer_first",
        content: second.prompt,
        timestamp: 3,
        attachments: second.attachments,
      },
      { ...open.messages[1], parentId: "steer_second" },
    ]);
    const continued = applyMobileEvent(steered, {
      type: "tool_call_output",
      toolCallId: "tool",
      chunk: "progress",
    });
    const reply = applyMobileEvent(continued, {
      ...delta,
      delta: "B",
    }).messages.at(-1);
    expect(reply).toMatchObject({
      id: "reply",
      content: "AB",
      isStreaming: true,
      blocks: [{ content: "A" }, { liveOutput: "progress" }, { content: "B" }],
    });
  });

  it("ignores stale, duplicate and terminal instructions without editing existing messages", () => {
    const open = begin();
    expect(chatReducer(open, { ...guide, runId: "old" })).toBe(open);
    expect(chatReducer(open, { ...guide, assistantMessageId: "old" })).toBe(
      open,
    );
    const steered = chatReducer(open, guide);
    expect(chatReducer(steered, { ...guide, prompt: "changed" })).toBe(steered);
    const done = chatReducer(steered, {
      type: "turn_snapshot",
      runId: "run",
      message: { ...steered.messages.at(-1)!, isStreaming: false },
    });
    expect(chatReducer(done, second)).toBe(done);
    expect(done.messages.map((m) => m.id)).toEqual([
      "request",
      "steer_first",
      "reply",
    ]);
    const failed = applyMobileEvent(done, {
      type: "error",
      message: "timeout",
    });
    expect(failed.messages.at(-1)).toMatchObject({
      id: "reply",
      responseError: "timeout",
    });
    expect(failed.messages[1]).toBe(steered.messages[1]);
  });

  it("keeps live guidance before the assistant if a stale desktop history load finishes late", () => {
    const open = begin();
    const first = chatReducer(open, guide);
    const live = chatReducer(chatReducer(first, second), delta);
    const older = {
      id: "past",
      role: "assistant",
      content: "prior",
      timestamp: 0,
    } as const;
    for (const snapshot of [open, first, live]) {
      const merged = chatReducer(live, {
        type: "load_history",
        preserveLive: true,
        messages: [older, ...snapshot.messages],
      });
      expect(merged.messages.map((m) => m.id)).toEqual([
        "past",
        "request",
        "steer_first",
        "steer_second",
        "reply",
      ]);
      expect(merged.messages.at(-1)?.content).toBe("AA");
      expect(chatReducer(merged, guide)).toBe(merged);
    }
  });

  it("continues a restored streaming snapshot once without duplicating replayed instructions", () => {
    const live = chatReducer(begin(), guide);
    const restored = chatReducer(createInitialChatState(), {
      type: "load_history",
      resumeLive: true,
      messages: structuredClone(live.messages),
    });
    expect(applyMobileEvent(restored, guide)).toBe(restored);
    const next = [second, delta].reduce(applyMobileEvent, restored);
    expect(next.messages.map((m) => m.id)).toEqual([
      "request",
      "steer_first",
      "steer_second",
      "reply",
    ]);
    expect(next.messages.at(-1)).toMatchObject({
      content: "AA",
      isStreaming: true,
    });
  });

  it("checks the desktop event run even without transport run metadata", () => {
    const bus = new SessionEventBus();
    const events: AgentEvent[] = [];
    bus.subscribe("s", (event) => events.push(event));
    bus.ingestBatch(
      [start, { ...guide, runId: "old" }, guide].map((event, index) => ({
        sessionId: "s",
        seq: index + 1,
        event,
      })),
    );
    expect(events).toEqual([start, guide]);
  });

  it("never cuts a multi-instruction turn at a paging or reconnect boundary", () => {
    const prior: ChatMessage = {
      id: "past",
      role: "assistant",
      content: "prior",
      timestamp: 0,
    };
    const state = begin();
    const messages: ChatMessage[] = [
      prior,
      state.messages[0],
      ...Array.from({ length: 41 }, (_, i) => ({
        ...state.messages[0],
        id: "steer_" + i,
        content: "hint " + i,
      })),
      state.messages[1],
    ];
    const session = { id: "s", messages };
    const params = { sessionId: "s", hostEpoch: "e" };
    expect(turnWindowStart(messages, messages.length, 1)).toBe(1);
    expect(turnPage(session, "e").messages).toEqual(messages.slice(1));
    expect(
      turnPage(session, "e", { ...params, after: "past" }).messages,
    ).toEqual(messages.slice(1));
    expect(
      turnPage(session, "e", { ...params, before: "steer_3" }).history.reset,
    ).toBe(true);
  });
});
