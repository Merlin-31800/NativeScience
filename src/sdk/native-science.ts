import { randomUUID } from "node:crypto";
import { importPublicKey } from "@getpaseo/relay/e2ee";
import { WebSocket } from "ws";
import { z } from "zod";
import { RemoteClient } from "../shared/RemoteClient";
import { RemoteCloud } from "../shared/remoteCloud";
import { deviceProof } from "../shared/remoteIdentity";
import {
  remoteRequestSchema,
  type RemoteCapabilities,
  type RemoteModelCatalog,
  type RemoteModelSelection,
  type RemoteRequest,
  type RemoteSnapshot,
} from "../shared/remoteProtocol";
import type {
  AcceptedTurn,
  HostEventEnvelope,
} from "../shared/agentHostProtocol";
import type { SessionRecord, SessionSummary } from "../shared/types";
import type { TurnPage, TurnPageRequest } from "../shared/turnPages";
import type { WorkspaceCatalog } from "../shared/workspaceCatalog";

const credentialsSchema = z
  .object({
    origin: z.string().url(),
    token: z.string().min(1).regex(/^\S+$/),
    deviceId: z.string().uuid(),
    signingKey: z.string().regex(/^[0-9a-f]{128}$/),
    hostId: z.string().uuid(),
    hostPublicKey: z.string().length(44),
  })
  .strict();
export type NativeScienceCredentials = z.infer<typeof credentialsSchema>;
export type NativeScienceUpdate =
  | { type: "snapshot"; value: RemoteSnapshot }
  | { type: "event"; value: HostEventEnvelope }
  | { type: "error"; code: string };
type Listener = (update: NativeScienceUpdate) => void;
type Stream = {
  workspaceId: string;
  listeners: Set<Listener>;
  seq?: number;
  pending?: Promise<void>;
};

export class NativeScienceError extends Error {
  constructor(readonly code: string) {
    super(code);
  }
}

// Messages from the transport, account service and Host may include request
// data. Only expose known codes to consumers and the command line.
export function nativeScienceError(error: unknown): NativeScienceError {
  if (error instanceof NativeScienceError) return error;
  const e = error as { code?: string; status?: number; message?: string };
  if (e?.status === 401 || e?.status === 403)
    return new NativeScienceError("FORBIDDEN");
  if (e?.status === 404) return new NativeScienceError("NOT_FOUND");
  if (e?.status === 429) return new NativeScienceError("RATE_LIMITED");
  if (
    e?.code &&
    [
      "FORBIDDEN",
      "CONFLICT",
      "INVALID_REQUEST",
      "NOT_FOUND",
      "BUSY",
      "INVALID_SNAPSHOT",
      "SUPERSEDED",
      "SNAPSHOT_OVERFLOW",
    ].includes(e.code)
  )
    return new NativeScienceError(e.code);
  if (e?.message?.startsWith("请求超时"))
    return new NativeScienceError("TIMEOUT");
  if (e?.message?.startsWith("连接已断开") || e?.message === "电脑尚未连接")
    return new NativeScienceError("OFFLINE");
  return new NativeScienceError("REMOTE_ERROR");
}

async function pairedHost(input: NativeScienceCredentials) {
  const parsed = credentialsSchema.safeParse(input);
  if (!parsed.success) throw new NativeScienceError("CREDENTIALS_REQUIRED");
  const { origin, token, deviceId, signingKey, hostId, hostPublicKey } =
    parsed.data;
  let cloud: RemoteCloud;
  try {
    const url = new URL(origin);
    if (
      url.search ||
      url.hash ||
      url.username ||
      url.password ||
      url.pathname !== "/"
    )
      throw Error();
    importPublicKey(hostPublicKey);
    cloud = new RemoteCloud(
      url.origin,
      () => ({ Authorization: "Bearer " + token }),
      (method, path, body) =>
        deviceProof(deviceId, signingKey, method, path, body, randomUUID()),
    );
  } catch {
    throw new NativeScienceError("CREDENTIALS_REQUIRED");
  }
  try {
    const host = (await cloud.hosts()).find(
      (item) => item.kind === "computer" && item.id === hostId,
    );
    if (!host) throw new NativeScienceError("NOT_FOUND");
    if (host.publicKey !== hostPublicKey)
      throw new NativeScienceError("HOST_KEY_MISMATCH");
    if (!host.enabled || !host.online) throw new NativeScienceError("OFFLINE");
    const grants = await cloud.requests(hostId);
    if (
      !grants.some(
        ({ phone, status }) =>
          status === "approved" &&
          phone.kind === "phone" &&
          phone.id === deviceId &&
          phone.signingKey === signingKey.slice(64),
      )
    )
      throw new NativeScienceError("FORBIDDEN");
    return { host, cloud, deviceId, signingKey };
  } catch (error) {
    throw nativeScienceError(error);
  }
}

/** Attach only to a previously approved and pinned computer. No local Host,
 * account login, device registration, credential storage or write retries. */
export async function connectNativeScience(
  credentials: NativeScienceCredentials,
  options: {
    requestTimeoutMs?: number;
    onStatus?: (state: "connecting" | "connected" | "offline") => void;
  } = {},
) {
  const { requestTimeoutMs } = options;
  if (
    requestTimeoutMs !== undefined &&
    (!Number.isSafeInteger(requestTimeoutMs) ||
      requestTimeoutMs < 1 ||
      requestTimeoutMs > 300000)
  )
    throw new NativeScienceError("INVALID_REQUEST");
  const { host, cloud, deviceId, signingKey } = await pairedHost(credentials);
  let closed = false;
  const streams = new Map<string, Stream>();
  const notify = (slot: Stream, update: NativeScienceUpdate) => {
    for (const listener of slot.listeners) {
      try {
        listener(structuredClone(update));
      } catch {
        /* A listener cannot interrupt the transport or another subscriber. */
      }
    }
  };
  let remote!: RemoteClient;
  await new Promise<void>((resolve, reject) => {
    const deadline = setTimeout(
      () => reject(new NativeScienceError("TIMEOUT")),
      30000,
    );
    remote = new RemoteClient({
      host,
      cloud,
      phoneId: deviceId,
      secretKey: signingKey,
      uuid: randomUUID,
      socket(url) {
        const socket = new WebSocket(url);
        socket.binaryType = "arraybuffer";
        return socket;
      },
      status(state) {
        if (state === "offline") {
          clearTimeout(deadline);
          reject(new NativeScienceError("OFFLINE"));
          for (const slot of streams.values()) slot.seq = undefined;
        }
        try {
          options.onStatus?.(state);
        } catch {
          /* Observers cannot affect reconnect. */
        }
      },
      ready() {
        clearTimeout(deadline);
        resolve();
      },
      snapshot(value) {
        const slot = streams.get(value.session.id);
        if (!slot || value.session.workspaceId !== slot.workspaceId) return;
        slot.seq = value.seq;
        notify(slot, { type: "snapshot", value });
      },
      events(batch) {
        for (const value of batch) {
          const slot = streams.get(value.sessionId);
          if (!slot || slot.seq === undefined) continue;
          if (value.prevSeq !== undefined && value.prevSeq !== slot.seq) {
            slot.seq = undefined;
            void refresh(value.sessionId, slot).catch(() => {});
            continue;
          }
          slot.seq = value.seq;
          notify(slot, { type: "event", value });
        }
      },
    });
    void remote.connect();
  }).catch((error) => {
    remote.close();
    throw error;
  });

  async function request<T>(query: RemoteRequest): Promise<T> {
    if (closed) throw new NativeScienceError("CLOSED");
    const parsed = remoteRequestSchema.safeParse(query);
    if (!parsed.success) throw new NativeScienceError("INVALID_REQUEST");
    try {
      return await remote.request<T>(parsed.data, requestTimeoutMs);
    } catch (error) {
      throw nativeScienceError(error);
    }
  }
  const catalog = () =>
    request<WorkspaceCatalog>({ method: "workspace.catalog", params: {} });
  async function workspace(workspaceId: string) {
    const row = (await catalog()).workspaces.find((w) => w.id === workspaceId);
    if (!row) throw new NativeScienceError("FORBIDDEN");
    return { workspaceId, workspace: row.path };
  }
  // The shared protocol also serves older path-only clients. This SDK requires
  // an explicit workspace even from untyped callers.
  function scope(workspaceId: string, sessionId: string) {
    return { workspaceId: workspaceId ?? "", sessionId };
  }
  function refresh(sessionId: string, slot: Stream) {
    // Join concurrent listeners. Later listeners obtain a fresh snapshot
    // rather than an unbounded cache of every delta since the first open.
    if (!slot.pending) {
      slot.pending = request<RemoteSnapshot>({
        method: "session.subscribe",
        params: {
          ...scope(slot.workspaceId, sessionId),
          multi: true,
          turns: true,
        },
      })
        .then(() => {})
        .catch((error) => {
          if (streams.get(sessionId) === slot) {
            streams.delete(sessionId);
            void request({
              method: "session.unsubscribe",
              params: { sessionId },
            }).catch(() => {});
            notify(slot, {
              type: "error",
              code: nativeScienceError(error).code,
            });
          }
          throw error;
        })
        .finally(() => {
          slot.pending = undefined;
        });
    }
    return slot.pending;
  }
  async function subscribe(
    workspaceId: string,
    sessionId: string,
    listener: Listener,
  ) {
    if (closed) throw new NativeScienceError("CLOSED");
    const slot: Stream = streams.get(sessionId) ?? {
      workspaceId,
      listeners: new Set(),
    };
    if (slot.workspaceId !== workspaceId)
      throw new NativeScienceError("CONFLICT");
    const receive: Listener = (value) => listener(value);
    slot.listeners.add(receive);
    streams.set(sessionId, slot);
    await refresh(sessionId, slot);
    return async () => {
      if (
        !slot.listeners.delete(receive) ||
        slot.listeners.size ||
        streams.get(sessionId) !== slot
      )
        return;
      streams.delete(sessionId);
      // RemoteClient removes the restore intent even during a disconnect.
      try {
        await request({ method: "session.unsubscribe", params: { sessionId } });
      } catch (error) {
        if (nativeScienceError(error).code !== "OFFLINE") throw error;
      }
    };
  }

  return {
    catalog,
    subscribe,
    capabilities: () =>
      request<RemoteCapabilities>({ method: "capabilities.get", params: {} }),
    models: () =>
      request<RemoteModelCatalog>({ method: "model.list", params: {} }),
    async sessions(workspaceId: string) {
      return request<SessionSummary[]>({
        method: "session.list",
        params: await workspace(workspaceId),
      });
    },
    async create(workspaceId: string, title: string) {
      return request<SessionRecord>({
        method: "session.create",
        params: { ...(await workspace(workspaceId)), title },
      });
    },
    history(
      workspaceId: string,
      sessionId: string,
      cursor?: Omit<TurnPageRequest, "workspaceId" | "sessionId">,
    ) {
      // An unknown epoch requests the current tail page with reset=true.
      return request<TurnPage>({
        method: "session.history",
        params: {
          hostEpoch: cursor?.hostEpoch ?? "initial",
          before: cursor?.before,
          after: cursor?.after,
          ...scope(workspaceId, sessionId),
        },
      });
    },
    send(
      workspaceId: string,
      sessionId: string,
      prompt: string,
      commandId: string,
      model?: RemoteModelSelection,
    ) {
      return request<AcceptedTurn>({
        method: "turn.send",
        params: { ...scope(workspaceId, sessionId), prompt, commandId, model },
      });
    },
    abort(workspaceId: string, sessionId: string) {
      return request<boolean>({
        method: "turn.abort",
        params: scope(workspaceId, sessionId),
      });
    },
    respond(
      workspaceId: string,
      sessionId: string,
      requestId: string,
      approved: boolean,
    ) {
      return request<boolean>({
        method: "approval.respond",
        params: { ...scope(workspaceId, sessionId), requestId, approved },
      });
    },
    close() {
      if (closed) return;
      closed = true;
      streams.clear();
      remote.close();
    },
  };
}

export type NativeScienceClient = Awaited<
  ReturnType<typeof connectNativeScience>
>;
