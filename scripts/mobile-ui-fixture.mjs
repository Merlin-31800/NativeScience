// Browser-only UI fixture. HTTP responses and an encrypted peer are local;
// this exercises the shipping App/RemoteClient, not a real account or Host.
import { randomUUID } from "node:crypto";
import { createMobileFileFixture } from "./mobile-file-fixture.mjs";
import {
  createDaemonChannel,
  exportPublicKey,
  generateKeyPair,
} from "@getpaseo/relay/e2ee";

export async function installMobileUiFixture(
  page,
  localOrigin,
  { longHistory = false, files = false, createStream, sample=false } = {},
) {
  const fileFixture = files ? await createMobileFileFixture(page) : undefined;
  const box = generateKeyPair(),
    hostId = randomUUID(),
    workspace = sample ? "D:/QA/paseo" : fileFixture?.workspace || "D:/QA/mobile-project";
  let phone,
    peer,
    seq = 1,
    activeSession,
    heldTurn;
  const errors = [],
    calls = [],
    sessions = ["A", "B"].map((label) => ({
      id: randomUUID(),
      title: sample && label==="A"?"Add jitter to reconnect backoff":`会话 ${label}`,
      workspacePath: workspace,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      messageCount: 1,
      lastPrompt: `${label} 的历史任务`,
    }));
  const records = new Map(
    sessions.map((s) => [
      s.id,
      {
        ...s,
        messages: [
          {
            id: randomUUID(),
            role: "assistant",
            content: `${s.title} 的电脑历史回复`,
            timestamp: Date.now(),
          },
        ],
        runtime: { status: "idle", pendingApprovals: [] },
      },
    ]),
  );
  const host = {
    id: hostId,
    name: "本地测试电脑",
    kind: "computer",
    online: true,
    enabled: true,
    publicKey: exportPublicKey(box.publicKey),
    signingKey: "test-signing-key",
  };
  if (longHistory) {
    records.get(sessions[0].id).messages = Array.from(
      { length: 200 },
      (_, index) => ({
        id: `long-a-${index}`,
        role: index % 2 ? "assistant" : "user",
        content:
          index % 2
            ? `历史回复 ${index}：保留这一轮的正文和结果。\n\n这是本地界面测试数据，不执行真实任务。`
            : `**原样任务 ${index}**\n保留 * 与 _，不要把用户输入转成 Markdown。`,
        timestamp: Date.now() - (200 - index) * 60000,
      }),
    );
    const thread = records.get(sessions[0].id).messages;
    thread[196].content = "先帮我梳理一下这轮研究笔记。";
    thread[197].content = "可以把笔记分为三个部分，分别记录研究问题、筛选过程和最终结论。每个结论都附上论文页码，方便之后复查。";
    thread[198].content = "如果我想比较两篇论文的实验设计，应该先看什么？";
    thread[199].content = [
      "先看两篇论文**想回答的问题**。即使研究对象相同，测量方法和观察时间不同，也会影响结果的可比性。",
      "## 如何整理对照笔记",
      "1. **研究对象**。分别记下样本来源、纳入标准和样本量。\n2. **实验条件**。找出两篇论文各自的对照组，标出处理方式的区别。\n3. **结果指标**。核对单位、测量时间和统计方法。",
      "遇到论文中没有说明的细节，先标记为“未报告”，保留原文所在的页码。",
    ].join("\n\n");
    sessions[0].messageCount = 200;
  }
  const send = (value) => peer.send(JSON.stringify(value));
  const stream = createStream?.(records.get(sessions[0].id), send);
  const event = (sessionId, value) =>
    send({
      type: "events",
      batch: [{ sessionId, hostEpoch: "qa-epoch", seq: ++seq, event: value }],
    });
  let workspaceAvailable = true;
  let connections = 0;
  let holdLists = false;
  const heldLists = [];
  await page.route("**/*", async (route) => {
    const request = route.request(),
      url = new URL(request.url());
    if (url.origin === localOrigin) return route.continue();
    const headers = {
      "Access-Control-Allow-Origin": localOrigin,
      "Access-Control-Allow-Credentials": "true",
      "Access-Control-Allow-Headers":
        request.headers()["access-control-request-headers"] || "*",
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    };
    if (request.method() === "OPTIONS")
      return route.fulfill({ status: 204, headers });
    let result;
    if (url.pathname === "/api/auth/get-session")
      result = {
        user: {
          id: "qa-user",
          name: "QA",
          email: "qa@example.invalid",
          emailVerified: true,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        },
        session: {
          id: "qa-session",
          token: "local-fixture-only",
          userId: "qa-user",
          expiresAt: new Date(Date.now() + 86400000).toISOString(),
        },
      };
    else if (url.pathname === "/api/devices") {
      phone = request.postDataJSON();
      result = phone;
    } else if (url.pathname === "/api/hosts") result = [host];
    else if (url.pathname === `/api/hosts/${hostId}/requests`)
      result =
        request.method() === "GET" ? [{ phone, status: "approved" }] : {};
    else if (url.pathname === "/api/tickets")
      result = {
        ticket: "local-test-ticket",
        url: url.origin.replace(/^http/, "ws") + "/qa-relay",
      };
    else {
      errors.push(
        `Unexpected external request: ${request.method()} ${url.pathname}`,
      );
      return route.abort();
    }
    return route.fulfill({
      status: 200,
      headers,
      contentType: "application/json",
      body: JSON.stringify(result),
    });
  });
  await page.routeWebSocket("**/qa-relay*", (socket) => {
    connections++;
    const transport = {
      send: (data) =>
        socket.send(typeof data === "string" ? data : Buffer.from(data)),
      close: () => socket.close(),
      onmessage: null,
      onclose: null,
      onerror: null,
    };
    socket.onMessage((data) =>
      transport.onmessage?.({
        data: typeof data === "string" ? data : Uint8Array.from(data).buffer,
        isBinary: typeof data !== "string",
      }),
    );
    socket.onClose(() => transport.onclose?.(1000, "closed"));
    void createDaemonChannel(transport, box, {
      onmessage: (raw) => {
        const value = JSON.parse(
          typeof raw === "string" ? raw : new TextDecoder().decode(raw),
        );
        void (async () => {
          if (value.type === "authenticate") {
            await send({ type: "authenticated" });
            return;
          }
          calls.push(value.request);
          const { method, params } = value.request;
          let result;
          if (stream?.rpc[method]) {
            try {
              result = await stream.rpc[method](params);
              if (fileFixture && method === "capabilities.get") {
                result = { ...result, ...await fileFixture.request(method, params) };
              }
            } catch (error) {
              if (!error.code || error.code === "ERR_ASSERTION") throw error;
              await send({
                type: "response",
                id: value.id,
                error: { code: error.code, message: error.message },
              });
              return;
            }
          } else if (
            method === "capabilities.get" ||
            method.startsWith("file.") ||
            method.startsWith("git.")
          ) {
            try {
              // Map the demo alias only to the isolated test repository.
              result = await fileFixture.request(method,
                sample && params?.workspace === workspace
                  ? { ...params, workspace: fileFixture.workspace }
                  : params);
            } catch (error) {
              await send({
                type: "response",
                id: value.id,
                error: {
                  code: error.code || "FILE_ERROR",
                  message: error.message,
                },
              });
              return;
            }
          } else if (method === "model.list") result = { models: [] };
          else if (method === "workspace.list") result = workspaceAvailable ? [workspace] : [];
          else if (method === "session.list") {
            if (holdLists) {
              heldLists.push(value.id);
              return;
            }
            result = sessions;
          } else if (method === "session.subscribe") {
            activeSession = params.sessionId;
            if (connections > 1)
              records.get(activeSession).messages[0].content =
                `${records.get(activeSession).title} 重连后的历史回复`;
            result = {
              session: records.get(activeSession),
              hostEpoch: "qa-epoch",
              seq,
            };
          } else if (method === "turn.send") {
            heldTurn = { id: value.id, params };
            const record = records.get(params.sessionId),
              approval = {
                id: randomUUID(),
                toolCallId: randomUUID(),
                toolName: "本地测试命令",
                promptMessage: "这是本地界面夹具，不执行真实命令。",
                arguments: { command: "fixture-only" },
                timestamp: Date.now(),
              };
            record.runtime = {
              status: "awaiting_confirmation",
              pendingApprovals: [approval],
            };
            await event(params.sessionId, {
              type: "turn_started",
              runId: params.commandId,
              userMessageId: "user-" + params.commandId,
              assistantMessageId: "assistant-" + params.commandId,
              prompt: params.prompt,
              timestamp: Date.now(),
            });
            await event(params.sessionId, {
              type: "status_change",
              status: "awaiting_confirmation",
            });
            await event(params.sessionId, {
              type: "approval_required",
              request: approval,
            });
            return; // Keep admission reply in flight to exercise independent controls.
          } else if (method === "approval.respond") {
            const record = records.get(params.sessionId);
            record.runtime = { status: "completed", pendingApprovals: [] };
            await event(params.sessionId, {
              type: "approval_resolved",
              requestId: params.requestId,
              approved: params.approved,
            });
            await event(params.sessionId, {
              type: "message_delta",
              delta: "本地模拟审批已处理。",
            });
            await event(params.sessionId, {
              type: "status_change",
              status: "completed",
            });
            result = true;
          } else if (method === "turn.abort") {
            await event(params.sessionId, {
              type: "status_change",
              status: "idle",
            });
            result = true;
          } else throw new Error("Unexpected RPC " + method);
          await send({ type: "response", id: value.id, result });
        })().catch((error) => errors.push(String(error)));
      },
    })
      .then((channel) => {
        peer = channel;
        return send({ type: "challenge", nonce: "local-ui-nonce" });
      })
      .catch((error) => errors.push(String(error)));
  });
  return {
    stream,
    files: fileFixture,
    errors,
    calls,
    sessions,
    removeWorkspace() { workspaceAvailable = false; },
    get connections() {
      return connections;
    },
    holdLists: () => {
      holdLists = true;
    },
    releaseLists: async () => {
      holdLists = false;
      for (const id of heldLists.splice(0))
        await send({ type: "response", id, result: sessions });
    },
    appendTurn: async () => {
      const record = records.get(sessions[0].id),
        userMessageId = randomUUID(),
        assistantMessageId = randomUUID();
      record.messages.push(
        {
          id: userMessageId,
          role: "user",
          content: "浏览历史时的新任务",
          timestamp: Date.now(),
        },
        {
          id: assistantMessageId,
          role: "assistant",
          content: "浏览期间新到的完整回复",
          timestamp: Date.now(),
        },
      );
      await event(record.id, {
        type: "turn_started",
        runId: randomUUID(),
        userMessageId,
        assistantMessageId,
        prompt: "浏览历史时的新任务",
        timestamp: Date.now(),
      });
      await event(record.id, {
        type: "message_delta",
        delta: "浏览期间新到的完整回复",
      });
      await event(record.id, { type: "status_change", status: "completed" });
    },
    releaseTurn: async () => {
      await send({
        type: "response",
        id: heldTurn.id,
        result: { runId: heldTurn.params.commandId },
      });
    },
  };
}
