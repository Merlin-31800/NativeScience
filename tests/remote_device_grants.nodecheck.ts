import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { readFile, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { WebSocketServer, type WebSocket } from "ws";
import { safeStorage } from "electron";
import nacl from "tweetnacl";
import {
  createClientChannel,
  type EncryptedChannel,
} from "@getpaseo/relay/e2ee";
import { RemoteService, nodeTransport } from "../src/main/remote/RemoteService";
import { RemoteCloud } from "../src/shared/remoteCloud";
import { signChallenge, toHex } from "../src/shared/remoteIdentity";
import type { AccessRequest, RemoteReply } from "../src/shared/remoteProtocol";

vi.mock("electron", () => ({
  safeStorage: {
    isEncryptionAvailable: () => true,
    getSelectedStorageBackend: () => "mock",
    encryptString: (value: string) => Buffer.from(value),
    decryptString: (value: Buffer) => value.toString(),
  },
}));
const cleanup: Array<() => unknown> = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
  vi.restoreAllMocks();
});

const path = process.cwd();
const catalog = {
  hostId: "local",
  projects: [{ id: "p", name: "Project", root: path }],
  workspaces: [
    { id: "A", name: "Notes", projectId: "p", path },
    { id: "B", name: "Figures", projectId: "p", path },
    { id: "old", projectId: "p", path, archivedAt: 1 },
    { id: "gone", projectId: "p", path: join(path, "missing-" + randomUUID()) },
  ],
  sessionWorkspaces: {},
};

async function setup() {
  const file = join(tmpdir(), "native-science-test-" + randomUUID() + ".enc");
  cleanup.push(() => unlink(file));
  const requests: AccessRequest[] = [];
  vi.spyOn(RemoteCloud.prototype, "heartbeat").mockResolvedValue(undefined);
  vi.spyOn(RemoteCloud.prototype, "requests").mockImplementation(async () =>
    structuredClone(requests),
  );
  vi.spyOn(RemoteCloud.prototype, "decide").mockImplementation(
    async (_, id, allow) => {
      requests.find((r) => r.phone.id === id)!.status = allow
        ? "approved"
        : "revoked";
    },
  );
  const lookup = vi.fn().mockImplementation(async (method, params) => {
    if (method === "workspace.catalog") return catalog;
    if (method === "workspace.path" && ["A", "B"].includes(params.id))
      return path;
    throw new Error("Workspace unavailable");
  });
  const off = vi.fn();
  const host = {
    ensureStarted: async () => {},
    call: lookup,
    subscribeEvents: () => off,
  };
  const open = async () => {
    const service = new RemoteService(
      "https://example.test",
      file,
      host,
      () => path,
      () => {},
    );
    await service.init();
    cleanup.push(() => service.stop());
    return service;
  };
  // Simulate a vault that predates workspace IDs without replacing the device keys.
  const initial = await open();
  await initial.stop();
  const state = JSON.parse(
    Buffer.from(await readFile(file, "utf8"), "base64").toString(),
  );
  delete state.workspaceIds;
  state.token = "test";
  state.email = "user@example.test";
  await writeFile(file, Buffer.from(JSON.stringify(state)).toString("base64"));
  return { service: await open(), open, lookup, requests, off };
}

it("persists ID-only grants separately from old paths, preserves identity and revokes offline", async () => {
  const { service, open, lookup } = await setup();
  const id = service.status().host!.id;
  expect(service.status().workspaceIds).toEqual([]);
  await expect(service.enable(true)).rejects.toThrow();
  await service.exposeCurrentWorkspace(true, "A");
  await service.exposeCurrentWorkspace(true, "A");
  expect(service.status()).toMatchObject({
    workspaceIds: ["A"],
    workspaces: [],
  });
  await service.exposeCurrentWorkspace(true);
  expect(service.status()).toMatchObject({
    workspaceIds: ["A"],
    workspaces: [path],
  });
  await service.exposeCurrentWorkspace(false);
  await service.stop();
  const reloaded = await open();
  expect(reloaded.status()).toMatchObject({
    host: { id },
    workspaceIds: ["A"],
    workspaces: [],
  });
  lookup.mockRejectedValue(new Error("offline"));
  await reloaded.exposeCurrentWorkspace(false, "A");
  expect(reloaded.status().workspaceIds).toEqual([]);
});

it("rejects missing and archived IDs, unavailable directories and failed catalog reads without opening the path", async () => {
  const { service, lookup } = await setup();
  for (const id of ["", "absent", "gone", "old"]) {
    await expect(service.exposeCurrentWorkspace(true, id)).rejects.toThrow();
  }
  lookup.mockRejectedValue(new Error("offline"));
  await expect(service.exposeCurrentWorkspace(true, "A")).rejects.toThrow();
  expect(service.status()).toMatchObject({ workspaceIds: [], workspaces: [] });
});

it("fails closed on vault write errors and persists a retried revocation before reopening", async () => {
  const { service, open } = await setup();
  const storage = vi.spyOn(safeStorage, "isEncryptionAvailable");
  storage.mockReturnValueOnce(false);
  await expect(service.exposeCurrentWorkspace(true, "A")).rejects.toThrow();
  expect(service.status().workspaceIds).toEqual([]);
  await service.exposeCurrentWorkspace(true, "A");
  storage.mockReturnValueOnce(false);
  await expect(service.exposeCurrentWorkspace(false, "A")).rejects.toThrow();
  expect(service.status().workspaceIds).toEqual([]);
  await service.exposeCurrentWorkspace(false, "A");
  await service.stop();
  expect((await open()).status().workspaceIds).toEqual([]);
});

it("discards an in-flight grant if the catalog changes or a revoke overtakes it", async () => {
  const { service, lookup } = await setup();
  for (const invalidate of [
    () => service.invalidateWorkspaceGrants(),
    () => service.exposeCurrentWorkspace(false, "A"),
  ]) {
    let resolve!: (result: string) => void;
    lookup.mockClear().mockReturnValueOnce(
      new Promise((done) => {
        resolve = done;
      }),
    );
    const granting = service.exposeCurrentWorkspace(true, "A");
    await vi.waitFor(() =>
      expect(lookup).toHaveBeenCalledWith("workspace.path", { id: "A" }),
    );
    await invalidate();
    resolve(path);
    await expect(granting).rejects.toThrow();
    expect(service.status()).toMatchObject({
      workspaceIds: [],
      workspaces: [],
    });
  }
});

it("routes only A through a signed phone link, revokes one device without dropping the other and cancels pending relays", async () => {
  const { service, requests, off, lookup } = await setup();
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  cleanup.push(async () => {
    for (const socket of server.clients) socket.terminate();
    await new Promise<void>((done) => server.close(() => done()));
  });
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("No relay port");
  const base = "ws://127.0.0.1:" + address.port + "/";
  const sockets = new Map<string, WebSocket>();
  const messages = new Map<string, RemoteReply[]>();
  const channels = new Map<string, EncryptedChannel>();
  const keys = new Map<string, string>();
  const host = service.status().host!;
  server.on("connection", (socket, req) => {
    const id = req.url!.slice(1);
    sockets.set(id, socket);
    if (id === "control") return;
    const replies: RemoteReply[] = [];
    messages.set(id, replies);
    void createClientChannel(nodeTransport(socket), host.publicKey, {
      onmessage: (raw) => {
        const msg: RemoteReply = JSON.parse(
          typeof raw === "string" ? raw : new TextDecoder().decode(raw),
        );
        replies.push(msg);
        if (msg.type === "challenge") {
          void channels.get(id)!.send(
            JSON.stringify({
              type: "authenticate",
              signature: signChallenge(host.id, id, msg.nonce, keys.get(id)!),
            }),
          );
        }
      },
    }).then((channel) => channels.set(id, channel));
  });
  const relay = vi
    .spyOn(RemoteCloud.prototype, "relay")
    .mockImplementation(async (_, __, id) => base + (id ?? "control"));
  for (const id of ["one", "two", "late"]) {
    const key = nacl.sign.keyPair();
    keys.set(id, toHex(key.secretKey));
    requests.push({
      status: "pending",
      phone: {
        id,
        name: id,
        kind: "phone",
        publicKey: host.publicKey,
        signingKey: toHex(key.publicKey),
      },
    });
  }
  await service.exposeCurrentWorkspace(true, "A");
  await service.enable(true);
  for (const id of keys.keys()) await service.decide(id, true);
  await vi.waitFor(() => expect(service.status().connected).toBe(true));
  const control = sockets.get("control")!;
  const connect = (...connectionIds: string[]) =>
    control.send(JSON.stringify({ type: "sync", connectionIds }));
  connect("one", "two");
  await vi.waitFor(() => {
    for (const id of ["one", "two"])
      expect(messages.get(id)?.at(-1)?.type).toBe("authenticated");
  });
  const checkCatalog = async () => {
    const id = randomUUID();
    await channels
      .get("two")!
      .send(
        JSON.stringify({
          id,
          version: 1,
          request: { method: "workspace.catalog", params: {} },
        }),
      );
    await vi.waitFor(() =>
      expect(messages.get("two")?.at(-1)).toMatchObject({
        id,
        result: { workspaces: [{ id: "A" }] },
      }),
    );
  };
  await checkCatalog();
  let completeRead!: (data: string) => void;
  const pendingRead = new Promise<string>((done) => {
    completeRead = done;
  });
  lookup.mockImplementation(async (method) =>
    method === "remote.file.read" ? pendingRead : catalog,
  );
  await channels.get("one")!.send(
    JSON.stringify({
      version: 1,
      id: randomUUID(),
      request: {
        method: "file.read",
        params: { workspace: path, workspaceId: "A", path: "notes.md" },
      },
    }),
  );
  await vi.waitFor(() =>
    expect(lookup).toHaveBeenCalledWith("remote.file.read", {
      workspace: path,
      path: "notes.md",
    }),
  );
  await service.decide("one", false);
  completeRead("private read result");
  await vi.waitFor(() => expect(sockets.get("one")?.readyState).toBe(3));
  expect(off).toHaveBeenCalledTimes(1);
  expect(JSON.stringify(messages.get("one"))).not.toContain(
    "private read result",
  );
  await expect(service.decide("one", true)).rejects.toThrow();
  expect(sockets.get("two")?.readyState).toBe(1);
  await checkCatalog();
  relay.mockClear();
  let release!: (url: string) => void;
  relay.mockReturnValueOnce(
    new Promise((done) => {
      release = done;
    }),
  );
  connect("one", "late");
  await vi.waitFor(() =>
    expect(relay).toHaveBeenCalledExactlyOnceWith(host.id, "server", "late"),
  );
  service.invalidateWorkspaceGrants();
  release(base + "late");
  await vi.waitFor(() => expect(sockets.get("two")?.readyState).toBe(3));
  expect(sockets.has("late")).toBe(false);
  // Reconnect with the same device, then rotate its signing key in the cloud.
  const old = sockets.get("two");
  connect("two");
  await vi.waitFor(() => {
    expect(sockets.get("two")).not.toBe(old);
    expect(messages.get("two")?.at(-1)?.type).toBe("authenticated");
  });
  requests[1].phone.signingKey = toHex(nacl.sign.keyPair().publicKey);
  await service.enable(true);
  await vi.waitFor(() => expect(sockets.get("two")?.readyState).toBe(3));
  relay.mockClear();
  connect("two", "late");
  await vi.waitFor(() =>
    expect(messages.get("late")?.at(-1)?.type).toBe("authenticated"),
  );
  expect(relay).toHaveBeenCalledExactlyOnceWith(host.id, "server", "late");
  await service.exposeCurrentWorkspace(false, "A");
  await vi.waitFor(() => expect(sockets.get("late")?.readyState).toBe(3));
  expect(off).toHaveBeenCalledTimes(4);
  expect(service.status().host?.id).toBe(host.id);
});
