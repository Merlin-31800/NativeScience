import { describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionStore } from "../src/main/session/sessionStore";
import { RemoteBridge } from "../src/main/remote/RemoteBridge";
import type { RemoteReply } from "../src/shared/remoteProtocol";
import {
  turnPage,
  turnPageRequestSchema,
  TURN_HISTORY,
} from "../src/shared/turnPages";
import type { ChatMessage } from "../src/shared/types";

const session = (count: number) => ({
  id: "cron-daily",
  messages: Array.from(
    { length: count },
    (_, i): ChatMessage => ({
      id: "m" + i,
      role: i % 2 === 0 ? "user" : "assistant",
      content: "content " + i,
      timestamp: i,
    }),
  ),
});
const query = { sessionId: "cron-daily", hostEpoch: "epoch1" };

describe("turn pages from the active transcript", () => {
  it("reads legacy JSONL through the authorized bridge and denies a revoked or mismatched workspace", async () => {
    const root = await mkdtemp(join(tmpdir(), "remote-history-"));
    const sessionId = "legacy-flat",
      workspaceId = "workspace_1";
    const source = session(102).messages;
    const replies: RemoteReply[] = [];
    let grants = [workspaceId];
    let reads = 0;
    const store = new SessionStore(root);
    const bridge = new RemoteBridge(
      {
        async ensureStarted() {},
        subscribeEvents: () => () => {},
        async call<T>(method: string, params?: unknown): Promise<T> {
          if (method === "workspace.catalog")
            return {
              hostId: "host",
              projects: [{ id: "p" }],
              workspaces: [{ id: workspaceId, projectId: "p", path: root }],
              sessionWorkspaces: { [sessionId]: workspaceId },
            } as T;
          if (method !== "remote.history")
            throw new Error("Unexpected host call: " + method);
          const input = turnPageRequestSchema.parse(params);
          reads++;
          const session = await store.getSession(input.sessionId);
          if (!session) throw new Error("Session not found");
          return turnPage(session, "epoch1", input) as T;
        },
      },
      () => [],
      (value) => replies.push(value),
      () => grants,
    );
    try {
      const rows = [
        { t: "meta", id: sessionId, title: "Legacy", workspacePath: root },
        ...source.map((message, index) => ({
          t: "msg",
          ...message,
          parentId: source[index - 1]?.id ?? null,
        })),
      ];
      await writeFile(
        join(root, sessionId + ".jsonl"),
        rows.map((row) => JSON.stringify(row)).join("\n") + "\n",
      );
      const request = (workspaceId: string) =>
        bridge.receive({
          version: 1,
          id: randomUUID(),
          request: {
            method: "session.history",
            params: {
              sessionId,
              workspaceId,
              hostEpoch: "epoch1",
              before: "m62",
            },
          },
        });
      await request(workspaceId);
      expect(replies[0]).toMatchObject({
        type: "response",
        result: {
          sessionId,
          history: {
            firstId: "m22",
            lastId: "m61",
            hasOlder: true,
            hasNewer: true,
          },
        },
      });
      expect(JSON.stringify(replies[0])).not.toContain("content 100");
      await request("sibling");
      grants = [];
      await request(workspaceId);
      expect(replies.slice(1)).toMatchObject([
        { error: { code: "FORBIDDEN" } },
        { error: { code: "FORBIDDEN" } },
      ]);
      expect(reads).toBe(1);
    } finally {
      bridge.close();
      await rm(root, { recursive: true, force: true });
    }
  });
  it("returns only the newest complete turns, including a single turn exceeding the soft limit", () => {
    const record = session(182);
    for (const item of record.messages.slice(131)) item.role = "assistant";
    const original = JSON.stringify(record);
    const tail = turnPage(record, "epoch1");
    expect(TURN_HISTORY).toEqual({ turns: true, pageSize: 40 });
    expect(tail.messages).toEqual(record.messages.slice(130));
    expect(tail.history).toEqual({
      firstId: "m130",
      lastId: "m181",
      hasOlder: true,
      hasNewer: false,
    });
    expect(JSON.stringify(tail).length).toBeLessThan(original.length / 2);
    expect(JSON.stringify(record)).toBe(original);
  });
  it("uses exclusive ID boundaries while new turns arrive and stops at the first message", () => {
    const record = session(101);
    const tail = turnPage(record, "epoch1");
    expect(tail.messages).toHaveLength(41);
    const grown = session(112);
    const older = turnPage(grown, "epoch1", {
      ...query,
      before: tail.history.firstId,
    });
    expect(older.messages).toEqual(record.messages.slice(20, 60));
    expect(older.history).toMatchObject({ hasOlder: true, hasNewer: true });
    const first = turnPage(grown, "epoch1", {
      ...query,
      before: older.history.firstId,
    });
    expect(first.history.hasOlder).toBe(false);
    expect([...first.messages, ...older.messages, ...tail.messages]).toEqual(
      record.messages,
    );
    expect(
      turnPage(grown, "epoch1", { ...query, before: "m0" }).messages,
    ).toEqual([]);
  });
  it("replays forward until exhausted without splitting an oversized turn or repeating a cursor", () => {
    const record = session(162);
    for (const item of record.messages.slice(51, 114)) item.role = "assistant";
    const pages: ChatMessage[][] = [];
    let after = "m9";
    for (let attempt = 0; attempt < 5; attempt++) {
      const page = turnPage(record, "epoch1", { ...query, after });
      pages.push(page.messages);
      if (!page.history.hasNewer) break;
      expect(page.history.lastId).not.toBe(after);
      after = page.history.lastId!;
    }
    expect(pages.map((page) => page.length)).toEqual([40, 64, 40, 8]);
    expect(pages.flat()).toEqual(record.messages.slice(10));
    expect(
      turnPage(record, "epoch1", { ...query, after: "m161" }).history.hasNewer,
    ).toBe(false);
  });
  it("resets at the tail on epoch, branch or turn boundary changes", () => {
    const record = session(64);
    for (const p of [
      { ...query, after: "missing" },
      { ...query, before: "m4", hostEpoch: "old" },
      { ...query, before: "m7" },
      { ...query, after: "m8" },
    ]) {
      const page = turnPage(record, "epoch1", p);
      expect(page.history.reset).toBe(true);
      expect(page.messages).toEqual(record.messages.slice(24));
    }
    expect(turnPage(session(0), "epoch1")).toEqual({
      sessionId: query.sessionId,
      hostEpoch: "epoch1",
      messages: [],
      history: { hasOlder: false, hasNewer: false },
    });
    expect(() =>
      turnPage(record, "epoch1", { ...query, sessionId: "other" }),
    ).toThrow();
  });
  it("rejects ambiguous cursors, unbounded inputs and invalid session or workspace IDs", () => {
    expect(
      turnPageRequestSchema.parse({
        ...query,
        workspaceId: "ws_1",
        before: "legacy:message",
      }),
    ).toMatchObject(query);
    for (const invalid of [
      { before: "a", after: "b" },
      { before: "" },
      { after: "a".repeat(513) },
      { sessionId: "../a" },
      { workspaceId: "." },
      { hostEpoch: "" },
      { limit: 999999 },
    ]) {
      expect(
        turnPageRequestSchema.safeParse({ ...query, ...invalid }).success,
      ).toBe(false);
    }
  });
});
