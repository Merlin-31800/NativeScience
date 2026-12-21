import { afterEach, describe, expect, it } from "vitest";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import nacl from "tweetnacl";
import {
  createDaemonChannel,
  createClientChannel,
  generateKeyPair,
  exportPublicKey,
  type Transport,
} from "@getpaseo/relay/e2ee";
import { WebSocketServer, WebSocket } from "ws";
import { PGlite } from "@electric-sql/pglite";
import {
  RemoteBridge,
  type RemoteHostClient,
} from "../src/main/remote/RemoteBridge";
import { SessionStore } from "../src/main/session/sessionStore";
import {
  deviceProof,
  toHex,
  signChallenge,
  verifyChallenge,
  comparisonCode,
} from "../src/shared/remoteIdentity";
import { RemoteCloud } from "../src/shared/remoteCloud";
import { RemoteClient } from "../src/shared/RemoteClient";
import { DeviceRepository } from "../apps/control/src/repository";
import { Tickets } from "../apps/control/src/tickets";
import { DeviceProofVerifier } from "../apps/control/src/proof";
import { createControlServer } from "../apps/control/src/server";
import type { HostEventEnvelope } from "../src/shared/agentHostProtocol";

const cleanup: Array<() => Promise<unknown> | void> = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
});
async function temp() {
  const path = await mkdtemp(join(tmpdir(), "nexus-remote-"));
  cleanup.push(() => rm(path, { recursive: true, force: true }));
  return path;
}
function fakeHost(workspace: string, id = randomUUID()) {
  const calls: Array<[string, any]> = [];
  let subscriber: (batch: HostEventEnvelope[]) => void = () => {};
  const session = {
    id,
    workspacePath: workspace,
    messages: [],
    runtime: { status: "idle", pendingApprovals: [] },
  };
  const host: RemoteHostClient = {
    ensureStarted: async () => {},
    call: async <T>(method: string, params: any): Promise<T> => {
      calls.push([method, params]);
      if (method === "session.get") return session as T;
      if (method === "session.list") return [session] as T;
      if (method === "remote.snapshot") {
        subscriber([
          {
            sessionId: id,
            hostEpoch: "epoch",
            seq: 4,
            event: { type: "message_delta", delta: "included in snapshot" },
          },
        ]);
        return { session, hostEpoch: "epoch", seq: 4 } as T;
      }
      return { runId: "accepted" } as T;
    },
    subscribeEvents(fn) {
      subscriber = fn;
      return () => {
        subscriber = () => {};
      };
    },
  };
  return {
    host,
    id,
    calls,
    emit: (batch: HostEventEnvelope[]) => subscriber(batch),
  };
}
describe("Remote Host boundary", () => {
  it("supports existing scheduled session IDs while rejecting path-like IDs", async () => {
    const workspace = await temp(),
      f = fakeHost(workspace, "cron-scheduled"),
      replies: any[] = [];
    const bridge = new RemoteBridge(
      f.host,
      () => [workspace],
      (reply) => replies.push(reply),
    );
    cleanup.push(() => bridge.close());
    await bridge.receive({
      version: 1,
      id: randomUUID(),
      request: { method: "session.get", params: { sessionId: f.id } },
    });
    expect(replies[0].result.id).toBe("cron-scheduled");
    await bridge.receive({
      version: 1,
      id: randomUUID(),
      request: {
        method: "session.get",
        params: { sessionId: "../cron-scheduled" },
      },
    });
    expect(replies[1].error.code).toBe("INVALID_REQUEST");
  });
  it("does not dispatch a queued mutation after the device connection is revoked", async () => {
    const workspace = await temp(),
      f = fakeHost(workspace);
    let release!: () => void;
    f.host.ensureStarted = () =>
      new Promise<void>((resolve) => {
        release = resolve;
      });
    const bridge = new RemoteBridge(
      f.host,
      () => [workspace],
      () => {},
    );
    const pending = bridge.receive({
      version: 1,
      id: randomUUID(),
      request: { method: "turn.abort", params: { sessionId: f.id } },
    });
    bridge.close();
    release();
    await pending;
    expect(f.calls).toEqual([]);
  });
  it("denies arbitrary RPC, global abort, unexposed workspaces and provider injection", async () => {
    const workspace = await temp(),
      other = await temp(),
      f = fakeHost(other),
      replies: any[] = [];
    const bridge = new RemoteBridge(
      f.host,
      () => [workspace],
      (r) => replies.push(r),
    );
    cleanup.push(() => bridge.close());
    for (const request of [
      { method: "config.get", params: {} },
      { method: "turn.abort", params: {} },
      {
        method: "turn.send",
        params: {
          sessionId: f.id,
          prompt: "task",
          commandId: randomUUID(),
          providerConfig: {},
        },
      },
      { method: "session.get", params: { sessionId: f.id } },
    ])
      await bridge.receive({ version: 1, id: randomUUID(), request });
    expect(replies.map((r) => r.error.code)).toEqual([
      "INVALID_REQUEST",
      "INVALID_REQUEST",
      "INVALID_REQUEST",
      "FORBIDDEN",
    ]);
    expect(f.calls.every(([method]) => method === "session.get")).toBe(true);
  });
  it("sends the snapshot before live events and discards deltas already represented by its barrier", async () => {
    const workspace = await temp(),
      f = fakeHost(workspace),
      replies: any[] = [];
    const bridge = new RemoteBridge(
      f.host,
      () => [workspace],
      (r) => replies.push(r),
    );
    cleanup.push(() => bridge.close());
    await bridge.receive({
      version: 1,
      id: randomUUID(),
      request: { method: "session.subscribe", params: { sessionId: f.id } },
    });
    expect(replies.length).toBe(1);
    expect(replies[0].result.seq).toBe(4);
    f.emit([
      {
        sessionId: f.id,
        hostEpoch: "epoch",
        seq: 8,
        event: { type: "message_delta", delta: "new text" },
      },
    ]);
    expect(replies[1].batch[0].seq).toBe(8);
    bridge.close();
    f.emit([
      {
        sessionId: f.id,
        hostEpoch: "epoch",
        seq: 9,
        event: { type: "message_delta", delta: "ignored" },
      },
    ]);
    expect(replies.length).toBe(2);
  });
  it("persists command identity through interrupted-turn recovery without starting another turn", async () => {
    const path = await temp(),
      store = new SessionStore(path);
    await store.init();
    const session = await store.createSession("Remote", path),
      commandId = randomUUID();
    const accepted = {
      runId: randomUUID(),
      userMessageId: randomUUID(),
      assistantMessageId: randomUUID(),
      timestamp: Date.now(),
      remoteCommandId: commandId,
      remoteFingerprint: "payload-digest",
    };
    await store.beginTurn(session.id, "remote task", accepted);
    const restarted = new SessionStore(path);
    await restarted.init();
    await restarted.recoverInterruptedTurns();
    const recorded = await restarted.findRemoteTurn(session.id, commandId);
    expect(recorded?.runId).toBe(accepted.runId);
    expect(recorded?.remoteFingerprint).toBe("payload-digest");
    expect(recorded?.interrupted).toBe(true);
    expect((await restarted.getSession(session.id))?.messages.length).toBe(2);
  });
});
describe("Device proofs and tickets", () => {
  it("binds signed challenges to both device IDs and the fresh nonce", () => {
    const keys = nacl.sign.keyPair(),
      host = randomUUID(),
      phone = randomUUID();
    const signature = signChallenge(
      host,
      phone,
      "challenge",
      toHex(keys.secretKey),
    );
    expect(
      verifyChallenge(
        host,
        phone,
        "challenge",
        signature,
        toHex(keys.publicKey),
      ),
    ).toBe(true);
    expect(
      verifyChallenge(
        host,
        phone,
        "old-challenge",
        signature,
        toHex(keys.publicKey),
      ),
    ).toBe(false);
    expect(
      verifyChallenge(
        randomUUID(),
        phone,
        "challenge",
        signature,
        toHex(keys.publicKey),
      ),
    ).toBe(false);
    expect(
      comparisonCode(host, "key-a", phone, toHex(keys.publicKey)),
    ).not.toBe(comparisonCode(host, "key-b", phone, toHex(keys.publicKey)));
  });
  it("rejects replay and body tampering of signed account requests", () => {
    const keys = nacl.sign.keyPair(),
      id = randomUUID(),
      verifier = new DeviceProofVerifier(),
      value = { enabled: true };
    const headers = new Headers(
      deviceProof(
        id,
        toHex(keys.secretKey),
        "POST",
        "/heartbeat",
        value,
        randomUUID(),
      ),
    );
    verifier.verify(
      headers,
      toHex(keys.publicKey),
      "POST",
      "/heartbeat",
      value,
    );
    expect(() =>
      verifier.verify(
        headers,
        toHex(keys.publicKey),
        "POST",
        "/heartbeat",
        value,
      ),
    ).toThrow("已使用");
    const changed = new Headers(
      deviceProof(
        id,
        toHex(keys.secretKey),
        "POST",
        "/heartbeat",
        value,
        randomUUID(),
      ),
    );
    expect(() =>
      verifier.verify(changed, toHex(keys.publicKey), "POST", "/heartbeat", {
        enabled: false,
      }),
    ).toThrow("签名无效");
  });
  it("rejects altered and expired relay tickets", () => {
    const service = new Tickets("a".repeat(32)),
      claims = {
        hostId: randomUUID(),
        userId: "u",
        sessionId: "s",
        role: "server" as const,
      };
    const ticket = service.issue(claims);
    expect(service.verify(ticket).hostId).toBe(claims.hostId);
    expect(() => service.verify(ticket + "a")).toThrow();
    const original = Date.now;
    try {
      Date.now = () => original() + 61000;
      expect(() => service.verify(ticket)).toThrow("Expired");
    } finally {
      Date.now = original;
    }
  });
});
describe("Account/device API with embedded PostgreSQL (authentication principal injected)", () => {
  it("enforces ownership, physical computer approval, revocation and key immutability over real HTTP and SQL", async () => {
    const db = new PGlite();
    await db.waitReady;
    cleanup.push(() => db.close());
    await db.exec(
      'CREATE TABLE "user"(id text PRIMARY KEY); CREATE TABLE "session"(id text PRIMARY KEY,"userId" text,"expiresAt" timestamptz); INSERT INTO "user" VALUES(\'a\'),(\'b\');',
    );
    await db.exec(
      `INSERT INTO "session" VALUES('session','a',now()+interval '1 hour')`,
    );
    // Echo upstream validates the production ingress/proxy independently of the
    // Paseo routing service; it is not a deployment compatibility claim.
    const upstream = new WebSocketServer({ port: 0, host: "127.0.0.1" });
    await new Promise<void>((resolve) => upstream.once("listening", resolve));
    cleanup.push(() => {
      for (const ws of upstream.clients) ws.terminate();
      upstream.close();
    });
    const upstreamPaths: string[] = [];
    upstream.on("connection", (ws, req) => {
      upstreamPaths.push(req.url!);
      ws.on("message", (data, binary) => ws.send(data, { binary }));
    });
    await db.exec(
      await readFile(
        join(
          dirname(fileURLToPath(import.meta.url)),
          "../apps/control/src/schema.sql",
        ),
        "utf-8",
      ),
    );
    const repository = new DeviceRepository({
      query: async (sql, params) => {
        const result = await db.query(sql, params);
        return { rows: result.rows, rowCount: result.affectedRows };
      },
    });
    const configuration: Parameters<typeof createControlServer>[0] = {
      repository,
      tickets: new Tickets("a".repeat(32)),
      origin: "http://127.0.0.1",
      relayUpstream: `ws://127.0.0.1:${(upstream.address() as any).port}`,
      handleAuth: (_req, res) => res.end(),
      authenticate: async (headers) => {
        const user = headers.get("authorization");
        return user === "a" || user === "b"
          ? { userId: user, sessionId: "session" }
          : null;
      },
    };
    const server = createControlServer(configuration);
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    cleanup.push(
      () => new Promise<void>((resolve) => server.close(() => resolve())),
    );
    const origin = `http://127.0.0.1:${(server.address() as any).port}`;
    configuration.origin = origin;
    const make = (kind: "computer" | "phone", user: string) => {
      const sign = nacl.sign.keyPair(),
        box = generateKeyPair();
      const device = {
        id: randomUUID(),
        name: kind,
        kind,
        publicKey: exportPublicKey(box.publicKey),
        signingKey: toHex(sign.publicKey),
      };
      const cloud = new RemoteCloud(
        origin,
        () => ({ Authorization: user }),
        (method, path, body) =>
          deviceProof(
            device.id,
            toHex(sign.secretKey),
            method,
            path,
            body,
            randomUUID(),
          ),
      );
      return { device, cloud };
    };
    const computer = make("computer", "a"),
      phone = make("phone", "a"),
      stranger = make("phone", "b");
    for (const device of [computer, phone, stranger])
      await device.cloud.register(device.device);
    await computer.cloud.heartbeat(computer.device.id, true);
    expect((await phone.cloud.hosts()).length).toBe(1);
    expect(await stranger.cloud.hosts()).toEqual([]);
    await expect(
      stranger.cloud.access(computer.device.id, stranger.device.id),
    ).rejects.toThrow("设备不存在");
    await phone.cloud.access(computer.device.id, phone.device.id);
    await expect(
      phone.cloud.relay(computer.device.id, "client", phone.device.id),
    ).rejects.toThrow("尚未授权");
    await expect(
      phone.cloud.decide(computer.device.id, phone.device.id, true),
    ).rejects.toThrow("电脑设备授权");
    await computer.cloud.decide(computer.device.id, phone.device.id, true);
    const relayUrl = await phone.cloud.relay(
      computer.device.id,
      "client",
      phone.device.id,
    );
    expect(relayUrl).toContain("/relay?");
    const socket = new WebSocket(relayUrl);
    cleanup.push(() => socket.terminate());
    await new Promise<void>((resolve, reject) => {
      socket.once("open", resolve);
      socket.once("error", reject);
    });
    const echo = new Promise<string>((resolve) =>
      socket.once("message", (data) => resolve(data.toString())),
    );
    socket.send("opaque-encrypted-frame");
    expect(await echo).toBe("opaque-encrypted-frame");
    expect(upstreamPaths[0]).not.toContain("ticket");
    const invalidRoute = new URL(relayUrl);
    invalidRoute.searchParams.set("role", "server");
    const refused = new WebSocket(invalidRoute);
    cleanup.push(() => refused.terminate());
    await new Promise<void>((resolve, reject) => {
      refused.once("unexpected-response", (_req, res) => {
        expect(res.statusCode).toBe(403);
        res.resume();
        refused.terminate();
        resolve();
      });
      refused.once("open", () =>
        reject(new Error("Mismatched role was admitted")),
      );
      refused.on("error", () => {});
    });
    await expect(
      phone.cloud.relay(computer.device.id, "server"),
    ).rejects.toThrow("电脑设备授权");
    await computer.cloud.decide(computer.device.id, phone.device.id, false);
    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(
        () => reject(new Error("Revoked socket was not closed")),
        12000,
      );
      socket.once("close", () => {
        clearTimeout(timeout);
        resolve();
      });
    });
    await expect(
      phone.cloud.relay(computer.device.id, "client", phone.device.id),
    ).rejects.toThrow("已撤销");
    await expect(
      phone.cloud.register({
        ...phone.device,
        publicKey: exportPublicKey(generateKeyPair().publicKey),
      }),
    ).rejects.toThrow("已占用");
    const unsigned = await fetch(origin + "/api/hosts", {
      headers: { Authorization: "a" },
    });
    expect(unsigned.status).toBe(400);
    await phone.cloud.request(`/api/devices/${phone.device.id}`, "DELETE");
    await expect(phone.cloud.hosts()).rejects.toThrow("设备不存在");
  }, 30000);
});

function socketTransport(ws: WebSocket): Transport {
  const transport: Transport = {
    send: (data) => ws.send(data),
    close: (code, reason) => ws.close(code, reason),
    onmessage: null,
    onclose: null,
    onerror: null,
  };
  ws.on("message", (data, binary) =>
    transport.onmessage?.({
      data: binary ? Uint8Array.from(data as Buffer).buffer : data.toString(),
      isBinary: binary,
    }),
  );
  ws.on("close", (code) => transport.onclose?.(code, "closed"));
  return transport;
}
describe("Encrypted native-client protocol over actual WebSockets (local transport)", () => {
  it("authenticates a pinned phone, applies snapshot before deltas, and does not abort on disconnect", async () => {
    const workspace = await temp(),
      f = fakeHost(workspace),
      box = generateKeyPair(),
      sign = nacl.sign.keyPair(),
      hostId = randomUUID(),
      phoneId = randomUUID();
    const server = new WebSocketServer({ port: 0, host: "127.0.0.1" });
    await new Promise<void>((resolve) => server.once("listening", resolve));
    cleanup.push(() => {
      for (const ws of server.clients) ws.terminate();
      server.close();
    });
    const wire: string[] = [];
    let bridge: RemoteBridge | undefined;
    server.on("connection", (ws) => {
      ws.on("message", (data) => wire.push(data.toString()));
      let channel: Awaited<ReturnType<typeof createDaemonChannel>>,
        authenticated = false;
      void createDaemonChannel(socketTransport(ws), box, {
        onmessage: (raw) => {
          const value = JSON.parse(
            typeof raw === "string" ? raw : new TextDecoder().decode(raw),
          );
          if (!authenticated) {
            if (
              !verifyChallenge(
                hostId,
                phoneId,
                "fresh-nonce",
                value.signature,
                toHex(sign.publicKey),
              )
            ) {
              ws.close();
              return;
            }
            authenticated = true;
            bridge = new RemoteBridge(
              f.host,
              () => [workspace],
              (value) => {
                void channel.send(JSON.stringify(value));
              },
            );
            void channel.send(JSON.stringify({ type: "authenticated" }));
            return;
          }
          void bridge!.receive(value);
        },
      }).then((value) => {
        channel = value;
        return channel.send(
          JSON.stringify({ type: "challenge", nonce: "fresh-nonce" }),
        );
      });
      ws.on("close", () => bridge?.close());
    });
    const received: any[] = [];
    let ready!: () => void;
    const authenticated = new Promise<void>((resolve) => {
      ready = resolve;
    });
    const remote = new RemoteClient({
      cloud: {
        relay: async () => `ws://127.0.0.1:${(server.address() as any).port}`,
      } as any,
      host: { id: hostId, publicKey: exportPublicKey(box.publicKey) } as any,
      phoneId,
      secretKey: toHex(sign.secretKey),
      uuid: randomUUID,
      socket: (url) => {
        const ws = new WebSocket(url);
        ws.binaryType = "arraybuffer";
        return ws as any;
      },
      status: () => {},
      ready,
      snapshot: (value) => received.push(["snapshot", value.seq]),
      events: (value) => received.push(["events", value[0].seq]),
    });
    cleanup.push(() => remote.close());
    await remote.connect();
    await authenticated;
    await remote.request({
      method: "session.subscribe",
      params: { sessionId: f.id },
    });
    f.emit([
      {
        sessionId: f.id,
        hostEpoch: "epoch",
        seq: 12,
        event: { type: "message_delta", delta: "secret-conversation-text" },
      },
    ]);
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(received).toEqual([
      ["snapshot", 4],
      ["events", 12],
    ]);
    expect(wire.join("")).not.toContain("session.subscribe");
    remote.close();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(f.calls.some(([method]) => method === "abort")).toBe(false);
  }, 10000);
  it("uses Paseo channels to reject ciphertext tampering", async () => {
    let clientTransport!: Transport, serverTransport!: Transport;
    clientTransport = {
      send: (data) => {
        queueMicrotask(() =>
          serverTransport.onmessage?.({
            data,
            isBinary: typeof data !== "string",
          }),
        );
      },
      close: () => {},
      onmessage: null,
      onclose: null,
      onerror: null,
    };
    serverTransport = {
      ...clientTransport,
      send: (data) => {
        queueMicrotask(() =>
          clientTransport.onmessage?.({
            data,
            isBinary: typeof data !== "string",
          }),
        );
      },
    };
    const box = generateKeyPair();
    const received: string[] = [];
    const daemonPromise = createDaemonChannel(serverTransport, box, {
      onmessage: (raw) => received.push(String(raw)),
    });
    const client = await createClientChannel(
      clientTransport,
      exportPublicKey(box.publicKey),
    );
    const daemon = await daemonPromise;
    await new Promise((resolve) => setTimeout(resolve, 5));
    await client.send("sensitive task");
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(received).toEqual(["sensitive task"]);
    serverTransport.onmessage?.({
      data: new Uint8Array(64).buffer,
      isBinary: true,
    });
    expect(received).toEqual(["sensitive task"]);
    client.close();
    daemon.close();
  });
});
