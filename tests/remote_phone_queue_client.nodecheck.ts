import { expect, it, vi } from "vitest";
import { PhoneQueue } from "../apps/mobile/src/PhoneQueue";
import type { RemoteTaskQueueState } from "../src/shared/remoteTaskQueue";
const empty: RemoteTaskQueueState = { items: [], paused: false, revision: 0 };
const newer = {
  items: [{ id: "one", prompt: "hello" }],
  paused: true,
  revision: 1,
};
function setup() {
  const request = vi.fn();
  const scope = { sessionId: "a", workspaceId: "w" };
  let n = 0;
  return {
    request,
    scope,
    client: new PhoneQueue({ request }, scope, () => String(++n)),
  };
}
it("prevents double taps, rejects stale reads and binds mutations to the viewed revision", async () => {
  const { request, client, scope } = setup();
  request.mockResolvedValueOnce(empty);
  await client.refresh();
  const earlier = Promise.withResolvers<RemoteTaskQueueState>();
  const send = Promise.withResolvers<RemoteTaskQueueState>();
  request
    .mockReturnValueOnce(earlier.promise)
    .mockReturnValueOnce(send.promise);
  const slow = client.refresh();
  const action = {
    action: "enqueue",
    prompt: "hello",
    permissionMode: "plan",
  } as const;
  const first = client.change(action);
  expect(await client.change(action)).toBe(false);
  send.resolve(newer);
  expect(await first).toBe(true);
  earlier.resolve(empty);
  await slow;
  expect(client.snapshot().queue).toEqual(newer);
  expect(request).toHaveBeenCalledTimes(3);
  expect(request.mock.calls[2][0]).toEqual({
    method: "queue.update",
    params: { ...scope, ...action, revision: 0, operationId: "1" },
  });
});
it("reloads on a competing change, keeps failed state and never replays the edit", async () => {
  const { request, client } = setup();
  request.mockResolvedValueOnce(newer);
  await client.refresh();
  request
    .mockRejectedValueOnce(
      Object.assign(new Error("changed"), { code: "CONFLICT" }),
    )
    .mockResolvedValueOnce({ ...empty, revision: 2 });
  expect(
    await client.change({ action: "edit", id: "one", prompt: "local" }),
  ).toBe(false);
  expect(client.snapshot().queue.items).toEqual([]);
  expect(client.snapshot().error).toBeTruthy();
  expect(request.mock.calls.map(([r]) => r.method)).toEqual([
    "queue.list",
    "queue.update",
    "queue.list",
  ]);
});
it("reuses the original enqueue identity when the phone explicitly retries an uncertain send", async () => {
  const { request, client } = setup();
  request.mockResolvedValueOnce(empty);
  await client.refresh();
  const action = { action: "enqueue", prompt: "text" } as const;
  request.mockRejectedValueOnce(Error("lost")).mockResolvedValueOnce(newer);
  expect(await client.change(action)).toBe(false);
  request.mockResolvedValueOnce(newer);
  expect(await client.change(action)).toBe(true);
  const sends = request.mock.calls.filter(([r]) => r.method === "queue.update");
  expect(sends).toHaveLength(2);
  expect(sends[1][0]).toEqual(sends[0][0]);
});
it("does not mutate during first synchronization and refuses stale edits", async () => {
  const { request, client } = setup();
  expect(await client.change({ action: "resume" })).toBe(false);
  request.mockResolvedValueOnce(newer);
  await client.refresh();
  expect(await client.change({ action: "pause" }, 0)).toBe(false);
  expect(request).toHaveBeenCalledTimes(1);
});
it("retains a lost receipt across session switches and newer runs", async () => {
  const request = vi.fn();
  const session = { sessionId: "a", workspaceId: "w" };
  const receipt = {};
  const open = (id: string) =>
    new PhoneQueue({ request }, session, () => id, receipt);
  const first = open("one");
  request.mockResolvedValueOnce(empty);
  await first.refresh();
  const action = {
    action: "enqueue",
    prompt: "hello",
    expectedRunId: "initial",
  } as const;
  request.mockRejectedValueOnce(Error("lost")).mockResolvedValueOnce(newer);
  expect(await first.change(action)).toBe(false);
  const back = open("another");
  expect(back.snapshot().unconfirmed).toBe("hello");
  request.mockResolvedValueOnce(newer);
  await back.refresh();
  request.mockResolvedValueOnce(newer);
  expect(await back.change({ ...action, expectedRunId: "next" })).toBe(true);
  const sends = request.mock.calls.filter(([r]) => r.method === "queue.update");
  expect(sends[1][0]).toEqual(sends[0][0]);
  expect(open("third").snapshot().unconfirmed).toBeUndefined();
});
it("does not keep declined full queue requests for retry", async () => {
  const { request, client } = setup();
  request.mockResolvedValueOnce(empty);
  await client.refresh();
  request
    .mockRejectedValueOnce(Object.assign(Error("full"), { code: "QUEUE_FULL" }))
    .mockResolvedValueOnce(newer);
  expect(await client.change({ action: "enqueue", prompt: "one" })).toBe(false);
  expect(client.snapshot().unconfirmed).toBeUndefined();
});
it("binds an uncertain enqueue to an immutable ordered upload list across reconnects", async () => {
  const { request, scope } = setup();
  const receipt = {};
  const open = (id: string) =>
    new PhoneQueue({ request }, scope, () => id, receipt);
  const upload = {
    id: "one",
    name: "文档.pdf",
    relativePath: "Mobile uploads/one/文档.pdf",
    size: 3,
    sha256: "a".repeat(64),
  };
  const second = {
    ...upload,
    id: "two",
    relativePath: "Mobile uploads/two/文档.pdf",
  };
  const action = {
    action: "enqueue" as const,
    prompt: "阅读附件",
    uploads: [{ ...upload }, second],
  };
  const first = open("first");
  request.mockResolvedValue(empty);
  await first.refresh();
  request.mockRejectedValueOnce(Error("lost"));
  expect(await first.change(action)).toBe(false);
  action.uploads[0].sha256 = "b".repeat(64);
  const back = open("retry");
  expect(back.snapshot().unconfirmedUploads).toEqual([upload, second]);
  await back.refresh();
  request.mockRejectedValueOnce(Error("lost"));
  expect(
    await back.change({ ...action, uploads: [{ ...upload }, second] }),
  ).toBe(false);
  request.mockRejectedValueOnce(Error("lost"));
  expect(await back.change(action)).toBe(false);
  const next = open("reordered");
  await next.refresh();
  expect(
    await next.change({ ...action, uploads: [...action.uploads].reverse() }),
  ).toBe(true);
  expect(next.snapshot().unconfirmedUploads).toBeUndefined();
  expect(
    request.mock.calls
      .filter(([r]) => r.method === "queue.update")
      .map(([r]) => r.params.operationId),
  ).toEqual(["first", "first", "retry", "reordered"]);
});
