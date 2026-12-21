import React, {
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import {
  AppState,
  Keyboard,
  KeyboardAvoidingView,
  Linking,
  Platform,
  Pressable,
  ScrollView,
  useWindowDimensions,
  View,
} from "react-native";
import { Text, TextInput } from "./Typography";
import { themedStyles, useTheme } from "./Theme";
import { SafeAreaProvider, SafeAreaView } from "react-native-safe-area-context";
import { t } from "./mobileText";
import { Glass, Icon, IconButton } from "./Glass";
import { GlassModal } from "./GlassModal";
import { Conversation, isRunning } from "./Conversation";
import { SessionList } from "./SessionList";
import {
  MobilePanels,
  Retained,
  HorizontalScroll,
  type PanelHandle,
} from "./MobilePanels";
import { WorkspaceDrawer } from "./WorkspaceDrawer";
import { getCapabilities, useRemoteHistory } from "./historyWindow";
import {
  NavigationMemory,
  nextRecents,
  ownsSession,
  parseSessionLink,
  resolveNavigation,
  workspaceKey,
  type MobileWorkspace,
  type Selection,
} from "./workspaceNavigation";
import type { Panel } from "./panelMotion";
import type { WorkspaceCatalog } from "../../../src/shared/workspaceCatalog";
import { WorkspaceFiles } from "./WorkspaceFiles";
import { WorkspaceGit } from "./WorkspaceGit";
import { MobileDraftStore } from "./MobileDraftStore";
import {
  PhoneAttachments,
  type PhoneAttachmentsHandle,
} from "./PhoneAttachments";
import { acknowledgeGuidance, sendGuidance } from "./phoneGuidance";
import { withinImageBudget } from "../../../src/shared/remoteUpload";
import { bindBrowserNetwork } from "./mobileLifecycle";
import { usePhoneViewport } from "./usePhoneViewport";
import { usePhoneQueue } from "./usePhoneQueue";
import * as Crypto from "expo-crypto";
import * as Network from "expo-network";
import * as SecureStore from "./storage";
import { StatusBar } from "expo-status-bar";
import {
  auth,
  cloud,
  identity,
  origin,
  pin,
  pins,
  forgetIdentity,
  type PhoneIdentity,
} from "./runtime";
import {
  RemoteClient,
  type RemoteSubscribeRequest,
} from "../../../src/shared/RemoteClient";
import { applyMobileEvent, visibleRun } from "./mobileTurn";
import { comparisonCode } from "../../../src/shared/remoteIdentity";
import {
  createInitialChatState,
  type ChatState,
} from "../../../src/shared/chatReducer";
import type {
  RemoteHost,
  RemoteCapabilities,
  RemoteSnapshot,
  RemoteModelCatalog,
  RemoteModelSelection,
} from "../../../src/shared/remoteProtocol";
import type {
  AgentStatus,
  ApprovalRequest,
  SessionSummary,
} from "../../../src/shared/types";

const Button = ({
  title,
  onPress,
  disabled = false,
  secondary = false,
  compact = false,
}: {
  title: string;
  onPress(): void;
  disabled?: boolean;
  secondary?: boolean;
  compact?: boolean;
}) => {
  const styles = useStyles();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={title}
      disabled={disabled}
      onPress={onPress}
      style={[
        styles.button,
        secondary && styles.secondary,
        compact && styles.compactButton,
        disabled && { opacity: 0.4 },
      ]}
    >
      <Text
        style={[
          styles.buttonText,
          compact && { fontSize: 12 },
          secondary && styles.body,
        ]}
      >
        {title}
      </Text>
    </Pressable>
  );
};
const emptySubscribe = () => () => {};
const emptyVersion = () => 0;
export default function App() {
  const styles = useStyles();
  const { dark, colors, toggleTheme } = useTheme();
  const phoneViewport = usePhoneViewport();
  const narrow = useWindowDimensions().width < 350;
  const [user, setUser] = useState<{ id: string; email: string }>();
  const [phone, setPhone] = useState<PhoneIdentity>();
  const [settings, setSettings] = useState(false);
  const [surface, setSurface] = useState<"files" | "git">("files");
  const [panel, setPanel] = useState<Panel>("center");
  const [sheet, setSheet] = useState<
    "tools" | "more" | "switch" | "workspaces" | "create" | null
  >(null);
  const [capabilities, setCapabilities] = useState<RemoteCapabilities>({});
  const [recent, setRecent] = useState<string[]>([]);
  const panels = useRef<PanelHandle>(null);
  const navigation = useRef<NavigationMemory | undefined>(undefined);
  const pendingRoute = useRef<Selection | undefined>(undefined);
  const activeHost = useRef("");
  const creating = useRef(false);
  const [email, setEmail] = useState(""),
    [password, setPassword] = useState("");
  const [message, setMessage] = useState("");
  const [busyCount, setBusyCount] = useState(0);
  const busy = busyCount > 0;
  const [stopping, setStopping] = useState(false);
  const [approvalBusy, setApprovalBusy] = useState<string[]>([]);
  const [hosts, setHosts] = useState<RemoteHost[]>([]),
    [host, setHost] = useState<RemoteHost>();
  const [waiting, setWaiting] = useState<RemoteHost>(),
    [grant, setGrant] = useState("pending");
  const [connection, setConnection] = useState("offline"),
    [workspaces, setWorkspaces] = useState<MobileWorkspace[]>([]);
  const [selectedWorkspace, setSelectedWorkspace] = useState<MobileWorkspace>();
  const workspace = selectedWorkspace?.path ?? "";
  const workspaceId = selectedWorkspace?.id;
  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  const [sessionId, setSessionId] = useState(""),
    [chat, setChat] = useState<ChatState>(createInitialChatState);
  const [runtime, setRuntime] = useState<AgentStatus>("idle"),
    [approvals, setApprovals] = useState<ApprovalRequest[]>([]);
  const [drafts, setDrafts] = useState<MobileDraftStore>();
  useSyncExternalStore(
    drafts?.subscribe ?? emptySubscribe,
    drafts?.version ?? emptyVersion,
  );
  // Retain the original scope while an unavailable workspace is read-only.
  const [draftScope, setDraftScope] = useState<string>();
  const draft = drafts?.draft(host?.id ?? "", sessionId, draftScope) ?? "";
  const pending = drafts?.pendingFor(host?.id ?? "", sessionId, draftScope);
  const attachmentControl = useRef<PhoneAttachmentsHandle>(null);
  const composerKey = JSON.stringify([host?.id, draftScope, sessionId]);
  const [uploadKey, setUploadKey] = useState<string>();
  const uploading = uploadKey === composerKey;
  const uploads =
    pending?.uploads ??
    drafts?.uploadsFor(host?.id ?? "", sessionId, draftScope) ??
    [];
  const canUpload = !!(
    capabilities.attachmentUpload &&
    workspaceId &&
    capabilities.writableWorkspaceIds?.includes(workspaceId)
  );
  const uploadProblem =
    uploads.length && !canUpload && !pending
      ? t("Attachment permission changed")
      : !withinImageBudget(uploads)
        ? t("Upload too large")
        : undefined;
  const uploadBlocked = !!uploadProblem;
  const promptText =
    draft.trim() || (uploads.length ? t("Check attachments") : "");
  useEffect(() => {
    if (drafts && host && draftScope && sessionId)
      acknowledgeGuidance(
        { drafts, hostId: host.id, workspaceKey: draftScope, sessionId },
        chat.messages,
      );
  }, [drafts, host, draftScope, sessionId, chat.messages]);
  const selectedPermission = pending
    ? pending.permissionMode
    : drafts?.permissionFor(host?.id ?? "", sessionId, draftScope);
  const legacyPending =
    !!draftScope && !!drafts?.pendingFor(host?.id ?? "", sessionId);
  const setDraft = (value: string) => {
    if (host) drafts?.setDraft(host.id, sessionId, value, draftScope);
  };
  const [sessionLoading, setSessionLoading] = useState(false);
  const [syncFailure, setSyncFailure] = useState("");
  // A new subscription, snapshot or turn invalidates handlers that were
  // rendered for the old one, even when the session ID happens to match.
  const [task, setTask] = useState<{ runId?: string; generation: number }>();
  const nextTaskGeneration = useRef(0);
  const currentTask = useRef<typeof task>(undefined);
  const syncRevision = useRef(0);
  const decisions = useRef(new Set<string>());
  const sending = useRef(new Set<string>());
  const stoppingTask = useRef<typeof task>(undefined);
  function bindTask(target: { runId?: string } | undefined) {
    const value = target && {
      ...target,
      generation: ++nextTaskGeneration.current,
    };
    currentTask.current = value;
    setTask(value);
    decisions.current.clear();
    setApprovalBusy([]);
    stoppingTask.current = undefined;
    setStopping(false);
  }
  function invalidate(loading = false) {
    syncRevision.current++;
    bindTask(undefined);
    setSessionLoading(loading);
    setSyncFailure("");
    return syncRevision.current;
  }
  function failedSync(error: Error) {
    if (
      ["NOT_FOUND", "FORBIDDEN", "ACCESS_DENIED"].includes(
        (error as Error & { code?: string }).code ?? "",
      )
    ) {
      setChat(createInitialChatState());
      setRuntime("idle");
      setApprovals([]);
    }
    const code = (error as Error & { code?: string }).code;
    setSyncFailure(
      code === "PAYLOAD_TOO_LARGE"
        ? t("Conversation too large")
        : code === "SYNC_INTERRUPTED"
          ? t("Connection interrupted")
          : t("Sync failed"),
    );
    setSessionLoading(false);
  }
  const [sessionQuery, setSessionQuery] = useState("");
  const [models, setModels] = useState<RemoteModelCatalog>();
  const [selectedModel, setSelectedModel] = useState<RemoteModelSelection>();
  const [modelError, setModelError] = useState("");
  const client = useRef<RemoteClient | undefined>(undefined);
  const sessionRef = useRef("");
  const workspaceRef = useRef<MobileWorkspace | undefined>(undefined);
  const listRevision = useRef(0);
  const policyRevision = useRef(0);
  const history = useRemoteHistory({
    client,
    sessionRef,
    workspaceRef,
    setChat,
    onError: setMessage,
    onSyncing: () => invalidate(true),
    onSyncFailed: failedSync,
    workspaceId,
    sessionId,
    chat,
  });
  async function synchronize(remote = client.current) {
    const selected = sessionRef.current,
      owner = workspaceRef.current;
    if (!remote || remote !== client.current || !selected || !owner)
      return false;
    const revision = invalidate(true);
    try {
      return await history.subscribe(remote, selected, owner.id);
    } catch (error) {
      if (revision === syncRevision.current && client.current === remote)
        failedSync(error as Error);
      return false;
    }
  }
  // A lost final event has no successor to reveal a sequence gap.
  const needsRevision = !!(
    capabilities.sessionRevision &&
    connection === "connected" &&
    task &&
    (isRunning(runtime) || approvals.length) &&
    !settings &&
    panel === "center"
  );
  useEffect(() => {
    if (!needsRevision) return;
    const check = () => {
      if (AppState.currentState === "active" && currentTask.current)
        void history.checkRevision();
    };
    const timer = setInterval(check, 10000);
    const sub = AppState.addEventListener("change", (state) => {
      if (state === "active") check();
    });
    return () => {
      clearInterval(timer);
      sub.remove();
    };
  }, [needsRevision, history.checkRevision]);
  useEffect(() => {
    if (
      !host ||
      !selectedWorkspace ||
      sessionLoading ||
      (pendingRoute.current?.session && !sessionId) ||
      !navigation.current ||
      activeHost.current !== host.id
    )
      return;
    void navigation.current
      .save(
        host.id,
        workspaceKey(selectedWorkspace),
        sessionId || undefined,
        recent,
      )
      .catch(() => setMessage(t("Cannot save location")));
  }, [host, selectedWorkspace, sessionId, recent, sessionLoading]);
  async function run(action: () => Promise<unknown>) {
    setBusyCount((value) => value + 1);
    setMessage("");
    try {
      await action();
    } catch (error) {
      setMessage((error as Error).message);
    } finally {
      setBusyCount((value) => Math.max(0, value - 1));
    }
  }
  async function signedIn(value: { id: string; email: string }) {
    const device = await identity(value.id);
    await cloud!.register(device.device);
    setPhone(device);
    setUser(value);
    const available = await cloud!.hosts();
    setHosts(available);
    setPassword("");
    const store = new MobileDraftStore(
      SecureStore,
      `nexus.pending.${device.device.id}`,
    );
    await store.hydrate();
    setDrafts(store);
    const memory = new NavigationMemory(SecureStore, device.device.id);
    navigation.current = memory;
    const savedHost = await memory.lastHost().catch(() => null);
    const wanted = available.find(
      (item) => item.id === (pendingRoute.current?.host ?? savedHost),
    );
    if (!wanted?.online || !wanted.enabled) return;
    // Cold start never asks for a new grant or accepts a different public key.
    const trusted = await pins(value.id);
    if (trusted[wanted.id] !== wanted.publicKey) return;
    const grants = await cloud!.requests(wanted.id);
    if (
      grants.some(
        (r) => r.phone.id === device.device.id && r.status === "approved",
      )
    )
      await connect(wanted, device, value);
  }
  useEffect(() => {
    if (!auth) return;
    void run(async () => {
      const url =
        Platform.OS === "web"
          ? window.location.href
          : await Linking.getInitialURL().catch(() => null);
      if (url && !pendingRoute.current)
        pendingRoute.current = parseSessionLink(url);
      const result = await auth!.getSession();
      if (result.data?.user.emailVerified) await signedIn(result.data.user);
    });
    const receiveLink = ({ url }: { url: string }) => {
      const link = parseSessionLink(url);
      if (!link) return;
      pendingRoute.current = link;
      if (client.current && (!link.host || link.host === activeHost.current)) {
        setSettings(false);
        setSheet(null);
        panels.current?.show("center");
        void run(() => refreshSessions());
      } else if (activeHost.current) setMessage(t("Switch computer"));
    };
    const onWebLink = () => receiveLink({ url: window.location.href });
    const links =
      Platform.OS !== "web"
        ? Linking.addEventListener("url", receiveLink)
        : undefined;
    if (Platform.OS === "web") window.addEventListener("popstate", onWebLink);
    const listener = AppState.addEventListener("change", (state) => {
      if (state === "active") client.current?.resume();
      else if (state === "background") client.current?.suspend();
    });
    const offNetwork =
      Platform.OS === "web"
        ? bindBrowserNetwork(
            () => client.current,
            window,
            () => document.visibilityState !== "hidden",
          )
        : undefined;
    let networkSignature = "";
    const network =
      Platform.OS !== "web"
        ? Network.addNetworkStateListener((state) => {
            const signature = `${state.type}:${state.isConnected}:${state.isInternetReachable}`;
            if (signature === networkSignature) return;
            const changed = !!networkSignature;
            networkSignature = signature;
            if (AppState.currentState !== "active") return;
            if (
              state.isConnected === false ||
              state.isInternetReachable === false
            )
              client.current?.suspend();
            else if (client.current && !client.current.resume() && changed)
              client.current.reconnect();
          })
        : undefined;
    return () => {
      listener.remove();
      links?.remove();
      if (Platform.OS === "web")
        window.removeEventListener("popstate", onWebLink);
      offNetwork?.();
      network?.remove();
      client.current?.close();
    };
  }, []);
  useEffect(() => {
    if (!waiting || !phone) return;
    let active = true;
    const refresh = async () => {
      const requests = await cloud!.requests(waiting.id);
      if (active)
        setGrant(
          requests.find((r) => r.phone.id === phone.device.id)?.status ??
            "pending",
        );
    };
    void refresh().catch(() => setMessage("无法读取授权状态"));
    const timer = setInterval(() => {
      void refresh().catch(() => {});
    }, 3000);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [waiting?.id, phone?.device.id]);
  function changeWorkspace(next?: MobileWorkspace, lostSession = false) {
    if (
      workspaceRef.current &&
      (!next ||
        lostSession ||
        next.path !== workspaceRef.current.path ||
        workspaceKey(next) !== workspaceKey(workspaceRef.current))
    ) {
      // Keep a revoked session's local draft readable, but drop its remote
      // content and disable sends until an authorized destination is chosen.
      if (next) {
        setSessionId("");
        sessionRef.current = "";
      }
      setRuntime("idle");
      setChat(createInitialChatState());
      setApprovals([]);
      invalidate();
      setSessionQuery("");
      setSessions([]);
      setSheet(null);
      panels.current?.show("center");
    }
    workspaceRef.current = next;
    setSelectedWorkspace(next);
  }
  async function refreshSessions(
    remote = client.current,
    explicit?: MobileWorkspace,
  ) {
    if (!remote) return;
    const revision = ++listRevision.current;
    const current = () =>
      client.current === remote && revision === listRevision.current;
    const caps = await getCapabilities(remote);
    if (!current()) return;
    setCapabilities(caps);
    let roots: MobileWorkspace[];
    let catalog: WorkspaceCatalog | undefined;
    if (caps.workspaceCatalog) {
      catalog = await remote.request<WorkspaceCatalog>({
        method: "workspace.catalog",
        params: {},
      });
      const projects = new Map(
        catalog.projects
          .filter((p) => !p.archivedAt)
          .map((p) => [p.id, p.name]),
      );
      roots = catalog.workspaces
        .filter((w) => !w.archivedAt && projects.has(w.projectId))
        .map((w) => ({ ...w, projectName: projects.get(w.projectId) }));
    } else {
      const paths = await remote.request<string[]>({
        method: "workspace.list",
        params: {},
      });
      roots = paths.map((path) => ({
        path,
        name:
          path
            .replace(/[\\/]+$/, "")
            .split(/[\\/]/)
            .pop() || path,
      }));
    }
    if (!current()) return;
    setWorkspaces(roots);
    const route = pendingRoute.current;
    const location: Selection = explicit
      ? { workspace: workspaceKey(explicit) }
      : route && (!route.host || route.host === activeHost.current)
        ? { ...route }
        : {};
    const previous = workspaceRef.current;
    if (location.session) {
      const owner =
        catalog && Object.hasOwn(catalog.sessionWorkspaces, location.session)
          ? catalog.sessionWorkspaces[location.session]
          : undefined;
      if (owner) location.workspace = owner;
      if (!location.workspace && !catalog && roots.length > 1) {
        const record = await remote
          .request<{ workspacePath: string }>({
            method: "session.get",
            params: { sessionId: location.session },
          })
          .catch((error) => {
            if (
              ["NOT_FOUND", "FORBIDDEN", "ACCESS_DENIED"].includes(error.code)
            )
              return;
            throw error;
          });
        if (!current()) return;
        location.workspace = record?.workspacePath;
      }
      if (!location.workspace && roots.length === 1)
        location.workspace = workspaceKey(roots[0]);
    }
    if (!location.workspace && previous)
      location.workspace = workspaceKey(previous);
    const { workspace: next, session } = resolveNavigation(roots, location);
    if (!current()) return;
    if (!next) {
      changeWorkspace(undefined);
      setRecent([]);
      return;
    }
    if (!previous && sessionRef.current) {
      sessionRef.current = "";
      setSessionId("");
    }
    const lostSession = !!(
      catalog &&
      previous &&
      sessionRef.current &&
      !ownsSession(previous, sessionRef.current, catalog.sessionWorkspaces)
    );
    changeWorkspace(next, lostSession);
    if (lostSession) setMessage(t("Session unavailable"));
    const key = workspaceKey(next);
    setRecent((previous) =>
      nextRecents(previous, roots, explicit ? key : undefined),
    );
    const items = await remote.request<SessionSummary[]>({
      method: "session.list",
      params: { workspace: next.path, workspaceId: next.id },
    });
    if (!current() || workspaceRef.current !== next) return;
    setSessions(items);
    if (
      route &&
      (!route.host || route.host === activeHost.current) &&
      route === pendingRoute.current
    )
      pendingRoute.current = undefined;
    if (location.session) {
      if (session && items.some((item) => item.id === session))
        await openSession(session);
      else setMessage(t("Session unavailable"));
    }
  }
  function snapshot(value: RemoteSnapshot, request: RemoteSubscribeRequest) {
    if (!history.onSnapshot(value, request)) return;
    bindTask({ runId: value.session.runtime?.runId });
    setSessionLoading(false);
    setSyncFailure("");
    setRuntime(value.session.runtime?.status ?? "idle");
    setApprovals(value.session.runtime?.pendingApprovals ?? []);
  }
  async function refreshModels(remote = client.current) {
    if (!remote) return;
    try {
      const value = await remote.request<RemoteModelCatalog>({
        method: "model.list",
        params: {},
      });
      if (client.current !== remote) return;
      setModels(value);
      setModelError("");
    } catch {
      if (client.current === remote)
        setModelError(
          "暂时无法读取模型列表，请更新电脑端后重试。仍可跟随电脑默认模型。",
        );
    }
  }
  async function connect(selected: RemoteHost, device = phone, account = user) {
    if (!device || !account) return;
    await pin(account.id, selected.id, selected.publicKey);
    const saved = await navigation.current?.load(selected.id).catch(() => {
      setMessage(t("Saved location unavailable"));
      return undefined;
    });
    if (
      !pendingRoute.current ||
      (pendingRoute.current.host && pendingRoute.current.host !== selected.id)
    )
      pendingRoute.current = saved?.selection;
    setRecent(saved?.recent ?? []);
    client.current?.close();
    activeHost.current = selected.id;
    setConnection("connecting");
    setCapabilities({});
    setSessionId("");
    sessionRef.current = "";
    setChat(createInitialChatState());
    setApprovals([]);
    setRuntime("idle");
    invalidate();
    setDraftScope(undefined);
    setSelectedWorkspace(undefined);
    workspaceRef.current = undefined;
    listRevision.current++;
    setWorkspaces([]);
    setSessions([]);
    setSessionQuery("");
    setModels(undefined);
    setSelectedModel(undefined);
    setModelError("");
    setHost(selected);
    setSettings(false);
    setSheet(null);
    setSurface("files");
    panels.current?.show("center");
    setWaiting(undefined);
    const remote = new RemoteClient({
      cloud: cloud!,
      host: selected,
      phoneId: device.device.id,
      secretKey: device.secretKey,
      uuid: Crypto.randomUUID,
      socket: (url) => new WebSocket(url),
      status: (value) => {
        if (client.current !== remote) return;
        if (value !== "connected") {
          policyRevision.current++;
          invalidate(!!sessionRef.current);
        }
        setConnection(value);
      },
      snapshot: (value, request) => {
        if (client.current === remote) snapshot(value, request);
      },
      syncRequired: (id) => {
        if (client.current === remote && sessionRef.current === id)
          void synchronize(remote);
      },
      ready: () => {
        if (client.current !== remote) return;
        void getCapabilities(remote, true).catch(() => {});
        const selected = sessionRef.current;
        if (selected && workspaceRef.current) {
          // Synchronize the viewed conversation independently of the catalog.
          // A slow session list must not delay recovery or permit stale sends.
          void synchronize(remote);
        }
        void refreshModels(remote);
        void refreshSessions(remote).catch((error) => {
          if (client.current === remote) setMessage(error.message);
        });
      },
      events: (batch) => {
        if (client.current !== remote) return;
        if (!workspaceRef.current || !currentTask.current) return;
        const accepted = history.onEvents(batch);
        if (!accepted) return;
        setChat((previous) =>
          accepted.reduce(
            (state, item) => applyMobileEvent(state, item.event),
            previous,
          ),
        );
        for (const { event, runId } of accepted) {
          const active = visibleRun(currentTask.current?.runId, event, runId);
          if (
            event.type === "turn_started" ||
            active !== currentTask.current?.runId
          )
            bindTask({ runId: active });
          if (event.type === "turn_started") {
            setRuntime("thinking");
            setApprovals([]);
          }
          if (event.type === "status_change") {
            setRuntime(event.status);
            if (["idle", "error", "completed"].includes(event.status))
              setApprovals([]);
          }
          if (event.type === "approval_required")
            setApprovals((previous) =>
              previous.some((r) => r.id === event.request.id)
                ? previous
                : [...previous, event.request],
            );
          if (event.type === "approval_resolved")
            setApprovals((previous) =>
              previous.filter((r) => r.id !== event.requestId),
            );
          if (event.type === "error") {
            setRuntime("error");
            setApprovals([]);
          }
        }
      },
    });
    client.current = remote;
    await remote.connect();
  }
  async function selectHost(selected: RemoteHost) {
    if (!phone || !user) return;
    const saved = await pins(user.id);
    if (saved[selected.id] && saved[selected.id] !== selected.publicKey)
      throw new Error("电脑公钥已改变，已阻止连接。请在电脑上重新授权。");
    const request = (await cloud!.requests(selected.id)).find(
      (r) => r.phone.id === phone.device.id,
    );
    if (saved[selected.id] && request?.status === "approved") {
      await connect(selected);
      return;
    }
    await cloud!.access(selected.id, phone.device.id);
    setWaiting(selected);
    setGrant("pending");
  }
  async function openSession(id: string) {
    const remote = client.current;
    const target = workspaceRef.current;
    if (!remote || !target) return;
    setSettings(false);
    setSheet(null);
    panels.current?.show("center");
    if (id === sessionRef.current) {
      if (!currentTask.current) await synchronize(remote);
      return;
    }
    setDraftScope(workspaceKey(target));
    setSessionId(id);
    sessionRef.current = id;
    setRuntime("idle");
    setChat(createInitialChatState());
    setApprovals([]);
    if (await synchronize(remote)) {
      const key = workspaceKey(target);
      setRecent((previous) =>
        [key, ...previous.filter((it) => it !== key)].slice(0, 3),
      );
    }
  }
  async function send() {
    const remote = client.current;
    if (
      uploading ||
      uploadBlocked ||
      !phone ||
      !host ||
      !drafts ||
      !remote ||
      !sessionId ||
      !selectedWorkspace ||
      !task ||
      task !== currentTask.current ||
      !online ||
      draftScope !== workspaceKey(selectedWorkspace) ||
      sessionLoading ||
      workspaceRef.current !== selectedWorkspace
    )
      return;
    if (
      selectedPermission &&
      !pending &&
      !capabilities.permissionModes?.includes(selectedPermission)
    ) {
      throw new Error(t("Reselect permissions"));
    }
    const proposed = pending ?? {
      hostId: host.id,
      sessionId,
      workspaceKey: draftScope,
      commandId: Crypto.randomUUID(),
      prompt: promptText,
      ...(uploads.length ? { uploads } : {}),
      model: selectedModel,
      permissionMode: selectedPermission,
    };
    const id = JSON.stringify([host.id, draftScope, sessionId]);
    if (!proposed.prompt || sending.current.has(id)) return;
    sending.current.add(id);
    try {
      const command = await drafts.prepare(proposed);
      if (task !== currentTask.current || client.current !== remote) return;
      try {
        await remote.request({
          method: "turn.send",
          params: {
            sessionId: command.sessionId,
            workspaceId,
            commandId: command.commandId,
            prompt: command.prompt,
            ...(command.uploads?.length ? { uploads: command.uploads } : {}),
            ...(pending && command.uploads?.length
              ? { retryUploadReceipt: true }
              : {}),
            model: command.model,
            ...(command.permissionMode
              ? { permissionMode: command.permissionMode }
              : {}),
          },
        });
      } catch (error) {
        // Explicit Host rejection occurs before admission; uncertain outcomes
        // retain the original command/model for an idempotent retry.
        const code = (error as { code?: string }).code;
        if (
          command.uploads?.length &&
          [
            "INVALID_REQUEST",
            "CONFLICT",
            "FORBIDDEN",
            "INVALID_ATTACHMENT",
            "NOT_FOUND",
            "UNSUPPORTED_FILE",
          ].includes(code ?? "")
        ) {
          await drafts.complete(command, true);
          if (code === "FORBIDDEN") await refreshPermissions(remote);
          throw new Error(
            code === "FORBIDDEN"
              ? t("Attachment permission changed")
              : t("Attachment changed"),
          );
        }
        if (
          code === "PERMISSION_MODE_UNAVAILABLE" ||
          (code === "INVALID_REQUEST" && command.permissionMode)
        ) {
          await drafts.complete(command, true);
          const next = await refreshPermissions(remote);
          // An unavailable choice already has an inline notice in the composer.
          if (
            next &&
            command.permissionMode &&
            !next.permissionModes?.includes(command.permissionMode)
          )
            return;
          if (task === currentTask.current && client.current === remote)
            throw new Error(t("Reselect permissions"));
          return;
        }
        if (code === "MODEL_UNAVAILABLE") {
          await drafts.complete(command, true);
          if (client.current === remote) await refreshModels(remote);
        }
        throw error;
      }
      await drafts.complete(command);
    } finally {
      sending.current.delete(id);
    }
  }
  async function refreshPermissions(remote = client.current) {
    if (!remote || client.current !== remote) return;
    const revision = ++policyRevision.current;
    try {
      const next = await getCapabilities(remote, true);
      if (client.current !== remote || policyRevision.current !== revision)
        return;
      setCapabilities(next);
      return next;
    } catch (error) {
      if (client.current === remote && policyRevision.current === revision)
        setMessage((error as Error).message);
    }
  }
  function disconnect() {
    invalidate();
    setDraftScope(undefined);
    listRevision.current++;
    activeHost.current = "";
    client.current?.close();
    client.current = undefined;
    setHost(undefined);
    setSessionId("");
    sessionRef.current = "";
    workspaceRef.current = undefined;
    setSelectedWorkspace(undefined);
    setSessions([]);
    setWorkspaces([]);
    setSettings(false);
    setSheet(null);
    setRecent([]);
    setChat(createInitialChatState());
    setApprovals([]);
  }
  async function switchHost() {
    disconnect();
    setHosts(await cloud!.hosts());
  }
  async function logout() {
    disconnect();
    navigation.current = undefined;
    pendingRoute.current = undefined;
    await auth!.signOut();
    setUser(undefined);
    setPhone(undefined);
    setWaiting(undefined);
    setDrafts(undefined);
  }
  async function stop() {
    const remote = client.current;
    if (
      !remote ||
      !online ||
      !task ||
      currentTask.current !== task ||
      stoppingTask.current ||
      missingRunId
    )
      return;
    stoppingTask.current = task;
    setStopping(true);
    try {
      await remote.request({
        method: "turn.abort",
        params: {
          sessionId,
          workspaceId,
          ...(capabilities.runGuard && { expectedRunId: task.runId }),
        },
      });
    } catch (error) {
      if (currentTask.current !== task) return;
      if ((error as { code?: string }).code === "STALE_RUN") {
        setMessage(t("Task changed"));
        await synchronize(remote);
      } else setMessage((error as Error).message);
    } finally {
      if (stoppingTask.current === task) {
        stoppingTask.current = undefined;
        setStopping(false);
      }
    }
  }
  async function respondApproval(
    request: ApprovalRequest,
    approved: boolean,
    feedback?: string,
  ) {
    const remote = client.current;
    if (
      !remote ||
      !online ||
      !task ||
      currentTask.current !== task ||
      missingRunId ||
      !approvals.includes(request) ||
      decisions.current.has(request.id)
    )
      return;
    decisions.current.add(request.id);
    setApprovalBusy((previous) => [...previous, request.id]);
    try {
      const accepted = await remote.request({
        method: "approval.respond",
        params: {
          sessionId,
          workspaceId,
          ...(capabilities.runGuard && { expectedRunId: task.runId }),
          requestId: request.id,
          approved,
          ...(feedback ? { feedback } : {}),
        },
      });
      if (currentTask.current !== task) return;
      if (!accepted) {
        setMessage(t("Already decided"));
        await synchronize(remote);
      } else {
        setApprovals((items) => items.filter((item) => item !== request));
      }
    } catch (error) {
      if (currentTask.current === task) {
        setMessage((error as Error).message);
        await synchronize(remote);
      }
    } finally {
      if (currentTask.current === task) {
        decisions.current.delete(request.id);
        setApprovalBusy((previous) =>
          previous.filter((id) => id !== request.id),
        );
      }
    }
  }
  const online = connection === "connected";
  const { controller: queue, state: queueState } = usePhoneQueue(
    capabilities.taskQueue ? client.current : undefined,
    sessionId,
    workspaceId,
    online && !sessionLoading ? task?.generation : undefined,
    isRunning(runtime),
    drafts,
    host?.id,
  );
  function queueCurrent() {
    return !!(
      online &&
      task &&
      currentTask.current === task &&
      selectedWorkspace &&
      workspaceRef.current === selectedWorkspace &&
      sessionRef.current === sessionId &&
      draftScope === workspaceKey(selectedWorkspace) &&
      !sessionLoading &&
      !busy
    );
  }
  async function enqueue() {
    if (
      uploading ||
      uploadBlocked ||
      !queue ||
      !queueCurrent() ||
      !host ||
      !drafts ||
      pending ||
      !promptText ||
      (selectedPermission &&
        !capabilities.permissionModes?.includes(selectedPermission))
    )
      return;
    const sent = await queue.change(
      {
        action: "enqueue",
        prompt: promptText,
        ...(uploads.length ? { uploads } : {}),
        model: selectedModel,
        permissionMode: selectedPermission,
        ...(isRunning(runtime) && task?.runId
          ? { expectedRunId: task.runId }
          : {}),
      },
      queueState.queue.revision,
    );
    if (sent)
      drafts.delivered(host.id, sessionId, draftScope, promptText, uploads);
  }
  const canSteer = !!(
    capabilities.steer &&
    capabilities.runGuard &&
    task?.runId &&
    workspaceId &&
    !sessionId.startsWith("cron-") &&
    isRunning(runtime) &&
    runtime !== "awaiting_confirmation" &&
    !approvals.length &&
    !pending &&
    !stopping
  );
  async function guide() {
    const remote = client.current;
    if (
      !remote ||
      !drafts ||
      !host ||
      !task?.runId ||
      !draftScope ||
      !workspaceId ||
      !canSteer ||
      !queueCurrent() ||
      !promptText ||
      uploading ||
      uploadBlocked ||
      queueState.busy ||
      stoppingTask.current
    )
      return;
    try {
      await sendGuidance({
        remote,
        drafts,
        sessionId,
        workspaceId,
        hostId: host.id,
        workspaceKey: draftScope,
        uuid: Crypto.randomUUID,
        expectedRunId: task.runId,
        prompt: promptText,
        uploads: uploads.length ? uploads : undefined,
      });
    } catch (error) {
      if (
        client.current !== remote ||
        sessionRef.current !== sessionId ||
        workspaceRef.current !== selectedWorkspace
      )
        return;
      const code = (error as { code?: string }).code;
      if (
        code === "STALE_RUN" ||
        code === "APPROVAL_PENDING" ||
        code === "OUTCOME_UNKNOWN"
      )
        await synchronize(remote);
      if (code === "FORBIDDEN" && uploads.length)
        await refreshPermissions(remote);
      if (
        code === "INVALID_ATTACHMENT" ||
        code === "NOT_FOUND" ||
        code === "CONFLICT"
      )
        throw new Error(t("Attachment changed"));
      throw new Error(
        code &&
        [
          "STALE_RUN",
          "APPROVAL_PENDING",
          "FORBIDDEN",
          "STEER_REJECTED",
          "UNSUPPORTED",
          "INVALID_REQUEST",
        ].includes(code)
          ? t("Steer not accepted")
          : t("Guidance uncertain"),
      );
    }
  }
  const missingRunId = !!(
    task &&
    capabilities.runGuard &&
    !task.runId &&
    (approvals.length || isRunning(runtime))
  );
  function appendFeedback(text: string) {
    if (
      !text.trim() ||
      !host ||
      !drafts ||
      !task ||
      task !== currentTask.current ||
      !workspaceRef.current ||
      workspaceKey(workspaceRef.current) !== draftScope ||
      !sessionId ||
      sessionId !== sessionRef.current ||
      drafts.pendingFor(host.id, sessionId, draftScope)
    )
      return false;
    const prior = drafts.draft(host.id, sessionId, draftScope);
    const next = prior ? prior + "\n\n" + text : text;
    if (next.length > 20000) return false;
    setDraft(next);
    panels.current?.show("center");
    return true;
  }
  const tools = (["files", "git"] as const).filter(
    (kind) => !!selectedWorkspace && capabilities[kind]?.readOnly === true,
  );
  const currentTool = tools.includes(surface) ? surface : tools[0];
  // A snapshot from a fully loaded Git review, scoped to the connected session.
  const [reviewTotals, setReviewTotals] = useState<{ additions: number; deletions: number }>();
  const canReview = online && tools.includes("git");
  const editingFiles = panel === "right" && currentTool === "files";
  useEffect(() => {
    setReviewTotals(undefined);
  }, [host?.id, phone?.device.id, workspace, workspaceId, sessionId, canReview, editingFiles, runtime, task?.runId]);
  const list = {
    sessions,
    query: sessionQuery,
    setQuery: setSessionQuery,
    online,
    loading: busy,
    hostId: host?.id ?? "",
    draftScope: selectedWorkspace && workspaceKey(selectedWorkspace),
    drafts,
    selected: sessionId,
    selectedStatus:
      online && !sessionLoading && task
        ? approvals.length || runtime === "awaiting_confirmation"
          ? "需要处理"
          : isRunning(runtime)
            ? "进行中"
            : runtime === "completed"
              ? "已完成"
              : runtime === "error"
                ? "需要处理"
                : undefined
        : undefined,
    open: (id: string) => {
      void run(() => openSession(id));
    },
  };
  function createChat(target = selectedWorkspace) {
    const remote = client.current;
    if (
      !remote ||
      !online ||
      busy ||
      !target ||
      creating.current ||
      !workspaces.some((item) => workspaceKey(item) === workspaceKey(target))
    )
      return;
    creating.current = true;
    setSheet(null);
    void run(async () => {
      try {
        const created = await remote.request<{ id: string }>({
          method: "session.create",
          params: {
            workspace: target.path,
            workspaceId: target.id,
            title: t("Mobile chat"),
          },
        });
        if (client.current !== remote) return;
        listRevision.current++;
        changeWorkspace(target);
        setSessionQuery("");
        await openSession(created.id);
        if (client.current === remote) await refreshSessions(remote);
      } finally {
        creating.current = false;
      }
    });
  }
  function showSheet(value: NonNullable<typeof sheet>) {
    Keyboard.dismiss();
    setSheet(value);
    if (value === "tools" && online && capabilities.workspaceCatalog)
      void refreshPermissions();
    if (value === "switch" && online) void run(() => refreshSessions());
  }
  function showSettings() {
    setSheet(null);
    setSettings(true);
    panels.current?.show("center");
  }
  function chooseWorkspace(target: MobileWorkspace) {
    setSheet(null);
    setSettings(false);
    panels.current?.show("center");
    setSessionQuery("");
    void run(() => refreshSessions(client.current, target));
  }
  function toolTabs(inSheet = false) {
    const content = (
      <View style={inSheet ? styles.actionGrid : styles.surfaces}>
        {tools.map((kind) => (
          <Pressable
            key={kind}
            accessibilityRole="tab"
            aria-selected={!inSheet && currentTool === kind}
            onPress={() => {
              setSheet(null);
              setSurface(kind);
              panels.current?.show("right");
            }}
            style={({ pressed }) => [
              inSheet ? styles.tool : styles.surface,
              !inSheet && currentTool === kind && styles.surfaceSelected,
              pressed && styles.menuPressed,
            ]}
          >
            <Icon
              name={kind === "files" ? "folder" : "changes"}
              size={inSheet ? 20 : 16}
            />
            <Text
              style={
                inSheet
                  ? styles.toolLabel
                  : [
                      styles.surfaceText,
                      currentTool === kind && styles.surfaceTextSelected,
                    ]
              }
            >
              {kind === "files" ? t("Files") : t("Changes")}
            </Text>
          </Pressable>
        ))}
        {!inSheet && (
          <Pressable accessibilityRole="button" accessibilityLabel="添加工作区工具"
            style={styles.surface} onPress={()=>showSheet("tools")}>
            <Icon name="plus" size={15} />
          </Pressable>
        )}
        {!inSheet && (
          <Pressable
            accessibilityRole="tab"
            accessibilityLabel={t("Session list")}
            style={styles.closeTools}
            onPress={() => panels.current?.show("center")}
          >
            <Icon name="close" size={17} />
          </Pressable>
        )}
      </View>
    );
    return content;
  }
  const pendingHere =
    pending?.hostId === host?.id && pending?.sessionId === sessionId;
  return (
    <SafeAreaProvider>
      <SafeAreaView style={[styles.safe, phoneViewport]}>
        <StatusBar style={dark ? "light" : "dark"} />
        <KeyboardAvoidingView
          style={styles.page}
          behavior={Platform.OS === "ios" ? "padding" : undefined}
        >
          <MobilePanels
            ref={panels}
            enabled={!!host}
            tools={!!currentTool && !settings}
            onSettled={(target) => {
              setPanel(target);
              if (target === "left" && online && !busy && !sessionLoading)
                void run(() => refreshSessions());
            }}
            onBack={() => {
              if (sheet) {
                setSheet(null);
                return true;
              }
              if (settings) {
                if (host) panels.current?.show("left");
                else setSettings(false);
                return true;
              }
              if (waiting) {
                setWaiting(undefined);
                return true;
              }
              return false;
            }}
            left={
              host && (
                <WorkspaceDrawer
                  key={host.id}
                  active={panel === "left" && !sheet}
                  workspace={selectedWorkspace}
                  hostName={host.name}
                  recent={nextRecents(recent, workspaces).map(
                    (key) =>
                      workspaces.find((item) => workspaceKey(item) === key)!,
                  )}
                  choose={() => showSheet("create")}
                  create={createChat}
                  settings={showSettings}
                  more={() => showSheet("more")}
                  workspaces={() => showSheet("workspaces")}
                  close={() => panels.current?.show("center")}
                  list={list}
                />
              )
            }
            right={
              host &&
              selectedWorkspace &&
              currentTool && (
                <View style={styles.route} testID="workspace-tools">
                  {toolTabs()}
                  <View style={styles.route}>
                    {tools.includes("files") && (
                      <Retained active={currentTool === "files"}>
                        <WorkspaceFiles
                          appendReference={
                            online &&
                            task &&
                            sessionId &&
                            !pending &&
                            !legacyPending
                              ? (relativePath: string) =>
                                  appendFeedback(
                                    "@" + JSON.stringify(relativePath),
                                  )
                              : undefined
                          }
                          key={host.id + ":" + workspaceKey(selectedWorkspace)}
                          workspace={workspace}
                          workspaceId={workspaceId}
                          remote={client.current}
                          online={online}
                          active={panel === "right" && currentTool === "files"}
                        />
                      </Retained>
                    )}
                    {tools.includes("git") && (
                      <Retained active={currentTool === "git"}>
                        <WorkspaceGit
                          appendFeedback={
                            online &&
                            !!task &&
                            !!sessionId &&
                            !pending &&
                            !legacyPending
                              ? appendFeedback
                              : undefined
                          }
                          hostId={host.id}
                          deviceId={phone?.reviewDeviceId ?? phone?.device.id}
                          key={JSON.stringify([
                            host.id,
                            phone?.device.id,
                            workspaceKey(selectedWorkspace),
                            sessionId,
                          ])}
                          sessionId={sessionId}
                          workspace={workspace}
                          workspaceId={workspaceId}
                          remote={client.current}
                          online={online}
                          onTotals={setReviewTotals}
                          active={panel === "right" && currentTool === "git"}
                        />
                      </Retained>
                    )}
                  </View>
                </View>
              )
            }
          >
            <Retained active={!settings}>
              {!sessionId && (
                <View style={[styles.header, narrow && styles.narrowHeader]}>
                  {host && (
                    <IconButton
                      name="menu"
                      label={t("Sessions")}
                      onPress={() => panels.current?.show("left")}
                    />
                  )}
                  <View style={{ flex: 1, minWidth: 0 }}>
                    <Text style={styles.brand} numberOfLines={1}>
                      {t("Native Science")}
                    </Text>
                    <Text style={styles.muted} numberOfLines={1}>
                      {host
                        ? host.name +
                          " · " +
                          (online
                            ? t("Connected")
                            : connection === "connecting"
                              ? t("Connecting")
                              : t("Offline, reconnecting"))
                        : t("Take your work with you")}
                    </Text>
                  </View>
                  {user && (
                    <Button
                      title={t("Settings")}
                      secondary
                      compact
                      onPress={showSettings}
                    />
                  )}
                  {user && (
                    <Button
                      title={host ? t("Switch computer") : t("Sign out")}
                      secondary
                      compact
                      disabled={busy}
                      onPress={() => void run(host ? switchHost : logout)}
                    />
                  )}
                </View>
              )}
              {Platform.OS === "web" && !sessionId && (
                <Text style={styles.previewNotice}>
                  {t("Temporary web session")}
                </Text>
              )}
              {message || legacyPending ? (
                <Text accessibilityRole="alert" style={styles.notice}>
                  {message || t("Unscoped command")}
                </Text>
              ) : null}
              <View style={styles.route}>
                {!origin ? (
                  <View style={styles.content}>
                    <Text style={styles.title}>尚未配置服务</Text>
                    <Text style={styles.body}>
                      请在构建时设置 EXPO_PUBLIC_CONTROL_ORIGIN 为已部署的 HTTPS
                      账号服务地址。
                    </Text>
                  </View>
                ) : !user ? (
                  <ScrollView
                    contentContainerStyle={styles.content}
                    keyboardShouldPersistTaps="handled"
                  >
                    <Text style={styles.title}>欢迎回来</Text>
                    <Text style={styles.muted}>
                      {t("Sign in with your desktop account")}
                    </Text>
                    <TextInput
                      placeholderTextColor={colors.subtle}
                      keyboardAppearance={dark ? "dark" : "light"}
                      style={styles.input}
                      placeholder="邮箱"
                      autoCapitalize="none"
                      keyboardType="email-address"
                      textContentType="emailAddress"
                      value={email}
                      onChangeText={setEmail}
                    />
                    <TextInput
                      placeholderTextColor={colors.subtle}
                      keyboardAppearance={dark ? "dark" : "light"}
                      style={styles.input}
                      placeholder="密码（至少 8 位）"
                      secureTextEntry
                      textContentType="password"
                      value={password}
                      onChangeText={setPassword}
                    />
                    <Button
                      title="登录"
                      disabled={busy || !email || password.length < 8}
                      onPress={() =>
                        void run(async () => {
                          const result = await auth!.signIn.email({
                            email,
                            password,
                          });
                          if (result.error)
                            throw new Error(result.error.message);
                          if (!result.data?.user.emailVerified)
                            throw new Error("请先验证邮箱");
                          await signedIn(result.data.user);
                        })
                      }
                    />
                    <Button
                      title="注册账号"
                      secondary
                      disabled={busy || !email || password.length < 8}
                      onPress={() =>
                        void run(async () => {
                          const result = await auth!.signUp.email({
                            email,
                            password,
                            name: email.split("@")[0],
                            callbackURL: origin + "/verified",
                          });
                          if (result.error)
                            throw new Error(result.error.message);
                          setMessage("验证邮件已发送，完成验证后即可登录。");
                        })
                      }
                    />
                    <Button
                      title="忘记密码"
                      secondary
                      disabled={busy || !email}
                      onPress={() =>
                        void run(async () => {
                          await cloud!.request(
                            "/api/auth/request-password-reset",
                            "POST",
                            { email, redirectTo: origin + "/reset-password" },
                          );
                          setMessage("如邮箱已注册，您会收到重置密码邮件。");
                        })
                      }
                    />
                  </ScrollView>
                ) : waiting && phone ? (
                  <View style={styles.content}>
                    <Text style={styles.title}>确认这是你的手机</Text>
                    <Text style={styles.body}>
                      请在 {waiting.name} 上打开“设置 →
                      手机与远程访问”，核对确认码并允许连接。
                    </Text>
                    <Text style={styles.code}>
                      {comparisonCode(
                        waiting.id,
                        waiting.publicKey,
                        phone.device.id,
                        phone.device.signingKey,
                      )}
                    </Text>
                    <Text style={styles.muted}>
                      {grant === "approved"
                        ? "电脑已授权，请确认两端号码一致。"
                        : grant === "revoked"
                          ? "电脑已拒绝或撤销本手机。"
                          : "等待电脑确认…"}
                    </Text>
                    <Button
                      title="号码一致，连接电脑"
                      disabled={busy || grant !== "approved"}
                      onPress={() => void run(() => connect(waiting))}
                    />
                    <Button
                      title="返回电脑列表"
                      secondary
                      onPress={() => setWaiting(undefined)}
                    />
                  </View>
                ) : !host ? (
                  <ScrollView contentContainerStyle={styles.content}>
                    <Text style={styles.title}>我的电脑</Text>
                    <Text style={styles.muted}>{user.email}</Text>
                    {!hosts.length && (
                      <Text style={styles.body}>
                        还没有电脑。请先在电脑端登录同一账号并开启远程访问。
                      </Text>
                    )}
                    {hosts.map((item) => (
                      <Pressable
                        key={item.id}
                        style={styles.card}
                        disabled={busy || !item.online}
                        onPress={() => void run(() => selectHost(item))}
                      >
                        <Text style={styles.cardTitle}>{item.name}</Text>
                        <Text style={styles.muted}>
                          {item.online
                            ? "在线 · 点击连接"
                            : item.enabled
                              ? "电脑离线，请检查电脑网络或休眠状态"
                              : "远程访问未开启"}
                        </Text>
                      </Pressable>
                    ))}
                    <Button
                      title="刷新电脑列表"
                      secondary
                      disabled={busy}
                      onPress={() =>
                        void run(async () => setHosts(await cloud!.hosts()))
                      }
                    />
                  </ScrollView>
                ) : !sessionId ? (
                  <ScrollView
                    contentContainerStyle={styles.content}
                    keyboardShouldPersistTaps="handled"
                  >
                    <Text style={styles.title}>{t("Session list")}</Text>
                    <Text style={styles.muted}>
                      {t("Continue on your computer")}
                    </Text>
                    {workspaces.length > 0 ? (
                      <HorizontalScroll
                        showsHorizontalScrollIndicator={false}
                        contentContainerStyle={{ gap: 8 }}
                      >
                        {workspaces.map((item) => (
                          <Button
                            key={workspaceKey(item)}
                            title={
                              (selectedWorkspace &&
                              workspaceKey(item) ===
                                workspaceKey(selectedWorkspace)
                                ? "✓ "
                                : "") + item.name
                            }
                            secondary
                            disabled={!online || busy}
                            onPress={() => chooseWorkspace(item)}
                          />
                        ))}
                      </HorizontalScroll>
                    ) : (
                      <Text style={styles.body}>
                        {t("Open a workspace on your computer")}
                      </Text>
                    )}
                    <Button
                      title={t("New chat")}
                      disabled={!online || busy || !workspace}
                      onPress={() => createChat()}
                    />
                    {currentTool && (
                      <Button
                        title={t("Workspace tools")}
                        secondary
                        onPress={() => showSheet("tools")}
                      />
                    )}
                    <SessionList {...list} />
                    <Button
                      title={t("Refresh sessions")}
                      secondary
                      disabled={!online || busy}
                      onPress={() => void run(() => refreshSessions())}
                    />
                  </ScrollView>
                ) : (
                  <Conversation
                    key={composerKey}
                    steer={canSteer ? () => void run(guide) : undefined}
                    uploads={uploads}
                    uploadProblem={uploadProblem}
                    uploading={uploading}
                    attachments={
                      drafts &&
                      workspaceId &&
                      sessionId &&
                      client.current &&
                      (canUpload || uploads.length > 0) ? (
                        <PhoneAttachments
                          ref={attachmentControl}
                          key={composerKey}
                          remote={client.current}
                          workspaceId={workspaceId}
                          sessionId={sessionId}
                          items={uploads}
                          disabled={!!pending || busy || queueState.busy}
                          online={online && canUpload}
                          onChange={(items) =>
                            drafts.setUploads(
                              host.id,
                              sessionId,
                              items,
                              draftScope,
                            )
                          }
                          onBusy={(active) =>
                            setUploadKey((previous) =>
                              active
                                ? composerKey
                                : previous === composerKey
                                  ? undefined
                                  : previous,
                            )
                          }
                        />
                      ) : undefined
                    }
                    active={panel === "center" && !sheet && !settings}
                    navigation={{
                      session: sessions.find((item) => item.id === sessionId),
                      workspaceName: selectedWorkspace?.name,
                      diffStat: canReview && !editingFiles ? reviewTotals : undefined,
                      changes: tools.includes("git")
                        ? () => {
                            setSurface("git");
                            panels.current?.show("right");
                          }
                        : undefined,
                      openFiles: currentTool
                        ? () => panels.current?.show("right")
                        : undefined,
                      sessions: () => panels.current?.show("left"),
                      create: () => createChat(),
                      more: () => showSheet("more"),
                      tools:
                        currentTool || canUpload
                          ? () => showSheet("tools")
                          : undefined,
                      count:
                        sessions.length +
                        (selectedWorkspace &&
                        !sessions.some((item) => item.id === sessionId)
                          ? 1
                          : 0),
                      switchSession: () => showSheet("switch"),
                    }}
                    history={history}
                    messages={chat.messages}
                    status={runtime}
                    online={online && !!selectedWorkspace}
                    loading={sessionLoading || (!task && !!selectedWorkspace)}
                    syncFailure={syncFailure}
                    missingRunId={missingRunId}
                    retrySync={() => void synchronize()}
                    busy={busy}
                    stopping={stopping}
                    actionGeneration={task?.generation}
                    approvalBusy={approvalBusy}
                    workspace={workspace}
                    approvals={approvals}
                    planFeedback={capabilities.planFeedback}
                    approvalRunId={task?.runId}
                    taskQueue={
                      queue
                        ? {
                            ...queueState,
                            expectedRunId:
                              capabilities.runGuard &&
                              isRunning(runtime) &&
                              !approvals.length &&
                              !stopping
                                ? task?.runId
                                : undefined,
                            disabled: !queueCurrent(),
                            onChange: (action) =>
                              queueCurrent()
                                ? queue.change(
                                    action,
                                    queueState.queue.revision,
                                  )
                                : Promise.resolve(false),
                            onRefresh: () => {
                              if (queueCurrent()) void queue.refresh();
                            },
                            enqueue: () => void enqueue(),
                          }
                        : undefined
                    }
                    draft={pendingHere ? pending!.prompt : draft}
                    pending={pendingHere}
                    setDraft={setDraft}
                    send={() => void run(send)}
                    stop={() => void stop()}
                    catalog={models}
                    model={pendingHere ? pending!.model : selectedModel}
                    permission={
                      drafts &&
                      sessionId &&
                      selectedWorkspace &&
                      (capabilities.permissionModes?.length ||
                        selectedPermission)
                        ? {
                            mode: selectedPermission,
                            desktopMode: capabilities.desktopPermissionMode,
                            options: capabilities.permissionModes ?? [],
                            onOpen: () => void refreshPermissions(),
                            onSelect: (mode) => {
                              if (
                                !task ||
                                currentTask.current !== task ||
                                workspaceRef.current !== selectedWorkspace ||
                                sessionRef.current !== sessionId ||
                                (mode &&
                                  !capabilities.permissionModes?.includes(mode))
                              )
                                return;
                              drafts.setPermission(
                                host.id,
                                sessionId,
                                mode,
                                draftScope,
                              );
                              setMessage("");
                            },
                          }
                        : undefined
                    }
                    selectModel={setSelectedModel}
                    refreshModels={() => void refreshModels()}
                    modelError={modelError}
                    reconnect={() => client.current?.reconnect()}
                    respond={(request, approved, feedback) =>
                      void respondApproval(request, approved, feedback)
                    }
                  />
                )}
              </View>
            </Retained>
            {settings && user && phone && (
              <Retained active>
                <View style={styles.header}>
                  {host && (
                    <IconButton
                      name="menu"
                      label={t("Sessions")}
                      onPress={() => panels.current?.show("left")}
                    />
                  )}
                  <Text numberOfLines={1} style={[styles.brand, { flex: 1 }]}>
                    {t("Settings")}
                  </Text>
                  <Button
                    secondary
                    compact
                    title={t("Back")}
                    onPress={() => setSettings(false)}
                  />
                  {host && (
                    <Button
                      secondary
                      compact
                      disabled={busy}
                      title={t("Switch computer")}
                      onPress={() => void run(switchHost)}
                    />
                  )}
                </View>
                {!!message && (
                  <Text accessibilityRole="alert" style={styles.notice}>
                    {message}
                  </Text>
                )}
                <ScrollView contentContainerStyle={styles.content}>
                  <Button
                    title={dark ? t("Light mode") : t("Dark mode")}
                    onPress={toggleTheme}
                    secondary
                  />

                  <Text style={styles.title}>账号与设备</Text>
                  <Text style={styles.cardTitle}>{user.email}</Text>
                  <View style={styles.card}>
                    <Text style={styles.cardTitle}>{phone.device.name}</Text>
                    <Text style={styles.muted}>
                      已登录 · 设备私钥保存在系统安全存储中
                    </Text>
                  </View>
                  <Text style={styles.muted}>
                    重置手机授权后，这台手机需要再次由电脑确认。电脑上正在运行的任务会继续。
                  </Text>
                  <Button
                    title="重置手机授权并退出"
                    secondary
                    disabled={busy}
                    onPress={() =>
                      void run(async () => {
                        await cloud!.request(
                          `/api/devices/${phone.device.id}`,
                          "DELETE",
                        );
                        await forgetIdentity(user.id, phone.device.id);
                        await logout();
                      })
                    }
                  />
                  <Button
                    title="退出账号"
                    secondary
                    disabled={busy}
                    onPress={() => void run(logout)}
                  />
                </ScrollView>
              </Retained>
            )}
          </MobilePanels>
          {host && sheet && (
            <GlassModal
              placement={sheet === "more" ? "more" : "tools"}
              closeLabel={t("Close")}
              testID={
                sheet === "more"
                  ? "more-menu"
                  : sheet === "switch"
                    ? "session-switcher"
                    : sheet === "tools"
                      ? "workspace-sheet"
                      : "workspace-picker"
              }
              onClose={() => setSheet(null)}
            >
              {() => (
                <ScrollView
                  keyboardShouldPersistTaps="handled"
                  style={styles.menuScroll}
                >
                  <Text style={styles.menuCaption} numberOfLines={1}>
                    {host.name} · {online ? t("Connected") : t("Disconnected")}
                  </Text>
                  {sheet === "switch" && (
                    <>
                      <Text style={styles.sheetTitle} numberOfLines={1}>
                        {selectedWorkspace?.name ?? t("Session list")}
                      </Text>
                      <Pressable
                        accessibilityRole="button"
                        disabled={busy || !online || !workspace}
                        style={[
                          styles.menuRow,
                          (busy || !online || !workspace) && styles.unavailable,
                        ]}
                        onPress={() => createChat()}
                      >
                        <Icon name="write" size={20} />
                        <Text style={styles.menuLabel}>{t("New chat")}</Text>
                      </Pressable>
                      <View accessibilityRole="tablist">
                        {sessions.map((item) => (
                          <Pressable
                            key={item.id}
                            accessibilityRole="tab"
                            aria-selected={item.id === sessionId}
                            disabled={!online || busy}
                            onPress={() => list.open(item.id)}
                            style={[
                              styles.menuRow,
                              item.id === sessionId && styles.surfaceSelected,
                            ]}
                          >
                            <Text
                              numberOfLines={1}
                              style={[styles.menuLabel, { flex: 1 }]}
                            >
                              {item.customTitle || item.title}
                            </Text>
                            {item.id === sessionId && (
                              <Text style={styles.body}>✓</Text>
                            )}
                          </Pressable>
                        ))}
                      </View>
                    </>
                  )}
                  {(sheet === "workspaces" || sheet === "create") && (
                    <>
                      <Text style={styles.sheetTitle}>
                        {sheet === "create"
                          ? t("Create in workspace")
                          : t("Workspaces")}
                      </Text>
                      {!workspaces.length && (
                        <Text style={styles.menuCaption}>
                          {t("Open a workspace on your computer")}
                        </Text>
                      )}
                      {workspaces.map((item) => {
                        const chosen =
                          selectedWorkspace &&
                          workspaceKey(selectedWorkspace) ===
                            workspaceKey(item);
                        return (
                          <Pressable
                            key={workspaceKey(item)}
                            accessibilityRole="button"
                            accessibilityState={{ selected: chosen }}
                            disabled={!online || busy}
                            style={({ pressed }) => [
                              styles.menuRow,
                              chosen && styles.surfaceSelected,
                              pressed && styles.menuPressed,
                            ]}
                            onPress={() =>
                              sheet === "create"
                                ? createChat(item)
                                : chooseWorkspace(item)
                            }
                          >
                            <Icon name="folder" size={20} />
                            <View
                              style={{
                                flex: 1,
                                minWidth: 0,
                                paddingVertical: 6,
                              }}
                            >
                              <Text numberOfLines={1} style={styles.menuLabel}>
                                {item.name}
                              </Text>
                              <Text numberOfLines={1} style={styles.muted}>
                                {item.projectName &&
                                item.projectName !== item.name
                                  ? item.projectName + " · "
                                  : ""}
                                {item.path}
                              </Text>
                            </View>
                          </Pressable>
                        );
                      })}
                      {sheet === "workspaces" && (
                        <Button
                          title={t("Switch computer")}
                          secondary
                          disabled={busy}
                          onPress={() => void run(switchHost)}
                        />
                      )}
                    </>
                  )}
                  {(sheet === "tools" || sheet === "more") &&
                    !!currentTool &&
                    toolTabs(true)}
                  {sheet === "tools" && canUpload && sessionId && (
                    <Pressable
                      testID="attachment-pick"
                      accessibilityLabel={t("Upload attachments")}
                      accessibilityRole="button"
                      disabled={
                        !online ||
                        !!pending ||
                        uploading ||
                        busy ||
                        queueState.busy ||
                        !task ||
                        sessionLoading
                      }
                      style={({ pressed }) => [
                        styles.menuRow,
                        pressed && styles.menuPressed,
                      ]}
                      onPress={() => {
                        const target = attachmentControl.current;
                        setSheet(null);
                        // Web requires a direct pointer gesture. Native pickers must wait
                        // until the previous sheet has released its view controller.
                        if (Platform.OS === "web") target?.pick();
                        else {
                          const remote = client.current;
                          setTimeout(() => {
                            if (
                              remote === client.current &&
                              sessionRef.current === sessionId &&
                              workspaceRef.current === selectedWorkspace
                            )
                              attachmentControl.current?.pick();
                          }, 350);
                        }
                      }}
                    >
                      <Icon name="clip" size={20} />
                      <Text style={styles.menuLabel}>
                        {t("Upload attachments")}
                      </Text>
                    </Pressable>
                  )}
                  {sheet === "more" && (
                    <>
                      <Pressable
                        accessibilityRole="button"
                        style={styles.menuRow}
                        onPress={showSettings}
                      >
                        <Text style={styles.menuLabel}>{t("Settings")}</Text>
                      </Pressable>
                      <Pressable
                        accessibilityRole="button"
                        style={styles.menuRow}
                        onPress={() => showSheet("workspaces")}
                      >
                        <Text style={styles.menuLabel}>{t("Workspaces")}</Text>
                      </Pressable>
                      <Pressable
                        accessibilityRole="button"
                        style={styles.menuRow}
                        disabled={!online || busy}
                        onPress={() => {
                          setSheet(null);
                          void run(() => refreshSessions());
                        }}
                      >
                        <Text style={styles.menuLabel}>
                          {t("Refresh sessions")}
                        </Text>
                      </Pressable>
                    </>
                  )}
                </ScrollView>
              )}
            </GlassModal>
          )}
        </KeyboardAvoidingView>
      </SafeAreaView>
    </SafeAreaProvider>
  );
}
const useStyles = themedStyles((c) => ({
  body: { color: c.ink },
  sheetTitle: {
    fontSize: 18,
    fontWeight: "600",
    color: c.ink,
    paddingHorizontal: 8,
    paddingBottom: 10,
  },
  menuRow: {
    minHeight: 48,
    alignItems: "center",
    flexDirection: "row",
    gap: 12,
    borderRadius: 12,
    paddingHorizontal: 8,
  },
  menuLabel: { fontSize: 15, fontWeight: "400", lineHeight: 23, color: c.ink },
  unavailable: { opacity: 0.45 },
  menuPressed: { backgroundColor: "rgba(132,137,152,.16)" },
  menuScroll: { flexGrow: 0, flexShrink: 1 },
  menuCaption: {
    fontSize: 13,
    lineHeight: 20,
    color: c.muted,
    marginHorizontal: 8,
    marginBottom: 10,
  },
  actionGrid: { flexDirection: "row", gap: 10 },
  tool: {
    flex: 1,
    alignItems: "center",
    borderRadius: 16,
    paddingVertical: 14,
    paddingHorizontal: 8,
    gap: 8,
    backgroundColor: "rgba(148,153,174,.12)",
  },
  toolLabel: { fontSize: 13, fontWeight: "500", color: c.ink },
  route: { flex: 1, minHeight: 0, minWidth: 0 },
  closeTools: {
    marginLeft: "auto",
    width: 44,
    height: 34,
    justifyContent: "center",
    alignItems: "center",
  },
  surfaces: {
    flexDirection: "row",
    alignItems: "center",
    paddingHorizontal: 6,
    gap: 3,
    borderBottomWidth: 1,
    borderColor: c.line,
  },
  surface: {
    paddingHorizontal: 10,
    minHeight: 28,
    flexDirection: "row",
    gap: 6,
    alignItems: "center",
    justifyContent: "center",
    borderRadius: 6,
  },
  surfaceSelected: { backgroundColor: c.dark ? "#272A29" : "#ebedef" },
  surfaceText: { color: c.muted, fontSize: 14 },
  surfaceTextSelected: { color: c.ink, fontWeight: "600" },
  safe: { flex: 1, backgroundColor: c.canvas },
  page: { flex: 1 },
  header: {
    paddingHorizontal: 14,
    paddingVertical: 10,
    borderBottomWidth: 1,
    borderColor: c.line,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  narrowHeader: { paddingHorizontal: 8, gap: 4 },
  brand: {
    fontSize: 18,
    fontWeight: "600",
    color: c.ink,
  },
  muted: { color: c.muted, fontSize: 13, lineHeight: 20 },
  content: { padding: 24, gap: 16 },
  title: { fontSize: 27, fontWeight: "700", color: c.ink },
  input: {
    backgroundColor: c.card,
    borderWidth: 1,
    borderColor: c.line,
    borderRadius: 12,
    padding: 14,
    fontSize: 16,
    color: c.ink,
  },
  button: {
    minHeight: 44,
    justifyContent: "center",
    backgroundColor: c.send,
    borderRadius: 12,
    paddingVertical: 12,
    paddingHorizontal: 16,
    alignItems: "center",
  },
  secondary: { backgroundColor: c.bubble },
  buttonText: { color: c.sendText, fontSize: 14, fontWeight: "600" },
  compactButton: { paddingVertical: 9, paddingHorizontal: 10 },
  previewNotice: {
    backgroundColor: c.warning,
    color: c.warningText,
    paddingHorizontal: 14,
    paddingVertical: 6,
    fontSize: 11,
    lineHeight: 16,
  },
  notice: { backgroundColor: c.warning, color: c.warningText, padding: 12 },
  card: {
    backgroundColor: c.card,
    borderWidth: 1,
    borderColor: c.line,
    borderRadius: 16,
    padding: 18,
    gap: 6,
  },
  cardTitle: { fontWeight: "600", fontSize: 16, color: c.ink },
  code: {
    fontSize: 44,
    fontWeight: "700",
    letterSpacing: 8,
    color: c.ink,
    textAlign: "center",
    paddingVertical: 22,
  },
}));
