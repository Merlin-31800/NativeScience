import type { RemoteClient } from "../../../src/shared/RemoteClient";
import {
  FILE_TEXT_LIMIT,
  type RemoteFile,
} from "../../../src/shared/remoteFiles";
import type { RemoteCapabilities } from "../../../src/shared/remoteProtocol";

export type EditableFile = Extract<RemoteFile, { kind: "text" }> & {
  version: string;
};
type Remote = Pick<RemoteClient, "request">;
type Scope = { workspace: string; workspaceId: string };
export function canEditFile(
  file: RemoteFile | undefined,
  workspaceId: string | undefined,
  grants: readonly string[] | undefined,
): file is EditableFile {
  return !!(
    workspaceId &&
    Array.isArray(grants) &&
    grants.includes(workspaceId) &&
    file?.kind === "text" &&
    typeof file.version === "string" &&
    file.version.length
  );
}
type State = {
  text: string;
  status:
    | "saved"
    | "dirty"
    | "saving"
    | "loading"
    | "offline"
    | "denied"
    | "invalid"
    | "failed"
    | "conflict"
    | "oversize"
    | "paused";
};
function failure(error: unknown, writing = false): State["status"] {
  const code = (error as { code?: string })?.code;
  if (writing && code === "UNSUPPORTED_FILE") return "invalid";
  if (code === "CONFLICT" || code === "NOT_FOUND" || code === "ENOENT")
    return "conflict";
  if (code === "TOO_LARGE" || code === "PAYLOAD_TOO_LARGE") return "oversize";
  if (
    code === "FORBIDDEN" ||
    code === "UNSUPPORTED_FILE" ||
    code === "ACCESS_DENIED" ||
    code === "METHOD_NOT_FOUND"
  )
    return "denied";
  return "failed";
}
const normalize = (content: string) => content.replace(/\r\n?/g, "\n");
const delay = 800;

// Survive a workspace switch in the same authenticated client. Nothing is
// serialized to disk or shared between hosts. Reopening requires a fresh grant.
const drafts = new WeakMap<
  Remote,
  Map<string, { text: string; version: string }>
>();
// The request can outlive the component that sent it. A new editor for the
// same client, workspace and file must see the post-write disk version.
const pendingWrites = new WeakMap<Remote, Map<string, Promise<void>>>();

export class PhoneFileEditor {
  private readonly key: string;
  private readonly listeners = new Set<() => void>();
  private state: State;
  private generation = 0;
  private timer?: ReturnType<typeof setTimeout>;
  private writing?: Promise<void>;
  private reviewed?: EditableFile;
  private lineEnding: string;
  private clean: string;
  private draftVersion: string;
  constructor(
    private remote: Remote,
    private scope: Scope,
    private file: EditableFile,
  ) {
    this.key = JSON.stringify([scope.workspaceId, scope.workspace, file.path]);
    this.lineEnding = this.separator(file.content);
    this.clean = normalize(file.content);
    const cached = drafts.get(remote)?.get(this.key);
    this.draftVersion = cached?.version ?? file.version;
    const text = cached?.text ?? this.clean;
    this.state = {
      text,
      status:
        text === this.clean
          ? "saved"
          : cached?.version === file.version
            ? "paused"
            : "conflict",
    };
    if (
      pendingWrites.get(remote)?.has(this.key) ||
      (cached && text === this.clean)
    ) {
      // The preview may have been fetched while a write was pending, even
      // if it finished before this editor was opened.
      void this.refresh();
    }
  }
  snapshot = () => this.state;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };
  get savedFile() {
    return this.file;
  }
  get comparison() {
    return this.reviewed;
  }
  private separator(text: string) {
    return text.match(/\r\n|\n|\r/)?.[0] ?? "\n";
  }
  private update(status: State["status"], text = this.state.text) {
    this.state = { text, status };
    if (status === "saved") this.discard();
    else if (
      text !== this.clean ||
      status === "saving" ||
      drafts.get(this.remote)?.has(this.key)
    ) {
      let store = drafts.get(this.remote);
      if (!store) {
        store = new Map();
        drafts.set(this.remote, store);
      }
      store.set(this.key, { text, version: this.draftVersion });
    }
    this.listeners.forEach((fn) => fn());
  }
  private clearTimer() {
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = undefined;
  }
  private schedule() {
    this.clearTimer();
    if (this.state.status === "dirty")
      this.timer = setTimeout(() => {
        void this.save();
      }, delay);
  }
  edit(content: string) {
    const { status } = this.state;
    if (status === "loading" || status === "denied" || status === "offline")
      return;
    const text = normalize(content);
    if (text === this.state.text) return;
    if (
      status === "saving" ||
      status === "conflict" ||
      status === "failed" ||
      status === "paused"
    ) {
      this.update(status, text);
      return;
    }
    this.update(text === this.clean ? "saved" : "dirty", text);
    this.schedule();
  }
  private adopt(file: EditableFile) {
    this.file = file;
    this.draftVersion = file.version;
    this.clean = normalize(file.content);
    if (/[\r\n]/.test(file.content))
      this.lineEnding = this.separator(file.content);
  }
  private async save(reviewedVersion?: string) {
    if (this.writing) return this.writing;
    if (this.state.status !== "dirty") return;
    this.clearTimer();
    const generation = this.generation;
    const { text } = this.state;
    const { path } = this.file;
    const version = reviewedVersion ?? this.file.version;
    const content =
      this.lineEnding === "\n" ? text : text.replace(/\n/g, this.lineEnding);
    if (content.length > FILE_TEXT_LIMIT) {
      this.update("oversize");
      return;
    }
    this.update("saving");
    const task = async () => {
      try {
        const result = await this.remote.request<RemoteFile>({
          method: "file.write",
          params: { ...this.scope, path, version, content },
        });
        if (generation !== this.generation) return;
        if (
          result?.path !== path ||
          result.kind !== "text" ||
          !result.version ||
          normalize(result.content) !== text
        ) {
          this.update("failed");
          return;
        }
        this.adopt({ ...result, version: result.version });
        this.update(this.state.text === text ? "saved" : "dirty");
        this.schedule();
      } catch (error) {
        if (generation !== this.generation) return;
        const reason = failure(error, true);
        if (
          (reason === "invalid" || reason === "oversize") &&
          this.state.text !== text
        ) {
          // A rejection applies only to the sent snapshot. The user may
          // already have corrected the buffer while the write was pending.
          this.update(this.state.text === this.clean ? "saved" : "dirty");
          this.schedule();
        } else this.update(reason);
      }
    };
    let queue = pendingWrites.get(this.remote);
    if (!queue) {
      queue = new Map();
      pendingWrites.set(this.remote, queue);
    }
    const writing = task();
    this.writing = writing;
    queue.set(this.key, writing);
    try {
      await writing;
    } finally {
      if (queue.get(this.key) === writing) queue.delete(this.key);
      if (generation === this.generation) this.writing = undefined;
    }
  }
  async flush() {
    const generation = this.generation;
    if (this.writing) await this.writing;
    if (generation === this.generation && this.state.status === "dirty")
      await this.save();
    return generation === this.generation && this.state.status === "saved";
  }
  pause() {
    this.clearTimer();
    this.reviewed = undefined;
    this.generation++;
    this.writing = undefined;
    this.update("offline");
  }
  private discard() {
    drafts.get(this.remote)?.delete(this.key);
  }
  abandon() {
    this.clearTimer();
    this.generation++;
    this.update("saved", this.clean);
  }
  // No automatic replay after a disconnect. A late acknowledgement may mean
  // the original save already reached disk. Check that before offering retry.
  async refresh(discard = false) {
    if (this.writing) return;
    const generation = ++this.generation;
    this.clearTimer();
    this.reviewed = undefined;
    const { text } = this.state;
    // An undo can restore the previous clean text during an unacknowledged
    // save. In that case keep the undo until the user reconciles the disk.
    const modified = drafts.get(this.remote)?.has(this.key);
    this.update("loading");
    try {
      const pending = pendingWrites.get(this.remote)?.get(this.key);
      if (pending) {
        await pending;
        if (generation !== this.generation) return;
      }
      const caps = await this.remote.request<RemoteCapabilities>({
        method: "capabilities.get",
        params: {},
      });
      if (generation !== this.generation) return;
      if (
        caps?.files?.readOnly !== true ||
        !canEditFile(
          this.file,
          this.scope.workspaceId,
          caps.writableWorkspaceIds,
        )
      ) {
        this.update("denied");
        return;
      }
      const value = await this.remote.request<RemoteFile>({
        method: "file.read",
        params: { ...this.scope, path: this.file.path },
      });
      if (generation !== this.generation) return;
      if (
        value?.path !== this.file.path ||
        !canEditFile(value, this.scope.workspaceId, caps.writableWorkspaceIds)
      ) {
        this.update("denied");
        return;
      }
      if (discard || !modified || text === normalize(value.content)) {
        this.adopt(value);
        this.update("saved", this.clean);
        return;
      }
      if (value.version !== this.draftVersion) this.reviewed = value;
      this.update(this.reviewed ? "conflict" : "paused");
    } catch (error) {
      if (generation === this.generation) this.update(failure(error));
    }
  }
  // Only the version the user just inspected can be replaced. A second
  // concurrent edit will cause another conflict. There is no force flag.
  async replaceReviewed() {
    if (this.state.status !== "conflict" || !this.reviewed) return;
    const { version } = this.reviewed;
    this.reviewed = undefined;
    this.update("dirty");
    await this.save(version);
  }
  async retry() {
    if (this.state.status === "invalid" || this.state.status === "oversize")
      return;
    const generation = this.generation + 1;
    await this.refresh();
    if (generation !== this.generation || this.state.status !== "paused")
      return;
    this.update("dirty");
    await this.save();
  }
}
