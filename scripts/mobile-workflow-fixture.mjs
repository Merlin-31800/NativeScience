// Actual workspace services and bridge. Only the account and Agent Host are local doubles.
import { build } from "esbuild";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  unlink,
  writeFile,
} from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { createMobileStream, status } from "./mobile-stream-fixture.mjs";

export async function workflowServices() {
  const root = resolve(import.meta.dirname, "..");
  const outfile = join(
    root,
    ".tmp",
    "mobile-workflow-" + randomUUID() + ".mjs",
  );
  await mkdir(dirname(outfile), { recursive: true });
  await build({
    stdin: {
      contents: [
        'export { RemoteBridge } from "./src/main/remote/RemoteBridge"',
        'export { RemoteTaskQueue } from "./src/main/remote/RemoteTaskQueue"',
        'export { loadImageInputs } from "./src/main/host/imageAttachmentUtils"',
        'export { phoneUploads } from "./src/main/remote/PhoneUploads"',
        'export { WorkspaceGitService } from "./src/main/remote/WorkspaceGitService"',
        'export { WorkspaceFileService } from "./src/main/remote/WorkspaceFileService"',
      ].join("\n"),
      resolveDir: root,
      loader: "ts",
    },
    outfile,
    bundle: true,
    platform: "node",
    format: "esm",
    packages: "external",
  });
  try {
    return await import(pathToFileURL(outfile).href);
  } finally {
    await unlink(outfile);
  }
}

export async function createWorkflowWorkspace(
  {
    RemoteBridge,
    RemoteTaskQueue,
    WorkspaceGitService,
    WorkspaceFileService,
    phoneUploads,
  },
  { legacy, live, previous, readOnly, nested } = {},
) {
  const parent = await realpath(tmpdir());
  const root = await mkdtemp(join(parent, "native-science-workflow-"));
  const workspace = join(root, "computer");
  const phone = join(root, "phone");
  const workspaceId = randomUUID();
  const projectId = randomUUID();
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)),
  );
  const git = (...args) =>
    execFileSync(
      "git",
      [
        "-c",
        "core.hooksPath=/dev/null",
        "-c",
        "core.fsmonitor=false",
        "-c",
        "commit.gpgSign=false",
        ...args,
      ],
      {
        cwd: workspace,
        env,
        windowsHide: true,
        encoding: "utf8",
        stdio: "pipe",
      },
    );
  const read = (name) => readFile(join(workspace, name), "utf8");
  const write = (name, content) => writeFile(join(workspace, name), content);
  const gitReader = new WorkspaceGitService(),
    fileReader = new WorkspaceFileService();
  let writable = !legacy && !readOnly,
    session,
    bridge,
    queue,
    model,
    deliver,
    lastRunId;
  const listeners = new Set();
  const turns = [];
  const guidance = [];
  const dispatched = [];
  const responses = new Map();
  const pending = new Set();
  async function settle() {
    // Git children keep Windows handles to their working directory until exit.
    while (pending.size) await Promise.allSettled([...pending]);
  }
  async function dispose() {
    queue?.close();
    await settle();
    bridge?.close();
    if (
      dirname(root) !== parent ||
      !basename(root).startsWith("native-science-workflow-") ||
      (await realpath(root)) !== root
    )
      throw new Error("Temporary repository path changed");
    await rm(root, { recursive: true, force: true, maxRetries: 6 });
  }
  const baseline =
    'export const cohort = "baseline";\nexport const sampleSize = 48;\n';
  const staging =
    'export const cohort = "followup";\nexport const sampleSize = 64;\n';
  try {
    await mkdir(workspace);
    if (live) await mkdir(phone);
    const showcase=nested && process.env.NEXUS_PASEO_DEMO==="1"
      ?(await import("./mobile-parity/store-workspace.mjs")).storeWorkspace:null;
    git("init", "-b", showcase?"fix/reconnect-jitter":"experiment");
    for (const [key, value] of [
      ["user.name", "Mobile QA"],
      ["user.email", "mobile-qa@example.invalid"],
      ["core.autocrlf", "false"],
      ["commit.gpgsign", "false"],
    ])
      git("config", "--local", key, value);
    await write("analysis.ts", baseline);
    await write("results.ts", baseline);
    await write("report.md", "# 样本分析\n\n结果待复核。\n");
    git("add", "--", "analysis.ts", "results.ts", "report.md");
    if(nested){
      await mkdir(join(workspace,"packages/client/src/connection"),{recursive:true});
      if(showcase)await showcase(write,false);
      else {
      await write("packages/client/src/daemon-client.ts",baseline);
      await write("CHANGELOG.md","# Changelog\n");
      }
      git("add","--","CHANGELOG.md","packages");
    }
    git("commit", "-m", "Initial fixture data");
    if(!showcase){
    const observations = Array.from(
      { length: 24 },
      (_, n) => "  { visit: " + (n + 1) + ", count: " + (44 + n) + " },",
    );
    await write(
      "results.ts",
      staging +
        "export const observations = [\n" +
        observations.join("\n") +
        "\n];\n",
    );
    git("add", "--", "results.ts");
    await write("analysis.ts", staging);
    await write("notes.md", "# 后续工作\n\n复核随访窗口及样本量。\n");
    }
    if(nested){
      if(showcase)await showcase(write,true);
      else {
      await write("packages/client/src/connection/reconnect-delay.test.ts","export const retryCases = [0,1,2];\n");
      await write("packages/client/src/connection/reconnect-delay.ts","export const delay = 400;\n");
      await write("packages/client/src/daemon-client.ts",staging);
      await write("CHANGELOG.md","# Changelog\n\n- Retry delay\n");
      }
      git("add","--","packages","CHANGELOG.md");
    }
    if (live) {
      await write("随访 记录.md", "# 随访记录\n\n仅供核对。\n");
      await write("raw.bin", Buffer.from([255, 254, 0, 1]));
    }
    const catalog = {
      hostId: randomUUID(),
      projects: [
        {
          id: projectId,
          name: "样本研究",
          root: workspace,
          projectKey: projectId,
          createdAt: Date.now(),
        },
      ],
      workspaces: [
        {
          id: workspaceId,
          name: "数据分析",
          projectId,
          path: workspace,
          createdAt: Date.now(),
          isolation: "local",
        },
      ],
      sessionWorkspaces: {},
    };
    const host = {
      ensureStarted: async () => {},
      subscribeEvents(fn) {
        listeners.add(fn);
        return () => listeners.delete(fn);
      },
      async call(method, p) {
        switch (method) {
          case "remote.capabilities":
            return {
              ...(live && {
                taskQueue: true,
                runGuard: true,
                sessionRevision: true,
                ...(!previous && { attachmentUpload: true, steer: true }),
              }),
              files: {
                readOnly: true,
                textLimit: 262144,
                imageLimit: 524288,
                pageSize: 200,
              },
              git: { readOnly: true, changeLimit: 500, diffLimit: 262144 },
            };
          case "workspace.catalog":
            return catalog;
          case "session.list":
            return [session];
          case "session.get":
            return session;
          case "remote.snapshot":
            if (model)
              return model.rpc["session.subscribe"]({ sessionId: p.id });
            return { session, hostEpoch: "qa-epoch", seq: 1 };
          case "remote.revision":
            return model.rpc["session.revision"](p);
          case "remote.queueState":
            return {
              hostEpoch: "qa-stream",
              runId: model.runId,
              lastRunId,
              lastFailed: false,
            };
          case "send": {
            assert.equal(p.sessionId, session.id);
            assert.equal(p.workspaceId, workspaceId);
            assert.equal(p.workspace, workspace);
            assert.ok(
              !model.runId,
              "A new task must not interrupt an active run",
            );
            if (p.queuePredecessor) {
              assert.deepEqual(p.queuePredecessor, {
                hostEpoch: "qa-stream",
                lastRunId,
              });
              dispatched.push(p);
            }
            turns.push(p);
            await model.publish(
              { ...model.begin(p.prompt), attachments: p.attachments },
              status("thinking"),
            );
            return { runId: model.runId };
          }
          case "remote.steer": {
            assert.equal(p.sessionId, session.id);
            assert.equal(p.workspaceId, workspaceId);
            if (!model.runId || model.runId !== p.expectedRunId)
              throw Object.assign(new Error("任务已切换"), {
                code: "STALE_RUN",
              });
            guidance.push(p);
            await model.publish({
              type: "turn_steered",
              runId: model.runId,
              assistantMessageId: model.assistant.id,
              commandId: p.commandId,
              prompt: p.prompt,
              attachments: p.attachments,
              timestamp: Date.now(),
            });
            return { runId: model.runId, commandId: p.commandId };
          }
          case "remote.file.read":
            return fileReader.read(p);
          case "remote.file.list":
            return fileReader.list(p);
          case "remote.git.status":
            return gitReader.status(p);
          case "remote.git.diff":
            return gitReader.diff(p);
          default:
            throw new Error("Unexpected workspace method " + method);
        }
      },
    };
    if (live) queue = new RemoteTaskQueue(host);
    bridge = new RemoteBridge(
      host,
      () => (legacy ? [workspace] : []),
      (reply) =>
        reply.type === "events"
          ? deliver(reply)
          : responses.set(reply.id, reply),
      legacy ? undefined : () => [workspaceId],
      legacy ? undefined : () => (writable ? [workspaceId] : []),
      queue && { queue, phoneId: randomUUID(), trusted: () => true },
    );
    const failures = [];
    const rpc = async (method, params) => {
      const id = randomUUID();
      const request = bridge.receive({
        id,
        version: 1,
        request: { method, params },
      });
      pending.add(request);
      try {
        await request;
      } finally {
        pending.delete(request);
      }
      const answer = responses.get(id);
      responses.delete(id);
      if (!answer) throw new Error("Host response missing for " + method);
      if (answer.error) {
        failures.push({ method, code: answer.error.code });
        throw Object.assign(new Error(answer.error.message), {
          code: answer.error.code,
        });
      }
      // An older desktop bridge can grant file writes and the task queue
      // without advertising either of the newer RPCs.
      if (previous && method === "capabilities.get") {
        delete answer.result.attachmentUpload;
        delete answer.result.steer;
      }
      return answer.result;
    };
    const createStream = (record, send) => {
      session = {
        ...record,
        workspacePath: workspace,
        ...(!legacy && { workspaceId }),
      };
      // Only the model is simulated. Live frames, snapshots, phone writes and
      // queue admissions all pass through the same bridge and workspace grants.
      deliver = send;
      if (live)
        model = createMobileStream(session, ({ batch }) => {
          for (const { runId, event } of batch)
            if (event.type === "status_change" && event.status === "completed")
              lastRunId = runId;
          for (const listener of listeners) listener(batch);
        });
      catalog.sessionWorkspaces[session.id] = workspaceId;
      const methods = [
        "capabilities.get",
        "workspace.catalog",
        "workspace.list",
        "session.list",
        "session.get",
        "session.subscribe",
        "session.unsubscribe",
        "session.revision",
        "attachment.upload",
        "attachment.cancel",
        "turn.send",
        "turn.steer",
        "turn.abort",
        "queue.list",
        "queue.update",
        "file.list",
        "file.read",
        "file.write",
        "git.status",
        "git.diff",
        "git.mutate",
      ];
      const handlers = Object.fromEntries(
        methods.map((method) => [method, (params) => rpc(method, params)]),
      );
      if (!model) return { rpc: handlers };
      return {
        get runId() {
          return model.runId;
        },
        get assistant() {
          return model.assistant;
        },
        get messages() {
          return session.messages;
        },
        begin: model.begin,
        publish: model.publish,
        miss: model.miss,
        holdNextSnapshot: model.holdNextSnapshot,
        rpc: handlers,
        dispatched,
        turns,
        guidance,
        state: () => rpc("queue.list", { sessionId: session.id, workspaceId }),
      };
    };
    return {
      workspaceId,
      workspace,
      phone,
      baseline,
      staging,
      git,
      read,
      write,
      dispose,
      settle,
      createStream,
      // Inspect only the test host's retained chunk buffer. A cancelled
      // transfer may leave a receipt but must hold no payload bytes.
      bufferedBytes(uploadId) {
        const transfer = phoneUploads(host).transfers.get(
          uploadId.toLowerCase(),
        );
        return transfer?.buffer?.byteLength ?? 0;
      },
      failures,
      revoke: () => {
        writable = false;
      },
    };
  } catch (error) {
    await dispose();
    throw error;
  }
}
