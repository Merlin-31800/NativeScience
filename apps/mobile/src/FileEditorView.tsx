import React, {
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import {
  Clipboard,
  Keyboard,
  Platform,
  Pressable,
  ScrollView,
  View,
} from "react-native";
import { Text, TextInput } from "./Typography";
import { GlassModal } from "./GlassModal";
import { HorizontalScroll, blockPanelSwipe } from "./MobilePanels";
import { themedStyles, useTheme } from "./Theme";
import type { PhoneFileEditor } from "./PhoneFileEditor";
import { t } from "./fileEditorText";

const messages = {
  saved: t("Saved"),
  dirty: t("Pending changes"),
  saving: t("Saving"),
  loading: t("Checking"),
  denied: t("Denied"),
  invalid: t("Fix text"),
  failed: t("Interrupted"),
  conflict: t("Modified"),
  offline: t("Offline"),
  oversize: t("Fix size"),
  paused: t("Paused"),
};
type Page = "reload" | "discard" | "review" | "replace" | "copy";
function Action({
  id,
  title,
  disabled = false,
  primary = false,
  destructive = false,
  press,
}: {
  id: string;
  title: string;
  disabled?: boolean;
  primary?: boolean;
  destructive?: boolean;
  press(): void;
}) {
  const s = useStyles();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={title}
      disabled={disabled}
      testID={"file-editor-" + id}
      style={({ pressed }) => [
        s.button,
        primary && s.primary,
        (disabled || pressed) && s.dim,
      ]}
      onPress={press}
    >
      <Text
        style={[
          s.label,
          destructive && s.destructive,
          primary && s.primaryText,
        ]}
      >
        {title}
      </Text>
    </Pressable>
  );
}
export function FileEditorView({
  editor,
  online,
  active,
  exit,
}: {
  editor: PhoneFileEditor;
  online: boolean;
  active: boolean;
  exit(): void;
}) {
  const s = useStyles();
  const { dark, colors } = useTheme();
  const { status, text } = useSyncExternalStore(
    editor.subscribe,
    editor.snapshot,
  );
  const [page, setPage] = useState<Page>();
  const [leaving, setLeaving] = useState(false);
  const [copied, setCopied] = useState<string>();
  const hidden = useRef(false);
  const epoch = useRef(0);

  useLayoutEffect(
    () => () => {
      editor.pause();
    },
    [editor],
  );
  useLayoutEffect(() => {
    epoch.current++;
    if (!active || !online) {
      hidden.current = true;
      setLeaving(false);
      setPage(undefined);
      if (!online) editor.pause();
      else void editor.flush();
    } else if (hidden.current || editor.snapshot().status === "offline") {
      hidden.current = false;
      void editor.refresh();
    }
    return () => {
      epoch.current++;
    };
  }, [active, online, editor]);

  const unavailable = status === "offline" || status === "denied";
  const busy = status === "loading" || leaving;
  const problem = !["saved", "dirty", "saving", "loading"].includes(status);
  function show(next: Page) {
    Keyboard.dismiss();
    setPage(next);
  }
  async function finish() {
    if (leaving) return;
    if (problem) {
      show("discard");
      return;
    }
    const id = epoch.current;
    setLeaving(true);
    Keyboard.dismiss();
    const saved = await editor.flush();
    if (id !== epoch.current) return;
    if (saved) exit();
    else setLeaving(false);
  }
  async function copy() {
    const id = epoch.current;
    try {
      if (Platform.OS === "web") await navigator.clipboard.writeText(text);
      else Clipboard.setString(text);
      if (epoch.current === id) setCopied(text);
    } catch {
      if (epoch.current === id) show("copy");
    }
  }
  async function review() {
    const id = epoch.current;
    Keyboard.dismiss();
    await editor.refresh();
    if (epoch.current === id && editor.comparison) show("review");
  }
  const title =
    page === "reload"
      ? t("Reload file")
      : page === "discard"
        ? t("Discard changes")
        : page === "copy"
          ? t("Copy")
          : page === "review"
            ? t("Review")
            : t("Replace file");
  return (
    <View style={s.body} onTouchStart={blockPanelSwipe}>
      <View style={s.top}>
        <View style={s.info}>
          <Text style={s.filename} numberOfLines={1} ellipsizeMode="middle">
            {editor.savedFile.path}
          </Text>
          <Text
            testID="file-editor-status"
            accessibilityLiveRegion="polite"
            style={[s.meta, problem && s.issue]}
          >
            {messages[status]}
          </Text>
        </View>
        <Action
          id="done"
          title={problem ? t("Exit") : t("Done")}
          disabled={busy}
          press={() => void finish()}
        />
      </View>
      {problem && (
        <View style={s.actions}>
          <HorizontalScroll
            keyboardShouldPersistTaps="handled"
            showsHorizontalScrollIndicator={false}
          >
            {!!text && (
              <Action
                id="copy"
                title={copied === text ? t("Copied") : t("Copy")}
                press={() => void copy()}
              />
            )}
            {online && status === "conflict" && (
              <Action
                id="reload"
                title={t("Reload")}
                press={() => show("reload")}
              />
            )}
            {online && status === "conflict" && (
              <Action
                id="review"
                title={t("Review")}
                press={() => void review()}
              />
            )}
            {online &&
              !["conflict", "invalid", "oversize"].includes(status) && (
                <Action
                  id="retry"
                  title={status === "paused" ? t("Resume saving") : t("Retry")}
                  press={() => void editor.retry()}
                />
              )}
          </HorizontalScroll>
        </View>
      )}
      <TextInput
        testID="file-editor-input"
        accessibilityLabel={t("Text editor")}
        autoFocus={active && online && !problem}
        multiline
        autoCorrect={false}
        spellCheck={false}
        autoCapitalize="none"
        autoComplete="off"
        keyboardAppearance={dark ? "dark" : "light"}
        selectionColor={colors.link}
        textAlignVertical="top"
        editable={!busy && !unavailable}
        value={text}
        onChangeText={(value) => {
          setCopied(undefined);
          editor.edit(value);
        }}
        style={[s.code, s.body, s.input]}
      />
      {page && active && (
        <GlassModal
          testID="file-editor-dialog"
          placement="tools"
          closeLabel={t("Close")}
          onClose={() => setPage(undefined)}
        >
          {(dismiss) => (
            <>
              <View style={s.header}>
                <Text style={s.heading} accessibilityRole="header">
                  {title}
                </Text>
                <Action id="cancel" title={t("Cancel")} press={dismiss} />
              </View>
              <ScrollView style={s.scroll}>
                {page === "review" ? (
                  <>
                    <Text style={s.description}>{t("On computer")}</Text>
                    <Text style={[s.code, s.snippet]} selectable>
                      {editor.comparison?.content}
                    </Text>
                    <Text style={s.description}>{t("On mobile")}</Text>
                    <Text style={[s.code, s.snippet]} selectable>
                      {text}
                    </Text>
                  </>
                ) : page === "copy" ? (
                  <>
                    <Text style={s.description}>{t("Manual copy")}</Text>
                    <Text style={[s.code, s.snippet]} selectable>
                      {text}
                    </Text>
                  </>
                ) : (
                  <Text style={s.description}>
                    {page === "reload"
                      ? t("Reload note")
                      : page === "discard"
                        ? t("Discard note")
                        : t("Replace note")}
                  </Text>
                )}
              </ScrollView>
              {page === "review" && (
                <Action
                  id="replace"
                  title={t("Replace")}
                  disabled={!online || !editor.comparison}
                  press={() => show("replace")}
                />
              )}
              {page === "replace" && (
                <Action
                  id="confirm-replace"
                  title={t("Confirm replace")}
                  destructive
                  disabled={!online || !editor.comparison}
                  press={() => {
                    setPage(undefined);
                    void editor.replaceReviewed();
                  }}
                />
              )}
              {page === "reload" && (
                <Action
                  id="confirm-reload"
                  title={t("Reload")}
                  primary
                  disabled={!online}
                  press={() => {
                    setPage(undefined);
                    void editor.refresh(true);
                  }}
                />
              )}
              {page === "discard" && (
                <Action
                  id="confirm-discard"
                  title={t("Discard")}
                  destructive
                  press={() => {
                    editor.abandon();
                    exit();
                  }}
                />
              )}
            </>
          )}
        </GlassModal>
      )}
    </View>
  );
}

const useStyles = themedStyles((c) => ({
  body: { flex: 1, minHeight: 0, minWidth: 0 },
  info: { flex: 1, minWidth: 0, gap: 2 },
  top: {
    flexDirection: "row",
    alignItems: "center",
    paddingLeft: 16,
    paddingRight: 6,
    paddingVertical: 8,
    borderBottomWidth: 1,
    borderColor: c.line,
    gap: 4,
  },
  filename: { fontSize: 16, fontWeight: "600", color: c.ink },
  meta: { fontSize: 12, lineHeight: 18, color: c.muted },
  issue: { color: c.warningText },
  label: { fontSize: 14, fontWeight: "500", color: c.link },
  button: {
    minHeight: 44,
    minWidth: 44,
    paddingHorizontal: 12,
    justifyContent: "center",
    alignItems: "center",
  },
  primary: { borderRadius: 18, backgroundColor: c.send },
  primaryText: { color: c.sendText },
  destructive: { color: c.error },
  dim: { opacity: 0.45 },
  actions: {
    flexShrink: 0,
    backgroundColor: c.card,
    paddingHorizontal: 4,
    borderBottomWidth: 1,
    borderColor: c.line,
  },
  code: {
    fontFamily: Platform.OS === "ios" ? "Menlo" : "monospace",
    fontSize: 16,
    lineHeight: 24,
    color: c.ink,
  },
  input: {
    alignSelf: "stretch",
    paddingHorizontal: 16,
    paddingVertical: 12,
    backgroundColor: c.canvas,
    ...(Platform.OS === "web" ? { outlineOffset: -1 } : {}),
  },
  header: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingLeft: 12,
  },
  scroll: { flexGrow: 0, flexShrink: 1, minHeight: 0, marginBottom: 12 },
  heading: { fontSize: 17, fontWeight: "600", color: c.ink, flexShrink: 1 },
  description: { color: c.muted, fontSize: 15, lineHeight: 22, padding: 12 },
  snippet: {
    fontSize: 13,
    lineHeight: 21,
    backgroundColor: c.code,
    padding: 10,
    borderRadius: 12,
  },
}));
