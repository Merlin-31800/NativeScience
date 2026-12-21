import type { RemoteModelSelection } from "../../../src/shared/remoteProtocol";
import type { PermissionMode } from "../../../src/shared/types";
import type { UploadedAttachment } from "../../../src/shared/remoteUpload";

export interface PendingSend {
  hostId: string;
  workspaceKey?: string;
  sessionId: string;
  commandId: string;
  prompt: string;
  uploads?: UploadedAttachment[];
  model?: RemoteModelSelection;
  permissionMode?: PermissionMode;
}
interface Storage {
  getItemAsync(key: string): Promise<string | null>;
  setItemAsync(key: string, value: string): Promise<void>;
}
export const conversationKey = (
  hostId: string,
  sessionId: string,
  workspace?: string,
) => JSON.stringify([hostId, sessionId, workspace]);

/** In-memory drafts; only uncertain, idempotent commands enter secure storage. */
export class MobileDraftStore {
  private drafts = new Map<string, string>();
  private uploads = new Map<string, UploadedAttachment[]>();
  // An explicit selection is local to this login. Only the immutable choice
  // on a pending command survives a restart for an idempotent retry.
  private permissions = new Map<string, PermissionMode>();
  private pending = new Map<string, PendingSend>();
  private listeners = new Set<() => void>();
  private revision = 0;
  private writes: Promise<void> = Promise.resolve();
  constructor(
    private storage: Storage,
    private storageKey: string,
  ) {}
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };
  version = () => this.revision;
  private changed() {
    this.revision++;
    this.listeners.forEach((listener) => listener());
  }
  async hydrate() {
    const raw = await this.storage.getItemAsync(this.storageKey);
    if (!raw) return;
    const parsed = JSON.parse(raw);
    // Accept the previous single-command format without losing an uncertain send.
    const commands = Array.isArray(parsed) ? parsed : [parsed];
    for (const item of commands) {
      if (
        item &&
        ["hostId", "sessionId", "commandId", "prompt"].every(
          (key) => typeof item[key] === "string" && item[key].length > 0,
        )
      ) {
        this.pending.set(
          conversationKey(item.hostId, item.sessionId, item.workspaceKey),
          item,
        );
      }
    }
    this.changed();
  }
  draft(hostId: string, sessionId: string, workspace?: string) {
    return this.drafts.get(conversationKey(hostId, sessionId, workspace)) ?? "";
  }
  uploadsFor(hostId: string, sessionId: string, workspace?: string) {
    return (
      this.uploads.get(conversationKey(hostId, sessionId, workspace)) ?? []
    );
  }
  setUploads(
    hostId: string,
    sessionId: string,
    items: UploadedAttachment[],
    workspace?: string,
  ) {
    const key = conversationKey(hostId, sessionId, workspace);
    if (this.pending.has(key)) return;
    if (items.length) this.uploads.set(key, items.slice());
    else this.uploads.delete(key);
    this.changed();
  }
  // A receipt belongs to the captured draft, never to text typed during the request.
  delivered(
    hostId: string,
    sessionId: string,
    workspace: string | undefined,
    prompt: string,
    uploads?: UploadedAttachment[],
  ) {
    const key = conversationKey(hostId, sessionId, workspace);
    if (this.drafts.get(key)?.trim() === prompt) this.drafts.delete(key);
    if (uploads?.length) {
      const rest = this.uploads
        .get(key)
        ?.filter((item) => !uploads.some((sent) => sent.id === item.id));
      if (rest?.length) this.uploads.set(key, rest);
      else this.uploads.delete(key);
    }
    this.changed();
  }
  pendingFor(hostId: string, sessionId: string, workspace?: string) {
    return this.pending.get(conversationKey(hostId, sessionId, workspace));
  }
  permissionFor(hostId: string, sessionId: string, workspace?: string) {
    return this.permissions.get(conversationKey(hostId, sessionId, workspace));
  }
  setPermission(
    hostId: string,
    sessionId: string,
    value: PermissionMode | undefined,
    workspace?: string,
  ) {
    const key = conversationKey(hostId, sessionId, workspace);
    if (this.pending.has(key) || this.permissions.get(key) === value) return;
    if (value) this.permissions.set(key, value);
    else this.permissions.delete(key);
    this.changed();
  }
  setDraft(
    hostId: string,
    sessionId: string,
    value: string,
    workspace?: string,
  ) {
    this.drafts.set(conversationKey(hostId, sessionId, workspace), value);
    this.changed();
  }
  private persist() {
    const content = JSON.stringify([...this.pending.values()]);
    const write = this.writes
      .catch(() => {})
      .then(() => this.storage.setItemAsync(this.storageKey, content));
    this.writes = write;
    return write;
  }
  async prepare(command: PendingSend) {
    const key = conversationKey(
      command.hostId,
      command.sessionId,
      command.workspaceKey,
    );
    const existing = this.pending.get(key);
    if (existing) {
      await this.writes;
      if (this.pending.get(key)?.commandId !== existing.commandId)
        throw new Error("待发送任务已更改，请重试");
      return existing;
    }
    this.pending.set(key, command);
    this.changed();
    try {
      await this.persist();
    } catch (error) {
      if (this.pending.get(key) === command) this.pending.delete(key);
      this.changed();
      throw error;
    }
    return command;
  }
  async complete(command: PendingSend, restoreDraft = false) {
    const key = conversationKey(
      command.hostId,
      command.sessionId,
      command.workspaceKey,
    );
    if (this.pending.get(key)?.commandId !== command.commandId) return;
    this.pending.delete(key);
    try {
      await this.persist();
    } catch (error) {
      if (!this.pending.has(key)) this.pending.set(key, command);
      this.changed();
      throw error;
    }
    if (!this.pending.has(key)) {
      if (restoreDraft) {
        this.drafts.set(key, command.prompt);
        if (command.uploads?.length) this.uploads.set(key, command.uploads);
        // A rejected command restored from secure storage still belongs to
        // its original permission mode, even after an app restart.
        if (command.permissionMode)
          this.permissions.set(key, command.permissionMode);
      } else {
        this.delivered(
          command.hostId,
          command.sessionId,
          command.workspaceKey,
          command.prompt,
          command.uploads,
        );
        return;
      }
    }
    this.changed();
  }
}
