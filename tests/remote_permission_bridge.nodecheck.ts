import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { RemoteBridge } from "../src/main/remote/RemoteBridge";
import {
  permittedRemoteModes,
  remoteEnvelopeSchema,
  type RemoteReply,
} from "../src/shared/remoteProtocol";
import { MobileDraftStore } from "../apps/mobile/src/MobileDraftStore";
import type { PermissionMode } from "../src/shared/types";

const modes = ["plan", "ask", "guarded", "bypass"] as const;
const prompt = "review";
const request = (extra: object = {}) => ({
  version: 1,
  id: randomUUID(),
  request: {
    method: "turn.send",
    params: { sessionId: "s", commandId: randomUUID(), prompt, ...extra },
  },
});
function mockBridge(options?: {
  legacy?: boolean;
  revoked?: boolean;
  permission?: PermissionMode;
}) {
  const sent: unknown[] = [];
  let granted = true;
  let reply: RemoteReply | undefined;
  const bridge = new RemoteBridge(
    {
      ensureStarted: async () => {},
      subscribeEvents: () => () => {},
      async call<T>(method: string, params: unknown) {
        if (method === "session.get")
          return { id: "s", workspacePath: process.cwd() } as T;
        if (method === "remote.capabilities") {
          if (options?.revoked) granted = false;
          const ceiling = options?.permission ?? "bypass";
          return (
            options?.legacy
              ? {}
              : {
                  permissionModes: modes.slice(0, modes.indexOf(ceiling) + 1),
                  desktopPermissionMode: ceiling,
                }
          ) as T;
        }
        if (method === "send") {
          sent.push(params);
          return true as T;
        }
        throw Error("Unexpected host method " + method);
      },
    },
    () => (granted ? [process.cwd()] : []),
    (r) => {
      reply = r;
    },
  );
  return {
    sent,
    async send(extra: object) {
      await bridge.receive(request(extra));
      return reply;
    },
  };
}
describe("phone permission contract", () => {
  it("keeps legacy sends intact and only accepts the supported permission field", async () => {
    for (const permissionMode of modes)
      expect(
        remoteEnvelopeSchema.safeParse(request({ permissionMode })).success,
      ).toBe(true);
    for (const injected of [
      { permissionMode: "auto" },
      { permissionMode: "bypassPermissions" },
      { permissionMode: null },
      { remotePermissionMode: "bypass" },
      { writeAccess: "allow" },
      { permissionMode: "guarded", approvalPolicy: "never" },
    ])
      expect(remoteEnvelopeSchema.safeParse(request(injected)).success).toBe(
        false,
      );
    const legacy = mockBridge({ legacy: true });
    await legacy.send({});
    expect(legacy.sent).toHaveLength(1);
    expect(legacy.sent[0]).not.toHaveProperty("remotePermissionMode");
  });
  it("maps the desktop ceiling monotonically and exposes no options for unknown modes", () => {
    modes.forEach((ceiling, index) =>
      expect(permittedRemoteModes(ceiling)).toEqual(modes.slice(0, index + 1)),
    );
    expect(permittedRemoteModes("unknown" as PermissionMode)).toEqual([]);
  });
  it.each(modes)(
    "keeps %s distinct from unattended job privileges",
    async (permissionMode) => {
      const remote = mockBridge();
      expect(await remote.send({ permissionMode })).toMatchObject({
        result: true,
      });
      expect(remote.sent).toHaveLength(1);
      expect(remote.sent[0]).toMatchObject({
        sessionId: "s",
        workspace: process.cwd(),
        remotePermissionMode: permissionMode,
      });
      expect(remote.sent[0]).not.toHaveProperty("permissionMode");
    },
  );
  it("rejects unsupported hosts and checks grants again before submission", async () => {
    const legacy = mockBridge({ legacy: true });
    expect(await legacy.send({ permissionMode: "plan" })).toMatchObject({
      error: { code: "PERMISSION_MODE_UNAVAILABLE" },
    });
    expect(legacy.sent).toHaveLength(0);
    const revoked = mockBridge({ revoked: true });
    expect(await revoked.send({ permissionMode: "ask" })).toMatchObject({
      error: { code: "FORBIDDEN" },
    });
    expect(revoked.sent).toHaveLength(0);
  });
  it("keeps the selected mode local to one host, workspace and session, retaining only pending requests across restarts", async () => {
    let value: string | null = null;
    const make = () =>
      new MobileDraftStore(
        {
          getItemAsync: async () => value,
          setItemAsync: async (_key, text) => {
            value = text;
          },
        },
        "modes",
      );
    const drafts = make();
    drafts.setPermission("h", "s", "plan", "w");
    expect(drafts.permissionFor("h", "s", "w")).toBe("plan");
    expect(drafts.permissionFor("h", "b", "w")).toBeUndefined();
    expect(drafts.permissionFor("h", "s", "other")).toBeUndefined();
    expect(drafts.permissionFor("other", "s", "w")).toBeUndefined();
    const command = {
      hostId: "h",
      workspaceKey: "w",
      sessionId: "s",
      prompt,
      commandId: randomUUID(),
      permissionMode: "plan" as const,
    };
    await drafts.prepare(command);
    const restored = make();
    await restored.hydrate();
    const retry = await restored.prepare({
      ...command,
      commandId: randomUUID(),
      permissionMode: "bypass",
    });
    expect(retry).toEqual(command);
    expect(restored.permissionFor("h", "s", "w")).toBeUndefined();
    await restored.complete(retry, true);
    expect(restored.permissionFor("h", "s", "w")).toBe("plan");
    expect(restored.draft("h", "s", "w")).toBe(prompt);
    await drafts.complete(command, true);
    expect(drafts.draft("h", "s", "w")).toBe(prompt);
    expect(drafts.permissionFor("h", "s", "w")).toBe("plan");
    drafts.setPermission("h", "s", undefined, "w");
    expect(drafts.permissionFor("h", "s", "w")).toBeUndefined();
  });
});
