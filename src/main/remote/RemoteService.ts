import { safeStorage } from "electron";
import { readFile, mkdir } from "node:fs/promises";
import { dirname, isAbsolute } from "node:path";
import { hostname } from "node:os";
import { randomUUID, randomBytes } from "node:crypto";
import WebSocket from "ws";
import nacl from "tweetnacl";
import {
  createDaemonChannel,
  generateKeyPair,
  exportPublicKey,
  exportSecretKey,
  importPublicKey,
  importSecretKey,
  type Transport,
  type EncryptedChannel,
} from "@getpaseo/relay/e2ee";
import { RemoteCloud } from "../../shared/remoteCloud";
import {
  comparisonCode,
  toHex,
  verifyChallenge,
  deviceProof,
} from "../../shared/remoteIdentity";
import {
  remoteSessionScopeSchema,
  type AccessRequest,
  type RemoteDevice,
  type RemoteReply,
  type RemoteStatus,
} from "../../shared/remoteProtocol";
import { replaceDurably } from "../session/durableFile";
import { RemoteBridge, type RemoteHostClient } from "./RemoteBridge";
import { RemoteTaskQueue } from "./RemoteTaskQueue";
import { encodeRemoteReply, RELAY_MAX_PAYLOAD } from "./remoteReply";

const workspaceIdSchema = remoteSessionScopeSchema.shape.workspaceId.unwrap();

interface State {
  device: RemoteDevice;
  boxSecret: string;
  signSecret: string;
  token?: string;
  email?: string;
  enabled: boolean;
  // Vaults from path-only clients have no workspaceIds. Never derive paths
  // from an ID grant, since two local workspaces may share one directory.
  workspaces: string[];
  workspaceIds?: string[];
  writableWorkspaceIds?: string[];
  trusted: Record<string, string>;
}
export function nodeTransport(ws: WebSocket): Transport {
  const transport: Transport = {
    send: (data) => {
      if (
        ws.readyState !== WebSocket.OPEN ||
        ws.bufferedAmount > 4 * 1024 * 1024
      )
        throw new Error("Transport unavailable");
      ws.send(data);
    },
    close: (code, reason) => ws.close(code, reason),
    onmessage: null,
    onclose: null,
    onerror: null,
  };
  ws.on("message", (data, isBinary) =>
    transport.onmessage?.({
      data: isBinary ? Uint8Array.from(data as Buffer).buffer : data.toString(),
      isBinary,
    }),
  );
  ws.on("close", (code, reason) =>
    transport.onclose?.(code, reason.toString()),
  );
  ws.on("error", () => transport.onerror?.(new Error("连接失败")));
  return transport;
}
/** Host-owned acts_for lookup for remote-ws audience decisions. */
export type RemoteActsForResolver = (
  sessionId?: string,
) => string | null | undefined;

export interface RemoteActsForStore {
  getActsFor(sessionId: string): { actsFor?: unknown } | null | undefined;
}

/**
 * Wave 6A B-INDEX-W6 (C4): adapt the host-owned `bot_conversation_acts_for`
 * store to the RemoteBridge resolver contract. `getActsFor` returns a binding
 * record (`{ actsFor }`); missing rows, malformed values and lookup errors all
 * resolve to `null` (fail-closed on the bridge side — never default to owner).
 */
export function resolveRemoteActsFor(
  store: RemoteActsForStore | null | undefined,
  sessionId?: string,
): string | null {
  try {
    if (!store || typeof store.getActsFor !== "function") return null;
    if (typeof sessionId !== "string" || !sessionId.trim()) return null;
    const row = store.getActsFor(sessionId);
    if (!row) return null;
    const value = typeof row.actsFor === "string" ? row.actsFor.trim() : "";
    return value || null;
  } catch {
    return null;
  }
}

/** Per-phone RemoteBridge device options (mirrors RemoteService.connectPhone). */
export interface RemotePhoneBridgeDevice {
  queue: RemoteTaskQueue;
  phoneId: string;
  queueWritableWorkspaceIds?(): string[];
  trusted(): boolean;
}

/**
 * Builds the per-phone RemoteBridge with the host acts_for resolver passed as
 * the bridge's `rpc` option (RemoteBridge constructor arg #7, after `device`).
 * Exported so wiring tests can exercise the real bridge + resolver at runtime.
 */
export function createRemoteBridgeForPhone(
  host: RemoteHostClient,
  grants: {
    workspaces: () => string[];
    workspaceIds: () => string[];
    writableWorkspaceIds: () => string[];
  },
  send: (reply: RemoteReply) => void,
  device: RemotePhoneBridgeDevice,
  resolveActsFor?: RemoteActsForResolver,
): RemoteBridge {
  return new RemoteBridge(
    host,
    grants.workspaces,
    send,
    grants.workspaceIds,
    grants.writableWorkspaceIds,
    device,
    { resolveActsFor },
  );
}

export class RemoteService {
  private readonly taskQueue: RemoteTaskQueue;
  private state!: State;
  private cloud: RemoteCloud;
  private requests: AccessRequest[] = [];
  private control?: WebSocket;
  private links = new Map<string, { ws: WebSocket; bridge?: RemoteBridge }>();
  private opening = new Map<string, symbol>();
  private timer?: ReturnType<typeof setInterval>;
  private writing: Promise<void> = Promise.resolve();
  private polling = false;
  private error?: string;
  private generation = 0;
  private workspaceRevision = 0;
  private deviceRevision = 0;
  private changingPermissions?: string;
  private stopped = false;
  constructor(
    private origin: string,
    private file: string,
    private host: RemoteHostClient,
    private currentWorkspace: () => string,
    private changed: () => void,
    /** Optional host-owned acts_for resolver (5-arg callers keep legacy behavior). */
    private resolveActsFor?: RemoteActsForResolver,
  ) {
    this.taskQueue = new RemoteTaskQueue(host);
    this.cloud = new RemoteCloud(
      origin,
      (): Record<string, string> =>
        this.state.token ? { Authorization: `Bearer ${this.state.token}` } : {},
      (method, path, body) =>
        deviceProof(
          this.state.device.id,
          this.state.signSecret,
          method,
          path,
          body,
          randomUUID(),
        ),
    );
  }
  /** Read-only accessor for wiring tests: the host acts_for resolver handed to phone bridges. */
  getActsForResolver(): RemoteActsForResolver | undefined {
    return this.resolveActsFor;
  }
  private fresh(): State {
    const box = generateKeyPair(),
      sign = nacl.sign.keyPair();
    return {
      device: {
        id: randomUUID(),
        name: hostname(),
        kind: "computer",
        publicKey: exportPublicKey(box.publicKey),
        signingKey: toHex(sign.publicKey),
      },
      boxSecret: exportSecretKey(box.secretKey),
      signSecret: toHex(sign.secretKey),
      enabled: false,
      trusted: {},
      workspaces: [],
      workspaceIds: [],
      writableWorkspaceIds: [],
    };
  }
  async init(): Promise<void> {
    if (
      !safeStorage.isEncryptionAvailable() ||
      (process.platform === "linux" &&
        safeStorage.getSelectedStorageBackend() === "basic_text")
    )
      throw new Error("系统安全存储不可用，远程访问未启动");
    try {
      this.state = JSON.parse(
        safeStorage.decryptString(
          Buffer.from(await readFile(this.file, "utf-8"), "base64"),
        ),
      );
      // Never let a stale write permission reactivate if a previously
      // removed workspace is granted read access again.
      this.state.writableWorkspaceIds = this.writableIds();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT")
        throw new Error("远程凭据无法解密，请恢复系统凭据存储");
      this.state = this.fresh();
      await this.save();
    }
    this.timer = setInterval(() => {
      void this.tick();
    }, 10000);
    await this.tick();
  }
  private writableIds(): string[] {
    const { writableWorkspaceIds, workspaceIds } = this.state ?? {};
    if (!Array.isArray(writableWorkspaceIds) || !Array.isArray(workspaceIds))
      return [];
    return [
      ...new Set(
        writableWorkspaceIds.filter(
          (id) =>
            workspaceIdSchema.safeParse(id).success &&
            workspaceIds.includes(id),
        ),
      ),
    ];
  }
  private async persist(state: State): Promise<void> {
    if (!safeStorage.isEncryptionAvailable())
      throw new Error("系统安全存储不可用");
    const content = JSON.stringify(state);
    await mkdir(dirname(this.file), { recursive: true });
    // replaceDurably accepts text; base64 wraps the encrypted OS-owned blob.
    await replaceDurably(
      this.file,
      safeStorage.encryptString(content).toString("base64"),
    );
  }
  private save(grant?: { id: string; revision: number }): Promise<void> {
    this.writing = this.writing
      .catch(() => undefined)
      .then(async () => {
        if (!grant) return this.persist(this.state);
        // Expose a new capability only after the vault commit succeeds.
        // A newer revocation wins even while the atomic replace is pending.
        const current = () =>
          this.workspaceRevision === grant.revision &&
          this.state.workspaceIds?.includes(grant.id);
        if (!current()) throw new Error("工作区权限已变更，请重试");
        const writableWorkspaceIds = [...this.writableIds(), grant.id];
        await this.persist({ ...this.state, writableWorkspaceIds });
        if (!current()) {
          await this.persist(this.state);
          throw new Error("工作区权限已变更，请重试");
        }
        this.state.writableWorkspaceIds = writableWorkspaceIds;
      });
    return this.writing;
  }
  status(): RemoteStatus {
    return {
      configured: true,
      enabled: this.state?.enabled ?? false,
      connected: this.control?.readyState === WebSocket.OPEN,
      email: this.state?.email,
      error: this.error,
      host: this.state?.device,
      workspaces: [...(this.state?.workspaces ?? [])],
      workspaceIds: [...(this.state?.workspaceIds ?? [])],
      writableWorkspaceIds: this.writableIds(),
      requests: this.requests.map((request) => ({
        ...request,
        code: comparisonCode(
          this.state.device.id,
          this.state.device.publicKey,
          request.phone.id,
          request.phone.signingKey,
        ),
      })),
    };
  }
  async login(input: { email: string; password: string }): Promise<void> {
    const response = await fetch(this.origin + "/api/auth/sign-in/email", {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: this.origin },
      body: JSON.stringify(input),
      signal: AbortSignal.timeout(15000),
    });
    const value = (await response.json()) as any;
    if (!response.ok)
      throw new Error(value.message ?? "登录失败，请确认邮箱已验证");
    const token = response.headers.get("set-auth-token");
    if (!token || !value.user?.emailVerified)
      throw new Error("登录未完成，请先验证邮箱");
    this.taskQueue.clear();
    this.disconnect();
    this.state.token = token;
    this.state.email = value.user.email;
    await this.cloud.register(this.state.device);
    await this.save();
    await this.tick();
  }
  async register(input: {
    email: string;
    password: string;
    name: string;
  }): Promise<void> {
    await this.cloud.request("/api/auth/sign-up/email", "POST", {
      ...input,
      callbackURL: this.origin + "/verified",
    });
  }
  async recover(email: string): Promise<void> {
    await this.cloud.request("/api/auth/request-password-reset", "POST", {
      email,
      redirectTo: this.origin + "/reset-password",
    });
  }
  async logout(): Promise<void> {
    this.taskQueue.clear();
    this.disconnect();
    if (this.state.token) {
      await this.cloud
        .heartbeat(this.state.device.id, false)
        .catch(() => undefined);
      await this.cloud
        .request("/api/auth/sign-out", "POST", {})
        .catch(() => undefined);
    }
    this.state = this.fresh();
    this.requests = [];
    await this.save();
    this.changed();
  }
  async enable(enabled: boolean): Promise<void> {
    if (!this.state.token) throw new Error("请先登录");
    if (
      enabled &&
      !this.state.workspaces.length &&
      !this.state.workspaceIds?.length
    )
      throw new Error("请先开放当前工作区");
    this.state.enabled = enabled;
    if (!enabled) this.disconnect();
    await this.save();
    await this.cloud.heartbeat(this.state.device.id, enabled);
    await this.tick();
    this.changed();
  }
  async exposeCurrentWorkspace(
    expose: boolean,
    workspaceId?: string,
  ): Promise<void> {
    const revision = ++this.workspaceRevision;
    const field = workspaceId === undefined ? "workspaces" : "workspaceIds";
    const target =
      workspaceId === undefined ? this.currentWorkspace() : workspaceId;
    if (!target) throw new Error("工作区不存在");
    const granted = this.state[field] ?? [];
    if (granted.includes(target) === expose) {
      // A failed revoke remains in force in memory. Retrying must also remove
      // the previously saved grant so it cannot reappear on the next launch.
      if (!expose) await this.save();
      return;
    }
    // Removal must remain possible with the Host offline or the folder gone.
    if (expose && workspaceId !== undefined) {
      await this.host.ensureStarted();
      // The Host checks the workspace, its project and the checkout. Resolve
      // the path solely to verify availability; only the ID is authorized.
      const path = await this.host.call<string>("workspace.path", {
        id: target,
      });
      if (!path || !isAbsolute(path)) throw new Error("工作区不可用");
      if (revision !== this.workspaceRevision)
        throw new Error("工作区权限已变更，请重试");
    }
    const next = expose
      ? [...granted, target]
      : granted.filter((item) => item !== target);
    this.state[field] = next;
    if (!expose && workspaceId !== undefined)
      this.state.writableWorkspaceIds = this.writableIds();
    this.invalidateWorkspaceGrants();
    try {
      await this.save();
    } catch (error) {
      if (expose && this.state[field] === next) {
        this.state[field] = granted;
        this.invalidateWorkspaceGrants();
      }
      throw error;
    }
    this.changed();
  }
  async setWorkspaceWriteAccess(
    allow: boolean,
    workspaceId: string,
  ): Promise<void> {
    const revision = ++this.workspaceRevision;
    const granted = this.writableIds();
    if (!allow) {
      if (granted.includes(workspaceId)) {
        this.state.writableWorkspaceIds = granted.filter(
          (id) => id !== workspaceId,
        );
        this.invalidateWorkspaceGrants();
      }
      // A failed write must leave access revoked in memory and be retryable.
      await this.save();
    } else {
      if (!this.state.workspaceIds?.includes(workspaceId))
        throw new Error("请先允许手机访问该工作区");
      if (granted.includes(workspaceId)) return;
      await this.host.ensureStarted();
      const path = await this.host.call<string>("workspace.path", {
        id: workspaceId,
      });
      if (!path || !isAbsolute(path)) throw new Error("工作区不可用");
      await this.save({ id: workspaceId, revision });
      this.invalidateWorkspaceGrants();
    }
    this.changed();
  }
  private closePhone(phoneId: string, code: number, reason: string): void {
    this.opening.delete(phoneId);
    const link = this.links.get(phoneId);
    this.links.delete(phoneId);
    link?.bridge?.close();
    link?.ws.close(code, reason);
  }
  invalidateWorkspaceGrants(): void {
    this.workspaceRevision++;
    this.taskQueue.prune();
    this.opening.clear();
    for (const phoneId of this.links.keys())
      this.closePhone(phoneId, 1012, "Workspace permissions changed");
  }
  async decide(phoneId: string, approved: boolean): Promise<void> {
    const request = this.requests.find((item) => item.phone.id === phoneId);
    if (!request) throw new Error("授权请求不存在");
    if (this.changingPermissions)
      throw new Error("正在更新设备权限，请稍后重试");
    if (approved && request.status !== "pending")
      throw new Error("授权请求已失效");
    this.changingPermissions = phoneId;
    this.deviceRevision++;
    this.closePhone(phoneId, 1008, "Device permissions changed");
    try {
      if (approved) this.state.trusted[phoneId] = request.phone.signingKey;
      else delete this.state.trusted[phoneId];
      this.taskQueue.prune();
      await this.save();
      await this.cloud.decide(this.state.device.id, phoneId, approved);
    } catch (error) {
      if (approved) {
        delete this.state.trusted[phoneId];
        await this.save();
      }
      throw error;
    } finally {
      this.changingPermissions = undefined;
    }
    await this.tick();
    this.changed();
  }
  private disconnect(): void {
    this.generation++;
    this.control?.close();
    this.control = undefined;
    this.invalidateWorkspaceGrants();
  }
  private async tick(): Promise<void> {
    if (
      this.polling ||
      this.stopped ||
      this.changingPermissions ||
      !this.state?.token
    )
      return;
    this.polling = true;
    const generation = this.generation;
    const revision = this.deviceRevision;
    try {
      await this.cloud.heartbeat(this.state.device.id, this.state.enabled);
      const requests = await this.cloud.requests(this.state.device.id);
      // An earlier poll cannot overwrite a local decision. Other phones keep
      // their active channels throughout a single-device permission change.
      if (generation !== this.generation || revision !== this.deviceRevision)
        return;
      this.requests = requests;
      let dirty = false;
      for (const [phoneId, key] of Object.entries(this.state.trusted)) {
        if (
          !requests.some(
            (r) =>
              r.phone.id === phoneId &&
              r.phone.signingKey === key &&
              r.status === "approved",
          )
        ) {
          delete this.state.trusted[phoneId];
          dirty = true;
          this.closePhone(phoneId, 1008, "Device revoked");
        }
      }
      if (dirty) {
        this.taskQueue.prune();
        await this.save();
      }
      if (
        this.state.enabled &&
        (!this.control || this.control.readyState === WebSocket.CLOSED)
      )
        await this.connectControl(generation);
      this.error = undefined;
    } catch (error) {
      if (generation !== this.generation || revision !== this.deviceRevision)
        return;
      this.error =
        (error as any).status === 401
          ? "登录已过期，请重新登录"
          : "远程服务暂时不可用，正在重试";
      this.disconnect();
    } finally {
      this.polling = false;
      this.changed();
    }
  }
  private async connectControl(generation: number): Promise<void> {
    const url = await this.cloud.relay(this.state.device.id, "server");
    if (generation !== this.generation || !this.state.enabled) return;
    const ws = new WebSocket(url, {
      handshakeTimeout: 10000,
      maxPayload: 65536,
    });
    this.control = ws;
    ws.on("message", (data) => {
      if (this.control !== ws) return;
      try {
        const message = JSON.parse(data.toString());
        const ids =
          message.type === "sync"
            ? message.connectionIds
            : message.type === "connected"
              ? [message.connectionId]
              : [];
        for (const phoneId of ids)
          if (typeof phoneId === "string" && this.state.trusted[phoneId])
            void this.connectPhone(phoneId).catch(() => {
              this.error = "手机连接失败，正在等待重连";
            });
        if (message.type === "disconnected")
          this.closePhone(message.connectionId, 1000, "Phone disconnected");
      } catch {
        /* malformed control frames never execute commands */
      }
    });
    ws.on("open", this.changed);
    ws.on("close", this.changed);
    ws.on("error", () => {
      this.error = "中继连接失败";
      ws.close();
      this.changed();
    });
  }
  private async connectPhone(phoneId: string): Promise<void> {
    if (
      this.links.has(phoneId) ||
      this.opening.has(phoneId) ||
      this.changingPermissions === phoneId ||
      !this.state.enabled
    )
      return;
    const attempt = Symbol();
    this.opening.set(phoneId, attempt);
    const generation = this.generation;
    try {
      const key = this.state.trusted[phoneId];
      const url = await this.cloud.relay(
        this.state.device.id,
        "server",
        phoneId,
      );
      if (
        !key ||
        this.state.trusted[phoneId] !== key ||
        this.opening.get(phoneId) !== attempt ||
        generation !== this.generation ||
        !this.state.enabled
      )
        return;
      const ws = new WebSocket(url, {
        handshakeTimeout: 10000,
        maxPayload: RELAY_MAX_PAYLOAD,
      });
      const link: { ws: WebSocket; bridge?: RemoteBridge } = { ws };
      this.links.set(phoneId, link);
      const nonce = randomBytes(32).toString("hex");
      let channel: EncryptedChannel | undefined;
      let authenticated = false;
      const timeout = setTimeout(
        () => ws.close(1008, "Authentication timeout"),
        15000,
      );
      const transport = nodeTransport(ws);
      ws.on("close", () => {
        clearTimeout(timeout);
        link.bridge?.close();
        if (this.links.get(phoneId) === link) this.links.delete(phoneId);
      });
      ws.on("open", () => {
        void createDaemonChannel(
          transport,
          {
            publicKey: importPublicKey(this.state.device.publicKey),
            secretKey: importSecretKey(this.state.boxSecret),
          },
          {
            onmessage: (raw) => {
              if (
                this.links.get(phoneId) !== link ||
                this.state.trusted[phoneId] !== key ||
                !this.state.enabled ||
                generation !== this.generation
              ) {
                ws.close(1008, "Authorization revoked");
                return;
              }
              try {
                const value = JSON.parse(
                  typeof raw === "string" ? raw : new TextDecoder().decode(raw),
                );
                if (!authenticated) {
                  if (
                    value.type !== "authenticate" ||
                    !verifyChallenge(
                      this.state.device.id,
                      phoneId,
                      nonce,
                      value.signature,
                      key,
                    )
                  ) {
                    ws.close(1008, "Invalid identity");
                    return;
                  }
                  authenticated = true;
                  clearTimeout(timeout);
                  const canResync = value.syncRequired === true;
                  const send = (reply: RemoteReply) => {
                    if (this.links.get(phoneId) !== link) return;
                    const text = encodeRemoteReply(reply, channel!, canResync);
                    if (!text) {
                      ws.close(1009, "Snapshot required");
                      return;
                    }
                    void channel!.send(text).catch(() => ws.close());
                  };
                  link.bridge = createRemoteBridgeForPhone(
                    this.host,
                    {
                      workspaces: () => this.state.workspaces,
                      workspaceIds: () => this.state.workspaceIds ?? [],
                      writableWorkspaceIds: () =>
                        this.links.get(phoneId) === link
                          ? this.writableIds()
                          : [],
                    },
                    send,
                    {
                      queue: this.taskQueue,
                      phoneId,
                      queueWritableWorkspaceIds: () => this.writableIds(),
                      // A phone may sleep or close its socket while the
                      // computer drains its authorized session queue.
                      trusted: () =>
                        !!(
                          this.state.enabled &&
                          this.state.trusted[phoneId] === key &&
                          generation === this.generation &&
                          !this.stopped
                        ),
                    },
                    this.resolveActsFor,
                  );
                  send({ type: "authenticated" });
                  return;
                }
                void link.bridge!.receive(value);
              } catch {
                ws.close(1008, "Invalid message");
              }
            },
          },
        )
          .then((value) => {
            channel = value;
            return channel.send(
              JSON.stringify({
                type: "challenge",
                nonce,
                boundedReplies: true,
              }),
            );
          })
          .catch(() => ws.close(1008, "Handshake failed"));
      });
    } finally {
      if (this.opening.get(phoneId) === attempt) this.opening.delete(phoneId);
    }
  }
  async stop(): Promise<void> {
    this.stopped = true;
    this.taskQueue.close();
    if (this.timer) clearInterval(this.timer);
    this.disconnect();
    if (this.state?.token)
      await this.cloud
        .heartbeat(this.state.device.id, false)
        .catch(() => undefined);
    await this.writing.catch(() => undefined);
  }
}
