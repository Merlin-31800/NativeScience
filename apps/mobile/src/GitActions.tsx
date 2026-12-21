import React, { useLayoutEffect, useRef, useState } from "react";
import { FlatList, Keyboard, Pressable, ScrollView, View } from "react-native";
import { randomUUID } from "expo-crypto";
import type { GitChange, GitStatus } from "../../../src/shared/remoteGit";
import type {
  GitMutation,
  GitMutationResult,
} from "../../../src/shared/gitMutation";
import type { RemoteClient } from "../../../src/shared/RemoteClient";
import { GlassModal } from "./GlassModal";
import { Text, TextInput } from "./Typography";
import { themedStyles, useTheme } from "./Theme";
import { describeGitFailure, t } from "./gitActionText";

type Client = Pick<RemoteClient, "request">;
type Props = {
  footer?: boolean;
  workspace: string;
  workspaceId?: string;
  writable: boolean;
  online: boolean;
  remote?: Client;
  status: GitStatus;
  selected?: GitChange;
  onRefresh(notice?: string): void;
};
type Action = GitMutation["action"];
const titles = {
  stage: t("Stage"),
  unstage: t("Unstage"),
  restore: t("Restore"),
  commit: t("Commit staged"),
};
const confirmLabels = {
  stage: t("Stage this file"),
  unstage: t("Unstage"),
  restore: t("Restore file"),
  commit: t("Commit locally"),
};
const impacts = {
  stage: t("Stage impact"),
  unstage: t("Unstage impact"),
  restore: t("Restore impact"),
  commit: t("Commit impact"),
};
const done = {
  stage: t("Staged"),
  unstage: t("Unstaged"),
  restore: t("Restored"),
  commit: t("Committed"),
};
const area = {
  staged: t("Staged changes"),
  working: t("Working changes"),
  untracked: t("Untracked"),
};
const fileKey = (file: GitChange) =>
  JSON.stringify([file.area, file.path, file.version]);
const fileVersion = ({ path, version }: GitChange) => ({ path, version });
const visible = (value: string) =>
  value.replace(
    /[\u202a-\u202e\u2066-\u2069]/g,
    (c) => "\\u" + c.charCodeAt(0).toString(16),
  );
const displayPath = (file: GitChange) =>
  visible(file.oldPath ? file.oldPath + " → " + file.path : file.path);

function available(file: GitChange): Action[] {
  if (file.blocked || file.oldPath) return [];
  if (file.area === "working" && /^[MD]$/.test(file.status))
    return ["stage", "restore"];
  if (file.area === "untracked" && file.status === "?") return ["stage"];
  if (file.area === "staged" && /^[AMD]$/.test(file.status)) return ["unstage"];
  return [];
}

// A confirmation always refers to the snapshot the person actually saw.
interface Sheet {
  remote: Client;
  status: GitStatus;
  file?: GitChange;
  action?: Action;
}

export function GitActions(props: Props) {
  const { workspaceId, workspace, selected, remote, status, online, writable } =
    props;
  if (
    !online ||
    !writable ||
    !workspaceId ||
    !workspace ||
    !remote ||
    !status.changes.length
  )
    return null;
  return (
    <Actions
      key={JSON.stringify([
        workspaceId,
        workspace,
        selected?.area,
        selected?.path,
      ])}
      {...props}
      workspaceId={workspaceId}
      remote={remote}
    />
  );
}

function Actions({
  footer,
  workspace,
  workspaceId,
  selected,
  remote,
  status,
  onRefresh,
}: Props & { workspaceId: string; remote: Client }) {
  const s = useStyles();
  const { colors } = useTheme();
  const [sheet, setSheet] = useState<Sheet>();
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const active = useRef<{ remote: Client; busy: boolean } | null>(null);
  useLayoutEffect(() => {
    // Switching peers must invalidate both an open confirmation and an
    // outstanding promise, even if we later return to the original peer.
    active.current = { remote, busy: false };
    setSheet(undefined);
    setMessage("");
    setBusy(false);
    setError("");
    return () => {
      active.current = null;
    };
  }, [remote]);
  const base = sheet?.status ?? status;
  const file = sheet?.file;
  const action = sheet?.action;
  const commit = action === "commit";
  const staged = base.changes.filter((row) => row.area === "staged");
  const partial =
    base.omitted > 0 ||
    base.limited ||
    staged.some((row) => row.blocked || !/^[AMDR]$/.test(row.status));
  const stale =
    sheet &&
    (sheet.remote !== remote ||
      base !== status ||
      (file && !base.changes.some((row) => fileKey(row) === fileKey(file))));
  const problem = stale ? t("Review again") : error;
  const canCommit = !!staged.length && !partial;
  const disabled =
    busy ||
    !!problem ||
    (commit && (!canCommit || !message.trim() || message.includes("\0")));
  function close() {
    setSheet(undefined);
    if (error) {
      setError("");
      onRefresh();
    }
  }
  function review(choice: Action) {
    if (!sheet || stale || active.current?.busy || error) return;
    setSheet({ ...sheet, action: choice });
  }
  async function confirm() {
    const token = active.current;
    if (!action || !sheet || disabled || token?.remote !== remote || token.busy)
      return;
    let change: GitMutation;
    const scope = { workspace, workspaceId };
    if (action === "commit") {
      change = {
        ...scope,
        action,
        message: message.trim(),
        branch: base.branch,
        staged: staged.map(fileVersion),
      };
    } else {
      if (!file || !available(file).includes(action)) return;
      const ref = fileVersion(file);
      if (action === "restore")
        change = { ...scope, action, change: { ...ref, area: "working" } };
      else if (action === "unstage")
        change = { ...scope, action, change: { ...ref, area: "staged" } };
      else
        change = {
          ...scope,
          action,
          change: {
            ...ref,
            area: file.area === "untracked" ? "untracked" : "working",
          },
        };
    }
    token.busy = true;
    setBusy(true);
    Keyboard.dismiss();
    try {
      const result = await remote.request<GitMutationResult>({
        method: "git.mutate",
        params: { ...change, workspaceId, operationId: randomUUID() },
      });
      if (active.current !== token) return;
      setSheet(undefined);
      if (commit) setMessage("");
      onRefresh(
        done[action] +
          " · " +
          (commit
            ? result?.commit?.slice(0, 8) || visible(base.branch)
            : displayPath(file!)),
      );
    } catch (e) {
      if (active.current !== token) return;
      setError(describeGitFailure(e));
      setSheet(sheet);
    } finally {
      token.busy = false;
      if (active.current === token) setBusy(false);
    }
  }

  function button(
    id: string,
    label: string,
    press: () => void,
    options: { disabled?: boolean; danger?: boolean; primary?: boolean } = {},
  ) {
    const { disabled: locked, danger, primary } = options;
    return (
      <Pressable
        key={id}
        testID={"git-" + id}
        accessibilityRole="button"
        accessibilityLabel={label}
        disabled={locked}
        onPress={press}
        style={({ pressed }) => [
          s.action,
          primary && s.primary,
          danger && primary && s.destructive,
          (locked || pressed) && s.dim,
        ]}
      >
        <Text
          style={[
            s.label,
            primary && s.primaryText,
            danger && !primary && s.danger,
          ]}
        >
          {label}
        </Text>
      </Pressable>
    );
  }
  const files = commit ? staged : file ? [file] : [];
  const options = file ? available(file) : [];
  return (
    <>
      <Pressable
        testID="git-actions-trigger"
        accessibilityRole="button"
        accessibilityLabel={t("Git actions")}
        disabled={busy}
        style={({ pressed }) => [
          s.touch,
          footer && s.footer,
          (busy || pressed) && s.dim,
        ]}
        onPress={() => {
          Keyboard.dismiss();
          setSheet({ remote, status, file: selected });
        }}
      >
        {footer ? (
          <Text style={s.label}>›　提交与操作　{staged.length} 项已暂存</Text>
        ) : (
          <Text style={s.link}>{t("Actions")}</Text>
        )}
      </Pressable>
      {sheet && (
        <GlassModal
          placement="tools"
          testID="git-actions"
          closeLabel={t("Close")}
          onClose={close}
        >
          {(dismiss) => (
            <>
              <View style={s.row}>
                <Text style={s.title} accessibilityRole="header">
                  {action ? titles[action] : t("Git actions")}
                </Text>
                <Pressable
                  testID="git-actions-close"
                  accessibilityRole="button"
                  onPress={dismiss}
                  style={s.touch}
                >
                  <Text style={s.link}>{t("Close")}</Text>
                </Pressable>
              </View>
              <ScrollView
                key={action ?? file?.path ?? "menu"}
                keyboardShouldPersistTaps="handled"
                style={s.scroll}
                contentContainerStyle={s.content}
              >
                <View>
                  <Text style={s.label}>
                    {t("Branch")} · {visible(base.branch)}
                  </Text>
                  <Text selectable style={s.sub}>
                    {visible(workspace)}
                  </Text>
                </View>
                {action ? (
                  <>
                    <Text style={action === "restore" ? s.warning : s.sub}>
                      {impacts[action]}
                    </Text>
                    {commit && (
                      <TextInput
                        value={message}
                        onChangeText={setMessage}
                        placeholder={t("Commit message")}
                        placeholderTextColor={colors.muted}
                        multiline
                        editable={!busy && !problem}
                        maxLength={4096}
                        testID="git-message"
                        accessibilityLabel={t("Commit message")}
                        style={s.field}
                      />
                    )}
                    <View testID="git-confirm-files" style={s.files}>
                      {files.map((row) => (
                        <Text selectable style={s.path} key={fileKey(row)}>
                          {row.status} · {displayPath(row)}
                        </Text>
                      ))}
                    </View>
                  </>
                ) : (
                  <>
                    {file && (
                      <>
                        <View style={s.files}>
                          <Text style={s.sub}>
                            {area[file.area]} · {file.status}
                          </Text>
                          <Text style={s.path} selectable>
                            {displayPath(file)}
                          </Text>
                        </View>
                        {options.length ? (
                          <View style={s.row}>
                            {options.map((id) =>
                              button(id, titles[id], () => review(id), {
                                danger: id === "restore",
                                disabled: !!problem,
                              }),
                            )}
                          </View>
                        ) : (
                          <Text style={s.sub}>{t("Unsupported file")}</Text>
                        )}
                        {!selected &&
                          button("back", t("Back"), () =>
                            setSheet({ ...sheet, file: undefined }),
                          )}
                      </>
                    )}
                    {button(
                      "commit",
                      t("Commit staged") + " · " + staged.length,
                      () => review("commit"),
                      { disabled: !canCommit || !!problem, primary: true },
                    )}
                    {!canCommit && (
                      <Text style={s.sub}>
                        {partial
                          ? t("Incomplete selection")
                          : t("No staged changes")}
                      </Text>
                    )}
                    {!file && <Text style={s.sub}>{t("Choose a change")}</Text>}
                  </>
                )}
              </ScrollView>
              {!file && !action && (
                <FlatList
                  data={base.changes}
                  style={s.list}
                  keyExtractor={fileKey}
                  renderItem={({ item }) => (
                    <Pressable
                      testID={"git-pick-" + item.area + "-" + item.path}
                      accessibilityRole="button"
                      onPress={() => setSheet({ ...sheet, file: item })}
                      style={({ pressed }) => [s.pick, pressed && s.dim]}
                    >
                      <Text
                        style={s.path}
                        numberOfLines={2}
                        ellipsizeMode="middle"
                      >
                        {displayPath(item)}
                      </Text>
                      <Text style={s.sub}>
                        {area[item.area]} · {item.status}
                      </Text>
                    </Pressable>
                  )}
                />
              )}
              {!!problem && (
                <>
                  <Text
                    testID="git-operation-error"
                    accessibilityRole="alert"
                    style={s.warning}
                  >
                    {problem}
                  </Text>
                  {button(
                    "refresh",
                    t("Check changes"),
                    () => {
                      setSheet(undefined);
                      setError("");
                      onRefresh();
                    },
                    { primary: true },
                  )}
                </>
              )}
              {action && !problem && (
                <View style={s.row}>
                  {button(
                    "cancel",
                    t("Cancel"),
                    () => {
                      Keyboard.dismiss();
                      setSheet({ ...sheet, action: undefined });
                    },
                    { disabled: busy },
                  )}
                  {button(
                    "confirm",
                    busy ? t("Working") : confirmLabels[action],
                    () => void confirm(),
                    { primary: true, disabled, danger: action === "restore" },
                  )}
                </View>
              )}
            </>
          )}
        </GlassModal>
      )}
    </>
  );
}

const useStyles = themedStyles((c) => ({
  row: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  footer: {
    alignItems: "flex-start",
    borderTopWidth: 1,
    borderColor: c.line,
    backgroundColor: c.card,
    paddingHorizontal: 14,
  },
  touch: {
    minHeight: 44,
    minWidth: 44,
    alignItems: "center",
    justifyContent: "center",
  },
  title: { fontSize: 17, fontWeight: "600", color: c.ink, flexShrink: 1 },
  link: { fontSize: 14, color: c.link, fontWeight: "500" },
  label: { fontSize: 15, fontWeight: "500", color: c.ink, flexShrink: 1 },
  path: { fontSize: 14, lineHeight: 21, color: c.ink },
  sub: { fontSize: 13, lineHeight: 20, color: c.muted },
  warning: {
    backgroundColor: c.warning,
    color: c.warningText,
    padding: 10,
    borderRadius: 12,
    fontSize: 14,
    lineHeight: 20,
    marginVertical: 6,
  },
  scroll: { flexGrow: 0, flexShrink: 1, minHeight: 0 },
  content: { gap: 10, paddingVertical: 8 },
  files: { gap: 4, padding: 12, borderRadius: 14, backgroundColor: c.bubble },
  list: { flexGrow: 0, flexShrink: 1, minHeight: 0 },
  pick: {
    minHeight: 48,
    borderBottomWidth: 1,
    borderBottomColor: c.line,
    justifyContent: "center",
    paddingVertical: 9,
  },
  action: {
    minWidth: 44,
    minHeight: 44,
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: 12,
    borderRadius: 22,
    backgroundColor: c.bubble,
    flexGrow: 1,
    flexShrink: 1,
  },
  primary: { backgroundColor: c.send },
  primaryText: { fontWeight: "600", color: c.sendText },
  destructive: { backgroundColor: c.dark ? "#aa342b" : c.error },
  danger: { color: c.error },
  field: {
    paddingHorizontal: 14,
    paddingVertical: 10,
    minHeight: 80,
    maxHeight: 128,
    borderRadius: 14,
    backgroundColor: c.bubble,
    color: c.ink,
    fontSize: 16,
    textAlignVertical: "top",
  },
  dim: { opacity: 0.5 },
}));
