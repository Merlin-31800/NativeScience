import { themedStyles, useTheme } from "./Theme";
import React, { useEffect, useRef, useState } from "react";
import { ActivityIndicator, FlatList, Pressable, View } from "react-native";
import { Text, TextInput } from "./Typography";
import type { RemoteClient } from "../../../src/shared/RemoteClient";
import type { RemoteCapabilities } from "../../../src/shared/remoteProtocol";
import {
  fileBreadcrumbs,
  parentFilePath,
  remoteFilePathSchema,
  type RemoteDirectory,
  type RemoteFile,
  type RemoteFileEntry,
} from "../../../src/shared/remoteFiles";
import { FilePreview, fileBytes } from "./FilePreview";
import { FileEditorView } from "./FileEditorView";
import { canEditFile, PhoneFileEditor } from "./PhoneFileEditor";
import { t } from "./fileEditorText";
import { HorizontalScroll, blockPanelSwipe } from "./MobilePanels";

interface Props {
  workspace: string;
  workspaceId?: string;
  remote?: Pick<RemoteClient, "request">;
  online: boolean;
  active: boolean;
  appendReference?: (relativePath: string) => boolean;
}
export function WorkspaceFiles({
  workspace,
  workspaceId,
  remote,
  online,
  active,
  appendReference,
}: Props) {
  const s = useStyles();
  const { colors } = useTheme();
  const [selected, setSelected] = useState({ path: "", directory: true });
  const [directory, setDirectory] = useState<RemoteDirectory>();
  const [file, setFile] = useState<RemoteFile>();
  const [writeGrants, setWriteGrants] = useState<string[]>();
  const [editor, setEditor] = useState<PhoneFileEditor>();
  const [referenceRejected, setReferenceRejected] = useState(false);
  const [hidden, setHidden] = useState(false),
    [query, setQuery] = useState("");
  const [loading, setLoading] = useState(false),
    [moreLoading, setMoreLoading] = useState(false);
  const [error, setError] = useState(""),
    [unsupported, setUnsupported] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const revision = useRef(0);
  useEffect(() => {
    const current = ++revision.current;
    setMoreLoading(false);
    if (editor) return;
    if (!active || !online || !remote) {
      setLoading(false);
      return;
    }
    setLoading(true);
    setReferenceRejected(false);
    setWriteGrants(undefined);
    setError("");
    setUnsupported(false);
    void (async () => {
      const capabilities = await remote.request<RemoteCapabilities>({
        method: "capabilities.get",
        params: {},
      });
      if (current !== revision.current) return;
      if (capabilities?.files?.readOnly !== true) {
        setUnsupported(true);
        return;
      }
      if (selected.directory) {
        const value = await remote.request<RemoteDirectory>({
          method: "file.list",
          params: {
            workspace,
            workspaceId,
            path: selected.path,
            showHidden: hidden,
          },
        });
        if (current === revision.current) {
          setDirectory(value);
          setWriteGrants(capabilities.writableWorkspaceIds);
        }
      } else {
        const value = await remote.request<RemoteFile>({
          method: "file.read",
          params: { workspace, workspaceId, path: selected.path },
        });
        if (current === revision.current && value.path === selected.path) {
          setFile(value);
          setWriteGrants(capabilities.writableWorkspaceIds);
        }
      }
    })()
      .catch((error) => {
        if (current !== revision.current) return;
        if (
          ["INVALID_REQUEST", "METHOD_NOT_FOUND"].includes(error.code) ||
          /Unknown.*method/i.test(error.message)
        )
          setUnsupported(true);
        else setError(error.message || "文件读取失败");
      })
      .finally(() => {
        if (current === revision.current) setLoading(false);
      });
    return () => {
      revision.current++;
    };
  }, [
    workspace,
    workspaceId,
    remote,
    online,
    active,
    editor,
    selected.path,
    selected.directory,
    hidden,
    refresh,
  ]);
  function open(path: string, isDirectory: boolean) {
    if (path === selected.path && isDirectory === selected.directory) return;
    revision.current++;
    setWriteGrants(undefined);
    setSelected({ path, directory: isDirectory });
    setQuery("");
    setError("");
  }
  async function more() {
    if (!directory?.nextCursor || !remote || moreLoading) return;
    const current = revision.current;
    setMoreLoading(true);
    setError("");
    try {
      const next = await remote.request<RemoteDirectory>({
        method: "file.list",
        params: {
          workspace,
          workspaceId,
          path: selected.path,
          showHidden: hidden,
          cursor: directory.nextCursor,
        },
      });
      if (revision.current === current)
        setDirectory((previous) =>
          previous
            ? { ...next, entries: [...previous.entries, ...next.entries] }
            : next,
        );
    } catch (error) {
      if (revision.current === current) setError((error as Error).message);
    } finally {
      if (revision.current === current) setMoreLoading(false);
    }
  }
  const currentDirectory =
    directory?.path === selected.path && selected.directory
      ? directory
      : undefined;
  const currentFile =
    file?.path === selected.path && !selected.directory ? file : undefined;
  const editable = canEditFile(currentFile, workspaceId, writeGrants);
  const crumbs = fileBreadcrumbs(
    selected.directory ? selected.path : parentFilePath(selected.path),
  );
  const entries =
    currentDirectory?.entries.filter((entry) =>
      entry.name.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase()),
    ) ?? [];
  function row(item: RemoteFileEntry) {
    const blocked =
      item.protected || item.kind === "symlink" || item.kind === "other";
    return (
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`${item.kind === "directory" ? "打开目录" : "预览文件"}：${item.name}`}
        disabled={!online || !!blocked || loading}
        onPress={() => open(item.path, item.kind === "directory")}
        style={({ pressed }) => [s.entry, pressed && s.pressed]}
      >
        <View style={[s.icon, item.kind === "directory" && s.folder]}>
          <Text style={s.iconText}>
            {item.kind === "directory"
              ? "▰"
              : item.kind === "symlink"
                ? "↗"
                : "≡"}
          </Text>
        </View>
        <View style={s.entryText}>
          <Text style={s.name} numberOfLines={1}>
            {item.name}
          </Text>
          <Text style={s.meta}>
            {item.protected
              ? "受保护路径"
              : item.kind === "symlink"
                ? "链接 · 不跟随"
                : item.kind === "directory"
                  ? "文件夹"
                  : item.kind === "other"
                    ? "暂不支持此类型"
                    : fileBytes(item.bytes ?? 0)}
          </Text>
        </View>
        <Text style={s.chevron}>{blocked ? "—" : "›"}</Text>
      </Pressable>
    );
  }
  if (editor)
    return (
      <FileEditorView
        editor={editor}
        active={active}
        online={online}
        exit={() => {
          setFile(editor.savedFile);
          setEditor(undefined);
        }}
      />
    );
  return (
    <View style={s.root}>
      <View style={s.titleRow}>
        <View style={s.titleText}>
          <Text style={s.title} numberOfLines={1}>
            {selected.directory
              ? "工作区文件"
              : selected.path.split("/").at(-1)}
          </Text>
          <Text style={s.caption} numberOfLines={1}>
            {editable ||
            (selected.directory &&
              workspaceId &&
              writeGrants?.includes(workspaceId))
              ? t("Editable")
              : t("Read only")}
            {currentFile ? ` · ${fileBytes(currentFile.bytes)}` : ""}
            {" · "}
            {workspace
              .replace(/[\\/]+$/, "")
              .split(/[\\/]/)
              .at(-1)}
          </Text>
        </View>
        {editable && (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t("Edit file")}
            testID="file-edit"
            disabled={!online || loading || !active}
            onPress={() => {
              if (!remote || !workspaceId || !online || loading || !active)
                return;
              setEditor(
                new PhoneFileEditor(
                  remote,
                  { workspace, workspaceId },
                  currentFile,
                ),
              );
            }}
            style={s.control}
          >
            <Text style={[s.action, { color: colors.link }]}>{t("Edit")}</Text>
          </Pressable>
        )}
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="刷新文件"
          disabled={!online || loading}
          onPress={() => setRefresh((value) => value + 1)}
          style={s.control}
        >
          <Text style={s.action}>刷新</Text>
        </Pressable>
      </View>
      <View style={s.breadcrumbRow}>
        {!!selected.path && (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={
              selected.directory ? "返回上级目录" : "返回文件目录"
            }
            onPress={() => open(parentFilePath(selected.path), true)}
            style={s.control}
          >
            <Text style={s.action}>‹ 上级</Text>
          </Pressable>
        )}
        <HorizontalScroll
          showsHorizontalScrollIndicator={false}
          contentContainerStyle={s.crumbs}
        >
          {crumbs.map((crumb, index) => (
            <Pressable
              key={crumb.path}
              accessibilityRole="button"
              accessibilityLabel={`跳转目录：${crumb.name}`}
              onPress={() => open(crumb.path, true)}
              style={s.crumb}
            >
              <Text numberOfLines={1} style={s.crumbText}>
                {index ? "› " : ""}
                {crumb.name}
              </Text>
            </Pressable>
          ))}
        </HorizontalScroll>
      </View>
      {appendReference &&
        currentFile &&
        (currentFile.kind === "text" || currentFile.kind === "image") &&
        !!currentFile.path &&
        remoteFilePathSchema.safeParse(currentFile.path).success &&
        active &&
        online &&
        !loading &&
        !error &&
        !unsupported && (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t("Reference in chat")}
            accessibilityHint={t("Reference only")}
            testID="file-reference"
            style={({ pressed }) => [s.reference, pressed && s.pressed]}
            onPress={() =>
              setReferenceRejected(!appendReference(currentFile.path))
            }
          >
            <Text style={[s.action, { color: colors.link }]}>
              {t("Reference in chat")}
            </Text>
            <Text
              accessibilityLiveRegion="polite"
              style={[s.referenceHint, referenceRejected && s.errorText]}
            >
              {referenceRejected
                ? t("Reference unavailable")
                : t("Reference only")}
            </Text>
          </Pressable>
        )}
      {!online && (
        <Text accessibilityRole="alert" style={s.notice}>
          当前离线 · 仅显示已加载内容，恢复连接后会重新读取。
        </Text>
      )}
      {!!error && (
        <View style={s.error}>
          <Text accessibilityRole="alert" style={s.errorText}>
            {error}
          </Text>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="重试文件读取"
            disabled={!online}
            onPress={() => setRefresh((value) => value + 1)}
            style={s.control}
          >
            <Text style={s.action}>重试</Text>
          </Pressable>
        </View>
      )}
      {loading && (
        <View style={s.loading}>
          <ActivityIndicator color={colors.ink} />
          <Text style={s.caption}>正在读取电脑上的文件…</Text>
        </View>
      )}
      {unsupported ? (
        <View style={s.empty}>
          <Text style={s.emptyTitle}>电脑端暂不支持文件浏览</Text>
          <Text style={s.hint}>请升级电脑端后重试，会话功能仍可使用。</Text>
        </View>
      ) : selected.directory ? (
        <View style={s.body}>
          <View style={s.filter}>
            <TextInput
              onTouchStart={blockPanelSwipe}
              accessibilityLabel="筛选当前目录"
              value={query}
              onChangeText={setQuery}
              style={s.input}
              placeholder="筛选已加载的文件与文件夹"
              placeholderTextColor={colors.subtle}
            />
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={hidden ? "隐藏点文件" : "显示隐藏文件"}
              accessibilityState={{ selected: hidden }}
              disabled={!online || loading}
              style={s.control}
              onPress={() => {
                revision.current++;
                setHidden((value) => !value);
              }}
            >
              <Text style={s.action}>{hidden ? "隐藏" : "显示隐藏"}</Text>
            </Pressable>
          </View>
          <FlatList
            testID="workspace-file-list"
            data={entries}
            keyExtractor={(entry) => entry.path}
            renderItem={({ item }) => row(item)}
            initialNumToRender={18}
            windowSize={9}
            contentContainerStyle={s.list}
            keyboardShouldPersistTaps="handled"
            ListEmptyComponent={
              !loading && !error ? (
                <View style={s.empty}>
                  <Text style={s.emptyTitle}>
                    {query.trim()
                      ? "没有找到匹配项"
                      : !online && !currentDirectory
                        ? "尚未加载此目录"
                        : "此目录为空"}
                  </Text>
                  <Text style={s.hint}>
                    {query.trim()
                      ? "只筛选当前已加载的项目，可清空筛选或继续加载。"
                      : "可以返回上级目录或显示隐藏文件。"}
                  </Text>
                </View>
              ) : null
            }
            ListFooterComponent={
              currentDirectory ? (
                <View style={s.footer}>
                  {currentDirectory.nextCursor && (
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel="加载更多文件"
                      disabled={!online || moreLoading || loading}
                      onPress={() => void more()}
                      style={s.more}
                    >
                      <Text style={s.action}>
                        {moreLoading ? "加载中…" : "加载更多"}
                      </Text>
                    </Pressable>
                  )}
                  {currentDirectory.limited && (
                    <Text style={s.hint}>
                      目录项目过多，仅扫描前 10000 项；请在电脑端查看完整目录。
                    </Text>
                  )}
                  <Text style={s.caption}>
                    已加载 {currentDirectory.entries.length} 项
                    {query.trim() ? ` · 匹配 ${entries.length} 项` : ""}
                  </Text>
                </View>
              ) : null
            }
          />
        </View>
      ) : currentFile ? (
        <FilePreview
          key={`${currentFile.path}:${currentFile.updatedAt}`}
          file={currentFile}
          open={open}
        />
      ) : !loading && !error ? (
        <View style={s.empty}>
          <Text style={s.hint}>请恢复连接或刷新以读取文件。</Text>
        </View>
      ) : null}
    </View>
  );
}
const useStyles = themedStyles((c) => ({
  root: { flex: 1, minHeight: 0, minWidth: 0 },
  body: { flex: 1, minHeight: 0 },
  titleRow: {
    flexDirection: "row",
    alignItems: "center",
    paddingHorizontal: 16,
    gap: 10,
    paddingTop: 10,
  },
  titleText: { flex: 1, minWidth: 0 },
  title: { fontSize: 19, fontWeight: "600", color: c.ink },
  caption: { color: c.muted, fontSize: 11, lineHeight: 18 },
  control: {
    minHeight: 44,
    minWidth: 44,
    justifyContent: "center",
    alignItems: "center",
    paddingHorizontal: 10,
  },
  action: { color: c.ink, fontSize: 13 },
  breadcrumbRow: {
    flexDirection: "row",
    alignItems: "center",
    borderBottomWidth: 1,
    borderColor: c.line,
    paddingHorizontal: 6,
  },
  reference: {
    flexDirection: "row",
    alignItems: "center",
    paddingHorizontal: 16,
    gap: 10,
    minHeight: 44,
    borderBottomWidth: 1,
    borderColor: c.line,
  },
  referenceHint: { flex: 1, fontSize: 11, lineHeight: 16, color: c.muted },
  crumbs: { alignItems: "center" },
  crumb: {
    minHeight: 44,
    maxWidth: 180,
    paddingHorizontal: 8,
    justifyContent: "center",
  },
  crumbText: { fontSize: 12, color: c.muted },
  filter: {
    paddingHorizontal: 12,
    paddingTop: 8,
    flexDirection: "row",
    gap: 6,
    alignItems: "center",
  },
  input: {
    flex: 1,
    minWidth: 0,
    minHeight: 44,
    paddingHorizontal: 10,
    borderWidth: 1,
    borderColor: c.line,
    backgroundColor: c.canvas,
    borderRadius: 10,
    fontSize: 16,
    color: c.ink,
  },
  list: { paddingHorizontal: 12, paddingVertical: 6, flexGrow: 1 },
  entry: {
    minHeight: 66,
    flexDirection: "row",
    gap: 12,
    alignItems: "center",
    paddingHorizontal: 8,
    paddingVertical: 10,
    borderRadius: 10,
  },
  pressed: { backgroundColor: c.bubble },
  icon: {
    width: 32,
    height: 36,
    borderRadius: 7,
    backgroundColor: c.code,
    alignItems: "center",
    justifyContent: "center",
  },
  folder: { backgroundColor: c.bubble },
  iconText: { color: c.muted, fontSize: 20 },
  entryText: { flex: 1, minWidth: 0, gap: 3 },
  name: { fontSize: 14, color: c.ink },
  meta: { fontSize: 11, color: c.muted },
  chevron: { fontSize: 21, color: c.subtle },
  loading: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    padding: 10,
    justifyContent: "center",
  },
  notice: {
    padding: 10,
    color: c.warningText,
    fontSize: 12,
    backgroundColor: c.warning,
  },
  error: {
    paddingHorizontal: 14,
    flexDirection: "row",
    gap: 8,
    alignItems: "center",
    backgroundColor: c.warning,
  },
  errorText: { flex: 1, fontSize: 13, lineHeight: 20, color: c.warningText },
  empty: {
    flex: 1,
    padding: 24,
    gap: 10,
    alignItems: "center",
    justifyContent: "center",
  },
  emptyTitle: { color: c.muted, fontSize: 16, fontWeight: "600" },
  hint: { fontSize: 13, lineHeight: 21, color: c.muted },
  footer: { paddingVertical: 12, alignItems: "center", gap: 6 },
  more: {
    minHeight: 44,
    justifyContent: "center",
    paddingHorizontal: 18,
    borderRadius: 10,
    backgroundColor: c.bubble,
  },
}));
