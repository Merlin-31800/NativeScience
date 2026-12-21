import { afterEach, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { execSync, spawn } from "node:child_process";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { WebSocketServer } from "ws";
import nacl from "tweetnacl";
import {
  createDaemonChannel,
  exportPublicKey,
  generateKeyPair,
  type Transport,
} from "@getpaseo/relay/e2ee";
import { DeviceProofVerifier } from "../apps/control/src/proof";
import {
  RemoteBridge,
  type RemoteHostClient,
} from "../src/main/remote/RemoteBridge";
import { toHex, verifyChallenge } from "../src/shared/remoteIdentity";
import { turnPage } from "../src/shared/turnPages";
import type { HostEventEnvelope } from "../src/shared/agentHostProtocol";
import {
  connectNativeScience,
  type NativeScienceUpdate,
} from "../src/sdk/native-science";

const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
});

async function fixture() {
  const box = generateKeyPair(),
    device = nacl.sign.keyPair();
  const token = randomUUID();
  const host = {
    id: randomUUID(),
    name: "computer",
    kind: "computer",
    enabled: true,
    online: true,
    publicKey: exportPublicKey(box.publicKey),
    signingKey: toHex(nacl.sign.keyPair().publicKey),
  };
  const phone = {
    id: randomUUID(),
    kind: "phone",
    signingKey: toHex(device.publicKey),
  };
  const proofs = new DeviceProofVerifier();
  let approved = true,
    shared = true,
    tickets = 0,
    authenticated = 0,
    requests = 0,
    drop = false;
  const server = createServer(async (req, res) => {
    requests++;
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk);
      const payload = chunks.length
        ? JSON.parse(Buffer.concat(chunks).toString())
        : undefined;
      const headers = new Headers(req.headers as Record<string, string>);
      if (
        headers.get("authorization") !== "Bearer " + token ||
        headers.get("x-nexus-device") !== phone.id
      )
        throw Error();
      proofs.verify(headers, phone.signingKey, req.method!, req.url!, payload);
      if (req.url === "/api/hosts") res.end(JSON.stringify([host]));
      else if (req.url === "/api/hosts/" + host.id + "/requests")
        res.end(
          JSON.stringify([
            { phone, status: approved ? "approved" : "revoked" },
          ]),
        );
      else if (
        approved &&
        req.url === "/api/tickets" &&
        payload.hostId === host.id &&
        payload.role === "client" &&
        payload.phoneId === phone.id
      ) {
        tickets++;
        res.end(
          JSON.stringify({
            url: origin.replace("http", "ws") + "/relay",
            ticket: "test-ticket",
          }),
        );
      } else throw Error();
    } catch {
      res.statusCode = 403;
      res.end(JSON.stringify({ error: "untrusted error " + token }));
    }
  });
  const sockets = new WebSocketServer({ server });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const origin =
    "http://127.0.0.1:" + (server.address() as { port: number }).port;
  cleanup.push(async () => {
    for (const ws of sockets.clients) ws.terminate();
    sockets.close();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const session = {
    id: "chat",
    workspaceId: "visible",
    workspacePath: tmpdir(),
    title: "test",
    messages: [
      { id: "m1", role: "user" as const, content: "first", timestamp: 1 },
      { id: "m2", role: "user" as const, content: "last", timestamp: 2 },
    ],
  };
  const calls: string[] = [],
    rpc: string[] = [];
  const listeners = new Set<(items: HostEventEnvelope[]) => void>();
  let epoch = "first",
    seq = 1;
  const endpoint: RemoteHostClient = {
    ensureStarted: async () => {},
    subscribeEvents(cb) {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    async call<T>(method: string, p: any): Promise<T> {
      calls.push(method);
      switch (method) {
        case "remote.capabilities":
          return { history: { turns: true, pageSize: 40 } } as T;
        case "workspace.catalog":
          return {
            hostId: host.id,
            projects: [{ id: "project", name: "sample" }],
            workspaces: ["visible", "hidden"].map((id) => ({
              id,
              path: tmpdir(),
              projectId: "project",
            })),
            sessionWorkspaces: { chat: "visible", private: "hidden" },
          } as T;
        case "session.list":
          return [
            session,
            { ...session, id: "private", workspaceId: "hidden" },
          ] as T;
        case "session.create":
          return { ...session, title: p.title, id: "new" } as T;
        case "remote.history":
          return turnPage(session, epoch, p) as T;
        case "remote.models":
          return { models: [] } as T;
        case "remote.snapshot":
          return { session, hostEpoch: epoch, seq } as T;
        case "send":
          return {
            runId: p.remoteCommandId,
            userMessageId: "u",
            assistantMessageId: "a",
            timestamp: 0,
          } as T;
        case "approval":
          return p.verdict.approved as T;
        case "abort":
          return true as T;
        default:
          throw Error("unknown fixture method");
      }
    },
  };
  sockets.on("connection", (ws, req) => {
    if (new URL(req.url!, origin).searchParams.get("ticket") !== "test-ticket")
      return ws.close();
    const transport: Transport = {
      send: (data) => ws.send(data),
      close: () => ws.close(),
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
    const nonce = randomUUID();
    let bridge: RemoteBridge | undefined;
    ws.on("close", () => {
      bridge?.close();
      transport.onclose?.(1000, "closed");
    });
    const peer = createDaemonChannel(transport, box, {
      onmessage: (raw) => {
        const message = JSON.parse(
          typeof raw === "string" ? raw : new TextDecoder().decode(raw),
        );
        const send = (reply: unknown) => {
          void peer
            .then((channel) => channel.send(JSON.stringify(reply)))
            .catch(() => {});
        };
        if (!bridge) {
          if (
            message.type !== "authenticate" ||
            !verifyChallenge(
              host.id,
              phone.id,
              nonce,
              message.signature,
              phone.signingKey,
            )
          )
            return ws.close();
          authenticated++;
          bridge = new RemoteBridge(
            endpoint,
            () => [],
            send,
            () => (shared ? ["visible"] : []),
          );
          send({ type: "authenticated" });
          return;
        }
        rpc.push(message.request.method);
        if (!drop) void bridge.receive(message);
      },
    });
    void peer
      .then((channel) =>
        channel.send(JSON.stringify({ type: "challenge", nonce })),
      )
      .catch(() => {});
  });
  const credentials = {
    origin,
    token,
    deviceId: phone.id,
    signingKey: toHex(device.secretKey),
    hostId: host.id,
    hostPublicKey: host.publicKey,
  };
  return {
    credentials,
    calls,
    rpc,
    listeners,
    env: {
      NATIVE_SCIENCE_ORIGIN: origin,
      NATIVE_SCIENCE_TOKEN: token,
      NATIVE_SCIENCE_DEVICE_ID: phone.id,
      NATIVE_SCIENCE_SIGNING_KEY: credentials.signingKey,
      NATIVE_SCIENCE_HOST_ID: host.id,
      NATIVE_SCIENCE_HOST_PUBLIC_KEY: host.publicKey,
    },
    get stats() {
      return { requests, tickets, authenticated };
    },
    revoke() {
      approved = false;
    },
    unshare() {
      shared = false;
    },
    drop() {
      drop = true;
    },
    sensitiveHistory() {
      session.messages[0].content = token + " " + credentials.signingKey;
    },
    restart() {
      epoch = "second";
      seq = 1;
      for (const ws of sockets.clients) ws.terminate();
    },
    publish(previous = seq) {
      const item: HostEventEnvelope = {
        hostEpoch: epoch,
        seq: ++seq,
        prevSeq: previous,
        sessionId: "chat",
        event: { type: "message_delta", delta: "new" },
      };
      for (const cb of listeners) cb([item]);
    },
  };
}

// Resolve npm's bun.cmd shim once. The actual CLI args never pass through a shell.
const bun = execSync('bun --no-env-file -e "console.log(process.execPath)"', {
  encoding: "utf8",
  windowsHide: true,
}).trim();
function cli(args: string[], env: Record<string, string> = {}, stdin = "") {
  return new Promise<{ code: number | null; stdout: string; stderr: string }>(
    (resolve, reject) => {
      const proc = spawn(
        bun,
        ["--no-env-file", "./bin/native-science.mjs", ...args],
        {
          windowsHide: true,
          env: {
            PATH: process.env.PATH,
            SystemRoot: process.env.SystemRoot,
            ...env,
          },
        },
      );
      let stdout = "",
        stderr = "";
      proc.stdout.on("data", (data) => (stdout += data));
      proc.stderr.on("data", (data) => (stderr += data));
      proc.on("error", reject);
      proc.on("close", (code) => resolve({ code, stdout, stderr }));
      proc.stdin.end(stdin);
    },
  );
}

it("prints help without credentials, rejects missing identity and unsupported arguments before connecting", async () => {
  expect(await cli(["--help"])).toMatchObject({
    code: 0,
    stdout: expect.stringContaining("workspaces"),
  });
  expect(await cli(["workspaces"])).toMatchObject({
    code: 3,
    stdout: "",
    stderr: expect.stringContaining("CREDENTIALS_REQUIRED"),
  });
  expect(await cli(["abort", "chat"])).toMatchObject({ code: 2, stdout: "" });
  expect(await cli(["mcp"])).toMatchObject({ code: 2, stdout: "" });
});

it("binds the paired host, requires a valid signed account and rejects revoked access before RPC", async () => {
  const f = await fixture();
  await expect(
    connectNativeScience({
      ...f.credentials,
      origin: "http://example.invalid",
    }),
  ).rejects.toMatchObject({ code: "CREDENTIALS_REQUIRED" });
  expect(f.stats.requests).toBe(0);
  await expect(
    connectNativeScience({
      ...f.credentials,
      hostPublicKey: exportPublicKey(generateKeyPair().publicKey),
    }),
  ).rejects.toMatchObject({ code: "HOST_KEY_MISMATCH" });
  await expect(
    connectNativeScience({ ...f.credentials, token: "wrong" }),
  ).rejects.toMatchObject({ code: "FORBIDDEN" });
  const denied = await cli(["workspaces"], {
    ...f.env,
    NATIVE_SCIENCE_TOKEN: "invalid",
  });
  expect(denied).toEqual({
    code: 3,
    stdout: "",
    stderr: expect.stringMatching(/^\{"error":\{"code":"FORBIDDEN"\}\}\s*$/),
  });
  f.revoke();
  const result = await cli(["workspaces"], f.env);
  expect(result).toMatchObject({
    code: 3,
    stdout: "",
    stderr: expect.stringContaining("FORBIDDEN"),
  });
  expect(result.stderr).not.toContain(f.credentials.signingKey);
  expect(result.stderr).not.toContain(f.credentials.token);
  expect(f.stats.authenticated).toBe(0);
});

it("uses the existing host, scoped catalog and paged history without subscribing, validates writes and closes twice", async () => {
  const f = await fixture();
  const sdk = await connectNativeScience(f.credentials);
  cleanup.push(() => sdk.close());
  expect((await sdk.catalog()).workspaces.map((w) => w.id)).toEqual([
    "visible",
  ]);
  expect((await sdk.sessions("visible")).map((s) => s.id)).toEqual(["chat"]);
  await expect(sdk.sessions("hidden")).rejects.toMatchObject({
    code: "FORBIDDEN",
  });
  expect(
    (await sdk.history("visible", "chat")).messages.map((m) => m.content),
  ).toEqual(["first", "last"]);
  expect(
    (await sdk.history("visible", "chat", { hostEpoch: "first", before: "m2" }))
      .messages,
  ).toHaveLength(1);
  expect((await sdk.create("visible", "created")).title).toBe("created");
  expect(await sdk.models()).toEqual({ models: [] });
  const id = randomUUID();
  await expect(sdk.send("visible", "chat", " ", id)).rejects.toMatchObject({
    code: "INVALID_REQUEST",
  });
  await expect(
    sdk.send("visible", "chat", "test", "invalid"),
  ).rejects.toMatchObject({ code: "INVALID_REQUEST" });
  await expect(sdk.abort("visible", "private")).rejects.toMatchObject({
    code: "FORBIDDEN",
  });
  expect(f.calls).not.toContain("abort");
  expect((await sdk.send("visible", "chat", "test", id)).runId).toBe(id);
  expect(await sdk.respond("visible", "chat", "pending", false)).toBe(false);
  expect(await sdk.abort("visible", "chat")).toBe(true);
  expect(f.calls.filter((m) => m === "send")).toHaveLength(1);
  expect(f.rpc).not.toContain("session.subscribe");
  expect(f.stats).toMatchObject({ tickets: 1, authenticated: 1 });
  sdk.close();
  sdk.close();
  await expect(sdk.catalog()).rejects.toMatchObject({ code: "CLOSED" });
  await vi.waitFor(() => expect(f.listeners.size).toBe(0));
});

it("fans out one authenticated stream, recovers a gap and host restart, and unsubscribes independently", async () => {
  const f = await fixture();
  const sdk = await connectNativeScience(f.credentials);
  cleanup.push(() => sdk.close());
  const a: NativeScienceUpdate[] = [],
    b: NativeScienceUpdate[] = [];
  const [offA, offB] = await Promise.all([
    sdk.subscribe("visible", "chat", (item) => a.push(item)),
    sdk.subscribe("visible", "chat", (item) => b.push(item)),
  ]);
  expect(f.rpc.filter((r) => r === "session.subscribe")).toHaveLength(1);
  f.publish();
  await vi.waitFor(() =>
    expect(a.map((i) => i.type)).toEqual(["snapshot", "event"]),
  );
  expect(b).toEqual(a);
  await offA();
  await offA();
  f.publish(0);
  await vi.waitFor(() =>
    expect(b.map((i) => i.type)).toEqual(["snapshot", "event", "snapshot"]),
  );
  expect(a).toHaveLength(2);
  f.restart();
  await vi.waitFor(
    () =>
      expect(b.at(-1)).toMatchObject({
        type: "snapshot",
        value: { hostEpoch: "second" },
      }),
    { timeout: 4000 },
  );
  await offB();
  expect(f.rpc.filter((r) => r === "session.unsubscribe")).toHaveLength(1);
  expect(f.stats.authenticated).toBe(2);
});

it("times out uncertain sends without retry or implicit abort", async () => {
  const f = await fixture();
  const sdk = await connectNativeScience(f.credentials, {
    requestTimeoutMs: 100,
  });
  cleanup.push(() => sdk.close());
  f.drop();
  await expect(
    sdk.send("visible", "chat", "one", randomUUID()),
  ).rejects.toMatchObject({ code: "TIMEOUT" });
  expect(f.rpc.filter((r) => r === "turn.send")).toHaveLength(1);
  expect(f.rpc).not.toContain("turn.abort");
});

it("runs the Bun entry against the same encrypted bridge and never prints credentials", async () => {
  const f = await fixture();
  const command = randomUUID();
  const result = await cli(
    ["send", "visible", "chat", command],
    f.env,
    "hello",
  );
  expect(result).toMatchObject({ code: 0, stderr: "" });
  expect(JSON.parse(result.stdout)).toMatchObject({ runId: command });
  expect(result.stdout).not.toContain(f.credentials.signingKey);
  expect(result.stdout).not.toContain(f.credentials.token);
  expect((await cli(["sessions", "hidden"], f.env)).code).toBe(3);
  expect((await cli(["abort", "visible", "chat"], f.env)).code).toBe(0);
  expect(f.calls.filter((r) => r === "send" || r === "abort")).toEqual([
    "send",
    "abort",
  ]);
  f.sensitiveHistory();
  const history = await cli(["history", "visible", "chat"], f.env);
  expect(JSON.parse(history.stdout).messages[0].content).toBe(
    "[REDACTED] [REDACTED]",
  );
  expect(
    (await cli(["history", "visible", "chat", "before", "first", "m2"], f.env))
      .code,
  ).toBe(0);
  expect((await cli(["status"], f.env)).code).toBe(0);
  expect(
    (await cli(["respond", "visible", "chat", "pending", "invalid"], f.env))
      .code,
  ).toBe(2);
  expect(
    (
      await cli(["respond", "visible", "chat", "pending", "approve"], f.env)
    ).stdout.trim(),
  ).toBe("true");
});

it.each(["read", "operate", "full"] as const)(
  "exposes only the selected %s tool set over MCP stdio",
  async (access) => {
    const { Client } = await import(
      "@modelcontextprotocol/sdk/client/index.js"
    );
    const { StdioClientTransport } = await import(
      "@modelcontextprotocol/sdk/client/stdio.js"
    );
    const f = await fixture();
    const client = new Client({ name: "native-science-test", version: "1" });
    const transport = new StdioClientTransport({
      command: bun,
      args: ["--no-env-file", "./bin/native-science.mjs", "mcp"],
      env: { ...f.env, NATIVE_SCIENCE_MCP_ACCESS: access },
      stderr: "pipe",
    });
    cleanup.push(async () => {
      await client.close();
    });
    await client.connect(transport, { timeout: 6000 });
    const names = (await client.listTools()).tools
      .map((item) => item.name)
      .sort();
    expect(names).toEqual(
      [
        "workspaces",
        "sessions",
        "history",
        "models",
        ...(access !== "read" ? ["create", "send", "abort"] : []),
        ...(access === "full" ? ["respond"] : []),
      ].sort(),
    );
    const result = await client.callTool({
      name: "sessions",
      arguments: { workspaceId: "visible" },
    });
    expect(result.content).toMatchObject([
      { type: "text", text: expect.stringContaining("chat") },
    ]);
    const refusal = await client.callTool({
      name: "sessions",
      arguments: { workspaceId: "hidden" },
    });
    expect(refusal.isError).toBe(true);
    if (access === "read") {
      const denied = await client.callTool({
        name: "abort",
        arguments: { workspaceId: "visible", sessionId: "chat" },
      });
      expect(denied.isError).toBe(true);
      expect(f.calls).not.toContain("abort");
    } else {
      const invalid = await client.callTool({
        name: "send",
        arguments: {
          workspaceId: "visible",
          sessionId: "chat",
          commandId: randomUUID(),
          prompt: "test",
          asAgent: true,
        },
      });
      expect(invalid.isError).toBe(true);
      expect(f.calls).not.toContain("send");
      const cancel = await client.callTool({
        name: "abort",
        arguments: { workspaceId: "visible", sessionId: "chat" },
      });
      expect(cancel.isError).not.toBe(true);
      expect(f.calls).toContain("abort");
    }
    f.unshare();
    const revoked = await client.callTool({
      name: "history",
      arguments: { workspaceId: "visible", sessionId: "chat" },
    });
    expect(revoked.isError).toBe(true);
    expect(f.calls).not.toContain("remote.history");
    await client.close();
    await vi.waitFor(() => expect(f.listeners.size).toBe(0));
  },
);
