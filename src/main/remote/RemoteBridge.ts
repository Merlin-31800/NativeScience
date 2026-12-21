import { realpath, stat } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { pathKey } from "../workspaces/routing";
import { phoneWrites } from "./phoneWrites";
import { phoneUploads } from "./PhoneUploads";
import {
  preparePhoneMessage,
  describePhoneMessage,
} from "./preparePhoneMessage";
import { remoteTurnFingerprint } from "./remoteModels";
import type { RemoteTaskQueue } from "./RemoteTaskQueue";
import type { HostEventEnvelope } from "../../shared/agentHostProtocol";
import { formatPersonDetail } from "../../shared/clientErrorRedaction";
import { decideRpcAccess, type RpcAccessDecision } from "../../shared/rpcAudience";
import type { SessionRecord, SessionSummary } from "../../shared/types";
import type { TurnPage } from "../../shared/turnPages";
import type {
  WorkspaceCatalog,
  WorkspaceRecord,
} from "../../shared/workspaceCatalog";
import {
  remoteEnvelopeSchema,
  type RemoteCapabilities,
  type RemoteReply,
  type RemoteSessionRevision,
  type RemoteSnapshot,
} from "../../shared/remoteProtocol";

export interface RemoteHostClient {
  ensureStarted(): Promise<void>;
  call<T = any>(method: string, params?: unknown): Promise<T>;
  subscribeEvents(fn: (batch: HostEventEnvelope[]) => void): () => void;
}
async function canonical(path: string) {
  try {
    const directory = await realpath(path);
    if ((await stat(directory)).isDirectory()) return pathKey(directory);
  } catch {
    // Missing or inaccessible roots must not affect unrelated grants.
  }
  return undefined;
}
function forbidden(): never {
  throw Object.assign(new Error("工作区未开放远程访问"), { code: "FORBIDDEN" });
}

/**
 * WP3: every remote envelope method maps to exactly one declared Host RPC.
 * The declaration table is the single authority; an unmapped envelope or a
 * method the remote gateway may not reach (accountWide / mcp.catsCall) is
 * refused before any host.call.
 */
export const REMOTE_ENVELOPE_RPC_METHODS: Readonly<Record<string, string>> =
  Object.freeze({
    "capabilities.get": "remote.capabilities",
    "model.list": "remote.models",
    "workspace.list": "workspace.list",
    "workspace.catalog": "workspace.catalog",
    "session.list": "session.list",
    "session.get": "session.get",
    "session.revision": "remote.revision",
    "session.subscribe": "remote.snapshot",
    "session.unsubscribe": "session.unsubscribe",
    "session.history": "remote.history",
    "session.create": "session.create",
    "turn.send": "send",
    "turn.abort": "abort",
    "turn.steer": "remote.steer",
    "approval.respond": "approval",
    "file.list": "remote.file.list",
    "file.read": "remote.file.read",
    "file.write": "file.write",
    "git.status": "remote.git.status",
    "git.diff": "remote.git.diff",
    "git.mutate": "git.mutate",
    "queue.list": "queue.list",
    "queue.update": "queue.update",
    "attachment.cancel": "attachment.cancel",
    "attachment.upload": "attachment.upload",
  });

export interface RemoteAudienceFacts {
  deviceTrusted?: boolean;
  workspaceGranted?: boolean;
  /** Resolved from the host-owned store; omitted means the paired owner device. */
  actsFor?: string | null;
  sessionId?: string;
  workspaceId?: string;
}

export function decideRemoteBridgeRpcAccess(
  envelopeMethod: string,
  facts: RemoteAudienceFacts = {},
): RpcAccessDecision {
  const mapped = Object.hasOwn(REMOTE_ENVELOPE_RPC_METHODS, envelopeMethod)
    ? REMOTE_ENVELOPE_RPC_METHODS[envelopeMethod]
    : // Declared host RPCs that are NOT exposed through the remote envelope
      // (e.g. mcp.catsCall, accountWide/accounts-admin) are evaluated directly
      // so the refusal reason reflects the audience rule.
      decideRpcAccess(envelopeMethod, { gateway: "remote-ws" }).reason ===
      "rpc_not_declared"
      ? null
      : envelopeMethod;
  if (!mapped) {
    return decideRpcAccess(null, { gateway: "remote-ws" });
  }
  return decideRpcAccess(mapped, {
    gateway: "remote-ws",
    deviceTrusted: facts.deviceTrusted === true,
    workspaceGrant: {
      granted: facts.workspaceGranted === true,
      ...(facts.workspaceId
        ? {
            callerWorkspaceId: facts.workspaceId,
            targetWorkspaceId: facts.workspaceId,
          }
        : {}),
    },
    actsFor: facts.actsFor === undefined ? "owner" : facts.actsFor,
    ...(facts.sessionId
      ? {
          callerSessionId: facts.sessionId,
          targetSessionId: facts.sessionId,
        }
      : {}),
  });
}

const REMOTE_ERROR_CODE_RE = /^[A-Za-z0-9_.:-]{1,64}$/;

function remoteErrorCode(error: unknown): string {
  const raw = (error as { code?: unknown } | null)?.code;
  return typeof raw === "string" && REMOTE_ERROR_CODE_RE.test(raw)
    ? raw
    : "REMOTE_ERROR";
}

function remoteErrorMessage(error: unknown): string {
  const raw =
    error instanceof Error
      ? error.message
      : typeof error === "string"
        ? error
        : String(error ?? "");
  return formatPersonDetail(raw) || "远程请求失败";
}

interface Subscription {
  subscriptionId?: string;
  allowed?: () => boolean;
  overflow?: boolean;
  queue?: HostEventEnvelope[];
}
interface Grant {
  workspace: string;
  workspaceId?: string;
  allowed(): boolean;
}
interface DirectoryGrant extends Grant {
  record: WorkspaceRecord;
  unique: boolean;
}

/** Per-phone adapter. Never owns an engine; never forwards arbitrary Host RPC. */
export class RemoteBridge {
  private subscriptions = new Map<string, Subscription>();
  private off: () => void;
  private closed = false;
  constructor(
    private host: RemoteHostClient,
    private workspaces: () => string[],
    private send: (reply: RemoteReply) => void,
    // RemoteService always supplies the ID grants, even when they are empty.
    // Three-argument adapters are for legacy hosts without a workspace catalog.
    private workspaceIds?: () => string[],
    private writableWorkspaceIds?: () => string[],
    private device?: {
      queue: RemoteTaskQueue;
      queueWritableWorkspaceIds?(): string[];
      phoneId: string;
      trusted(): boolean;
    },
    /** Optional host-owned acts_for lookup for remote sessions (never client supplied). */
    private rpc?: {
      resolveActsFor?: (sessionId?: string) => string | null | undefined;
    },
  ) {
    this.off = host.subscribeEvents((batch) => {
      if (this.closed) return;
      const live = new Map<Subscription, HostEventEnvelope[]>();
      for (const item of batch) {
        const slot = this.subscriptions.get(item.sessionId);
        if (!slot?.allowed || slot.overflow) continue;
        if (!slot.allowed()) {
          this.subscriptions.delete(item.sessionId);
          continue;
        }
        if (slot.queue) {
          if (slot.queue.length >= 4096) {
            slot.overflow = true;
            slot.queue = undefined;
            continue;
          }
          slot.queue.push(item);
        } else {
          const items = live.get(slot) ?? [];
          items.push(item);
          live.set(slot, items);
        }
      }
      for (const [slot, items] of live) this.events(slot, items);
    });
  }
  private events(slot: Subscription, batch: HostEventEnvelope[]) {
    if (!batch.length || this.closed || !slot.allowed?.()) return;
    if (slot.subscriptionId)
      this.send({ type: "events", subscriptionId: slot.subscriptionId, batch });
    else this.send({ type: "events", batch });
  }
  private async legacyGrant(path: string): Promise<Grant> {
    const actual = await canonical(path);
    if (!actual) forbidden();
    const paths = this.workspaces();
    const roots = await Promise.all(paths.map(canonical));
    const granted = paths[roots.indexOf(actual)];
    if (!granted) forbidden();
    return {
      workspace: path,
      allowed: () => this.workspaces().includes(granted),
    };
  }
  private async directory(catalog: WorkspaceCatalog, target?: string) {
    const projects = new Set(
      catalog.projects.filter((p) => p.archivedAt == null).map((p) => p.id),
    );
    // Only legacy grants and path-only requests need canonical path ambiguity
    // checks. An exact ID never inherits authority from its project or siblings.
    const grantedIds = this.workspaceIds ?? (() => []);
    const direct = !!target && grantedIds().includes(target);
    const paths = direct ? [] : this.workspaces();
    const rows = direct
      ? catalog.workspaces.filter((w) => w.id === target)
      : catalog.workspaces;
    const keys = new Map<string, string | undefined>();
    const uniquePaths = new Set([...paths, ...rows.map((w) => w.path)]);
    await Promise.all(
      [...uniquePaths].map(async (path) =>
        keys.set(path, await canonical(path)),
      ),
    );
    const counts = new Map<string, number>();
    for (const w of rows) {
      const key = keys.get(w.path);
      if (key) counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    const grants: DirectoryGrant[] = [];
    for (const record of rows) {
      const key = keys.get(record.path);
      if (!key || record.archivedAt != null || !projects.has(record.projectId))
        continue;
      const unique = !direct && counts.get(key) === 1;
      const legacy = unique && paths.find((path) => keys.get(path) === key);
      const id = record.id;
      const allowed = grantedIds().includes(id)
        ? () => grantedIds().includes(id)
        : legacy
          ? () => this.workspaces().includes(legacy)
          : undefined;
      if (allowed?.())
        grants.push({
          record,
          workspace: record.path,
          workspaceId: id,
          unique,
          allowed,
        });
    }
    return grants;
  }
  private async listWorkspaces(catalogRequested: boolean) {
    if (!this.workspaceIds) {
      if (catalogRequested) forbidden();
      return this.workspaces();
    }
    const catalog = await this.host.call<WorkspaceCatalog>("workspace.catalog");
    const grants = (await this.directory(catalog)).filter((g) => g.allowed());
    if (!catalogRequested)
      return grants.filter((g) => g.unique).map((g) => g.workspace);
    const ids = new Set(grants.map((g) => g.record.id));
    const projects = new Set(grants.map((g) => g.record.projectId));
    return {
      hostId: catalog.hostId,
      projects: catalog.projects.filter((p) => projects.has(p.id)),
      workspaces: grants.map(
        ({ record: { requestId, ...visible } }) => visible,
      ),
      sessionWorkspaces: Object.fromEntries(
        Object.entries(catalog.sessionWorkspaces).filter(([, id]) =>
          ids.has(id),
        ),
      ),
    } satisfies WorkspaceCatalog;
  }
  private async authorize(
    p: {
      workspace?: string;
      workspaceId?: string;
      sessionId?: string;
    },
    revisionOnly = false,
  ): Promise<{
    grant: Grant;
    owners?: Record<string, string>;
    session?: SessionRecord;
  }> {
    if (p.workspace && !isAbsolute(p.workspace)) forbidden();
    if (!this.workspaceIds && p.workspaceId) forbidden();
    // Even a path-only grant must use the catalog for a revision probe.
    // session.get can publish fresh snapshots, changing the very seq being checked.
    if (!this.workspaceIds && !revisionOnly) {
      if (p.workspace) return { grant: await this.legacyGrant(p.workspace) };
      const session = await this.host.call<SessionRecord>("session.get", {
        id: p.sessionId,
      });
      if (!session)
        throw Object.assign(new Error("会话不存在"), { code: "NOT_FOUND" });
      if (session.id !== p.sessionId) forbidden();
      return { grant: await this.legacyGrant(session.workspacePath), session };
    }
    const catalog = await this.host.call<WorkspaceCatalog>("workspace.catalog");
    const owners = catalog.sessionWorkspaces;
    const owner = p.sessionId ? owners[p.sessionId] : p.workspaceId;
    if (p.sessionId && (!Object.hasOwn(owners, p.sessionId) || !owner))
      forbidden();
    if (p.workspaceId && owner !== p.workspaceId) forbidden();
    const grants = await this.directory(catalog, owner);
    const grant = grants.find((g) =>
      owner
        ? g.workspaceId === owner
        : g.unique &&
          p.workspace &&
          pathKey(p.workspace) === pathKey(g.workspace),
    );
    if (
      !grant ||
      (p.workspace && pathKey(p.workspace) !== pathKey(grant.workspace))
    )
      forbidden();
    return { grant, owners };
  }
  async receive(raw: unknown): Promise<void> {
    if (this.closed) return;
    const parsed = remoteEnvelopeSchema.safeParse(raw);
    if (!parsed.success) {
      this.send({
        type: "response",
        id: typeof (raw as any)?.id === "string" ? (raw as any).id : "",
        error: { code: "INVALID_REQUEST", message: "无效的远程请求" },
      });
      return;
    }
    const { id, request } = parsed.data;
    const { method, params: p } = request;
    const sessionId = "sessionId" in p ? p.sessionId : undefined;
    // WP3: audience decision before any local state mutation or host.call. The
    // remote gateway never reaches mcp.catsCall or account-wide methods.
    const audience = decideRemoteBridgeRpcAccess(method, {
      deviceTrusted: this.device ? this.device.trusted() : true,
      workspaceGranted: true,
      ...(this.rpc?.resolveActsFor
        ? { actsFor: this.rpc.resolveActsFor(sessionId) ?? null }
        : {}),
      ...(sessionId ? { sessionId } : {}),
      ...("workspaceId" in p && typeof p.workspaceId === "string"
        ? { workspaceId: p.workspaceId }
        : {}),
    });
    if (!audience.allowed) {
      const deniedByAccess =
        audience.reason === "device_untrusted" ||
        audience.reason === "workspace_not_granted";
      this.send({
        type: "response",
        id,
        error: deniedByAccess
          ? { code: "FORBIDDEN", message: "工作区未开放远程访问" }
          : { code: "RPC_REFUSED", message: "远程请求被拒绝" },
      });
      return;
    }
    if (method === "session.unsubscribe") {
      this.subscriptions.delete(p.sessionId);
      this.send({ type: "response", id, result: true });
      return;
    }
    // Reserve this session's generation before any await. Only old-style
    // subscriptions replace the entire selection.
    let slot: Subscription | undefined;
    if (method === "session.subscribe") {
      if (!p.multi) this.subscriptions.clear();
      slot = { subscriptionId: p.multi ? id : undefined };
      this.subscriptions.set(p.sessionId, slot);
    }
    const checkCurrent = () => {
      if (slot && sessionId && this.subscriptions.get(sessionId) !== slot)
        throw Object.assign(new Error("订阅已失效"), { code: "SUPERSEDED" });
    };
    let grant: Grant | undefined;
    try {
      await this.host.ensureStarted();
      if (this.closed) return;
      checkCurrent();
      let result: unknown;
      if (method === "model.list") {
        result = await this.host.call("remote.models");
      } else if (method === "capabilities.get") {
        // A generic Host capability cannot grant a particular phone writes.
        const {
          writableWorkspaceIds: _unused,
          attachmentUpload: _upload,
          steer,
          taskQueue,
          ...hostCaps
        } = await this.host.call<RemoteCapabilities>("remote.capabilities");
        const granted = new Set(this.workspaceIds?.() ?? []);
        const writable = this.writableWorkspaceIds?.().filter((id) =>
          granted.has(id),
        );
        result = {
          ...hostCaps,
          ...(this.device?.trusted() &&
          this.workspaceIds &&
          steer &&
          hostCaps.runGuard
            ? { steer: true }
            : {}),
          ...(this.device?.trusted() && writable?.length
            ? { attachmentUpload: true }
            : {}),
          ...(this.device?.trusted() && this.workspaceIds && taskQueue
            ? { taskQueue: true }
            : {}),
          ...(writable?.length && (!this.device || this.device.trusted())
            ? { writableWorkspaceIds: writable }
            : {}),
          ...(this.workspaceIds ? { workspaceCatalog: true } : {}),
          multiSession: true,
        };
      } else if (
        method === "workspace.catalog" ||
        method === "workspace.list"
      ) {
        result = await this.listWorkspaces(method === "workspace.catalog");
      } else {
        const access = await this.authorize(p, method === "session.revision");
        grant = access.grant;
        if (this.closed) return;
        checkCurrent();
        if (!grant.allowed()) forbidden();
        const { workspace, workspaceId } = grant;
        const scope = workspaceId ? { workspaceId } : {};
        const session = { sessionId, ...scope };
        const runTarget =
          "expectedRunId" in p && p.expectedRunId !== undefined
            ? { ...session, expectedRunId: p.expectedRunId }
            : session;
        const inWorkspace = (record: SessionRecord | SessionSummary) =>
          !!record?.workspacePath &&
          pathKey(record.workspacePath) === pathKey(workspace) &&
          (!workspaceId || record.workspaceId === workspaceId);
        const matches = (record: SessionRecord) =>
          record?.id === sessionId && (!workspaceId || inWorkspace(record));
        const uploadAllowed = () =>
          !this.closed &&
          !!this.device?.trusted() &&
          !!workspaceId &&
          "workspaceId" in p &&
          workspaceId === p.workspaceId &&
          !!this.workspaceIds?.().includes(workspaceId) &&
          !!this.writableWorkspaceIds?.().includes(workspaceId) &&
          access.grant.allowed();
        switch (method) {
          case "attachment.cancel": {
            if (
              !this.device?.trusted() ||
              !workspaceId ||
              workspaceId !== p.workspaceId
            )
              forbidden();
            result = phoneUploads(this.host).cancel(
              p,
              workspace,
              this.device.phoneId,
            );
            break;
          }
          case "attachment.upload": {
            if (!this.device || !uploadAllowed()) forbidden();
            result = await phoneUploads(this.host).upload(
              p,
              workspace,
              this.device.phoneId,
              uploadAllowed,
            );
            if (!uploadAllowed()) forbidden();
            break;
          }
          case "turn.steer": {
            if (
              !this.device?.trusted() ||
              !workspaceId ||
              workspaceId !== p.workspaceId
            )
              forbidden();
            const caps = await this.host.call<RemoteCapabilities>(
              "remote.capabilities",
            );
            if (!caps?.steer || !caps.runGuard)
              throw Object.assign(new Error("电脑暂不支持运行中引导"), {
                code: "UNSUPPORTED",
              });
            const content = await preparePhoneMessage(
              workspace,
              p.prompt,
              p.uploads,
              uploadAllowed,
            );
            if (this.closed) return;
            if (
              !this.device.trusted() ||
              !grant.allowed() ||
              (p.uploads?.length && !uploadAllowed())
            )
              forbidden();
            result = await this.host.call("remote.steer", {
              ...runTarget,
              commandId: p.commandId,
              ...content,
            });
            break;
          }
          case "file.write":
          case "git.mutate": {
            const allowed = () =>
              !this.closed &&
              !!workspaceId &&
              workspaceId === p.workspaceId &&
              !!this.workspaceIds?.().includes(workspaceId) &&
              !!this.writableWorkspaceIds?.().includes(workspaceId) &&
              access.grant.allowed() &&
              (!this.device || this.device.trusted());
            if (!allowed()) forbidden();
            const writer = phoneWrites(this.host);
            if (method === "file.write") {
              const { workspaceId: _id, ...input } = p;
              result = await writer.file({ ...input, workspace }, allowed);
            } else {
              result = await writer.mutate({ ...p, workspace }, allowed);
            }
            if (!allowed()) forbidden();
            break;
          }
          case "queue.list":
          case "queue.update": {
            const device = this.device;
            const grantedIds = this.workspaceIds;
            if (
              !device ||
              !workspaceId ||
              workspaceId !== p.workspaceId ||
              !grantedIds
            )
              forbidden();
            // Queued work survives a socket closing, never a revoked grant.
            const validGrant = access.grant.allowed;
            const writableIds =
              device.queueWritableWorkspaceIds ?? this.writableWorkspaceIds;
            if (
              method === "queue.update" &&
              p.action === "enqueue" &&
              p.uploads?.length &&
              !uploadAllowed()
            )
              forbidden();
            const allowed = () =>
              device.trusted() &&
              grantedIds().includes(workspaceId) &&
              validGrant();
            if (!allowed()) forbidden();
            result = await device.queue.request(
              {
                sessionId: p.sessionId,
                workspaceId,
                workspace,
                allowed,
                phoneId: device.phoneId,
                canUpload: () =>
                  allowed() && !!writableIds?.().includes(workspaceId),
              },
              method === "queue.update" ? p : undefined,
            );
            if (!allowed()) forbidden();
            break;
          }
          case "file.list":
          case "file.read":
          case "git.status":
          case "git.diff": {
            // Host file/Git schemas are strict and read-only. Dispatch only
            // the catalog path, never a client-selected alternate spelling.
            const { workspaceId: _id, ...params } = p;
            result = await this.host.call(`remote.${method}`, {
              ...params,
              workspace,
            });
            break;
          }
          case "session.list": {
            const list = await this.host.call<SessionSummary[]>(
              "session.list",
              { workspace, ...scope },
            );
            result = list.filter(
              (item) =>
                inWorkspace(item) &&
                (!workspaceId || access.owners?.[item.id] === workspaceId),
            );
            break;
          }
          case "session.create": {
            const created = await this.host.call<SessionRecord>(
              "session.create",
              { workspace, ...scope, title: p.title },
            );
            if (workspaceId && !inWorkspace(created)) forbidden();
            result = created;
            break;
          }
          case "session.get": {
            const record =
              access.session ??
              (await this.host.call<SessionRecord>("session.get", {
                id: p.sessionId,
                ...scope,
              }));
            if (!matches(record)) forbidden();
            result = record;
            break;
          }
          case "session.revision": {
            const { hostEpoch, seq } =
              await this.host.call<RemoteSessionRevision>(
                "remote.revision",
                session,
              );
            result = { hostEpoch, seq };
            break;
          }
          case "session.history": {
            const page = await this.host.call<TurnPage>("remote.history", {
              ...p,
              ...scope,
            });
            if (page?.sessionId !== p.sessionId) forbidden();
            result = page;
            break;
          }
          case "session.subscribe": {
            const subscription = slot!;
            subscription.allowed = grant.allowed;
            subscription.queue = [];
            const snapshot = await this.host.call<RemoteSnapshot>(
              "remote.snapshot",
              {
                id: p.sessionId,
                ...scope,
                ...(p.turns ? { turns: true } : {}),
              },
            );
            if (this.closed) return;
            if (!grant.allowed() || !matches(snapshot?.session)) forbidden();
            checkCurrent();
            if (subscription.overflow)
              throw Object.assign(new Error("会话更新过多，请重新订阅"), {
                code: "SNAPSHOT_OVERFLOW",
              });
            this.send({ type: "response", id, result: snapshot });
            const newer = subscription.queue.filter(
              (e) => e.hostEpoch !== snapshot.hostEpoch || e.seq > snapshot.seq,
            );
            subscription.queue = undefined;
            this.events(subscription, newer);
            return;
          }
          case "turn.send": {
            if (p.retryUploadReceipt && p.uploads?.length) {
              if (
                !this.device?.trusted() ||
                !workspaceId ||
                workspaceId !== p.workspaceId
              )
                forbidden();
              const receipt = await this.host.call<{
                runId: string;
                userMessageId: string;
                assistantMessageId: string;
                timestamp: number;
                remoteFingerprint: string;
              } | null>("remote.receipt", {
                ...session,
                commandId: p.commandId,
              });
              if (this.closed) return;
              if (!this.device?.trusted() || !grant.allowed()) forbidden();
              if (receipt) {
                const digest = remoteTurnFingerprint({
                  workspace,
                  ...describePhoneMessage(workspace, p.prompt, p.uploads),
                  model: p.model,
                  remotePermissionMode: p.permissionMode,
                });
                if (receipt.remoteFingerprint !== digest)
                  throw Object.assign(
                    new Error("Command identifier reused with different input"),
                    { code: "CONFLICT" },
                  );
                const { runId, userMessageId, assistantMessageId, timestamp } =
                  receipt;
                result = {
                  runId,
                  userMessageId,
                  assistantMessageId,
                  timestamp,
                };
                break;
              }
            }
            if (p.permissionMode) {
              // Older hosts can ignore unknown send fields. Never let a
              // restricted request run with the desktop default instead.
              const policy = await this.host.call<RemoteCapabilities>(
                "remote.capabilities",
              );
              if (this.closed) return;
              if (!grant.allowed()) forbidden();
              if (
                !policy?.permissionModes?.length ||
                !policy.desktopPermissionMode
              )
                throw Object.assign(new Error("电脑暂不支持手机选择权限"), {
                  code: "PERMISSION_MODE_UNAVAILABLE",
                });
              // The Host rechecks the ceiling after resolving idempotent
              // retries, so a previous result can still be recovered.
            }
            const content = p.uploads?.length
              ? await preparePhoneMessage(
                  workspace,
                  p.prompt,
                  p.uploads,
                  uploadAllowed,
                )
              : { prompt: p.prompt };
            if (p.uploads?.length && !uploadAllowed()) forbidden();
            result = await this.host.call("send", {
              ...session,
              workspace,
              ...content,
              remoteCommandId: p.commandId,
              model: p.model,
              ...(p.permissionMode
                ? { remotePermissionMode: p.permissionMode }
                : {}),
            });
            break;
          }
          case "turn.abort":
            result = await this.host.call("abort", runTarget);
            break;
          case "approval.respond":
            if (p.feedback) {
              const policy = await this.host.call<RemoteCapabilities>(
                "remote.capabilities",
              );
              if (this.closed) return;
              if (!grant.allowed()) forbidden();
              if (!policy.planFeedback)
                throw Object.assign(new Error("当前电脑不支持计划反馈"), {
                  code: "UNSUPPORTED",
                });
            }
            result = await this.host.call("approval", {
              ...runTarget,
              requestId: p.requestId,
              ...(p.feedback ? { planFeedback: true } : {}),
              verdict: {
                approved: p.approved,
                ...(p.feedback ? { reason: p.feedback } : {}),
              },
            });
            break;
        }
        if (!grant.allowed()) forbidden();
      }
      if (!this.closed) this.send({ type: "response", id, result });
    } catch (error) {
      if (this.closed) return;
      if (slot && sessionId && this.subscriptions.get(sessionId) === slot)
        this.subscriptions.delete(sessionId);
      this.send({
        type: "response",
        id,
        error:
          grant && !grant.allowed()
            ? { code: "FORBIDDEN", message: "工作区未开放远程访问" }
            : {
                code: remoteErrorCode(error),
                message: remoteErrorMessage(error),
              },
      });
    }
  }
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.off();
    this.subscriptions.clear();
  }
}
