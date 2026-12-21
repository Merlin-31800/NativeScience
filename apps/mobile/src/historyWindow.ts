import {
  useCallback,
  useRef,
  useState,
  type Dispatch,
  type SetStateAction,
} from "react";
import type { ChatMessage } from "../../../src/shared/types";
import type { HostEventEnvelope } from "../../../src/shared/agentHostProtocol";
import type { ChatState } from "../../../src/shared/chatReducer";
import type {
  RemoteClient,
  RemoteSubscribeRequest,
} from "../../../src/shared/RemoteClient";
import type {
  RemoteCapabilities,
  RemoteSessionRevision,
  RemoteSnapshot,
} from "../../../src/shared/remoteProtocol";
import {
  TURN_HISTORY,
  turnWindowStart,
  type TurnPage,
  type TurnPageInfo,
} from "../../../src/shared/turnPages";
import { t } from "./mobileText";

export const RECENT_MESSAGE_COUNT = TURN_HISTORY.pageSize;
export { turnWindowStart };

export function mountedHistoryStart(
  messages: ChatMessage[],
  anchorId: string | null,
) {
  if (anchorId !== null) {
    const index = messages.findIndex((message) => message.id === anchorId);
    if (index >= 0) return index;
  }
  return turnWindowStart(messages);
}

export function prependedOffset(
  previousHeight: number,
  nextHeight: number,
  previousOffset: number,
) {
  return Math.max(0, previousOffset + nextHeight - previousHeight);
}

// Some history pages overlap their cursor. Prefer the live copy, which may
// already contain streaming deltas received while the page was in flight.
function prependHistory(prefix: ChatMessage[], live: ChatMessage[]) {
  if (!prefix.length) return live;
  const seen = new Set(live.map((message) => message.id));
  const head = prefix.filter(({ id }) => {
    if (seen.has(id)) return false;
    seen.add(id);
    return true;
  });
  return head.concat(live);
}

const capabilities = new WeakMap<RemoteClient, Promise<RemoteCapabilities>>();
export function getCapabilities(
  remote: RemoteClient,
  refresh = false,
): Promise<RemoteCapabilities> {
  const pending = capabilities.get(remote);
  if (pending && !refresh) return pending;
  const probe = remote
    .request<RemoteCapabilities>({ method: "capabilities.get", params: {} })
    .catch((error) => {
      if (error.code === "INVALID_REQUEST" || error.code === "METHOD_NOT_FOUND")
        return {};
      if (capabilities.get(remote) === probe) capabilities.delete(remote);
      throw error;
    });
  capabilities.set(remote, probe);
  return probe;
}

interface Subscription {
  remote: RemoteClient;
  sessionId: string;
  request?: RemoteSubscribeRequest;
  workspaceId?: string;
  workspacePath?: string;
  useWorkspaceId?: boolean;
  supportsRevision?: boolean;
  probe?: Promise<void>;
  hostEpoch?: string;
  seq?: number;
  history?: TurnPageInfo;
  loading?: boolean;
}

interface HistoryOptions {
  client: { current: RemoteClient | undefined };
  sessionRef: { current: string };
  workspaceRef?: { current: { id?: string; path?: string } | undefined };
  sessionId: string;
  workspaceId?: string;
  chat: ChatState;
  setChat: Dispatch<SetStateAction<ChatState>>;
  onError(message: string): void;
  onSyncing?(): void;
  onSyncFailed?(error: Error): void;
}

/** The live subscription owns the tail. Only durable pages can extend its prefix. */
export function useRemoteHistory(opts: HistoryOptions) {
  const current = useRef(opts);
  current.current = opts;
  const subscription = useRef<Subscription | undefined>(undefined);
  const previous = useRef<Subscription | undefined>(undefined);
  const [paging, setPaging] = useState({
    hasOlder: false,
    loadingOlder: false,
  });

  function selectedScope(s: Subscription) {
    const workspace = current.current.workspaceRef;
    return (
      current.current.client.current === s.remote &&
      current.current.sessionRef.current === s.sessionId &&
      (!workspace ||
        (!!workspace.current &&
          workspace.current.id === s.workspaceId &&
          workspace.current.path === s.workspacePath))
    );
  }
  function owns(s: Subscription) {
    return subscription.current === s && selectedScope(s);
  }
  function publish(s: Subscription) {
    setPaging({ hasOlder: !!s.history?.hasOlder, loadingOlder: !!s.loading });
  }
  function reportSyncFailure(error: unknown) {
    const failure =
      error instanceof Error ? error : new Error(t("Unable to sync history"));
    const { onSyncFailed, onError } = current.current;
    if (onSyncFailed) onSyncFailed(failure);
    else onError(failure.message);
  }
  async function subscribe(
    remote: RemoteClient,
    sessionId: string,
    workspaceId?: string,
    repair?: "gap" | "reset",
  ): Promise<boolean> {
    const s: Subscription = {
      remote,
      sessionId,
      workspaceId,
      workspacePath: current.current.workspaceRef?.current?.path,
    };
    if (!selectedScope(s)) return false;
    const old = subscription.current;
    if (
      !old ||
      !owns(old) ||
      old.workspaceId !== workspaceId ||
      repair === "reset"
    )
      previous.current = undefined;
    else if (old.seq !== undefined) previous.current = old;
    // Reserve this generation before any await. Later events must wait for
    // its snapshot, including while the capabilities probe is still pending.
    subscription.current = s;
    if (repair) current.current.onSyncing?.();
    publish(s);
    try {
      const caps = await getCapabilities(remote);
      if (!owns(s)) return false;
      s.useWorkspaceId = !!caps.workspaceCatalog && !!s.workspaceId;
      s.supportsRevision = caps.sessionRevision;
      s.request = {
        method: "session.subscribe",
        params: {
          sessionId,
          ...(s.useWorkspaceId && { workspaceId: s.workspaceId }),
          ...(caps.history?.turns && { turns: true }),
        },
      };
      await remote.request(s.request);
      if (!owns(s)) return false;
      if (s.seq === undefined) throw new Error(t("Unable to sync history"));
      return true;
    } catch (error) {
      if (!owns(s)) return false;
      if (!repair) throw error;
      reportSyncFailure(error);
      return false;
    } finally {
      s.request = undefined;
    }
  }
  async function readRevision(s: Subscription) {
    let revision: RemoteSessionRevision;
    try {
      revision = await s.remote.request<RemoteSessionRevision>({
        method: "session.revision",
        params: {
          sessionId: s.sessionId,
          ...(s.useWorkspaceId && { workspaceId: s.workspaceId }),
        },
      });
    } catch (error) {
      // The connection health check already handles transient network errors.
      const code = (error as { code?: string })?.code;
      if (
        !owns(s) ||
        !["FORBIDDEN", "ACCESS_DENIED", "NOT_FOUND"].includes(code ?? "")
      )
        return;
      subscription.current = undefined;
      previous.current = undefined;
      setPaging({ hasOlder: false, loadingOlder: false });
      current.current.onSyncing?.();
      reportSyncFailure(error);
      return;
    }
    // A live batch may have caught up during the probe, or another request
    // may already own this exact session and workspace.
    if (
      !owns(s) ||
      s.seq === undefined ||
      typeof revision?.hostEpoch !== "string" ||
      !revision.hostEpoch ||
      !Number.isSafeInteger(revision.seq) ||
      revision.seq < 0
    )
      return;
    if (revision.hostEpoch !== s.hostEpoch) {
      await subscribe(s.remote, s.sessionId, s.workspaceId, "reset");
    } else if (revision.seq > s.seq) {
      await subscribe(s.remote, s.sessionId, s.workspaceId, "gap");
    }
  }
  // Only refs and React state setters are captured. The caller's timer can
  // stay mounted while the live tail re-renders.
  const checkRevision = useCallback((): Promise<void> => {
    const s = subscription.current;
    if (!s?.supportsRevision || s.seq === undefined || !owns(s))
      return Promise.resolve();
    return (s.probe ??= readRevision(s).finally(() => {
      s.probe = undefined;
    }));
  }, []);
  function page(
    s: Subscription,
    cursor: { before: string } | { after: string },
  ) {
    return s.remote.request<TurnPage>({
      method: "session.history",
      params: {
        sessionId: s.sessionId,
        ...(s.useWorkspaceId && { workspaceId: s.workspaceId }),
        hostEpoch: s.hostEpoch!,
        ...cursor,
      },
    });
  }

  // Overlap is checked against the snapshot's first ID. Pages can arrive after
  // newer streaming deltas, so they must never replace the live tail.
  async function catchUp(
    s: Subscription,
    hadOlder: boolean,
    prefix: ChatMessage[],
  ) {
    let after = prefix.at(-1)?.id;
    if (!after || !s.history) return;
    const cursors = new Set<string>();
    try {
      s.loading = true;
      for (;;) {
        cursors.add(after);
        const result = await page(s, { after });
        if (!owns(s) || result.sessionId !== s.sessionId) return;
        if (result.hostEpoch !== s.hostEpoch || result.history.reset) {
          await subscribe(s.remote, s.sessionId, s.workspaceId, "reset");
          return;
        }
        for (const message of result.messages) prefix.push(message);
        if (!result.history.hasNewer) break;
        const next = result.history.lastId;
        if (!next || cursors.has(next))
          throw new Error(t("Unable to sync history"));
        after = next;
      }
      const boundary = prefix.findIndex((m) => m.id === s.history?.firstId);
      if (boundary < 0) return;
      const head = prefix.slice(0, boundary);
      s.history = {
        ...s.history,
        firstId: prefix[0].id,
        hasOlder: hadOlder,
      };
      current.current.setChat((live) => ({
        ...live,
        messages: prependHistory(head, live.messages),
      }));
    } catch (error) {
      if (owns(s)) current.current.onError((error as Error).message);
    } finally {
      s.loading = false;
      if (owns(s)) publish(s);
    }
  }

  function onSnapshot(
    value: RemoteSnapshot,
    request: RemoteSubscribeRequest,
  ): boolean {
    const s = subscription.current;
    const old = previous.current;
    if (
      !s ||
      !owns(s) ||
      !s.request ||
      s.request !== request ||
      s.seq !== undefined ||
      value.session?.id !== s.sessionId ||
      (s.useWorkspaceId
        ? value.session.workspaceId !== s.workspaceId
        : !!s.workspacePath &&
          value.session.workspacePath !== s.workspacePath) ||
      !Array.isArray(value.session.messages) ||
      typeof value.hostEpoch !== "string" ||
      !value.hostEpoch ||
      !Number.isSafeInteger(value.seq) ||
      value.seq < 0 ||
      (old?.hostEpoch === value.hostEpoch &&
        old.seq !== undefined &&
        value.seq < old.seq)
    )
      return false;
    previous.current = undefined;
    s.seq = value.seq;
    s.hostEpoch = value.hostEpoch;
    s.history = value.history;
    let messages = value.session.messages;
    const prior = current.current.chat.messages;
    if (
      old?.history &&
      old.hostEpoch === s.hostEpoch &&
      s.history?.hasOlder &&
      !s.history.reset &&
      prior.length &&
      (!old.history.firstId || prior[0].id === old.history.firstId)
    ) {
      const boundary = prior.findIndex((m) => m.id === s.history?.firstId);
      if (boundary >= 0) {
        messages = prependHistory(prior.slice(0, boundary), messages);
        s.history = {
          ...s.history,
          firstId: prior[0].id,
          hasOlder: old.history.hasOlder,
        };
      } else {
        // An unsealed turn may have changed in place. Replay it from the
        // preceding completed turn, never from the streaming placeholder.
        const end = prior.some((m) => m.isStreaming)
          ? turnWindowStart(prior, prior.length, 1)
          : prior.length;
        void catchUp(s, old.history.hasOlder, prior.slice(0, end));
      }
    }
    publish(s);
    current.current.setChat({
      messages,
      activeTurnId: messages.find((m) => m.isStreaming)?.id ?? null,
      activeRunId: value.session.runtime?.runId,
    });
    return true;
  }
  function onEvents(batch: HostEventEnvelope[]): HostEventEnvelope[] | false {
    const s = subscription.current;
    if (!s || !owns(s) || s.seq === undefined) return false;
    // RemoteClient tracks receipt. Advance the applied cursor only if the
    // entire batch can be reduced, independent of history pagination support.
    let seq = s.seq;
    const accepted: HostEventEnvelope[] = [];
    for (const item of batch) {
      if (item.sessionId !== s.sessionId) continue;
      if (
        item.hostEpoch !== s.hostEpoch ||
        !Number.isSafeInteger(item.seq) ||
        item.seq < 0
      ) {
        void subscribe(s.remote, s.sessionId, s.workspaceId, "reset");
        return false;
      }
      if (item.seq <= seq) continue;
      // Coalesced events may skip numbers. Old hosts omit prevSeq entirely.
      if (item.prevSeq !== undefined && item.prevSeq !== seq) {
        void subscribe(s.remote, s.sessionId, s.workspaceId, "gap");
        return false;
      }
      seq = item.seq;
      accepted.push(item);
    }
    if (!accepted.length) return false;
    s.seq = seq;
    return accepted;
  }
  async function loadOlder(beforeInsert: (firstId: string) => void) {
    const s = subscription.current;
    if (!s?.history?.hasOlder || !s.history.firstId || !owns(s) || s.loading)
      return;
    s.loading = true;
    publish(s);
    try {
      const before = s.history.firstId;
      const result = await page(s, { before });
      if (!owns(s) || result.sessionId !== s.sessionId) return;
      if (result.hostEpoch !== s.hostEpoch || result.history.reset) {
        await subscribe(s.remote, s.sessionId, s.workspaceId, "reset");
        return;
      }
      const firstId = result.history.firstId;
      if (
        !firstId ||
        firstId === before ||
        result.messages[0]?.id !== firstId ||
        current.current.chat.messages.some((message) => message.id === firstId)
      )
        throw new Error(t("Unable to sync history"));
      s.history = { ...s.history, firstId, hasOlder: result.history.hasOlder };
      beforeInsert(firstId);
      current.current.setChat((live) => ({
        ...live,
        messages: prependHistory(result.messages, live.messages),
      }));
    } catch (error) {
      if (owns(s)) current.current.onError((error as Error).message);
    } finally {
      s.loading = false;
      if (owns(s)) publish(s);
    }
  }
  const active = subscription.current;
  const selected =
    active &&
    owns(active) &&
    opts.sessionId === active.sessionId &&
    opts.workspaceId === active.workspaceId;
  return {
    subscribe,
    checkRevision,
    onSnapshot,
    onEvents,
    loadOlder,
    hasOlder: !!selected && paging.hasOlder,
    loadingOlder: !!selected && paging.loadingOlder,
  };
}
