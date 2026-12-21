import React, {
  memo,
  useCallback,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import {
  ActivityIndicator,
  BackHandler,
  Platform,
  Pressable,
  ScrollView,
  useWindowDimensions,
  View,
} from "react-native";
import { Text, TextInput } from "./Typography";
import { themedStyles, useTheme } from "./Theme";
import { PromptText, UserBubble, SubmitAction } from "./ChatSurface";
import { MessageContent } from "./MessageContent";
import { ApprovalDock } from "./ApprovalDock";
import { t } from "./mobileText";
import { blockPanelSwipe } from "./MobilePanels";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { Glass, GlassBackdrop, GlassScrim, Icon, IconButton } from "./Glass";
import { VoiceControls } from "./VoiceControls";
import { ModelSelector } from "./ModelSelector";
import { UsageRing } from "./paseo/Glyph";
import { GlassModal } from "./GlassModal";
import { DiffPill, type Counts } from "./paseo/DiffStat";
import { PermissionControl } from "./PermissionControl";
import { TaskQueue, type TaskQueueProps } from "./TaskQueue";
import { sameUploads } from "./PhoneQueue";
import type { UploadedAttachment } from "../../../src/shared/remoteUpload";
import type { useRemoteHistory } from "./historyWindow";
import { useConversationScroll } from "./useConversationScroll";
import type {
  AgentStatus,
  ApprovalRequest,
  ChatMessage,
} from "../../../src/shared/types";
import type {
  RemoteModelCatalog,
  RemoteModelSelection,
} from "../../../src/shared/remoteProtocol";

interface Props {
  messages: ChatMessage[];
  history?: Pick<
    ReturnType<typeof useRemoteHistory>,
    "hasOlder" | "loadingOlder" | "loadOlder"
  >;
  status: AgentStatus;
  online: boolean;
  active?: boolean;
  loading?: boolean;
  syncFailure?: string;
  retrySync?(): void;
  missingRunId?: boolean;
  busy?: boolean;
  stopping?: boolean;
  actionGeneration?: number;
  approvalBusy?: string[];
  simulation?: boolean;
  navigation?: {
    session?: { title?: string; customTitle?: string | null };
    workspaceName?: string;
    sessions(): void;
    openFiles?(): void;
    changes?(): void;
    diffStat?: Counts;
    create(): void;
    more(): void;
    tools?(): void;
    count: number;
    switchSession(): void;
  };
  workspace?: string;
  approvals: ApprovalRequest[];
  draft: string;
  pending?: boolean;
  setDraft(value: string): void;
  send(): void;
  steer?(): void;
  attachments?: React.ReactNode;
  uploads?: UploadedAttachment[];
  uploading?: boolean;
  uploadProblem?: string;
  stop(): void;
  planFeedback?: boolean;
  approvalRunId?: string;
  taskQueue?: TaskQueueProps & {
    ready: boolean;
    unconfirmed?: string;
    unconfirmedUploads?: UploadedAttachment[];
    enqueue(): void;
  };
  respond(request: ApprovalRequest, approved: boolean, feedback?: string): void;
  catalog?: RemoteModelCatalog;
  model?: RemoteModelSelection;
  permission?: Omit<React.ComponentProps<typeof PermissionControl>, "disabled">;
  selectModel(value?: RemoteModelSelection): void;
  refreshModels?(): void;
  modelError?: string;
  reconnect?(): void;
}
export const isRunning = (status: AgentStatus) =>
  ["thinking", "tool_executing", "awaiting_confirmation"].includes(status);
const statusLabel = (status: AgentStatus) =>
  ({
    idle: "就绪",
    thinking: "正在思考",
    tool_executing: "正在执行",
    awaiting_confirmation: "等待批准",
    completed: "已完成",
    error: "任务中断或失败",
  })[status] ?? "就绪";

function UserText({ message }: { message: ChatMessage }) {
  const s = useStyles();
  const [showPaths, setShowPaths] = useState(false);
  const split = message.content.lastIndexOf('\n\n@"Mobile uploads/');
  const paths = split < 0 ? [] : message.content.slice(split + 2).split("\n");
  const names = paths.map(
    (path) => /^@"Mobile uploads\/[0-9a-f-]{36}\/([^/"]+)"$/i.exec(path)?.[1],
  );
  const references =
    !!names.length && names.length <= 5 && names.every(Boolean);
  return (
    <>
      {message.id.startsWith("steer_") && (
        <Text style={s.guidance}>{t("Steer this run")}</Text>
      )}
      <PromptText>
        {references && !showPaths
          ? message.content.slice(0, split)
          : message.content}
      </PromptText>
      {references ? (
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ expanded: showPaths }}
          onPress={() => setShowPaths(!showPaths)}
          style={s.sentFiles}
        >
          {names.map((name, index) => (
            <View key={index} style={s.fileRow}>
              <Icon name="clip" size={16} />
              <Text style={s.fileName} numberOfLines={1} ellipsizeMode="middle">
                {name}
              </Text>
            </View>
          ))}
        </Pressable>
      ) : (
        message.attachments?.map((file) => (
          <Text key={file.id} style={s.fileName}>
            {file.name}
          </Text>
        ))
      )}
    </>
  );
}
const MessageRow = memo(function MessageRow({
  message,
  showActivity,
  rows,
  openChanges,
  paceText,
}: {
  message: ChatMessage;
  showActivity: boolean;
  rows: ReturnType<typeof useConversationScroll>["rows"];
  openChanges?(): void;
  paceText: boolean;
}) {
  const s = useStyles();
  const register = useCallback(
    (node: View | null) => rows.register(message.id, node),
    [message.id, rows],
  );
  const toggle = useCallback(() => rows.toggle(message.id), [message.id, rows]);
  return (
    <View
      ref={register}
      testID={`conversation-message-${message.id}`}
      onLayout={(event) => rows.measure(message.id, event)}
      style={s.message}
    >
      {message.role === "user" ? (
        <UserBubble>
          <UserText message={message} />
        </UserBubble>
      ) : (
        <MessageContent
          message={message}
          showActivity={showActivity}
          paceText={paceText}
          openChanges={openChanges}
          onToggleDetail={toggle}
        />
      )}
    </View>
  );
});

/** Shared by the real app and the explicitly simulated design preview. */
export function Conversation(props: Props) {
  const s = useStyles();
  const { colors, dark } = useTheme();
  const { messages, status, online, loading, busy, approvals, draft, pending } =
    props;
  const running = isRunning(status);
  const queue = props.taskQueue;
  const content =
    draft.trim() || (props.uploads?.length ? t("Check attachments") : "");
  const uploadLocked = !!(props.uploading || props.uploadProblem);
  const guideVisible = !!(
    props.steer &&
    running &&
    online &&
    content &&
    !pending &&
    !approvals.length
  );
  const guideLocked =
    uploadLocked ||
    !!busy ||
    !!loading ||
    !!queue?.busy ||
    props.active === false;
  const planDraft = useRef<{ key: string; text: string } | undefined>(
    undefined,
  );
  const shouldQueue = !!(
    queue &&
    !pending &&
    (running ||
      queue.queue.items.length ||
      queue.queue.paused ||
      (queue.unconfirmed === content &&
        sameUploads(queue.unconfirmedUploads, props.uploads)))
  );
  const queueLocked =
    uploadLocked || !!(queue && (queue.disabled || queue.busy || !queue.ready));
  const permissionUnavailable = !!(
    props.permission?.mode &&
    !pending &&
    !props.permission.options.includes(props.permission.mode)
  );
  const { bottom, top: safeTop } = useSafeAreaInsets();
  const [compact, setCompact] = useState(false);
  const [dockHeight, setDockHeight] = useState(88);
  const headerHeight = compact ? 44 : 52;
  const { width, height } = useWindowDimensions();
  const narrow = width < 350;
  const topFade = compact
    ? headerHeight + 12
    : Math.max(headerHeight + 12, 118 - safeTop);
  const input = useRef<TextInput>(null);
  const [inputWidth, setInputWidth] = useState(0);
  const [inputHeight, setInputHeight] = useState(44);
  const fieldHeight = draft ? Math.min(compact ? 68 : 116, inputHeight) : 44;
  const [editing, setEditing] = useState(false);
  const editorAllowed = width < 600 && !approvals.length && !pending;
  const expanded = editing && editorAllowed;
  const canExpand =
    editorAllowed && (expanded || (!!draft && inputHeight >= 72));
  const [focused, setFocused] = useState(false);
  const [showUsage, setShowUsage] = useState(false);
  const lastUsage = showUsage ? [...messages].reverse().find(m => m.role === "assistant" && m.usage)?.usage : undefined;
  const toolbar =
    !!props.navigation &&
    !compact &&
    !pending &&
    !approvals.length &&
    !guideVisible &&
    !expanded;
  const diffStat = props.navigation?.diffStat;
  const stacked = toolbar || (guideVisible && (width < 540 || expanded));
  const multiline = fieldHeight > 48 || expanded || stacked;
  // Keep the same native input and selection through the transition.
  useLayoutEffect(() => {
    if (!editorAllowed) setEditing(false);
    if (!expanded) return;
    const close = () => setEditing(false);
    if (Platform.OS === "web") {
      const key = (e: KeyboardEvent) => {
        if (e.key === "Escape" && !e.isComposing) close();
      };
      window.addEventListener("keydown", key);
      return () => window.removeEventListener("keydown", key);
    }
    const listener = BackHandler.addEventListener("hardwareBackPress", () => {
      close();
      return true;
    });
    return () => listener.remove();
  }, [expanded, editorAllowed]);

  // RN Web reports scrollHeight including the previous explicit height. Reflow
  // at the one-line minimum on edits so deleting lines also shrinks the pill.
  useLayoutEffect(() => {
    if (Platform.OS !== "web" || !inputWidth || expanded) return;
    const field = input.current as unknown as HTMLTextAreaElement | null;
    if (!field) return;
    const previous = field.style.height;
    field.style.height = "44px";
    const height = field.scrollHeight;
    field.style.height = previous;
    setInputHeight(Math.max(44, Math.min(116, height)));
  }, [draft, inputWidth, expanded]);
  // A keyboard resize or wrapping on edit can hide the final line. Leave
  // selections, earlier edits and manual scrolling between edits alone.
  useLayoutEffect(() => {
    if (Platform.OS !== "web" || !compact) return;
    const field = input.current as unknown as HTMLTextAreaElement | null;
    if (
      field &&
      field === document.activeElement &&
      field.selectionStart === field.value.length &&
      field.selectionEnd === field.value.length
    )
      field.scrollTop = field.scrollHeight - field.clientHeight;
  }, [compact, draft, inputWidth]);
  const canSpeak =
    !expanded &&
    !draft &&
    !props.uploads?.length &&
    !pending &&
    !running &&
    !approvals.length;
  const draftRef = useRef(draft);
  draftRef.current = draft;
  function addTranscript(value: string) {
    const text = value.trim();
    if (!text) return;
    const current = draftRef.current;
    props.setDraft((current ? current + " " + text : text).slice(0, 20000));
  }
  const overlapTop =
    online &&
    !loading &&
    !props.syncFailure &&
    !props.missingRunId &&
    !running &&
    status !== "error";
  const overlapBottom = !pending && !approvals.length;
  const {
    scroll,
    rows,
    events,
    onHistoryLayout,
    detached,
    start,
    older,
    latest,
  } = useConversationScroll(
    props,
    Platform.OS === "web",
    overlapTop ? headerHeight : 0,
  );
  const showActivity =
    online &&
    !loading &&
    !props.syncFailure &&
    !props.missingRunId &&
    status === "thinking" &&
    !approvals.length &&
    !props.stopping;
  const paceText = props.active !== false && showActivity && !detached;
  // Keep the scroll range stable when the jump control appears. Only the
  // fade grows, so history offsets and the follow threshold stay unchanged.
  const bottomFade = overlapBottom
    ? dockHeight + (compact ? 24 : detached ? 112 : 10)
    : detached && !compact
      ? 88
      : 0;
  const olderLabel = props.history?.loadingOlder
    ? t("Loading earlier messages")
    : start && !props.history?.hasOlder
      ? `${t("View earlier messages")} · ${t("Earlier message count").replace("{count}", String(start))}`
      : t("View earlier messages");
  const actions = (
    <>
      {canSpeak && (
        <VoiceControls
          preview={props.simulation}
          disabled={!online || !!busy || !!loading}
          onTranscript={addTranscript}
        />
      )}
      {(guideVisible || (shouldQueue && !!content) || (running && online)) && (
        <View
          style={[
            s.runActions,
            ((!toolbar && stacked) || expanded) && s.stackActions,
          ]}
        >
          {!toolbar &&
            stacked &&
            !expanded &&
            props.navigation?.tools &&
            !!props.workspace && (
              <IconButton
                name="plus"
                label={t("Workspace tools")}
                onPress={props.navigation.tools}
              />
            )}
          {((!toolbar && stacked) || expanded) && <View style={{ flex: 1 }} />}
          {guideVisible && (
            <Pressable
              key={`steer-${props.actionGeneration}`}
              testID="steer-send"
              accessibilityRole="button"
              accessibilityLabel={t("Guide this task")}
              disabled={guideLocked}
              style={({ pressed }) => [
                s.guide,
                pressed && s.pressed,
                guideLocked && s.disabled,
              ]}
              onPress={() => {
                setEditing(false);
                latest();
                props.steer?.();
              }}
            >
              <Text style={s.guideLabel}>
                {stacked ? t("Guide this task") : t("Steer")}
              </Text>
            </Pressable>
          )}
          {shouldQueue && !!content && (
            <Pressable
              testID="queue-enqueue"
              accessibilityRole="button"
              accessibilityLabel={t("Add to queue")}
              disabled={queueLocked || permissionUnavailable}
              onPress={() => {
                setEditing(false);
                queue?.enqueue();
              }}
              style={({ pressed }) => [
                s.send,
                s.idle,
                running && online && { marginRight: 8 },
                pressed && s.pressed,
                (queueLocked || permissionUnavailable) && s.disabled,
              ]}
            >
              <Icon name="queue" color={colors.liveText} />
            </Pressable>
          )}
          {running && online && (
            <Pressable
              key={`stop-${props.actionGeneration}`}
              accessibilityRole="button"
              accessibilityLabel={t("Stop current task")}
              disabled={props.stopping || loading || props.missingRunId}
              onPress={props.stop}
              style={({ pressed }) => [
                s.send,
                pending && { marginRight: 8 },
                pressed && s.pressed,
                (props.stopping || loading || props.missingRunId) && s.disabled,
              ]}
            >
              <Icon name="stop" color={colors.sendText} />
            </Pressable>
          )}
        </View>
      )}
      {!canSpeak && !shouldQueue && (!running || pending || !online) && (
        <SubmitAction
          key={`send-${props.actionGeneration}-${!!pending}`}
          label={
            props.simulation
              ? t("Preview send")
              : pending
                ? t("Retry unconfirmed task")
                : t("Send task")
          }
          disabled={
            !online ||
            !!busy ||
            !!loading ||
            !content ||
            (!pending && queueLocked) ||
            permissionUnavailable ||
            (running && !pending)
          }
          onPress={() => {
            setEditing(false);
            latest();
            props.send();
          }}
        >
          {pending ? <Text style={s.retry}>{t("Retry")}</Text> : null}
        </SubmitAction>
      )}
    </>
  );
  const modelPicker = (
    <ModelSelector
      catalog={props.catalog}
      selected={props.model}
      onSelect={props.selectModel}
      refresh={props.refreshModels}
      disabled={!online || !!busy || !!pending}
      error={props.modelError}
    />
  );
  return (
    <View
      style={s.root}
      onLayout={(event) => setCompact(event.nativeEvent.layout.height < 480)}
    >
      {/* Keep the live text behind the glass. Android captures this backdrop
          separately. Mount the blur siblings after the scroll content. */}
      <View
        aria-hidden={expanded}
        importantForAccessibility={expanded ? "no-hide-descendants" : "auto"}
        style={[s.body, overlapBottom && { marginBottom: -dockHeight }]}
      >
        <View
          onLayout={onHistoryLayout}
          style={[s.history, overlapTop && { marginTop: -headerHeight }]}
        >
          <GlassBackdrop style={s.scroll}>
            <ScrollView
              ref={scroll}
              testID="conversation-history"
              style={s.scroll}
              showsVerticalScrollIndicator={false}
              contentContainerStyle={[
                s.messages,
                {
                  paddingTop: overlapTop ? topFade : 12,
                  paddingBottom: overlapBottom
                    ? dockHeight + (compact ? 24 : 20)
                    : 14,
                },
              ]}
              keyboardShouldPersistTaps="handled"
              // RN Web treats programmatic scrolling during keyboard/viewport
              // resize as a drag. A retained history must not blur the active field.
              keyboardDismissMode={
                Platform.OS === "ios"
                  ? "interactive"
                  : Platform.OS === "web"
                    ? "none"
                    : "on-drag"
              }
              {...events}
            >
              {(start > 0 || props.history?.hasOlder) && (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={olderLabel}
                  disabled={props.history?.loadingOlder || (!start && !online)}
                  onPress={older}
                  style={s.loadOlder}
                >
                  <Text style={s.loadOlderText}>{olderLabel}</Text>
                </Pressable>
              )}
              {!messages.length && !approvals.length && (
                <View style={s.empty}>
                  <Text style={s.emptyTitle}>
                    {loading ? "正在读取会话" : "从这里继续工作"}
                  </Text>
                  <Text style={s.emptyHint}>
                    {loading
                      ? "正在同步电脑上的消息与任务状态。"
                      : "描述你想完成的事情，Agent 会在电脑上处理。"}
                  </Text>
                  {!!props.workspace && (
                    <Text numberOfLines={1} style={s.workspace}>
                      {props.workspace
                        .replace(/[\\/]+$/, "")
                        .split(/[\\/]/)
                        .pop()}
                    </Text>
                  )}
                </View>
              )}
              {messages.slice(start).map((message, index) => (
                <MessageRow
                  key={message.id}
                  message={message}
                  rows={rows}
                  openChanges={
                    start + index === messages.length - 1
                      ? props.navigation?.changes
                      : undefined
                  }
                  paceText={paceText && start + index === messages.length - 1}
                  showActivity={
                    showActivity && start + index === messages.length - 1
                  }
                />
              ))}
            </ScrollView>
          </GlassBackdrop>
          {overlapTop && <GlassScrim edge="top" style={{ height: topFade }} />}
          {bottomFade > 0 && (
            <GlassScrim edge="bottom" style={{ height: bottomFade }} />
          )}
          {detached && (
            <Glass
              style={[s.jump, { bottom: overlapBottom ? dockHeight + 14 : 12 }]}
            >
              <IconButton
                name="down"
                label={t("Back to latest")}
                onPress={latest}
              />
            </Glass>
          )}
        </View>
        <View pointerEvents="box-none" style={s.headerLayer}>
          <View
            testID="mobile-header"
            style={[s.header, { height: headerHeight }]}
          >
            {props.navigation && (
              <IconButton
                name="menu"
                size={18}
                color={colors.muted}
                label={t("Sessions")}
                onPress={props.navigation.sessions}
              />
            )}
            <View
              style={[s.center, !props.navigation && { alignItems: "center" }]}
            >
              {toolbar ? (
                <View style={{ maxWidth: "100%" }}>
                  <Text style={s.sessionTitle} numberOfLines={1}>
                    {props.navigation?.session?.customTitle ||
                      props.navigation?.session?.title ||
                      t("New chat")}
                  </Text>
                  <Text style={s.sessionWorkspace} numberOfLines={1}>
                    {props.navigation?.workspaceName ||
                      props.workspace?.split(/[\\/]/).pop()}
                  </Text>
                </View>
              ) : (
                modelPicker
              )}
            </View>
            {props.navigation && (
              <View style={s.headerActions}>
                <Pressable
                  testID="session-counter"
                  accessibilityRole="button"
                  accessibilityLabel={
                    t("Switch sessions") + " · " + props.navigation.count
                  }
                  onPress={props.navigation.switchSession}
                  style={({ pressed }) => [
                    s.counter,
                    pressed && { backgroundColor: colors.bubble },
                  ]}
                >
                  <Text numberOfLines={1} style={s.count}>
                    {props.navigation.count > 99
                      ? "99+"
                      : props.navigation.count}
                  </Text>
                </Pressable>
                <IconButton
                  name="more"
                  size={18}
                  color={colors.muted}
                  label={t("More")}
                  onPress={props.navigation.more}
                />
                {props.navigation.openFiles ? (
                  <IconButton
                    name="panel"
                    size={18}
                    color={colors.muted}
                    label="打开工作区侧栏"
                    onPress={props.navigation.openFiles}
                  />
                ) : (
                  <IconButton
                    name="write"
                    size={18}
                    color={colors.muted}
                    label={t("New chat")}
                    disabled={
                      !online || !!busy || !!pending || !props.workspace
                    }
                    onPress={props.navigation.create}
                  />
                )}
              </View>
            )}
          </View>
          {!overlapTop &&
            !(
              approvals.length &&
              online &&
              !loading &&
              !props.syncFailure &&
              !props.missingRunId &&
              (height < 620 || compact)
            ) && (
              <View style={s.statusBar}>
                {online &&
                  !loading &&
                  !props.syncFailure &&
                  !props.missingRunId &&
                  running &&
                  status !== "awaiting_confirmation" && (
                    <ActivityIndicator size="small" color={colors.muted} />
                  )}
                <Text accessibilityLiveRegion="polite" style={s.caption}>
                  {props.navigation && !props.workspace
                    ? t("Workspace unavailable")
                    : !online
                      ? "连接中断 · 电脑上的任务会继续"
                      : props.syncFailure
                        ? props.syncFailure
                        : props.missingRunId
                          ? t("Cannot verify task")
                          : loading
                            ? t("Syncing conversation")
                            : statusLabel(status)}
                </Text>
                {online &&
                  (props.syncFailure || props.missingRunId) &&
                  props.retrySync && (
                    <Pressable
                      accessibilityRole="button"
                      onPress={props.retrySync}
                      style={s.reconnect}
                    >
                      <Text style={s.reconnectText}>{t("Sync again")}</Text>
                    </Pressable>
                  )}
                {!online && props.workspace && props.reconnect && (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel="重新连接电脑"
                    onPress={props.reconnect}
                    style={s.reconnect}
                  >
                    <Text style={s.reconnectText}>重连</Text>
                  </Pressable>
                )}
              </View>
            )}
        </View>
      </View>
      {approvals.length > 0 && (
        <ApprovalDock
          planDraft={planDraft}
          runId={props.approvalRunId}
          key={props.actionGeneration ?? "syncing"}
          approvals={approvals}
          planFeedback={props.planFeedback}
          compact={compact}
          online={online}
          loading={loading || props.missingRunId}
          approvalBusy={props.approvalBusy}
          respond={props.respond}
        />
      )}
      <View
        onTouchStart={blockPanelSwipe}
        onLayout={(event) => {
          if (!expanded) setDockHeight(event.nativeEvent.layout.height);
        }}
        accessibilityViewIsModal={expanded}
        style={[
          s.composer,
          { paddingBottom: compact ? 8 : Math.max(4, 30 - bottom) },
          expanded && s.fullComposer,
        ]}
      >
        {queue && !expanded && <TaskQueue {...queue} />}
        {props.attachments}
        {props.uploadProblem && (
          <Text style={s.pending} accessibilityRole="alert">
            {props.uploadProblem}
          </Text>
        )}
        {props.permission && !expanded && !approvals.length && !running && (
          <PermissionControl
            key={props.actionGeneration ?? "syncing"}
            {...props.permission}
            disabled={
              !online ||
              !!busy ||
              !!loading ||
              !!pending ||
              props.active === false
            }
          />
        )}
        {permissionUnavailable && !expanded && !running && (
          <Text style={s.pending} accessibilityRole="alert">
            {t("Reselect permissions")}
          </Text>
        )}
        {pending && (
          <Text accessibilityLiveRegion="polite" style={s.pending}>
            上次发送尚未确认，重试会核对原任务，不会重复执行。
          </Text>
        )}
        {toolbar && !running && online && !loading && props.navigation?.changes &&
          diffStat && (diffStat.additions > 0 || diffStat.deletions > 0) && (
            <DiffPill {...diffStat} onPress={props.navigation.changes} />
          )}
        <Glass
          variant="composer"
          focused={focused}
          toolbar={toolbar}
          multiline={multiline}
          style={[
            s.inputBox,
            narrow && { paddingLeft: 6, paddingRight: 6 },
            multiline && s.multiline,
            stacked && s.stack,
            toolbar && s.toolbarBox,
            expanded && s.fullBox,
          ]}
          testID="mobile-composer"
        >
          {!stacked &&
            !expanded &&
            props.navigation?.tools &&
            !!props.workspace && (
              <IconButton
                name="plus"
                label={t("Workspace tools")}
                onPress={props.navigation.tools}
              />
            )}
          <TextInput
            ref={input}
            onFocus={() => setFocused(true)}
            onBlur={() => setFocused(false)}
            accessibilityLabel={t("Task message")}
            placeholder={
              props.simulation
                ? t("Preview message")
                : running
                  ? t("Next task")
                  : t("What’s next?")
            }
            placeholderTextColor={dark ? colors.subtle : colors.muted}
            keyboardAppearance={dark ? "dark" : "light"}
            multiline
            numberOfLines={Platform.OS === "web" ? 1 : undefined}
            maxLength={20000}
            onLayout={
              Platform.OS === "web"
                ? (event) => setInputWidth(event.nativeEvent.layout.width)
                : undefined
            }
            onContentSizeChange={
              Platform.OS === "web"
                ? undefined
                : (event) =>
                    setInputHeight(
                      Math.min(
                        116,
                        Math.max(
                          44,
                          Math.ceil(event.nativeEvent.contentSize.height),
                        ),
                      ),
                    )
            }
            style={[
              s.input,
              narrow && { paddingHorizontal: 2 },
              stacked && !expanded && s.stackInput,
              toolbar && s.toolbarField,
              stacked && canExpand && { paddingRight: 44 },
              expanded
                ? s.fullInput
                : { height: toolbar && fieldHeight === 44 ? 32 : fieldHeight },
            ]}
            value={draft}
            editable={!pending}
            onChangeText={props.setDraft}
          />
          {canExpand && (
            <IconButton
              name={expanded ? "collapse" : "expand"}
              label={expanded ? t("Collapse editor") : t("Expand editor")}
              size={20}
              style={expanded ? s.collapseEditor : s.expandEditor}
              onPress={() => {
                setEditing(!expanded);
                input.current?.focus();
              }}
            />
          )}
          {toolbar ? (
            <View style={s.toolbar}>
              {props.navigation?.tools && !!props.workspace && (
                <IconButton
                  name="plus"
                  label={t("Workspace tools")}
                  onPress={props.navigation.tools}
                />
              )}
              <View style={s.center}>{modelPicker}</View>
              {canSpeak && !!props.navigation?.session && (
                <Pressable accessibilityRole="button" testID="context-window-meter"
                  accessibilityLabel="上下文用量，未报告窗口占比" onPress={()=>setShowUsage(true)}
                  style={s.contextSlot}>
                  <UsageRing color={colors.muted} track={colors.bubble} />
                </Pressable>
              )}
              {actions}
            </View>
          ) : (
            actions
          )}
        </Glass>
        {showUsage && props.active !== false && <GlassModal placement="edge"
          testID="context-window-details" onClose={()=>setShowUsage(false)} closeLabel={t("Close")}>
          {dismiss=><ScrollView contentContainerStyle={{padding:12,gap:16}}>
            <View style={{flexDirection:"row",alignItems:"center"}}>
              <Text style={[s.sessionTitle,{flex:1,fontSize:16}]}>上下文用量</Text>
              <IconButton name="close" size={18} label="关闭上下文用量" onPress={dismiss}/>
            </View>
            <Text style={s.sessionWorkspace}>电脑尚未报告当前上下文占比，空心圆表示暂无数据。</Text>
            {lastUsage && <>
              <Text style={s.sessionTitle}>最近一条有用量记录的回复</Text>
              <Text style={s.sessionWorkspace}>输入 {lastUsage.input} · 输出 {lastUsage.output} · 请求 {lastUsage.requests} 次</Text>
              <Text style={s.sessionWorkspace}>缓存读取 {lastUsage.cacheRead} · 缓存写入 {lastUsage.cacheWrite}</Text>
            </>}
            <Text style={s.sessionWorkspace}>当前会话已载入 {messages.length} 条消息</Text>
          </ScrollView>}
        </GlassModal>}
      </View>
    </View>
  );
}
const useStyles = themedStyles((c) => ({
  root: { flex: 1, minHeight: 0, backgroundColor: c.canvas },
  body: { flex: 1, minHeight: 0, flexDirection: "column-reverse" },
  history: { flex: 1, minHeight: 0 },
  scroll: { flex: 1, minHeight: 0 },
  headerLayer: { zIndex: 4 },
  header: {
    paddingHorizontal: 4,
    flexDirection: "row",
    alignItems: "center",
    gap: 0,
  },
  sessionTitle: {
    fontSize: 14,
    lineHeight: 19,
    color: c.ink,
    fontWeight: "500",
  },
  sessionWorkspace: { fontSize: 12, lineHeight: 17, color: c.muted },
  center: { flex: 1, minWidth: 0, alignItems: "flex-start" },
  headerActions: { flexDirection: "row", alignItems: "center" },
  counter: {
    width: 44,
    height: 44,
    borderRadius: 22,
    alignItems: "center",
    justifyContent: "center",
  },
  count: {
    minWidth: 16,
    paddingHorizontal: 2,
    textAlign: "center",
    fontWeight: "500",
    fontSize: 11,
    lineHeight: 14,
    color: c.muted,
    borderWidth: 1.25,
    borderRadius: 3,
    borderColor: c.muted,
  },
  statusBar: {
    alignSelf: "center",
    maxWidth: "94%",
    minHeight: 32,
    paddingHorizontal: 14,
    borderRadius: 22,
    flexDirection: "row",
    alignItems: "center",
    gap: 7,
    backgroundColor: c.card,
  },
  caption: { flexShrink: 1, fontSize: 13, lineHeight: 19, color: c.muted },
  reconnectText: { color: c.link },
  reconnect: { justifyContent: "center", minHeight: 44, minWidth: 44 },
  messages: {
    flexGrow: 1,
    paddingHorizontal: 20,
    gap: 22,
  },
  message: { minWidth: 0, width: "100%", maxWidth: 740, alignSelf: "center" },
  guidance: { color: c.link, fontSize: 12, fontWeight: "500", marginBottom: 2 },
  sentFiles: { minHeight: 44, justifyContent: "center", gap: 5 },
  fileRow: { flexDirection: "row", alignItems: "center", gap: 6 },
  fileName: { fontSize: 14, lineHeight: 21, color: c.ink, flexShrink: 1 },
  loadOlder: {
    minHeight: 44,
    justifyContent: "center",
    alignItems: "center",
    borderRadius: 22,
    backgroundColor: c.card,
  },
  loadOlderText: { color: c.muted, fontSize: 13 },
  empty: {
    flex: 1,
    minHeight: 150,
    alignItems: "center",
    justifyContent: "center",
    gap: 9,
  },
  emptyTitle: {
    fontSize: 23,
    color: c.ink,
    fontWeight: "600",
    letterSpacing: -0.5,
  },
  emptyHint: {
    maxWidth: 270,
    textAlign: "center",
    fontSize: 15,
    lineHeight: 23,
    color: c.muted,
  },
  workspace: {
    maxWidth: "90%",
    marginTop: 4,
    fontSize: 13,
    color: c.muted,
    backgroundColor: c.card,
    padding: 7,
    borderRadius: 8,
  },
  jump: { position: "absolute", alignSelf: "center" },
  composer: {
    alignSelf: "center",
    width: "100%",
    maxWidth: 768,
    paddingHorizontal: 14,
    gap: 8,
  },
  fullComposer: {
    position: "absolute",
    top: 0,
    bottom: 0,
    left: 0,
    right: 0,
    height: "100%",
    alignSelf: "stretch",
    zIndex: 10,
    paddingTop: 12,
    backgroundColor: c.canvas,
  },
  fullBox: {
    flex: 1,
    flexDirection: "column",
    alignItems: "flex-end",
    padding: 12,
  },
  fullInput: {
    width: "100%",
    maxHeight: "100%",
    textAlignVertical: "top",
    paddingRight: 46,
  },
  expandEditor: { position: "absolute", right: 8, top: 5, zIndex: 2 },
  collapseEditor: { position: "absolute", right: 8, top: 8, zIndex: 2 },
  inputBox: {
    alignItems: "center",
    paddingVertical: 7,
    paddingLeft: 10,
    paddingRight: 8,
    minHeight: 58,
  },
  multiline: { alignItems: "flex-end", paddingTop: 10, paddingBottom: 8 },
  stack: { flexDirection: "column", alignItems: "stretch", paddingTop: 6 },
  toolbarBox: {
    paddingHorizontal: 4,
    paddingLeft: 4,
    paddingRight: 4,
    paddingTop: 0,
    paddingBottom: 2,
  },
  contextSlot: {height:44, width:44, alignItems:"center", justifyContent:"center"},
  toolbar: { flexDirection: "row", alignItems: "center", alignSelf: "stretch" },
  toolbarField: {
    paddingHorizontal: 12,
    fontSize: 15,
    lineHeight: 21,
    paddingTop: 8,
    paddingBottom: 3,
    minHeight: 32,
  },
  stackInput: {
    flexGrow: 0,
    flexShrink: 0,
    flexBasis: "auto",
    width: "100%",
    paddingHorizontal: 12,
  },
  runActions: { flexDirection: "row", alignItems: "center" },
  stackActions: { alignSelf: "stretch" },
  input: {
    position: "relative",
    zIndex: 1,
    minHeight: 44,
    maxHeight: 116,
    flex: 1,
    minWidth: 0,
    paddingHorizontal: 8,
    paddingVertical: 10,
    fontSize: 17,
    lineHeight: 24,
    color: c.ink,
    textAlignVertical: "center",
    ...(Platform.OS === "web" ? ({ outlineStyle: "none" } as any) : {}),
  },
  send: {
    minHeight: 44,
    minWidth: 44,
    borderRadius: 23,
    backgroundColor: c.send,
    alignItems: "center",
    justifyContent: "center",
  },
  pressed: { transform: [{ scale: 0.92 }] },
  idle: { backgroundColor: c.live },
  guide: {
    minWidth: 44,
    minHeight: 44,
    marginRight: 8,
    paddingHorizontal: 6,
    alignItems: "center",
    justifyContent: "center",
  },
  guideLabel: { color: c.link, fontWeight: "600", fontSize: 15 },
  retry: { color: "#ffffff", fontSize: 13, fontWeight: "600" },
  disabled: { opacity: 0.42 },
  pending: {
    fontSize: 12,
    lineHeight: 19,
    color: c.warningText,
    paddingHorizontal: 6,
  },
}));
