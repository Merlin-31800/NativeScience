import { createHash } from "node:crypto";
import type { AcceptedTurn } from "../../shared/agentHostProtocol";
import {
  QUEUE_LIMIT,
  queueUpdateSchema,
  type QueueUpdate,
  type RemoteTaskQueueItem,
  type RemoteTaskQueueState,
} from "../../shared/remoteTaskQueue";
import type { RemoteHostClient } from "./RemoteBridge";
import { preparePhoneMessage } from "./preparePhoneMessage";

interface Access {
  sessionId: string;
  workspaceId: string;
  workspace: string;
  phoneId: string;
  /** Device trust and workspace grants outlive a transient socket. */
  allowed(): boolean;
  canUpload?(): boolean;
}
interface Entry {
  item: RemoteTaskQueueItem;
  access: Access;
}
function permitted({ item, access }: Entry) {
  return access.allowed() && (!item.uploads?.length || !!access.canUpload?.());
}
interface Status {
  hostEpoch: string;
  runId?: string;
  lastRunId?: string;
  lastFailed: boolean;
}
interface Queue {
  entries: Entry[];
  revision: number;
  paused: boolean;
  error?: string;
  dispatching?: Entry;
  interrupt?: { entry: Entry; expectedRunId: string; by: Access };
  checking?: boolean;
  timer?: ReturnType<typeof setTimeout>;
  epoch?: string;
  waitingFor?: string;
  resume?: boolean;
  recent: Map<string, string>;
}
function reject(message: string, code = "CONFLICT"): never {
  throw Object.assign(new Error(message), { code });
}
const pauseMessages = new Map([
  ["STALE_RUN", "任务已切换，请核对队列后继续。"],
  ["APPROVAL_PENDING", "当前任务等待审批，请先处理审批请求。"],
  ["PERMISSION_MODE_UNAVAILABLE", "电脑权限已变化，请核对任务权限。"],
  ["MODEL_UNAVAILABLE", "所选模型不可用，请核对任务。"],
  ["FORBIDDEN", "工作区授权已变化。"],
]);
/** Reserve room for encryption, base64 and the RPC envelope in a 2 MiB relay frame.
 * JS length alone undercounts escaped control characters and non-ASCII text. */
function checkSize(q: Queue, item: RemoteTaskQueueItem) {
  const items = q.entries
    .filter((e) => e.item.id !== item.id)
    .map((e) => e.item);
  if (Buffer.byteLength(JSON.stringify([...items, item])) > 1280 * 1024)
    reject("队列内容过长，请缩短任务后重试。", "QUEUE_FULL");
}
function view(q: Queue): RemoteTaskQueueState {
  const dispatching = q.dispatching ?? q.interrupt?.entry;
  return {
    revision: q.revision,
    paused: q.paused,
    items: q.entries.map(({ item }) => ({
      ...item,
      ...(item.uploads
        ? { uploads: item.uploads.map((file) => ({ ...file })) }
        : {}),
      ...(item.model ? { model: { ...item.model } } : {}),
    })),
    ...(dispatching ? { dispatching: dispatching.item.id } : {}),
    ...(q.error ? { error: q.error } : {}),
  };
}

/** One coordinator per desktop service. Pending work survives a phone reconnect
 * and never depends on which session a phone is currently viewing. */
export class RemoteTaskQueue {
  private readonly slots = new Map<string, Queue>();
  private off?: () => void;
  private closed = false;
  constructor(private readonly host: RemoteHostClient) {}

  clear() {
    for (const slot of this.slots.values()) clearTimeout(slot.timer);
    this.slots.clear();
    this.off?.();
    this.off = undefined;
  }
  close() {
    this.closed = true;
    this.clear();
  }
  prune() {
    for (const slot of this.slots.values()) {
      const kept = slot.entries.filter(permitted);
      if (kept.length === slot.entries.length) continue;
      slot.entries = kept;
      if (slot.dispatching && !kept.includes(slot.dispatching))
        slot.dispatching = undefined;
      if (!kept.length) this.empty(slot);
      else this.pause(slot, "工作区或设备权限已变化，请检查剩余任务。");
    }
  }
  private empty(q: Queue) {
    clearTimeout(q.timer);
    q.interrupt = undefined;
    q.paused = false;
    q.error = undefined;
    q.waitingFor = undefined;
    q.epoch = undefined;
    q.resume = false;
    q.revision++;
  }
  private pause(q: Queue, message?: string) {
    clearTimeout(q.timer);
    q.interrupt = undefined;
    q.paused = true;
    q.error = message;
    q.revision++;
  }
  private subscribe() {
    this.off ??= this.host.subscribeEvents((batch) => {
      for (const { sessionId, event } of batch) {
        if (
          event.type !== "status_change" ||
          !["completed", "error", "idle"].includes(event.status)
        )
          continue;
        for (const queue of this.slots.values()) {
          if (queue.entries[0]?.access.sessionId === sessionId)
            this.schedule(queue);
        }
      }
    });
  }
  async request(
    access: Access,
    raw?: QueueUpdate,
  ): Promise<RemoteTaskQueueState> {
    if (this.closed || !access.workspaceId || !access.allowed())
      reject("工作区未开放远程访问", "FORBIDDEN");
    this.prune();
    const key = JSON.stringify([access.workspaceId, access.sessionId]);
    const slot = this.slots.get(key);
    if (!raw)
      return slot ? view(slot) : { items: [], revision: 0, paused: false };
    const action = queueUpdateSchema.parse(raw);
    if (
      action.sessionId !== access.sessionId ||
      action.workspaceId !== access.workspaceId
    )
      reject("会话已变更", "FORBIDDEN");
    const q: Queue = slot ?? {
      entries: [],
      revision: 0,
      paused: false,
      recent: new Map(),
    };
    const digest = createHash("sha256")
      .update(JSON.stringify([access.phoneId, action]))
      .digest("hex");
    const prior = q.recent.get(action.operationId);
    if (prior) {
      if (prior !== digest) reject("不能复用同一个操作编号");
      return view(q);
    }
    if (action.revision !== q.revision) reject("队列已更新，请刷新后重试");
    if (q.interrupt && action.action !== "pause")
      reject("正在中断当前任务，请稍后重试");
    switch (action.action) {
      case "enqueue": {
        if (action.uploads?.length && !access.canUpload?.())
          reject("当前工作区未开放附件上传", "FORBIDDEN");
        if (q.entries.some((e) => e.item.id === action.operationId))
          reject("不能复用同一个操作编号");
        if (q.entries.length >= QUEUE_LIMIT)
          reject("队列已满，请等部分任务完成后重试。", "QUEUE_FULL");
        const item: RemoteTaskQueueItem = {
          id: action.operationId,
          prompt: action.prompt,
          ...(action.uploads?.length ? { uploads: action.uploads } : {}),
          ...(action.permissionMode
            ? { permissionMode: action.permissionMode }
            : {}),
          ...(action.model ? { model: action.model } : {}),
        };
        checkSize(q, item);
        if (!q.entries.length) q.waitingFor = action.expectedRunId;
        q.entries.push({ item, access });
        break;
      }
      case "interrupt": {
        const index = q.entries.findIndex((e) => e.item.id === action.id);
        const entry = q.entries[index];
        if (!entry || q.paused || q.dispatching)
          reject("队列状态已变化，请刷新后重试");
        if (entry.access.phoneId !== access.phoneId)
          reject("仅提交任务的设备可中断后发送", "FORBIDDEN");
        if (entry.item.uploads?.length && !access.canUpload?.())
          reject("当前工作区未开放附件上传", "FORBIDDEN");
        q.entries.splice(index, 1);
        q.entries.unshift(entry);
        q.interrupt = {
          entry,
          expectedRunId: action.expectedRunId,
          by: access,
        };
        break;
      }
      case "edit":
      case "move":
      case "remove": {
        const index = q.entries.findIndex((row) => row.item.id === action.id);
        const row = q.entries[index];
        if (!row || row === q.dispatching) reject("任务已开始发送或已移除");
        if (action.action === "edit") {
          if (row.access.phoneId !== access.phoneId)
            reject("仅提交任务的设备可修改内容", "FORBIDDEN");
          const edited = { ...row.item, prompt: action.prompt };
          checkSize(q, edited);
          row.item = edited;
        } else if (action.action === "move") {
          if (
            action.index >= q.entries.length ||
            (q.dispatching && action.index === 0)
          )
            reject("队列位置已变更");
          q.entries.splice(index, 1);
          q.entries.splice(action.index, 0, row);
        } else q.entries.splice(index, 1);
        break;
      }
      case "pause":
        if (!q.entries.length || q.paused)
          reject("队列状态已变化，请刷新后重试");
        q.interrupt = undefined;
        q.paused = true;
        q.error = undefined;
        break;
      case "resume":
        if (!q.paused || q.dispatching) reject("队列状态已变化，请刷新后重试");
        q.paused = false;
        q.resume = true;
        q.error = undefined;
        break;
    }
    q.recent.set(action.operationId, digest);
    if (q.recent.size > 128) q.recent.delete(q.recent.keys().next().value!);
    this.slots.set(key, q);
    if (q.entries.length) {
      ++q.revision;
      this.subscribe();
      this.schedule(q);
    } else this.empty(q);
    return view(q);
  }

  private schedule(q: Queue, delay = 0) {
    clearTimeout(q.timer);
    if (this.closed || q.paused || !q.entries.length || q.checking) return;
    q.timer = setTimeout(() => void this.pump(q), delay);
    q.timer.unref?.();
  }

  private async pump(q: Queue) {
    const entry = q.entries[0];
    if (this.closed || q.paused || !entry || q.checking) return;
    const { workspace, workspaceId, sessionId } = entry.access;
    const interrupt = q.interrupt;
    const { prompt, model, permissionMode, uploads } = entry.item;
    const options = {
      ...(model ? { model } : {}),
      ...(permissionMode ? { remotePermissionMode: permissionMode } : {}),
    };
    const key = JSON.stringify([workspaceId, sessionId]);
    const revision = q.revision;
    const alive = () => !this.closed && this.slots.get(key) === q;
    const current = () =>
      alive() && !q.paused && q.entries[0] === entry && q.revision === revision;
    const canProceed = () => {
      if (!current()) return false;
      if (!permitted(entry)) {
        this.prune();
        return false;
      }
      if (
        interrupt &&
        (!interrupt.by.allowed() ||
          (uploads?.length && !interrupt.by.canUpload?.()))
      ) {
        this.pause(q, "设备授权已变化，请核对任务。");
        return false;
      }
      return true;
    };
    const prepare = () =>
      preparePhoneMessage(workspace, prompt, uploads, canProceed).catch(() => {
        if (canProceed())
          this.pause(q, "无法核验附件，请检查文件或移除任务后重新上传。");
      });
    let delay = 0;
    q.checking = true;
    try {
      await this.host.ensureStarted();
      if (!canProceed()) return;
      // Invalid uploads must never stop a live run. The file or its grant
      // can change during the stop, so verify again just before sending.
      if (interrupt && uploads?.length) {
        if (!(await prepare()) || !canProceed()) return;
      }
      // The Host checks the exact published run and waits for its durable
      // abort. Never retry a lost interrupt or fall back to unguarded abort.
      const status = interrupt
        ? await this.host.call<Status & { interrupted: true }>(
            "remote.queueInterrupt",
            {
              sessionId,
              workspaceId,
              expectedRunId: interrupt.expectedRunId,
              confirmed: true,
              ...options,
            },
          )
        : await this.host.call<Status>("remote.queueState", {
            sessionId,
            workspaceId,
          });
      if (!canProceed()) return;
      if (
        interrupt &&
        (!("interrupted" in status) ||
          status.interrupted !== true ||
          status.lastRunId !== interrupt.expectedRunId ||
          status.runId)
      ) {
        this.pause(q, "未能确认中断结果，请核对后继续。");
        return;
      }
      if (
        !status.hostEpoch ||
        (!interrupt && typeof status.lastFailed !== "boolean")
      ) {
        this.pause(q, "无法确认上一项任务状态，请检查电脑连接。");
        return;
      }
      if (!q.resume && q.epoch && q.epoch !== status.hostEpoch) {
        this.pause(q, "电脑已重连，请核对队列后继续。");
        return;
      }
      q.epoch = status.hostEpoch;
      if (
        !q.resume &&
        !interrupt &&
        ((status.lastFailed &&
          (!status.runId || status.runId !== q.waitingFor)) ||
          (q.waitingFor &&
            q.waitingFor !== status.runId &&
            status.lastRunId !== q.waitingFor))
      ) {
        this.pause(q, "上一项任务中断，请检查后继续。");
        return;
      }
      q.resume = false;
      if (status.runId) {
        q.waitingFor = status.runId;
        delay = 2500;
        return;
      }
      const message = uploads?.length ? await prepare() : { prompt };
      if (!message || (uploads?.length && !canProceed())) return;
      q.interrupt = undefined;
      q.dispatching = entry;
      ++q.revision;
      // Capture one command identity and the original mode/model. A lost
      // response can only be retried manually with this same identity.
      const admitted = await this.host.call<AcceptedTurn>("send", {
        sessionId,
        workspace,
        workspaceId,
        ...message,
        // The enqueue UUID survives a queue reset so the durable host receipt
        // still deduplicates a lost phone acknowledgment.
        remoteCommandId: entry.item.id,
        queuePredecessor: {
          hostEpoch: status.hostEpoch,
          lastRunId: status.lastRunId,
        },
        ...options,
      });
      if (!alive() || q.entries[0] !== entry) return;
      q.entries.shift();
      q.waitingFor = admitted.runId;
      if (q.entries.length) ++q.revision;
      else this.empty(q);
    } catch (err) {
      if (!alive() || (!current() && q.dispatching !== entry)) return;
      const code = (err as { code?: string })?.code;
      this.pause(
        q,
        pauseMessages.get(code ?? "") ?? "未能确认任务状态，请核对后继续。",
      );
    } finally {
      q.dispatching = undefined;
      q.checking = false;
      if (alive()) this.schedule(q, delay);
    }
  }
}
