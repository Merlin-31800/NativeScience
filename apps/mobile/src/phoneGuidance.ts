import type { RemoteClient } from "../../../src/shared/RemoteClient";
import type { UploadedAttachment } from "../../../src/shared/remoteUpload";
import { conversationKey, type MobileDraftStore } from "./MobileDraftStore";
import { t } from "./mobileText";
interface Scope {
  drafts: MobileDraftStore;
  hostId: string;
  workspaceKey: string;
  sessionId: string;
}
interface Input extends Scope {
  remote: Pick<RemoteClient, "request">;
  workspaceId: string;
  expectedRunId: string;
  prompt: string;
  uploads?: UploadedAttachment[];
  uuid(): string;
}
interface Receipt {
  commandId: string;
  signature: string;
  prompt: string;
  uploads?: UploadedAttachment[];
  busy: boolean;
}
const pending = new WeakMap<MobileDraftStore, Map<string, Receipt>>();
function key(scope: Scope) {
  return conversationKey(scope.hostId, scope.sessionId, scope.workspaceKey);
}
function delivered(scope: Scope, receipt: Receipt) {
  const entries = pending.get(scope.drafts);
  if (entries?.get(key(scope)) !== receipt) return;
  entries.delete(key(scope));
  scope.drafts.delivered(
    scope.hostId,
    scope.sessionId,
    scope.workspaceKey,
    receipt.prompt,
    receipt.uploads,
  );
}
export function acknowledgeGuidance(
  scope: Scope,
  messages: ReadonlyArray<{ id: string }>,
) {
  const receipt = pending.get(scope.drafts)?.get(key(scope));
  if (
    receipt &&
    messages.some((message) => message.id === "steer_" + receipt.commandId)
  )
    delivered(scope, receipt);
}
export async function sendGuidance(input: Input) {
  const {
    drafts,
    remote,
    sessionId,
    workspaceId,
    expectedRunId,
    prompt,
    uploads,
  } = input;
  if (!expectedRunId || !prompt.trim()) return false;
  let entries = pending.get(drafts);
  if (!entries) {
    entries = new Map();
    pending.set(drafts, entries);
  }
  const previous = entries.get(key(input));
  if (previous?.busy) return false;
  const signature = JSON.stringify([
    workspaceId,
    expectedRunId,
    prompt,
    uploads?.map((item) => [item.id, item.sha256]),
  ]);
  const receipt =
    previous?.signature === signature
      ? previous
      : { commandId: input.uuid(), signature, prompt, uploads, busy: false };
  entries.set(key(input), receipt);
  receipt.busy = true;
  try {
    const result = await remote.request<{ runId: string; commandId: string }>({
      method: "turn.steer",
      params: {
        sessionId,
        workspaceId,
        expectedRunId,
        commandId: receipt.commandId,
        prompt,
        ...(uploads?.length ? { uploads } : {}),
      },
    });
    if (
      result?.runId !== expectedRunId ||
      result.commandId !== receipt.commandId
    )
      throw new Error(t("Guidance uncertain"));
    delivered(input, receipt);
    return true;
  } catch (error) {
    // A live event can confirm delivery even when its RPC reply was lost.
    if (entries.get(key(input)) !== receipt) return true;
    throw error;
  } finally {
    receipt.busy = false;
  }
}
