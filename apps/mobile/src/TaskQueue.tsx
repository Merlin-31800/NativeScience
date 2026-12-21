import React, { useRef, useState } from "react";
import { Keyboard, Pressable, ScrollView, View } from "react-native";
import type {
  QueueAction,
  RemoteTaskQueueState,
} from "../../../src/shared/remoteTaskQueue";
import { Glass, Icon } from "./Glass";
import { GlassModal } from "./GlassModal";
import { sameUploads } from "./PhoneQueue";
import { Text, TextInput } from "./Typography";
import { themedStyles, useTheme } from "./Theme";
import { t } from "./queueText";

export interface TaskQueueProps {
  queue: RemoteTaskQueueState;
  disabled: boolean;
  busy: boolean;
  error?: string;
  expectedRunId?: string;
  onChange(action: QueueAction): Promise<boolean>;
  onRefresh(): void;
}

type Item = RemoteTaskQueueState["items"][number];
type Selection = { item: Item } & (
  | { action: "edit" | "remove"; text: string }
  | { action: "interrupt"; expectedRunId: string; revision: number }
);

const permissions = {
  ask: t("Ask"),
  plan: t("Plan"),
  guarded: t("Guarded"),
  bypass: t("Full access"),
};

function describe(item: Item) {
  const permission = item.permissionMode
    ? permissions[item.permissionMode]
    : t("Follow desktop");
  return item.model ? permission + " · " + item.model.modelId : permission;
}

function UploadNames({ item }: { item: Item }) {
  const s = useStyles();
  return (
    item.uploads?.map((file) => (
      <Text key={file.id} style={s.note} selectable>
        {t("Attachment")} · {file.name}
      </Text>
    )) ?? null
  );
}

function Control({
  id,
  label,
  children,
  onPress,
  disabled,
  tone,
}: {
  id: string;
  label: string;
  children?: React.ReactNode;
  onPress: () => void;
  disabled?: boolean;
  tone?: "danger" | "primary" | "muted";
}) {
  const s = useStyles();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ disabled: !!disabled }}
      testID={"queue-" + id}
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => [
        s.button,
        tone === "primary" && s.primary,
        pressed && s.pressed,
        disabled && s.dim,
      ]}
    >
      {typeof children === "string" || !children ? (
        <Text
          style={[
            s.label,
            tone === "danger" && s.danger,
            tone === "primary" && s.primaryText,
            tone === "muted" && s.muted,
          ]}
        >
          {children ?? label}
        </Text>
      ) : (
        children
      )}
    </Pressable>
  );
}

// The Host owns membership and order. Never hide rows provisionally, since
// a dispatched task can no longer be withdrawn by the phone.
export function TaskQueue({
  queue,
  disabled,
  busy,
  error,
  expectedRunId,
  onChange,
  onRefresh,
}: TaskQueueProps) {
  const { items, paused, revision, dispatching } = queue;
  const [open, setOpen] = useState(false);
  const [selection, setSelection] = useState<Selection>();
  const [failed, setFailed] = useState(false);
  const [saving, setSaving] = useState(false);
  const inFlight = useRef(false);
  const s = useStyles(),
    { colors } = useTheme();
  const lock = disabled || busy || saving;
  const warning = error || (failed ? t("Unable to update") : queue.error);
  const editing = selection?.action === "edit";
  const interrupt = selection?.action === "interrupt";
  const canInterrupt = !!expectedRunId && !paused && !dispatching && !warning;
  const item = selection?.item;
  const current = item && items.find((row) => row.id === item.id);
  const stale =
    !!item &&
    (!current ||
      current.id === dispatching ||
      current.prompt !== item.prompt ||
      !sameUploads(current.uploads, item.uploads) ||
      current.permissionMode !== item.permissionMode ||
      current.model?.modelId !== item.model?.modelId ||
      current.model?.providerId !== item.model?.providerId ||
      (interrupt &&
        (!canInterrupt ||
          selection.expectedRunId !== expectedRunId ||
          selection.revision !== revision)));
  const first = items[0]?.id && items[0].id === dispatching ? 1 : 0;
  const preview = items[0]?.uploads?.length
    ? items[0].uploads[0].name + " · " + items[0].prompt
    : items[0]?.prompt;
  const status = paused
    ? t("Paused")
    : items[0]?.id && items[0].id === dispatching
      ? t("Sending")
      : t("Queued");
  const heading = interrupt
    ? t("Interrupt current task?")
    : item
      ? editing
        ? t("Edit task")
        : t("Remove task")
      : t("Task queue");

  if (!open && !items.length && !paused && !warning && !selection) return null;

  async function change(action: QueueAction) {
    if (lock || inFlight.current) return;
    inFlight.current = true;
    setSaving(true);
    setFailed(false);
    try {
      if (await onChange(action)) {
        if (action.action === "edit" || action.action === "remove") {
          setSelection(undefined);
          Keyboard.dismiss();
        }
      } else setFailed(true);
    } catch {
      setFailed(true);
    } finally {
      // A retry must never replay an interruption or reuse its confirmation.
      if (action.action === "interrupt") setSelection(undefined);
      inFlight.current = false;
      setSaving(false);
    }
  }

  function pauseToggle(inSheet = false) {
    const action = paused ? "resume" : "pause";
    return (
      <Control
        key={revision + "-" + action}
        id={(inSheet ? "sheet-" : "") + action}
        label={paused ? t("Resume queue") : t("Pause queue")}
        onPress={() => void change({ action })}
        disabled={lock}
      >
        {paused ? t("Resume") : t("Pause")}
      </Control>
    );
  }
  function retry(inSheet = false) {
    return (
      <Control
        id={inSheet ? "sheet-refresh" : "refresh"}
        label={t("Refresh queue")}
        disabled={lock}
        onPress={() => {
          setFailed(false);
          onRefresh();
        }}
      >
        {t("Retry")}
      </Control>
    );
  }
  function select(row: Item, action: "edit" | "remove") {
    setFailed(false);
    setSelection({ item: row, action, text: row.prompt });
  }
  function cancel() {
    Keyboard.dismiss();
    setFailed(false);
    setSelection(undefined);
  }
  return (
    <>
      <Glass style={s.bar} testID="queue-bar">
        <Pressable
          testID="queue-trigger"
          accessibilityRole="button"
          accessibilityLabel={
            t("Open queue") + " · " + status + " " + items.length
          }
          aria-expanded={open}
          onPress={() => {
            Keyboard.dismiss();
            setOpen(true);
          }}
          style={({ pressed }) => [s.trigger, pressed && s.pressed]}
        >
          <Text
            accessibilityLiveRegion="polite"
            style={[s.count, paused && s.pending]}
          >
            {status} {items.length}
          </Text>
          <Text style={[s.preview, !!warning && s.pending]} numberOfLines={1}>
            {warning || preview || heading}
          </Text>
          <View>
            <Icon name="caret" color={colors.muted} size={16} />
          </View>
        </Pressable>
        {error || failed ? retry() : pauseToggle()}
      </Glass>
      {open && (
        <GlassModal
          placement="tools"
          testID="queue-sheet"
          closeLabel={t("Close queue")}
          onClose={() => {
            setOpen(false);
            // Keep an unfinished local edit if the sheet is swiped away.
            if (!editing) setSelection(undefined);
          }}
        >
          {(dismiss) => (
            <>
              <View style={s.header}>
                <Text accessibilityRole="header" style={s.title}>
                  {heading}
                </Text>
                {!item && (items.length > 0 || paused) && pauseToggle(true)}
                {item ? (
                  <Control
                    id="cancel"
                    label={t("Cancel")}
                    disabled={saving}
                    onPress={cancel}
                    tone="muted"
                  />
                ) : (
                  <Control
                    id="close"
                    label={t("Close queue")}
                    onPress={dismiss}
                    tone="muted"
                  >
                    {t("Complete")}
                  </Control>
                )}
              </View>
              <ScrollView
                key={selection?.action ?? "list"}
                style={s.list}
                keyboardShouldPersistTaps="handled"
              >
                {!!warning && (
                  <View style={s.warning}>
                    <Text style={[s.note, s.pending]} accessibilityRole="alert">
                      {warning}
                    </Text>
                    {retry(true)}
                  </View>
                )}
                {item && selection ? (
                  <>
                    {interrupt && (
                      <Text style={[s.note, s.interruptNote]}>
                        {t("Interrupt note")}
                      </Text>
                    )}
                    <Text style={s.meta} numberOfLines={2}>
                      {describe(item)}
                    </Text>
                    <UploadNames item={item} />
                    {editing ? (
                      <TextInput
                        testID="queue-input"
                        accessibilityLabel={t("Queue text")}
                        multiline
                        maxLength={20000}
                        editable={!saving}
                        value={selection.text}
                        onChangeText={(text) =>
                          setSelection({ ...selection, text })
                        }
                        style={s.input}
                      />
                    ) : (
                      <Text selectable style={s.content}>
                        {item.prompt}
                      </Text>
                    )}
                    {stale ? (
                      <Text
                        style={[s.note, s.pending]}
                        accessibilityRole="alert"
                      >
                        {interrupt ? t("Interrupt expired") : t("Task changed")}
                      </Text>
                    ) : (
                      selection.action === "remove" && (
                        <Text style={s.note}>{t("Remove note")}</Text>
                      )
                    )}
                    <View
                      key={
                        interrupt ? revision + "-" + expectedRunId : revision
                      }
                      style={s.footer}
                    >
                      {interrupt ? (
                        <Control
                          id="confirm-now"
                          label={t("Interrupt and send")}
                          tone="primary"
                          disabled={lock || stale}
                          onPress={() => {
                            if (!stale)
                              void change({
                                action: "interrupt",
                                id: item.id,
                                expectedRunId: selection.expectedRunId,
                                confirmed: true,
                              });
                          }}
                        />
                      ) : editing ? (
                        <Control
                          id="save"
                          label={t("Save")}
                          tone="primary"
                          disabled={
                            lock ||
                            stale ||
                            !selection.text.trim() ||
                            selection.text.trim() === item.prompt
                          }
                          onPress={() =>
                            void change({
                              action: "edit",
                              id: item.id,
                              prompt: selection.text.trim(),
                            })
                          }
                        />
                      ) : (
                        <Control
                          id="confirm-remove"
                          label={t("Confirm removal")}
                          tone="danger"
                          disabled={lock || stale}
                          onPress={() =>
                            void change({ action: "remove", id: item.id })
                          }
                        />
                      )}
                    </View>
                  </>
                ) : (
                  <>
                    <Text style={s.note}>
                      {paused
                        ? t("Paused note")
                        : items.length
                          ? t("Queue note")
                          : t("Queue empty")}
                    </Text>
                    <Text style={s.note}>{t("Session only")}</Text>
                    {items.map((row, index) => {
                      const sending = row.id === dispatching;
                      const unavailable = lock || sending;
                      const atFront = index <= first;
                      const number = t("Task number").replace(
                        "{n}",
                        String(index + 1),
                      );
                      const move = (position: number) =>
                        void change({
                          action: "move",
                          id: row.id,
                          index: position,
                        });
                      return (
                        <View key={row.id} style={s.row}>
                          <View style={s.rowHeader}>
                            <Text style={s.number}>{index + 1}</Text>
                            <Text style={[s.meta, s.rowMeta]} numberOfLines={1}>
                              {describe(row)}
                            </Text>
                            {canInterrupt && expectedRunId && (
                              <Control
                                key={revision + "-" + expectedRunId}
                                id={"now-" + row.id}
                                label={number + " · " + t("Send now")}
                                disabled={unavailable}
                                onPress={() =>
                                  setSelection({
                                    item: row,
                                    action: "interrupt",
                                    expectedRunId,
                                    revision,
                                  })
                                }
                              >
                                {t("Send now")}
                              </Control>
                            )}
                            {sending && (
                              <Text style={s.pending}>{t("Sending")}</Text>
                            )}
                          </View>
                          <Text style={s.content} selectable numberOfLines={3}>
                            {row.prompt}
                          </Text>
                          <UploadNames item={row} />
                          <View key={revision} style={s.actions}>
                            <Control
                              id={"up-" + row.id}
                              label={t("Move up") + number}
                              disabled={unavailable || atFront}
                              onPress={() => move(index - 1)}
                            >
                              <Icon
                                name="send"
                                size={19}
                                color={colors.muted}
                              />
                            </Control>
                            <Control
                              id={"down-" + row.id}
                              label={t("Move down") + number}
                              disabled={
                                unavailable || index === items.length - 1
                              }
                              onPress={() => move(index + 1)}
                            >
                              <Icon
                                name="down"
                                size={19}
                                color={colors.muted}
                              />
                            </Control>
                            <Control
                              id={"next-" + row.id}
                              label={number + " · " + t("Run next")}
                              disabled={unavailable || atFront}
                              onPress={() => move(first)}
                            >
                              {t("Move to front")}
                            </Control>
                            <Control
                              id={"edit-" + row.id}
                              label={t("Edit") + number}
                              disabled={unavailable}
                              onPress={() => select(row, "edit")}
                            >
                              {t("Edit")}
                            </Control>
                            <Control
                              id={"remove-" + row.id}
                              label={t("Remove") + number}
                              tone="danger"
                              disabled={unavailable}
                              onPress={() => select(row, "remove")}
                            >
                              {t("Remove")}
                            </Control>
                          </View>
                        </View>
                      );
                    })}
                  </>
                )}
              </ScrollView>
            </>
          )}
        </GlassModal>
      )}
    </>
  );
}

const useStyles = themedStyles((c) => ({
  bar: { width: "100%", borderRadius: 22, paddingHorizontal: 8, gap: 6 },
  trigger: {
    flex: 1,
    minWidth: 0,
    minHeight: 44,
    paddingLeft: 6,
    gap: 8,
    flexDirection: "row",
    alignItems: "center",
  },
  count: { fontSize: 13, lineHeight: 18, fontWeight: "600", color: c.ink },
  preview: {
    flex: 1,
    minWidth: 0,
    fontSize: 13,
    lineHeight: 18,
    color: c.muted,
  },
  header: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    marginBottom: 4,
  },
  title: {
    fontSize: 18,
    lineHeight: 25,
    fontWeight: "600",
    flex: 1,
    color: c.ink,
  },
  list: { minHeight: 0, flexShrink: 1, flexGrow: 0 },
  row: { paddingTop: 12, borderBottomWidth: 0.5, borderColor: c.line },
  rowHeader: { flexDirection: "row", alignItems: "center", gap: 8 },
  number: {
    fontSize: 13,
    lineHeight: 21,
    minWidth: 21,
    textAlign: "center",
    fontWeight: "600",
    borderRadius: 10,
    overflow: "hidden",
    backgroundColor: c.bubble,
    color: c.ink,
  },
  meta: { flexShrink: 1, color: c.muted, fontSize: 13, lineHeight: 19 },
  rowMeta: { flex: 1, minWidth: 0 },
  interruptNote: { marginBottom: 12 },
  content: { fontSize: 16, lineHeight: 23, color: c.ink, marginVertical: 6 },
  note: { color: c.muted, fontSize: 13, lineHeight: 19, flexShrink: 1 },
  actions: {
    flexDirection: "row",
    flexWrap: "wrap",
    justifyContent: "flex-end",
    gap: 3,
  },
  button: {
    minWidth: 44,
    minHeight: 44,
    paddingHorizontal: 6,
    alignItems: "center",
    justifyContent: "center",
    borderRadius: 14,
  },
  label: { fontSize: 14, fontWeight: "500", color: c.link },
  pressed: { opacity: 0.62 },
  dim: { opacity: 0.34 },
  primary: { backgroundColor: c.send, borderRadius: 22 },
  primaryText: { color: c.sendText, fontSize: 16 },
  muted: { color: c.muted },
  danger: { color: c.error },
  pending: { color: c.warningText },
  warning: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    backgroundColor: c.warning,
    borderRadius: 14,
    paddingLeft: 10,
    marginBottom: 10,
  },
  input: {
    minHeight: 118,
    maxHeight: 240,
    fontSize: 16,
    lineHeight: 23,
    textAlignVertical: "top",
    marginVertical: 12,
    padding: 12,
    borderRadius: 16,
    color: c.ink,
    backgroundColor: c.bubble,
  },
  footer: { marginTop: 12 },
}));
