import {
  createClientChannel,
  type EncryptedChannel,
  type Transport,
} from "@getpaseo/relay/e2ee";
import type { RemoteCloud } from "./remoteCloud";
import type {
  RemoteCapabilities,
  RemoteHost,
  RemoteRequest,
  RemoteReply,
  RemoteSnapshot,
} from "./remoteProtocol";
import type { HostEventEnvelope } from "./agentHostProtocol";
import { signChallenge } from "./remoteIdentity";

type Socket = {
  readyState: number;
  send(data: string | ArrayBuffer): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: string, listener: (event: any) => void): void;
};
export type RemoteSubscribeRequest = Extract<
  RemoteRequest,
  { method: "session.subscribe" }
>;
interface Options {
  cloud: RemoteCloud;
  host: RemoteHost;
  phoneId: string;
  secretKey: string;
  uuid(): string;
  socket(url: string): Socket;
  status(value: "connecting" | "connected" | "offline"): void;
  snapshot(value: RemoteSnapshot, request: RemoteSubscribeRequest): void;
  events(batch: HostEventEnvelope[]): void;
  syncRequired?(sessionId: string): void;
  ready(): void;
}
type TransportReply =
  | (RemoteReply & { boundedReplies?: true })
  | { type: "syncRequired"; sessionId: string; subscriptionId?: string };
const LEGACY_RETRY_WINDOW_MS = 60_000;
function interrupted() {
  return Object.assign(new Error("会话同步中断，请重新同步后再操作。"), {
    code: "SYNC_INTERRUPTED",
  });
}
type Subscription = {
  id: string;
  request: RemoteSubscribeRequest;
  cursor?: { hostEpoch: string; seq: number };
};
export class RemoteClient {
  private socket?: Socket;
  private channel?: EncryptedChannel;
  private pending = new Map<
    string,
    {
      request: RemoteRequest;
      resolve(value: any): void;
      reject(error: Error): void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();
  private subscriptions = new Map<string, Subscription>();
  private needsSnapshot = new Set<string>();
  private legacyDrops = new Map<string, { at: number; pause: boolean }>();
  private generation = 0;
  private timer?: ReturnType<typeof setTimeout>;
  private stopped = false;
  private suspended = false;
  private attempt = 0;
  private authenticated = false;
  private healthTimer?: ReturnType<typeof setTimeout>;
  constructor(private options: Options) {}
  async connect(): Promise<void> {
    if (this.stopped || this.suspended) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    // A replaced transport can remain open through a mobile network change.
    const previous = this.socket;
    const generation = ++this.generation;
    this.channel = undefined;
    this.authenticated = false;
    this.resetConnection();
    this.clearHealthTimer();
    previous?.close();
    this.options.status("connecting");
    try {
      const url = await this.options.cloud.relay(
        this.options.host.id,
        "client",
        this.options.phoneId,
      );
      if (generation !== this.generation) return;
      const ws = this.options.socket(url);
      this.socket = ws;
      let boundedReplies = false;
      let handshakeTimer: ReturnType<typeof setTimeout> | undefined;
      const close = (code?: number, reason?: string) => {
        if (handshakeTimer) clearTimeout(handshakeTimer);
        // Invalidate the generation now. A browser may keep delivering frames
        // until the peer acknowledges the closing handshake.
        if (generation === this.generation)
          this.disconnected(!boundedReplies && code === undefined);
        // Relay transports can request reserved server codes (e.g. 1011).
        // Browsers only accept 1000 or application codes and 123 UTF-8 bytes.
        if (
          code === 1000 ||
          (code && Number.isInteger(code) && code >= 3000 && code <= 4999)
        ) {
          ws.close(
            code,
            reason && new TextEncoder().encode(reason).length <= 123
              ? reason
              : undefined,
          );
        } else ws.close();
      };
      const transport: Transport = {
        send: (data) => ws.send(data),
        close,
        onmessage: null,
        onclose: null,
        onerror: null,
      };
      handshakeTimer = setTimeout(
        () => close(4008, "Handshake timeout"),
        15000,
      );
      ws.addEventListener("open", () => {
        if (generation !== this.generation) {
          ws.close();
          return;
        }
        void createClientChannel(transport, this.options.host.publicKey, {
          onmessage: (raw) => {
            if (generation !== this.generation) return;
            try {
              const message = JSON.parse(
                typeof raw === "string" ? raw : new TextDecoder().decode(raw),
              ) as TransportReply;
              if (message.type === "challenge") {
                boundedReplies = message.boundedReplies === true;
                void this.channel!.send(
                  JSON.stringify({
                    type: "authenticate",
                    ...(boundedReplies &&
                      this.options.syncRequired && {
                        syncRequired: true,
                      }),
                    signature: signChallenge(
                      this.options.host.id,
                      this.options.phoneId,
                      message.nonce,
                      this.options.secretKey,
                    ),
                  }),
                ).catch(() => close());
              } else if (message.type === "authenticated") {
                if (this.authenticated) return;
                if (handshakeTimer) clearTimeout(handshakeTimer);
                handshakeTimer = undefined;
                if (boundedReplies) this.legacyDrops.clear();
                this.attempt = 0;
                this.authenticated = true;
                void this.restoreSubscriptions(generation);
                this.options.status("connected");
                this.scheduleHealthCheck(generation);
                this.options.ready();
              } else if (message.type === "response") {
                const pending = this.pending.get(message.id);
                if (!pending) return;
                clearTimeout(pending.timer);
                this.pending.delete(message.id);
                if (pending.request.method === "session.subscribe") {
                  const { sessionId, workspaceId } = pending.request.params;
                  const subscription = this.subscriptions.get(sessionId);
                  if (subscription?.id !== message.id) {
                    pending.reject(
                      Object.assign(new Error("订阅已失效"), {
                        code: "SUPERSEDED",
                      }),
                    );
                    return;
                  }
                  this.legacyDrops.delete(sessionId);
                  if (message.error) {
                    this.subscriptions.delete(sessionId);
                    if (message.error.code === "PAYLOAD_TOO_LARGE")
                      this.needsSnapshot.add(sessionId);
                  } else {
                    const snapshot = message.result as RemoteSnapshot;
                    if (
                      snapshot?.session?.id !== sessionId ||
                      (workspaceId &&
                        snapshot.session.workspaceId !== workspaceId) ||
                      typeof snapshot.hostEpoch !== "string" ||
                      !snapshot.hostEpoch ||
                      !Number.isSafeInteger(snapshot.seq) ||
                      snapshot.seq < 0
                    ) {
                      this.subscriptions.delete(sessionId);
                      pending.reject(
                        Object.assign(new Error("会话快照不匹配"), {
                          code: "INVALID_SNAPSHOT",
                        }),
                      );
                      return;
                    }
                    subscription.cursor = {
                      hostEpoch: snapshot.hostEpoch,
                      seq: snapshot.seq,
                    };
                    // A session may move to another same-directory workspace
                    // while this device is offline. Reopen only its old owner.
                    if (
                      subscription.request.params.multi &&
                      !workspaceId &&
                      snapshot.session.workspaceId
                    ) {
                      subscription.request = {
                        method: "session.subscribe",
                        params: {
                          ...subscription.request.params,
                          workspaceId: snapshot.session.workspaceId,
                        },
                      };
                    }
                    // Pass the original local request, not a reconstructed
                    // scope: A/B/A can have identical session and workspace IDs.
                    try {
                      this.options.snapshot(snapshot, pending.request);
                      this.needsSnapshot.delete(sessionId);
                    } catch (error) {
                      // This request was already removed from pending, so a
                      // disconnect alone could never settle its promise.
                      pending.reject(error as Error);
                      throw error;
                    }
                  }
                }
                if (message.error) {
                  pending.reject(
                    Object.assign(new Error(message.error.message), {
                      code: message.error.code,
                    }),
                  );
                  return;
                }
                pending.resolve(message.result);
              } else if (
                message.type === "syncRequired" &&
                this.authenticated
              ) {
                const subscription = this.subscriptions.get(message.sessionId);
                if (!subscription?.cursor) return;
                const token = subscription.request.params.multi
                  ? subscription.id
                  : undefined;
                if (message.subscriptionId !== token) return;
                this.needsSnapshot.add(message.sessionId);
                subscription.cursor = undefined;
                if (this.options.syncRequired)
                  this.options.syncRequired(message.sessionId);
                else close(4012, "Snapshot required");
              } else if (message.type === "events" && this.authenticated) {
                const accepted: HostEventEnvelope[] = [];
                for (const item of message.batch) {
                  const subscription = this.subscriptions.get(item.sessionId);
                  if (!subscription?.cursor) continue;
                  const token = subscription.request.params.multi
                    ? subscription.id
                    : undefined;
                  if (message.subscriptionId !== token) continue;
                  const cursor = subscription.cursor;
                  if (item.hostEpoch !== cursor.hostEpoch) {
                    close(4012, "Host restarted");
                    return;
                  }
                  if (!Number.isSafeInteger(item.seq) || item.seq < 0) {
                    close(4008, "Invalid sequence");
                    return;
                  }
                  if (item.seq <= cursor.seq) continue;
                  cursor.seq = item.seq;
                  accepted.push(item);
                }
                if (accepted.length) this.options.events(accepted);
              }
            } catch {
              close(4008, "Invalid message");
            }
          },
        })
          .then((channel) => {
            if (generation === this.generation) this.channel = channel;
            else channel.close();
          })
          .catch(() => close());
      });
      ws.addEventListener("message", (event) =>
        transport.onmessage?.({
          data: event.data,
          isBinary: typeof event.data !== "string",
        }),
      );
      ws.addEventListener("error", () => close());
      ws.addEventListener("close", () => {
        if (handshakeTimer) clearTimeout(handshakeTimer);
        transport.onclose?.(1006, "Connection closed");
        if (generation === this.generation) this.disconnected(!boundedReplies);
      });
    } catch {
      if (generation === this.generation) this.disconnected();
    }
  }
  private disconnected(legacyDrop = false): void {
    // Old hosts can exceed the relay limit without returning an RPC error.
    // Count unexpected drops only while the current snapshot is in flight.
    if (legacyDrop) {
      const at = Date.now();
      for (const [sessionId, prior] of this.legacyDrops) {
        if (at - prior.at >= LEGACY_RETRY_WINDOW_MS)
          this.legacyDrops.delete(sessionId);
      }
      for (const [sessionId, slot] of this.subscriptions) {
        if (!this.pending.has(slot.id)) continue;
        this.legacyDrops.set(sessionId, {
          at,
          pause: this.legacyDrops.has(sessionId),
        });
      }
    }
    this.generation++;
    this.authenticated = false;
    this.clearHealthTimer();
    this.channel = undefined;
    this.resetConnection();
    this.options.status("offline");
    if (!this.stopped && !this.suspended) {
      if (this.timer) clearTimeout(this.timer);
      this.timer = setTimeout(
        () => {
          void this.connect();
        },
        Math.min(1000 * 2 ** this.attempt++, 10000),
      );
    }
  }
  private resetConnection(): void {
    for (const [sessionId, subscription] of this.subscriptions) {
      // Legacy single-session clients restore the selected pane in ready().
      if (!subscription.request.params.multi || this.stopped)
        this.subscriptions.delete(sessionId);
      else subscription.cursor = undefined;
    }
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(
        new Error("连接已断开；发送结果不确定，重试会使用相同请求标识"),
      );
    }
    this.pending.clear();
  }
  private async restoreSubscriptions(generation: number): Promise<void> {
    if (!this.subscriptions.size) return;
    const previous = [...this.subscriptions];
    const capabilities = await this.request<RemoteCapabilities>({
      method: "capabilities.get",
      params: {},
    }).catch(() => undefined);
    if (generation !== this.generation) return;
    for (const [sessionId, old] of previous) {
      // The user may have switched panes or canceled while negotiating.
      if (this.subscriptions.get(sessionId) !== old) continue;
      const params = old.request.params;
      if (
        capabilities?.multiSession !== true ||
        (params.workspaceId && capabilities.workspaceCatalog !== true)
      ) {
        this.subscriptions.delete(sessionId);
        continue;
      }
      const { turns, ...rest } = params;
      const request =
        turns && !capabilities.history?.turns
          ? { ...old.request, params: rest }
          : old.request;
      void this.request(request).catch(() => {});
    }
  }
  private clearHealthTimer(): void {
    if (this.healthTimer) clearTimeout(this.healthTimer);
    this.healthTimer = undefined;
  }
  private scheduleHealthCheck(generation: number): void {
    this.clearHealthTimer();
    this.healthTimer = setTimeout(() => {
      // A successful read is an application-level liveness check, including
      // the encrypted channel and Host. Browsers cannot send WebSocket pings.
      void this.request({ method: "workspace.list", params: {} }, 10000)
        .then(() => {
          if (generation === this.generation)
            this.scheduleHealthCheck(generation);
        })
        .catch((error) => {
          if (generation !== this.generation) return;
          if (error.code === "PAYLOAD_TOO_LARGE")
            this.scheduleHealthCheck(generation);
          else this.reconnect();
        });
    }, 20000);
  }
  request<T = any>(request: RemoteRequest, timeoutMs?: number): Promise<T> {
    // Off-line cancellation also removes the intent to restore on resume.
    if (request.method === "session.unsubscribe") {
      this.subscriptions.delete(request.params.sessionId);
      this.legacyDrops.delete(request.params.sessionId);
    }
    const channel = this.channel;
    if (!this.authenticated || !channel?.isOpen())
      return Promise.reject(new Error("电脑尚未连接"));
    if (
      (request.method === "turn.send" ||
        request.method === "turn.steer" ||
        request.method === "attachment.upload" ||
        request.method === "queue.update" ||
        request.method === "turn.abort" ||
        request.method === "approval.respond") &&
      this.needsSnapshot.has(request.params.sessionId)
    )
      return Promise.reject(interrupted());
    const id = this.options.uuid();
    if (request.method === "session.subscribe") {
      const { sessionId } = request.params;
      const last = this.legacyDrops.get(sessionId);
      if (last?.pause) {
        this.legacyDrops.delete(sessionId);
        // Skip a single automatic restore. An explicit retry can proceed.
        if (Date.now() - last.at < LEGACY_RETRY_WINDOW_MS) {
          this.subscriptions.delete(sessionId);
          this.needsSnapshot.add(sessionId);
          return Promise.reject(interrupted());
        }
      }
      if (!request.params.multi) this.subscriptions.clear();
      this.subscriptions.set(request.params.sessionId, { id, request });
    }
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(
        () => {
          this.pending.delete(id);
          reject(new Error("请求超时；重试会使用相同请求标识"));
          if (
            request.method === "session.subscribe" &&
            this.subscriptions.get(request.params.sessionId)?.id === id
          )
            this.reconnect();
        },
        timeoutMs ?? (request.method === "turn.abort" ? 70000 : 30000),
      );
      this.pending.set(id, { request, resolve, reject, timer });
      void channel
        .send(JSON.stringify({ version: 1, id, request }))
        .catch(() => {
          clearTimeout(timer);
          if (!this.pending.delete(id)) return;
          if (
            request.method === "session.subscribe" &&
            this.subscriptions.get(request.params.sessionId)?.id === id
          )
            this.subscriptions.delete(request.params.sessionId);
          reject(new Error("发送失败"));
        });
    });
  }
  /** Network changes can leave an OPEN socket connected to a dead route. */
  reconnect(): void {
    if (this.stopped || this.suspended) return;
    this.generation++;
    this.socket?.close();
    this.disconnected();
    void this.connect();
  }
  suspend(): void {
    this.suspended = true;
    this.generation++;
    if (this.timer) clearTimeout(this.timer);
    this.socket?.close();
    this.disconnected();
  }
  resume(): boolean {
    if (this.suspended && !this.stopped) {
      this.suspended = false;
      void this.connect();
      return true;
    }
    return false;
  }
  close(): void {
    this.stopped = true;
    this.suspend();
  }
}
