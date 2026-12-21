import React, {
  forwardRef,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { Keyboard, Pressable, ScrollView, View } from "react-native";
import type { RemoteClient } from "../../../src/shared/RemoteClient";
import {
  MAX_UPLOAD_FILES,
  UPLOAD_DIRECTORY,
  type UploadedAttachment,
} from "../../../src/shared/remoteUpload";
import { t } from "./attachmentText";
import { Icon } from "./Glass";
import { GlassModal } from "./GlassModal";
import {
  chooseAttachments,
  fileSize,
  limits,
  uploadFailure,
  uploadFile,
  type LocalAttachment,
} from "./phoneUpload";
import { themedStyles, useTheme } from "./Theme";
import { Text } from "./Typography";

export type PhoneAttachmentsHandle = { pick(): void };
export interface PhoneAttachmentsProps {
  remote: Pick<RemoteClient, "request">;
  workspaceId: string;
  sessionId: string;
  disabled?: boolean;
  online?: boolean;
  items: UploadedAttachment[];
  onChange(items: UploadedAttachment[]): void;
  onBusy(busy: boolean): void;
}

function Attachment({
  file,
  index,
  remove,
  draft,
  disabled,
}: {
  file: Pick<UploadedAttachment, "name" | "size">;
  index: number;
  remove(): void;
  draft?: boolean;
  disabled?: boolean;
}) {
  const s = useStyles();
  const { colors } = useTheme();
  return (
    <View
      style={[s.row, draft && s.chip]}
      testID={(draft ? "attachment-draft-" : "attachment-selection-") + index}
    >
      <View style={s.badge}>
        <Text numberOfLines={1} style={s.type}>
          {file.name.split(".").pop()?.toUpperCase()}
        </Text>
      </View>
      <View style={s.file}>
        <Text numberOfLines={1} ellipsizeMode="middle" style={s.name}>
          {file.name}
        </Text>
        <Text style={s.size}>{fileSize(file.size)}</Text>
      </View>
      {!disabled && (
        <Pressable
          testID={(draft ? "attachment-remove-" : "attachment-drop-") + index}
          accessibilityRole="button"
          accessibilityLabel={t("Remove attachment") + " " + file.name}
          onPress={remove}
          style={({ pressed }) => [s.remove, pressed && s.dim]}
        >
          <Icon name="close" size={17} color={colors.muted} />
        </Pressable>
      )}
    </View>
  );
}

export const PhoneAttachments = forwardRef<
  PhoneAttachmentsHandle,
  PhoneAttachmentsProps
>(function PhoneAttachments(
  {
    remote,
    workspaceId,
    sessionId,
    disabled,
    online = true,
    items,
    onChange,
    onBusy,
  },
  ref,
) {
  const s = useStyles();
  const [files, setFiles] = useState<LocalAttachment[]>([]);
  const [error, setError] = useState<string>();
  const [percent, setPercent] = useState<number>();
  const busy = percent !== undefined;
  const active = useRef<AbortController | null>(null);
  const picker = useRef(0);
  // Resource ownership must be synchronous even if React has not committed
  // the next render yet. At most one file is awaiting a receipt.
  const held = useRef(new Set<LocalAttachment>());
  const awaiting = useRef<string | undefined>(undefined);
  const unavailable = !online || disabled;

  function release(file: LocalAttachment) {
    if (!held.current.delete(file)) return;
    if (awaiting.current === file.uploadId) {
      awaiting.current = undefined;
      // Lost connectivity can prevent the cancel from reaching the host.
      // Its expiry timer is the fallback for unacknowledged chunks.
      void remote
        .request({
          method: "attachment.cancel",
          params: { workspaceId, sessionId, uploadId: file.uploadId },
        })
        .catch(() => {});
    }
    file.release();
  }
  function stop() {
    picker.current++;
    if (active.current) {
      active.current.abort();
      active.current = null;
      onBusy(false);
    }
  }
  function discard() {
    stop();
    held.current.forEach(release);
  }
  function close() {
    discard();
    setPercent(undefined);
    setFiles([]);
    setError(undefined);
  }
  useLayoutEffect(() => {
    setFiles([]);
    setError(undefined);
    setPercent(undefined);
    return discard;
  }, [remote, workspaceId, sessionId]);

  useLayoutEffect(() => {
    // The Android system picker can background the app and suspend its
    // connection. Keep that selection, but never continue a transfer offline.
    if (!unavailable || !active.current) return;
    setPercent(undefined);
    setError(online ? t("Upload denied") : t("Connection interrupted"));
    stop();
  }, [unavailable, online]);

  async function pick() {
    if (unavailable || active.current || files.length || error) return;
    const token = ++picker.current;
    Keyboard.dismiss();
    try {
      const selected = await chooseAttachments(items.length);
      if (picker.current !== token) {
        selected.forEach((file) => file.release());
        return;
      }
      held.current = new Set(selected);
      setFiles(selected);
    } catch (failure) {
      if (picker.current === token) setError(uploadFailure(failure, true));
    }
  }
  // Native presentation waits for the tools sheet to close. Keep the handle
  // stable across that render, while checking the current grants on open.
  const open = useRef(pick);
  useLayoutEffect(() => {
    open.current = pick;
  });
  useImperativeHandle(ref, () => ({ pick: () => void open.current() }), [
    remote,
    workspaceId,
    sessionId,
  ]);

  async function upload() {
    if (unavailable || active.current || !files.length) return;
    // A closing sheet may still receive a tap before React removes it.
    if (files.some((file) => !held.current.has(file))) return;
    if (files.length + items.length > MAX_UPLOAD_FILES) {
      setError(limits);
      return;
    }
    const controller = new AbortController();
    active.current = controller;
    const { signal } = controller;
    onBusy(true);
    setError(undefined);
    let completed = items;
    try {
      for (const file of files) {
        setPercent(0);
        const result = await uploadFile(
          remote,
          { workspaceId, sessionId },
          file,
          signal,
          () => {
            awaiting.current = file.uploadId;
          },
          (received) => setPercent(Math.floor((100 * received) / file.size)),
        );
        if (signal.aborted || !result) return;
        awaiting.current = undefined;
        release(file);
        completed = [...completed, result];
        onChange(completed);
        setFiles((current) => current.slice(1));
      }
    } catch (failure) {
      if (!signal.aborted) setError(uploadFailure(failure));
    } finally {
      if (!signal.aborted) {
        active.current = null;
        setPercent(undefined);
        onBusy(false);
      }
    }
  }

  const warning = !online
    ? t("Connection interrupted")
    : disabled
      ? t("Upload denied")
      : error;
  return (
    <>
      {!!items.length && (
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          style={s.tray}
          contentContainerStyle={s.trayContent}
          keyboardShouldPersistTaps="handled"
        >
          {items.map((file, index) => (
            <Attachment
              key={file.id}
              draft
              index={index}
              file={file}
              disabled={disabled || busy}
              remove={() => onChange(items.filter((f) => f.id !== file.id))}
            />
          ))}
        </ScrollView>
      )}
      {(!!files.length || !!error) && (
        <GlassModal
          placement="tools"
          closeLabel={t("Cancel")}
          testID="attachment-confirm-sheet"
          onClose={close}
        >
          {(dismiss) => (
            <>
              <ScrollView style={s.list} keyboardShouldPersistTaps="handled">
                <Text style={s.title}>{t("Upload attachments")}</Text>
                <Text style={s.hint}>
                  {t("Files will be saved").replace(
                    "{directory}",
                    UPLOAD_DIRECTORY,
                  )}
                </Text>
                {warning !== limits && <Text style={s.hint}>{limits}</Text>}
                {files.map((file, index) => (
                  <Attachment
                    key={file.uploadId}
                    file={file}
                    index={index}
                    disabled={busy}
                    remove={() => {
                      if (active.current) return;
                      release(file);
                      if (files.length === 1) dismiss();
                      else {
                        setFiles(
                          files.filter((row) => row.uploadId !== file.uploadId),
                        );
                        setError(undefined);
                      }
                    }}
                  />
                ))}
                {busy && (
                  <View
                    testID="attachment-progress"
                    accessibilityRole="progressbar"
                    accessibilityValue={{ min: 0, max: 100, now: percent }}
                  >
                    <Text style={s.hint} numberOfLines={1}>
                      {t("Uploading")} {percent}% · {files[0]?.name}
                    </Text>
                    <View style={s.track}>
                      <View style={[s.progress, { width: `${percent}%` }]} />
                    </View>
                  </View>
                )}
                {!!warning && (
                  <Text
                    style={s.error}
                    accessibilityRole="alert"
                    testID="attachment-error"
                  >
                    {warning}
                  </Text>
                )}
              </ScrollView>
              <View style={s.actions}>
                <Pressable
                  testID="attachment-cancel"
                  accessibilityRole="button"
                  onPress={() => {
                    discard();
                    dismiss();
                  }}
                  style={({ pressed }) => [s.action, pressed && s.dim]}
                >
                  <Text style={s.label}>{t("Cancel")}</Text>
                </Pressable>
                {!busy && !!files.length && (
                  <Pressable
                    testID={error ? "attachment-retry" : "attachment-confirm"}
                    accessibilityRole="button"
                    disabled={unavailable}
                    accessibilityState={{ disabled: !!unavailable }}
                    onPress={upload}
                    style={({ pressed }) => [
                      s.action,
                      s.primary,
                      (pressed || unavailable) && s.dim,
                    ]}
                  >
                    <Text style={[s.label, s.primaryText]}>
                      {error ? t("Retry") : t("Confirm upload")}
                    </Text>
                  </Pressable>
                )}
              </View>
            </>
          )}
        </GlassModal>
      )}
    </>
  );
});

const useStyles = themedStyles((c) => ({
  tray: { flexGrow: 0, maxHeight: 60 },
  trayContent: { gap: 8, paddingHorizontal: 6, paddingVertical: 4 },
  row: { flexDirection: "row", alignItems: "center", minHeight: 52, gap: 10 },
  chip: {
    paddingLeft: 10,
    borderRadius: 18,
    backgroundColor: c.bubble,
    maxWidth: 224,
    minWidth: 154,
  },
  badge: {
    alignItems: "center",
    justifyContent: "center",
    height: 32,
    minWidth: 36,
    paddingHorizontal: 5,
    borderRadius: 10,
    backgroundColor: c.live,
  },
  type: { fontSize: 10, fontWeight: "700", color: c.liveText },
  file: { flex: 1, minWidth: 0 },
  name: { fontSize: 14, fontWeight: "500", color: c.ink },
  size: { fontSize: 12, color: c.muted },
  remove: {
    width: 44,
    height: 44,
    alignItems: "center",
    justifyContent: "center",
  },
  list: { flexGrow: 0, flexShrink: 1 },
  title: { fontSize: 19, fontWeight: "600", color: c.ink, marginBottom: 8 },
  hint: { fontSize: 14, lineHeight: 21, color: c.muted, marginBottom: 6 },
  error: { fontSize: 14, lineHeight: 21, color: c.error, marginTop: 8 },
  track: {
    height: 4,
    borderRadius: 2,
    backgroundColor: c.line,
    overflow: "hidden",
  },
  progress: { height: 4, backgroundColor: c.link, borderRadius: 2 },
  actions: { flexDirection: "row", gap: 10, marginTop: 14 },
  action: {
    flex: 1,
    minHeight: 46,
    borderRadius: 23,
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: c.bubble,
  },
  label: { fontSize: 15, fontWeight: "600", color: c.ink },
  primary: { backgroundColor: c.send },
  primaryText: { color: c.sendText },
  dim: { opacity: 0.48 },
}));
