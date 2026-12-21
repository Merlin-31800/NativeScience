import { describe, expect, it } from "vitest";
import { createInitialChatState } from "../src/shared/chatReducer";
import { MobileDraftStore } from "../apps/mobile/src/MobileDraftStore";
import {
  applyMobileEvent,
  visibleRun,
  type MobileReply,
} from "../apps/mobile/src/mobileTurn";
import type { AgentEvent } from "../src/shared/types";

const start = {
  type: "turn_started",
  runId: "A",
  userMessageId: "u",
  assistantMessageId: "answer",
  timestamp: 10,
  prompt: "ask",
} as const;
const state = (...events: AgentEvent[]) =>
  events.reduce(applyMobileEvent, createInitialChatState());

describe("phone timeline", () => {
  it("keeps tool, text and terminal error separate, even after a late or duplicate error", () => {
    const chunk = { type: "message_delta", delta: "result" } as const;
    const open = state(start, chunk, {
      type: "tool_call_start",
      toolCall: { id: "x", name: "tool", arguments: {} },
    });
    const message = { ...open.messages[1], isStreaming: false };
    const closed = applyMobileEvent(open, {
      type: "turn_snapshot",
      runId: "A",
      message,
    });
    const failed = applyMobileEvent(closed, {
      type: "error",
      message: "timeout",
    });
    const reply = failed.messages[1] as MobileReply;
    expect(reply.content).toBe("result");
    expect(reply.blocks).toEqual(message.blocks);
    expect(reply.responseError).toBe("timeout");
    expect(
      applyMobileEvent(failed, { type: "error", message: "timeout" }),
    ).toBe(failed);
    expect(failed.activeTurnId).toBeNull();
  });
  it("records a status-only error on the correct partial reply and never on a user", () => {
    const partial = state(
      start,
      { type: "message_delta", delta: "draft" },
      { type: "status_change", status: "error", message: "gone" },
    );
    expect(partial.messages[1]).toMatchObject({
      content: "draft",
      responseError: "gone",
      isStreaming: false,
    });
    const note = { messages: partial.messages.slice(0, 1), activeTurnId: null };
    expect(applyMobileEvent(note, { type: "error", message: "error" })).toBe(
      note,
    );
  });
  it("clears old failure when the authoritative message is replaced", () => {
    const failure = state(start, { type: "error", message: "failure" });
    const next = applyMobileEvent(failure, {
      type: "turn_snapshot",
      runId: "A",
      message: {
        id: "answer",
        role: "assistant",
        content: "revised",
        timestamp: 12,
      },
    });
    expect(next.messages[1]).not.toHaveProperty("responseError");
    expect(next.messages).toHaveLength(2);
  });
  it("uses the explicit start ID before transport metadata, drops it on completion", () => {
    expect(visibleRun(undefined, start, "B")).toBe("A");
    expect(visibleRun("A", { type: "message_delta", delta: "text" }, "B")).toBe(
      "A",
    );
    expect(
      visibleRun(undefined, { type: "status_change", status: "thinking" }, "B"),
    ).toBe("B");
    expect(
      visibleRun("B", { type: "status_change", status: "completed" }, "B"),
    ).toBeUndefined();
    expect(
      visibleRun(undefined, { type: "error", message: "timeout" }, "B"),
    ).toBeUndefined();
  });
});

it("isolates drafts and uncertain sends when the same session moves to another workspace", async () => {
  let data = "";
  const storage = {
    async getItemAsync() {
      return data;
    },
    async setItemAsync(_key: string, value: string) {
      data = value;
    },
  };
  const store = new MobileDraftStore(storage, "device");
  const first = {
    hostId: "host",
    sessionId: "s",
    workspaceKey: "ws-a",
    commandId: "x",
    prompt: "private",
  };
  store.setDraft("host", "s", "private", "ws-a");
  expect(store.draft("host", "s", "ws-b")).toBe("");
  await store.prepare(first);
  const loaded = new MobileDraftStore(storage, "device");
  await loaded.hydrate();
  expect(loaded.pendingFor("host", "s", "ws-a")).toEqual(first);
  expect(loaded.pendingFor("host", "s", "ws-b")).toBeUndefined();
  const newer = {
    ...first,
    commandId: "y",
    workspaceKey: "ws-b",
    prompt: "other",
  };
  expect(await loaded.prepare(newer)).toEqual(newer);
  await loaded.complete(newer);
  expect(loaded.pendingFor("host", "s", "ws-a")).toEqual(first);
});
