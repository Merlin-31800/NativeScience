import { describe, expect, it } from "vitest";
import {
  mountedHistoryStart,
  prependedOffset,
  turnWindowStart,
} from "../apps/mobile/src/historyWindow";
import { groupSessions } from "../apps/mobile/src/sessionPresentation";
import type { ChatMessage, SessionSummary } from "../src/shared/types";
const messages = (count: number): ChatMessage[] =>
  Array.from({ length: count }, (_, index) => ({
    id: `m-${index}`,
    role: index % 2 ? "assistant" : "user",
    content: `message ${index}`,
    timestamp: index,
  }));

describe("bounded mobile history without changing the transcript", () => {
  it("mounts recent complete turns and never mutates or discards earlier messages", () => {
    const all = messages(201),
      original = JSON.stringify(all);
    const start = turnWindowStart(all);
    expect(start).toBe(160);
    expect(all.slice(start)[0].role).toBe("user");
    const older = turnWindowStart(all, start);
    expect(older).toBe(120);
    expect(all.slice(older)).toHaveLength(81);
    expect(JSON.stringify(all)).toBe(original);
  });
  it("retains the same ID boundary when new messages arrive or earlier history is inserted", () => {
    const all = messages(200),
      anchor = all[120].id;
    expect(
      mountedHistoryStart(
        [...all, ...messages(2).map((m) => ({ ...m, id: "new-" + m.id }))],
        anchor,
      ),
    ).toBe(120);
    const inserted = [{ ...all[0], id: "older" }, ...all];
    expect(mountedHistoryStart(inserted, anchor)).toBe(121);
    // A different branch has no such ID; fall back to its recent complete turns.
    expect(mountedHistoryStart(messages(70), anchor)).toBe(30);
    expect(mountedHistoryStart([], anchor)).toBe(0);
  });
  it("shows an entire long turn and preserves the previous visual offset while prepending", () => {
    const turn = messages(90).map((m, i) => ({
      ...m,
      role: i ? ("assistant" as const) : ("user" as const),
    }));
    expect(turnWindowStart(turn)).toBe(0);
    expect(prependedOffset(3000, 5800, 70)).toBe(2870);
    expect(prependedOffset(3000, 1000, 70)).toBe(0);
  });
});
describe("chronological session discovery", () => {
  const now = new Date(2026, 9, 21, 16).getTime();
  const session = (id: string, day: number, title = id): SessionSummary => ({
    id,
    title,
    workspacePath: "workspace",
    createdAt: now,
    updatedAt: new Date(2026, 9, day, 9).getTime(),
    messageCount: 2,
    lastPrompt: "",
  });
  it("keeps date buckets and newest-first ordering without mutating the input", () => {
    const input = [
      session("old", 1),
      session("today", 21),
      session("week", 18),
      session("yesterday", 20),
    ];
    const before = JSON.stringify(input);
    expect(
      groupSessions(input, "", now).map((g) => [
        g.title,
        g.sessions.map((s) => s.id),
      ]),
    ).toEqual([
      ["今天", ["today"]],
      ["昨天", ["yesterday"]],
      ["最近七天", ["week"]],
      ["更早", ["old"]],
    ]);
    expect(JSON.stringify(input)).toBe(before);
  });
  it("searches custom titles and recent prompts, distinguishing no matches from an empty history", () => {
    const input = [
      {
        ...session("id", 20, "original"),
        customTitle: "Review API",
        lastPrompt: "Check concurrency",
      },
      session("other", 21),
    ];
    expect(
      groupSessions(input, " API ", now).flatMap((g) =>
        g.sessions.map((s) => s.id),
      ),
    ).toEqual(["id"]);
    expect(
      groupSessions(input, "CONCURRENCY", now).flatMap((g) =>
        g.sessions.map((s) => s.id),
      ),
    ).toEqual(["id"]);
    expect(groupSessions(input, "missing", now)).toEqual([]);
  });
});
