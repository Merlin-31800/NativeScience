import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import { MobileDraftStore } from "../apps/mobile/src/MobileDraftStore";
import {
  sendGuidance,
  acknowledgeGuidance,
} from "../apps/mobile/src/phoneGuidance";
function setup() {
  let data = "";
  const store = {
    getItemAsync: async () => data,
    setItemAsync: async (_key: string, value: string) => {
      data = value;
    },
  };
  const drafts = new MobileDraftStore(store, "drafts");
  const name = "table A.csv",
    id = randomUUID();
  const item = {
    id,
    name,
    size: 3,
    sha256: "1".repeat(64),
    relativePath: "Mobile uploads/" + id + "/" + name,
  };
  const scope = {
    hostId: "desktop",
    workspaceKey: "key",
    sessionId: "chat",
    workspaceId: "workspace",
  };
  const request = vi.fn();
  const params = {
    ...scope,
    drafts,
    remote: { request },
    expectedRunId: "first",
    prompt: "compare",
    uploads: [item],
    uuid: randomUUID,
  };
  drafts.setDraft("desktop", "chat", "compare", "key");
  drafts.setUploads("desktop", "chat", [item], "key");
  return { drafts, item, params, request, store };
}
it("restores uploads with a rejected immutable turn and isolates them by session and workspace", async () => {
  const { drafts, item, params, store } = setup();
  expect(drafts.uploadsFor("desktop", "other", "key")).toEqual([]);
  expect(drafts.uploadsFor("desktop", "chat", "other")).toEqual([]);
  const command = await drafts.prepare({
    hostId: "desktop",
    workspaceKey: "key",
    sessionId: "chat",
    commandId: randomUUID(),
    prompt: params.prompt,
    uploads: [item],
  });
  const resumed = new MobileDraftStore(store, "drafts");
  await resumed.hydrate();
  expect(resumed.pendingFor("desktop", "chat", "key")?.uploads).toEqual([item]);
  await resumed.complete(command, true);
  expect(resumed.uploadsFor("desktop", "chat", "key")).toEqual([item]);
  await drafts.complete(command);
  expect(drafts.uploadsFor("desktop", "chat", "key")).toEqual([]);
});
it("guides the same run once, keeps concurrently edited text and drops only sent attachments", async () => {
  const { drafts, params, request, item } = setup();
  const deferred = Promise.withResolvers<any>();
  request.mockReturnValueOnce(deferred.promise);
  const send = sendGuidance(params);
  expect(await sendGuidance(params)).toBe(false);
  expect(request).toHaveBeenCalledTimes(1);
  const sent = request.mock.calls[0][0];
  expect(sent.method).toBe("turn.steer");
  expect(sent.params).toEqual({
    workspaceId: "workspace",
    sessionId: "chat",
    expectedRunId: "first",
    commandId: expect.any(String),
    prompt: "compare",
    uploads: [item],
  });
  drafts.setDraft("desktop", "chat", "different", "key");
  const second = { ...item, id: "other" };
  drafts.setUploads("desktop", "chat", [item, second], "key");
  deferred.resolve({ runId: "first", commandId: sent.params.commandId });
  expect(await send).toBe(true);
  expect(drafts.draft("desktop", "chat", "key")).toBe("different");
  expect(drafts.uploadsFor("desktop", "chat", "key")).toEqual([second]);
});
it("preserves an unacknowledged draft across a lost connection and retries with the same command", async () => {
  const { drafts, params, request } = setup();
  request.mockRejectedValueOnce(Error("lost"));
  await expect(sendGuidance(params)).rejects.toThrow();
  expect(drafts.draft("desktop", "chat", "key")).toBe("compare");
  request.mockImplementationOnce(async ({ params: p }) => ({
    runId: p.expectedRunId,
    commandId: p.commandId,
  }));
  expect(await sendGuidance({ ...params, remote: { request } })).toBe(true);
  expect(request.mock.calls[0][0]).toEqual(request.mock.calls[1][0]);
  expect(drafts.draft("desktop", "chat", "key")).toBe("");
});
it("reconciles an accepted command from a replay without clearing another conversation", async () => {
  const { drafts, params, request } = setup();
  request.mockRejectedValueOnce(Error("timeout"));
  await expect(sendGuidance(params)).rejects.toThrow();
  const id = request.mock.calls[0][0].params.commandId;
  acknowledgeGuidance({ ...params, sessionId: "other" }, [
    { id: "steer_" + id },
  ]);
  expect(drafts.draft("desktop", "chat", "key")).toBe("compare");
  acknowledgeGuidance(params, [{ id: "steer_" + id }]);
  expect(drafts.draft("desktop", "chat", "key")).toBe("");
  expect(drafts.uploadsFor("desktop", "chat", "key")).toEqual([]);
});
it("does not clear a draft for a stale or malformed acknowledgment", async () => {
  const { drafts, params, request } = setup();
  request.mockResolvedValueOnce({
    runId: "different",
    commandId: randomUUID(),
  });
  await expect(sendGuidance(params)).rejects.toThrow();
  expect(drafts.draft("desktop", "chat", "key")).toBe("compare");
  expect(request.mock.calls.map(([r]) => r.method)).toEqual(["turn.steer"]);
});
