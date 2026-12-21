import type { RemoteClient } from "../../../src/shared/RemoteClient";
import type { UploadedAttachment } from "../../../src/shared/remoteUpload";
import type {
  QueueAction,
  RemoteTaskQueueState,
  QueueUpdate,
} from "../../../src/shared/remoteTaskQueue";
import { t } from "./mobileText";

interface Snapshot {
  queue: RemoteTaskQueueState;
  ready: boolean;
  busy: boolean;
  error?: string;
  unconfirmed?: string;
  unconfirmedUploads?: UploadedAttachment[];
}
export const emptyQueue: Snapshot = {
  queue: { items: [], paused: false, revision: 0 },
  ready: false,
  busy: false,
};
type Enqueue = Extract<QueueUpdate, { action: "enqueue" }>;
export interface QueueReceipt {
  pending?: Enqueue;
}
export function sameUploads(
  a: readonly UploadedAttachment[] = [],
  b: readonly UploadedAttachment[] = [],
) {
  return (
    a.length === b.length &&
    a.every((file, i) => {
      const other = b[i];
      return (
        file.id === other.id &&
        file.sha256 === other.sha256 &&
        file.relativePath === other.relativePath &&
        file.name === other.name &&
        file.size === other.size &&
        file.mimeType === other.mimeType
      );
    })
  );
}
function unconfirmed({ pending }: QueueReceipt) {
  return {
    unconfirmed: pending?.prompt,
    unconfirmedUploads: pending?.uploads?.map((file) => ({ ...file })),
  };
}
const receipts = new WeakMap<object, Map<string, QueueReceipt>>();
// Use the login's draft store as the lifetime boundary. A pending receipt
// must not outlive a logout, but can outlive a socket or conversation view.
export function queueReceipt(owner: object, key: string) {
  let bySession = receipts.get(owner);
  if (!bySession) {
    bySession = new Map();
    receipts.set(owner, bySession);
  }
  let receipt = bySession.get(key);
  if (!receipt) {
    receipt = {};
    bySession.set(key, receipt);
  }
  return receipt;
}

// A single client belongs to one computer, workspace and conversation.
export class PhoneQueue {
  private value = emptyQueue;
  private generation = 0;
  private listeners = new Set<() => void>();
  constructor(
    private remote: Pick<RemoteClient, "request">,
    private scope: { sessionId: string; workspaceId: string },
    private uuid: () => string,
    private receipt: QueueReceipt = {},
  ) {
    if (receipt.pending)
      this.value = {
        ...emptyQueue,
        ...unconfirmed(receipt),
        error: t("Queue update failed"),
      };
  }
  snapshot = () => this.value;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };
  private update(patch: Partial<Snapshot>) {
    this.value = { ...this.value, ...patch };
    for (const listener of this.listeners) listener();
  }
  async refresh(automatic = false) {
    if (this.value.busy) return;
    const id = ++this.generation;
    try {
      const queue = await this.remote.request<RemoteTaskQueueState>({
        method: "queue.list",
        params: this.scope,
      });
      if (id !== this.generation) return;
      this.update({
        queue,
        ready: true,
        ...unconfirmed(this.receipt),
        error:
          automatic && (this.value.ready || this.receipt.pending)
            ? this.value.error
            : undefined,
      });
    } catch {
      if (id === this.generation)
        this.update({ ready: false, error: t("Queue unavailable") });
    }
  }
  async change(action: QueueAction, revision = this.value.queue.revision) {
    if (
      !this.value.ready ||
      this.value.busy ||
      revision !== this.value.queue.revision
    )
      return false;
    ++this.generation;
    this.update({ busy: true, error: undefined });
    let sending: Enqueue | undefined;
    try {
      const retry =
        action.action === "enqueue" &&
        this.receipt.pending?.prompt === action.prompt &&
        sameUploads(this.receipt.pending.uploads, action.uploads)
          ? this.receipt.pending
          : undefined;
      if (
        retry &&
        action.action === "enqueue" &&
        (retry.permissionMode !== action.permissionMode ||
          retry.model?.modelId !== action.model?.modelId ||
          retry.model?.providerId !== action.model?.providerId)
      ) {
        this.update({ busy: false, error: t("Retry original queue settings") });
        return false;
      }
      const params = retry ?? {
        ...this.scope,
        ...action,
        ...(action.action === "enqueue" && action.uploads
          ? { uploads: action.uploads.map((file) => ({ ...file })) }
          : {}),
        revision,
        operationId: this.uuid(),
      };
      if (params.action === "enqueue") this.receipt.pending = sending = params;
      const queue = await this.remote.request<RemoteTaskQueueState>({
        method: "queue.update",
        params,
      });
      if (sending && this.receipt.pending === sending)
        this.receipt.pending = undefined;
      this.update({
        queue,
        busy: false,
        ...unconfirmed(this.receipt),
      });
      return true;
    } catch (error) {
      const code = (error as { code?: string })?.code;
      if (
        sending &&
        this.receipt.pending === sending &&
        ["CONFLICT", "FORBIDDEN", "INVALID_REQUEST", "QUEUE_FULL"].includes(
          code ?? "",
        )
      )
        this.receipt.pending = undefined;
      this.update({
        busy: false,
        ready: false,
        ...unconfirmed(this.receipt),
      });
      await this.refresh();
      this.update({
        error:
          error instanceof Error && error.message
            ? error.message
            : t("Queue update failed"),
      });
      return false;
    }
  }
}
