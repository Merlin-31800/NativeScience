import { themedStyles, useTheme } from "./Theme";
import React, {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import * as Crypto from "expo-crypto";
import {
  ActivityIndicator,
  FlatList,
  Platform,
  Pressable,
  View,
} from "react-native";
import { Text, TextInput } from "./Typography";
import { Icon } from "./Glass";
import { DiffStat } from "./paseo/DiffStat";
import { useSyntaxRows } from "./useSyntaxRows";
import { HorizontalScroll, blockPanelSwipe } from "./MobilePanels";
import {
  SwitchFile,
  ReviewComment,
  CommentList,
  type ReviewDestination,
} from "./GitReviewSheets";
import { reviewsFor } from "./runtime";
import { selectReviews, type StoredReview } from "./MobileReviewStore";
import { t } from "./gitReviewText";
import {
  CONTINUOUS_ROW_HEIGHT,
  ContinuousDiff,
  ContinuousRows,
  diffText as dt,
  type DiffWindow,
  type LoadedPatch,
} from "./ContinuousDiff";
import { GitActions } from "./GitActions";
import {
  changedFiles,
  reviewRows,
  visibleRows,
  pickRange,
  reviewKey,
  reviewFingerprint,
  type ReviewRange,
} from "./gitReview";
import type { RemoteClient } from "../../../src/shared/RemoteClient";
import type { RemoteCapabilities } from "../../../src/shared/remoteProtocol";
import {
  type GitStatus,
  type GitChange,
  type GitDiff,
  type GitArea,
} from "../../../src/shared/remoteGit";
const areaName: Record<GitArea, string> = {
  staged: "暂存区",
  working: "工作区",
  untracked: "未跟踪",
};
const statusName: Record<string, string> = {
  M: "修改",
  A: "新增",
  D: "删除",
  R: "重命名",
  C: "复制",
  T: "类型变更",
  U: "冲突",
  "?": "未跟踪",
};
const font = Platform.OS === "ios" ? "Menlo" : "monospace";

type ReviewIdentity = Pick<StoredReview, "file" | "revision">;
const digest = (text: string) =>
  Crypto.digestStringAsync(Crypto.CryptoDigestAlgorithm.SHA256, text);

function readDiff(
  remote: Pick<RemoteClient, "request">,
  workspace: string,
  workspaceId: string | undefined,
  { path, area, version }: GitChange,
) {
  return remote.request<GitDiff>({
    method: "git.diff",
    params: { workspace, workspaceId, path, area, version },
  });
}

function DiffPreview({
  viewport,
  value,
  file,
  deviceId,
  review,
  verified,
  active,
  destination,
}: {
  viewport?: DiffWindow;
  value: GitDiff;
  file: GitChange;
  deviceId?: string;
  review?: ReviewIdentity;
  verified: boolean;
  active: boolean;
  destination?: ReviewDestination;
}) {
  const s = useStyles();
  const [localWrap, setWrap] = useState(true);
  const wrap = viewport?.wrap ?? localWrap;
  const [showInfo, setShowInfo] = useState(false);
  const patch = useMemo(() => reviewRows(value.patch || ""), [value.patch]);
  const { lines: rows, hunks } = patch;
  const renderSyntax = useSyntaxRows(file.path, rows);
  const hasHunks = hunks > 0;
  const [target, setTarget] = useState<number | null>(null);
  const [folded, setFolded] = useState<number[]>([]);
  const [choosing, setChoosing] = useState(false);
  const [showTools, setShowTools] = useState(false);
  const [range, setRange] = useState<ReviewRange>();
  const [editing, setEditing] = useState<StoredReview>();
  const [listing, setListing] = useState(false);
  const store = useMemo(() => reviewsFor(deviceId ?? ""), [deviceId]);
  const history = useSyncExternalStore(store.subscribe, store.snapshot);
  useEffect(() => {
    if (deviceId && review) void store.load();
  }, [store, deviceId, review]);
  const { drafts, older } = useMemo(
    () =>
      review
        ? selectReviews(history.items, review.file, review.revision, rows)
        : { drafts: [], older: false },
    [history.items, review, rows],
  );
  const ready =
    !!review &&
    !!deviceId &&
    history.status !== "load-error" &&
    history.status !== "loading";
  // A device reset can clear the review store before the parent unmounts.
  // Only a new or intentionally emptied comment may be absent from it.
  const currentComment =
    editing &&
    (!editing.text.trim() ||
      drafts.some(
        (draft) => draft.id === editing.id && draft.text === editing.text,
      ));
  const count = t("Comment count").replace("{n}", String(drafts.length));
  const rendered = useMemo(
    () => visibleRows(patch, showInfo, target, folded),
    [patch, showInfo, target, folded],
  );
  function focus(index: number | null) {
    setTarget(index);
    if (index !== null)
      setFolded((previous) => previous.filter((h) => h !== index));
  }
  const columns = useMemo(
    () =>
      rows.reduce(
        (n, r) =>
          Math.max(n, r.text.slice(0, 4096).replace(/\t/g, "    ").length * 2),
        40,
      ),
    [rows],
  );
  if (value.kind === "unavailable")
    return (
      <View style={[s.empty, viewport && { flex: 0 }]}>
        <Text style={s.emptyTitle}>暂不支持此差异预览</Text>
        <Text style={s.hint}>{value.reason}</Text>
      </View>
    );
  const renderLine = (item: (typeof rendered)[number]) => {
    if (item.type === "hunk") {
      const closed = folded.includes(item.hunk);
      return (
        <View style={{ flexDirection: "row", alignItems: "stretch" }}>
          <Pressable
            testID={
              viewport
                ? "git-continuous-hunk-" + viewport.index + "-" + item.id
                : undefined
            }
            accessibilityRole="button"
            accessibilityState={{ expanded: !closed }}
            aria-expanded={!closed}
            accessibilityLabel={(closed
              ? t("Expand hunk")
              : t("Collapse hunk")
            ).replace("{n}", String(item.hunk + 1))}
            onPress={() =>
              setFolded((all) =>
                closed
                  ? all.filter((h) => h !== item.hunk)
                  : [...all, item.hunk],
              )
            }
            style={[
              s.hunk,
              s.diffLine,
              { flex: 1 },
              viewport ? s.compactHunk : s.touchLine,
            ]}
          >
            <Text style={s.triangle}>{closed ? "▸" : viewport ? "" : "▾"}</Text>
            <Text
              style={[s.code, viewport && s.streamCode, viewport && s.muted]}
              numberOfLines={wrap ? undefined : 1}
            >
              {item.text.slice(0, 4096)}
            </Text>
          </Pressable>
          {!!viewport && (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="分段导航与批注"
              accessibilityState={{ expanded: showTools }}
              onPress={() => setShowTools((v) => !v)}
              style={[
                s.compactHunk,
                { width: 38, alignItems: "center", justifyContent: "center" },
              ]}
            >
              <Icon name="more" size={15} />
            </Pressable>
          )}
        </View>
      );
    }
    const selectable = choosing && item.type !== "meta";
    const contains = (span: ReviewRange) =>
      item.id >= span.start && item.id <= span.end;
    const selected = choosing
      ? !!range && contains(range)
      : drafts.some((draft) => contains(draft.range));
    const styles = [
      s.diffLine,
      viewport && s.streamLine,
      item.type === "add" && s.add,
      item.type === "delete" && s.remove,
      selectable && s.touchLine,
      selected && s.marked,
    ];
    const content = (
      <>
        {viewport ? (
          <Text
            selectable={!selectable}
            style={[
              s.number,
              s.streamNumber,
              item.type === "add" && s.green,
              item.type === "delete" && s.red,
            ]}
          >
            {item.next ?? item.old ?? ""}
          </Text>
        ) : (
          <>
            <Text selectable={!selectable} style={s.number}>
              {item.old ?? ""}
            </Text>
            <Text selectable={!selectable} style={s.number}>
              {item.next ?? ""}
            </Text>
          </>
        )}
        <Text
          selectable={!selectable}
          style={[
            s.code,
            viewport && s.streamCode,
            item.type === "meta" && s.muted,
          ]}
          numberOfLines={wrap ? undefined : 1}
        >
          {!viewport && (item.type === "add"
            ? "+"
            : item.type === "delete"
              ? "−"
              : item.type === "context"
                ? " "
                : "")}
          {renderSyntax(item.id)}
        </Text>
      </>
    );
    return selectable ? (
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ selected }}
        {...(Platform.OS === "web" ? { "aria-pressed": selected } : {})}
        accessibilityLabel={
          t("Selected line") +
          " " +
          (item.old ? "-" + item.old : "") +
          " " +
          (item.next ? "+" + item.next : "")
        }
        testID={"git-line-" + (item.old ?? "") + "-" + (item.next ?? "")}
        onPress={() => setRange((prev) => pickRange(prev, item))}
        style={styles}
      >
        {content}
      </Pressable>
    ) : (
      <View style={styles}>{content}</View>
    );
  };
  const list = viewport ? (
    <ContinuousRows
      key={[choosing, wrap, target, folded.join(",")].join(":")}
      window={viewport}
      rows={rendered}
      render={renderLine}
      choosing={choosing}
      width={columns * 8 + 104}
    />
  ) : (
    <FlatList
      key={target ?? "all"}
      testID="git-diff-lines"
      data={rendered}
      initialNumToRender={32}
      windowSize={9}
      keyExtractor={(item) => String(item.id)}
      style={wrap ? s.body : { width: columns * 8 + 104 }}
      renderItem={({ item }) => renderLine(item)}
    />
  );
  return (
    <View style={viewport ? undefined : s.body}>
      {!viewport && (
        <View style={s.diffTools}>
          <DiffStat additions={value.additions} deletions={value.deletions} />
          {hasHunks && (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={
                showInfo ? "隐藏 Git 文件信息" : "显示 Git 文件信息"
              }
              accessibilityState={{ selected: showInfo }}
              {...(Platform.OS === "web" ? { "aria-pressed": showInfo } : {})}
              style={s.control}
              onPress={() => setShowInfo((v) => !v)}
            >
              <Text style={s.action}>文件信息{showInfo ? " ✓" : ""}</Text>
            </Pressable>
          )}
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={
              wrap ? "关闭 diff 自动换行" : "开启 diff 自动换行"
            }
            accessibilityState={{ selected: wrap }}
            {...(Platform.OS === "web" ? { "aria-pressed": wrap } : {})}
            style={s.control}
            onPress={() => setWrap((v) => !v)}
          >
            <Text style={s.action}>{wrap ? "自动换行 ✓" : "横向滚动"}</Text>
          </Pressable>
        </View>
      )}
      {hasHunks && (!viewport || showTools || choosing || !!drafts.length) && (
        <View style={s.reviewTools}>
          {choosing ? (
            <>
              <Pressable
                accessibilityRole="button"
                style={s.control}
                onPress={() => {
                  setChoosing(false);
                  setRange(undefined);
                }}
              >
                <Text style={s.action}>{t("Cancel")}</Text>
              </Pressable>
              <Text style={s.hint}>
                {t("Pick a start and end line in one hunk")}
              </Text>
              <Pressable
                accessibilityRole="button"
                style={s.control}
                disabled={!range || !ready}
                onPress={() => {
                  if (!range || !review || !ready) return;
                  setEditing({
                    ...review,
                    id: Crypto.randomUUID(),
                    range,
                    text: "",
                  });
                  setChoosing(false);
                  setRange(undefined);
                }}
              >
                <Text style={range ? s.link : s.muted}>
                  {t("Write comment")}
                </Text>
              </Pressable>
            </>
          ) : (
            <>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={t("Previous hunk")}
                style={s.control}
                disabled={target === 0 || hunks === 1}
                onPress={() => focus((target ?? hunks) - 1)}
              >
                <Text
                  style={[s.arrow, (target === 0 || hunks === 1) && s.muted]}
                >
                  ‹
                </Text>
              </Pressable>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={t("Show all hunks")}
                style={s.control}
                onPress={() => {
                  setFolded([]);
                  focus(null);
                }}
              >
                <Text style={s.action}>
                  {target === null
                    ? t("All hunks").replace("{n}", String(hunks))
                    : String(target + 1) + " / " + hunks}
                </Text>
              </Pressable>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={t("Next hunk")}
                style={s.control}
                disabled={target === hunks - 1 || hunks === 1}
                onPress={() => focus((target ?? -1) + 1)}
              >
                <Text
                  style={[
                    s.arrow,
                    (target === hunks - 1 || hunks === 1) && s.muted,
                  ]}
                >
                  ›
                </Text>
              </Pressable>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={t("Select diff lines")}
                style={s.control}
                disabled={!ready}
                onPress={() => setChoosing(true)}
              >
                <Text style={ready ? s.link : s.muted}>
                  {t("Select lines")}
                </Text>
              </Pressable>
              {!!drafts.length && (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={
                    drafts.length === 1 ? t("Edit comment") : count
                  }
                  style={s.control}
                  onPress={() =>
                    drafts.length === 1
                      ? setEditing(drafts[0])
                      : setListing(true)
                  }
                >
                  <Text style={s.link}>{count}</Text>
                </Pressable>
              )}
            </>
          )}
        </View>
      )}
      {active && listing && (
        <CommentList
          drafts={drafts}
          lines={rows}
          edit={(draft) => {
            setListing(false);
            setEditing(draft);
          }}
          close={() => setListing(false)}
        />
      )}
      {active && editing && ready && currentComment && (
        <ReviewComment
          file={file}
          lines={rows}
          draft={editing}
          verified={verified}
          destination={destination}
          saving={history.status === "saving"}
          failed={history.status === "save-error"}
          retry={() => void store.retry()}
          update={(value) => {
            const draft = { ...editing, text: value?.text ?? "" };
            setEditing(value ? draft : undefined);
            void store.update(draft);
          }}
          close={() => setEditing(undefined)}
        />
      )}
      {hasHunks && (!deviceId || !review) && (
        <Text style={s.notice}>{t("Unavailable")}</Text>
      )}
      {(history.status === "save-error" || history.status === "load-error") && (
        <Pressable
          accessibilityRole="button"
          onPress={() => void store.retry()}
          style={s.storageNotice}
        >
          <Text style={s.errorText}>
            {history.status === "save-error"
              ? t("Save failed")
              : t("Load failed")}
          </Text>
          <Text style={s.link}>{t("Retry")}</Text>
        </Pressable>
      )}
      {older && !drafts.length && (
        <Text style={s.notice}>{t("Earlier draft hidden")}</Text>
      )}
      {rows.some((r) => r.text.length > 4096) && (
        <Text style={s.notice}>
          长行仅显示前 4096 字符，请在电脑查看完整内容。
        </Text>
      )}
      {!value.patch ? (
        <View style={[s.empty, viewport && { flex: 0 }]}>
          <Text style={s.hint}>没有文本差异，可能只有文件模式变化。</Text>
        </View>
      ) : wrap ? (
        list
      ) : (
        <HorizontalScroll
          style={viewport ? undefined : s.body}
          contentContainerStyle={{ minWidth: "100%" }}
        >
          {list}
        </HorizontalScroll>
      )}
    </View>
  );
}

export function WorkspaceGit(props: Parameters<typeof WorkspaceGitView>[0]) {
  return (
    <WorkspaceGitView
      key={JSON.stringify([
        props.hostId,
        props.deviceId,
        props.workspaceId,
        props.workspace,
        props.sessionId,
      ])}
      {...props}
    />
  );
}
function WorkspaceGitView({
  hostId,
  deviceId,
  workspace,
  workspaceId,
  sessionId,
  remote,
  online,
  active,
  onTotals,
  appendFeedback,
}: {
  onTotals?(counts: { additions: number; deletions: number } | undefined): void;
  hostId: string;
  deviceId?: string;
  workspace: string;
  workspaceId?: string;
  sessionId?: string;
  remote?: Pick<RemoteClient, "request">;
  online: boolean;
  active: boolean;
  appendFeedback?(text: string): boolean;
}) {
  const s = useStyles();
  const { colors } = useTheme();
  const [status, setStatus] = useState<GitStatus>(),
    [selected, setSelected] = useState<GitChange>();
  const [diff, setDiff] = useState<{
      key: string;
      value: GitDiff;
      review?: ReviewIdentity;
    }>(),
    [query, setQuery] = useState("");
  const [switching, setSwitching] = useState(false);
  const [continuous, setContinuous] = useState(false);
  const [branchInfo, setBranchInfo] = useState(false);
  useEffect(() => setBranchInfo(false), [workspace, continuous]);
  const [writable, setWritable] = useState(false);
  const [notice, setNotice] = useState("");
  const loadPatch = useCallback(
    async (file: GitChange): Promise<LoadedPatch> => {
      if (!remote) throw new Error(dt("Unavailable"));
      if (file.blocked)
        return {
          value: {
            path: file.path,
            area: file.area,
            kind: "unavailable",
            reason: file.blocked,
            additions: 0,
            deletions: 0,
          },
        };
      const value = await readDiff(remote, workspace, workspaceId, file);
      if (value.path !== file.path || value.area !== file.area)
        throw new Error(dt("Patch changed"));
      const key = reviewKey(
        { hostId, deviceId, workspace, workspaceId, sessionId },
        { ...file, version: "" },
      );
      const review =
        deviceId && hostId && value.patch && value.kind === "patch"
          ? await reviewFingerprint(
              key,
              file.version,
              value.patch,
              digest,
            ).catch(() => undefined)
          : undefined;
      return { value, review };
    },
    [remote, workspace, workspaceId, sessionId, deviceId, hostId],
  );
  const scope = { hostId, deviceId, workspace, workspaceId, sessionId };
  const draftKey = selected ? reviewKey(scope, selected) : "";
  const [loading, setLoading] = useState(false),
    [error, setError] = useState(""),
    [unsupported, setUnsupported] = useState(false),
    [notRepo, setNotRepo] = useState(false),
    [refresh, setRefresh] = useState(0);
  const revision = useRef(0);
  useEffect(() => {
    const current = ++revision.current;
    setWritable(false);
    if (!active || !online || !remote) {
      setLoading(false);
      return;
    }
    onTotals?.(undefined);
    setLoading(true);
    setError("");
    setUnsupported(false);
    setNotRepo(false);
    void (async () => {
      const caps = await remote.request<RemoteCapabilities>({
        method: "capabilities.get",
        params: {},
      });
      if (current !== revision.current) return;
      if (caps.git?.readOnly !== true) {
        setUnsupported(true);
        return;
      }
      setWritable(
        !!workspaceId &&
          Array.isArray(caps.writableWorkspaceIds) &&
          caps.writableWorkspaceIds.includes(workspaceId),
      );
      if (selected) {
        const { value, review } = await loadPatch(selected);
        if (current === revision.current)
          setDiff({ key: draftKey, value, review });
      } else {
        const value = await remote.request<GitStatus>({
          method: "git.status",
          params: { workspace, workspaceId },
        });
        if (current === revision.current) {
          setStatus(value);
          if (!value.changes.length) setContinuous(false);
        }
      }
    })()
      .catch((e) => {
        if (current !== revision.current) return;
        if (e.code === "NOT_REPOSITORY") {
          setNotRepo(true);
          setStatus(undefined);
        } else if (["INVALID_REQUEST", "METHOD_NOT_FOUND"].includes(e.code))
          setUnsupported(true);
        else setError(e.message || "Git 查询失败，请重试");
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
    selected,
    refresh,
    deviceId,
    hostId,
    draftKey,
    onTotals,
    loadPatch,
  ]);
  function choose(change?: GitChange) {
    revision.current++;
    setContinuous(false);
    setNotice("");
    setSelected(change);
    setError("");
    if (!change) setRefresh((v) => v + 1);
  }
  function reload() {
    revision.current++;
    setSelected(undefined);
    setSwitching(false);
    setNotice("");
    setRefresh((v) => v + 1);
  }
  type Row = { group: GitArea; count: number } | GitChange;
  const filtered = changedFiles(status?.changes ?? [], query);
  const rows: Row[] = (["staged", "working", "untracked"] as const).flatMap(
    (area) => {
      const entries = filtered.filter((c) => c.area === area);
      return entries.length
        ? [{ group: area, count: entries.length }, ...entries]
        : [];
    },
  );
  const currentDiff =
    selected &&
    diff?.key === draftKey &&
    diff.value.path === selected.path &&
    diff.value.area === selected.area
      ? diff.value
      : undefined;
  const ordered = useMemo(
    () =>
      (["staged", "working", "untracked"] as const).flatMap(
        (area) => status?.changes.filter((c) => c.area === area) ?? [],
      ),
    [status],
  );
  const partialStatus = status && (status.limited || status.omitted > 0) && (
    <>
      {status.limited && <Text style={s.notice}>{dt("Limited changes")}</Text>}
      {status.omitted > 0 && (
        <Text style={s.hint}>
          {dt("Omitted changes").replace("{n}", String(status.omitted))}
        </Text>
      )}
    </>
  );
  async function verifyFeedback(selected: GitChange, currentDiff: GitDiff) {
    if (!remote || !selected || !currentDiff || !active || !online || loading)
      return false;
    // The host checks access and version again. Also reject a changed patch
    // and responses from an earlier selection or connection.
    const current = revision.current;
    const fresh = await readDiff(remote, workspace, workspaceId, selected);
    return (
      current === revision.current &&
      fresh.kind === "patch" &&
      fresh.path === selected.path &&
      fresh.area === selected.area &&
      fresh.patch === currentDiff.patch
    );
  }
  const gitActions = writable &&
    status &&
    active &&
    online &&
    !!remote &&
    !loading &&
    !error &&
    !unsupported &&
    !notRepo && (
      <GitActions
        footer={continuous}
        workspace={workspace}
        workspaceId={workspaceId}
        writable={writable}
        status={status}
        selected={selected}
        remote={remote}
        online={online}
        onRefresh={(message?: string) => {
          reload();
          setNotice(message ?? "");
        }}
      />
    );
  return (
    <View style={s.root}>
      <View
        style={[
          s.header,
          continuous && { paddingVertical: 0, paddingTop: 0, paddingBottom: 0 },
        ]}
      >
        {selected && (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="返回变更列表"
            onPress={() => choose()}
            style={s.control}
          >
            <Text style={s.action}>‹ 列表</Text>
          </Pressable>
        )}
        {continuous ? (
          <Pressable accessibilityRole="button" accessibilityLabel="返回变更列表" onPress={()=>choose()}
            style={[s.titleBox,{flexDirection:"row",alignItems:"center",gap:6,minHeight:36}]}>
            <Text numberOfLines={1} style={[s.caption,{flexShrink:1,fontSize:13}]}>{status?.branch || workspace.split(/[\\/]/).pop()}</Text>
            <Icon name="caret" size={12} color={colors.muted} />
          </Pressable>
        ) : <View style={s.titleBox}>
          <Text style={s.title} numberOfLines={1}>
              {selected
                ? selected.path.split("/").at(-1)
                : "Git 变更"}
          </Text>
          <View style={{ flexDirection: "row", gap: 4, alignItems: "center" }}>
            <Icon name="changes" size={13} color={colors.muted} />
            <Text style={[s.caption, { flexShrink: 1 }]} numberOfLines={1}>
              {writable ? dt("Writable") : dt("Read only")}
              {selected ? ` · ${areaName[selected.area]}` : ""}
              {" · "}
              {status?.branch ||
                workspace.replace(/\\/g, "/").split("/").at(-1)}
            </Text>
          </View>
        </View>}
        {!continuous && gitActions}
        {continuous && !error && !loading && ordered.length ? (
          <Pressable accessibilityRole="button" accessibilityLabel="查看分支及变更列表"
            accessibilityState={{expanded:branchInfo}} testID="git-branch-menu"
            onPress={()=>setBranchInfo(value=>!value)} style={{borderWidth:1,borderColor:colors.line,flexDirection:"row",gap:5,paddingHorizontal:8,paddingVertical:5,borderRadius:6}}>
            <Icon name="changes" color={colors.muted} size={15} />
            <Icon name="caret" color={colors.muted} size={13} />
          </Pressable>
        ) : <Pressable
          accessibilityRole="button"
          accessibilityLabel="刷新 Git 变更"
          disabled={!online || loading}
          style={s.control}
          onPress={reload}
        >
          <Text style={s.action}>刷新</Text>
        </Pressable>}
      </View>
      {continuous && branchInfo && status && !loading && !error && (
        <View testID="git-branch-info" style={{paddingHorizontal:12,paddingVertical:8,gap:6}}>
          <Text selectable style={s.caption}>{workspace}</Text>
          <Text selectable style={s.title}>{status.branch || "未提供分支名"}</Text>
          <Pressable accessibilityRole="button" style={s.control} onPress={()=>choose()}>
            <Text style={s.action}>查看变更列表 · {status.changes.length}</Text>
          </Pressable>
        </View>
      )}
      {selected && (
        <View style={s.path}>
          <Text
            selectable
            style={[s.hint, s.filePath]}
            numberOfLines={2}
            ellipsizeMode="middle"
          >
            {selected.oldPath ? `${selected.oldPath} → ` : ""}
            {selected.path}
          </Text>
          {status && (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t("Switch changed file")}
              style={s.control}
              disabled={!online}
              onPress={() => setSwitching(true)}
            >
              <Text style={online ? s.link : s.muted}>
                {t("Switch file")} ▾
              </Text>
            </Pressable>
          )}
          {switching && active && online && status && (
            <SwitchFile
              files={status.changes}
              file={selected}
              areas={areaName}
              choose={choose}
              close={() => setSwitching(false)}
            />
          )}
        </View>
      )}
      {!!notice && (
        <Text style={s.notice} accessibilityLiveRegion="polite">
          {notice}
        </Text>
      )}
      {continuous && !loading && !error && partialStatus}
      {!online && (
        <Text accessibilityRole="alert" style={s.notice}>
          当前离线 · 显示已加载的 Git 内容，恢复后重新检查。
        </Text>
      )}
      {!!error && (
        <View style={s.error}>
          <Text accessibilityRole="alert" style={s.errorText}>
            {error}
          </Text>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="重新加载 Git 列表"
            disabled={!online}
            style={s.control}
            onPress={reload}
          >
            <Text style={s.action}>重新加载</Text>
          </Pressable>
        </View>
      )}
      {loading && (
        <View style={s.loading}>
          <ActivityIndicator color={colors.ink} />
          <Text style={s.caption}>正在读取电脑上的 Git 变更…</Text>
        </View>
      )}
      {unsupported ? (
        <View style={s.empty}>
          <Text style={s.emptyTitle}>电脑端暂不支持 Git 预览</Text>
          <Text style={s.hint}>
            请升级电脑端后重试，会话和文件功能仍可使用。
          </Text>
        </View>
      ) : notRepo ? (
        <View style={s.empty}>
          <Text style={s.emptyTitle}>此工作区不是 Git 仓库</Text>
          <Text style={s.hint}>
            请选择已有 Git 仓库的工作区，或在电脑端初始化。
          </Text>
        </View>
      ) : selected ? (
        currentDiff && !error ? (
          <DiffPreview
            key={draftKey + ":" + diff?.review?.revision}
            active={active}
            file={selected}
            deviceId={deviceId}
            review={diff?.review}
            verified={online && !loading && !!remote}
            destination={
              appendFeedback && sessionId && workspace
                ? {
                    verify: () => verifyFeedback(selected, currentDiff),
                    append: appendFeedback,
                  }
                : undefined
            }
            value={currentDiff}
          />
        ) : !loading && !error ? (
          <View style={s.empty}>
            <Text style={s.hint}>恢复连接后可读取差异。</Text>
          </View>
        ) : null
      ) : continuous && ordered.length > 0 ? (
        !loading &&
        !error && (
          <ContinuousDiff
            files={ordered}
            refresh={reload}
            listChanges={()=>choose()}
            onTotals={partialStatus ? undefined : onTotals}
            areas={areaName}
            active={active}
            online={online}
            load={loadPatch}
            openSingle={choose}
            render={(file, cell, viewport) => (
              <DiffPreview
                active={active}
                verified={online && !loading && !!remote}
                file={file}
                deviceId={deviceId}
                review={cell.review}
                value={cell.value}
                viewport={viewport}
                destination={
                  appendFeedback && sessionId && workspace
                    ? {
                        verify: () => verifyFeedback(file, cell.value),
                        append: appendFeedback,
                      }
                    : undefined
                }
              />
            )}
          />
        )
      ) : (
        <View style={s.body}>
          <View style={s.filter}>
            <TextInput
              onTouchStart={blockPanelSwipe}
              accessibilityLabel="筛选 Git 变更"
              placeholder="按文件路径筛选变更"
              placeholderTextColor={colors.subtle}
              style={s.input}
              value={query}
              onChangeText={setQuery}
            />
            {!!query && (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="清除 Git 筛选"
                style={s.control}
                onPress={() => setQuery("")}
              >
                <Text style={s.action}>清除</Text>
              </Pressable>
            )}
            {!query && ordered.length > 0 && (
              <Pressable
                testID="git-continuous-open"
                accessibilityRole="button"
                accessibilityLabel={dt("Read all changes")}
                disabled={!online || loading || !!error}
                style={s.control}
                onPress={() => setContinuous(true)}
              >
                <View
                  style={{ flexDirection: "row", gap: 5, alignItems: "center" }}
                >
                  <Icon name="tree" color={colors.link} size={16} />
                  <Text style={s.link}>{dt("Continuous diff")}</Text>
                </View>
              </Pressable>
            )}
          </View>
          <FlatList
            testID="git-change-list"
            data={rows}
            initialNumToRender={22}
            windowSize={9}
            keyboardShouldPersistTaps="handled"
            contentContainerStyle={s.list}
            keyExtractor={(r) =>
              "group" in r ? r.group : `${r.area}:${r.path}`
            }
            renderItem={({ item }) =>
              "group" in item ? (
                <View style={s.group}>
                  <Text style={s.groupName}>{areaName[item.group]}</Text>
                  <Text style={s.caption}>{item.count}</Text>
                </View>
              ) : (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={`查看${areaName[item.area]}差异：${item.path}`}
                  disabled={!online || loading}
                  style={({ pressed }) => [s.entry, pressed && s.pressed]}
                  onPress={() => choose(item)}
                >
                  <View
                    style={[
                      s.badge,
                      item.status === "D" && s.remove,
                      (item.status === "A" || item.status === "?") && s.add,
                    ]}
                  >
                    <Text style={[s.status, item.status === "D" && s.red]}>
                      {item.status}
                    </Text>
                  </View>
                  <View style={s.entryText}>
                    <Text style={s.name} numberOfLines={1}>
                      {item.path.split("/").at(-1)}
                    </Text>
                    <Text style={s.caption} numberOfLines={1}>
                      {item.path.includes("/") ? `${item.path} · ` : ""}
                      {item.blocked
                        ? "受保护 · 仅查看状态"
                        : statusName[item.status] || item.status}
                    </Text>
                  </View>
                  <Icon name="right" size={15} color={colors.subtle} />
                </Pressable>
              )
            }
            ListEmptyComponent={
              !loading && !error ? (
                <View style={s.empty}>
                  <Text style={s.emptyTitle}>
                    {query.trim()
                      ? "没有匹配的变更"
                      : status
                        ? status.omitted || status.limited
                          ? "有无法预览的变更"
                          : "工作区干净"
                        : "尚未加载 Git 状态"}
                  </Text>
                  <Text style={s.hint}>
                    {query.trim()
                      ? "可修改关键词或清除筛选。"
                      : status
                        ? status.omitted || status.limited
                          ? "请在电脑查看无法预览或超出上限的项目。"
                          : "当前工作区范围内没有待提交变更。"
                        : "连接电脑后刷新重试。"}
                  </Text>
                </View>
              ) : null
            }
            ListFooterComponent={
              status ? (
                <View style={s.footer}>
                  <Text style={s.caption}>
                    已加载 {status.changes.length} 项变更 · 子模块内部变更不展开
                  </Text>
                  {partialStatus}
                </View>
              ) : null
            }
          />
        </View>
      )}
      {continuous && gitActions}
    </View>
  );
}
const useStyles = themedStyles((c) => ({
  root: { flex: 1, minHeight: 0, minWidth: 0 },
  body: { flex: 1, minHeight: 0, minWidth: 0 },
  header: {
    flexDirection: "row",
    gap: 6,
    alignItems: "center",
    paddingHorizontal: 12,
    paddingTop: 8,
    paddingBottom: 6,
    borderBottomWidth: 1,
    borderColor: c.line,
  },
  titleBox: { flex: 1, minWidth: 0 },
  title: { fontSize: 16, color: c.ink, fontWeight: "600" },
  caption: { fontSize: 11, lineHeight: 18, color: c.muted },
  control: {
    minHeight: 44,
    minWidth: 44,
    paddingHorizontal: 10,
    justifyContent: "center",
    alignItems: "center",
  },
  action: { color: c.ink, fontSize: 13 },
  filter: {
    paddingHorizontal: 12,
    paddingVertical: 8,
    gap: 6,
    flexDirection: "row",
  },
  input: {
    flex: 1,
    minWidth: 0,
    minHeight: 44,
    paddingHorizontal: 10,
    fontSize: 16,
    color: c.ink,
    backgroundColor: c.card,
    borderWidth: 1,
    borderColor: c.line,
    borderRadius: 14,
  },
  list: { paddingHorizontal: 12, flexGrow: 1 },
  group: {
    flexDirection: "row",
    gap: 8,
    alignItems: "center",
    paddingHorizontal: 8,
    paddingTop: 16,
    paddingBottom: 6,
  },
  groupName: { color: c.muted, fontSize: 13, fontWeight: "600" },
  entry: {
    minHeight: 50,
    flexDirection: "row",
    gap: 10,
    alignItems: "center",
    paddingHorizontal: 8,
    paddingVertical: 6,
    borderRadius: 10,
  },
  pressed: { backgroundColor: c.bubble },
  badge: {
    width: 23,
    height: 23,
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: c.code,
    borderRadius: 7,
  },
  status: {
    color: c.dark ? "#9fdbb0" : "#427050",
    fontWeight: "600",
    fontSize: 12,
  },
  entryText: { flex: 1, minWidth: 0 },
  name: { fontSize: 14, color: c.ink },

  empty: {
    flex: 1,
    justifyContent: "center",
    alignItems: "center",
    padding: 24,
    gap: 10,
  },
  emptyTitle: { color: c.muted, fontSize: 16, fontWeight: "600" },
  hint: { color: c.muted, fontSize: 12, lineHeight: 20 },
  footer: { paddingVertical: 16, alignItems: "center", gap: 8 },
  loading: {
    flexDirection: "row",
    justifyContent: "center",
    alignItems: "center",
    padding: 10,
    gap: 8,
  },
  notice: {
    backgroundColor: c.warning,
    color: c.warningText,
    padding: 10,
    fontSize: 12,
    lineHeight: 20,
  },
  error: {
    flexDirection: "row",
    alignItems: "center",
    paddingHorizontal: 12,
    backgroundColor: c.warning,
  },
  storageNotice: {
    flexDirection: "row",
    alignItems: "center",
    minHeight: 44,
    paddingHorizontal: 12,
    gap: 8,
    backgroundColor: c.warning,
  },
  errorText: { color: c.warningText, fontSize: 13, lineHeight: 20, flex: 1 },
  path: {
    flexDirection: "row",
    alignItems: "center",
    paddingLeft: 16,
    paddingRight: 6,
    minHeight: 44,
    borderBottomWidth: 1,
    borderColor: c.line,
  },
  diffTools: {
    minHeight: 48,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: 12,
  },
  reviewTools: {
    minHeight: 44,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: 6,
    backgroundColor: c.card,
    borderTopWidth: 1,
    borderColor: c.line,
  },
  link: { fontSize: 13, color: c.link, fontWeight: "600" },
  arrow: { fontSize: 24, color: c.ink },
  filePath: { flex: 1, minWidth: 0 },
  streamLine: { minHeight: CONTINUOUS_ROW_HEIGHT },
  streamCode: { fontSize: 12, lineHeight: CONTINUOUS_ROW_HEIGHT },
  streamNumber: { lineHeight: CONTINUOUS_ROW_HEIGHT, fontSize: 11, width: 38 },
  compactHunk: { minHeight: 20, alignItems: "center", backgroundColor: c.canvas },
  touchLine: { minHeight: 44, alignItems: "center" },
  triangle: { fontSize: 16, color: c.muted, width: 42, textAlign: "center" },
  marked: {
    backgroundColor: c.live,
    borderLeftWidth: 3,
    borderLeftColor: c.link,
  },
  diffLine: {
    minHeight: 23,
    flexDirection: "row",
    alignItems: "flex-start",
    paddingRight: 8,
  },
  number: {
    width: 39,
    paddingRight: 6,
    fontFamily: font,
    fontSize: 10,
    lineHeight: 23,
    textAlign: "right",
    color: c.subtle,
  },
  code: {
    flex: 1,
    minWidth: 0,
    fontFamily: font,
    fontSize: 12,
    lineHeight: 23,
    color: c.ink,
    ...(Platform.OS === "web"
      ? ({ whiteSpace: "pre-wrap", overflowWrap: "anywhere" } as any)
      : {}),
  },
  muted: { color: c.muted },
  add: { backgroundColor: c.dark ? "#243128" : "#e5f2e5" },
  remove: { backgroundColor: c.dark ? "#2C2523" : "#fbe9e5" },
  hunk: { backgroundColor: c.dark ? "#202c3b" : "#eaf0f5" },
  green: { color: c.dark ? "#89d799" : "#34714b" },
  red: { color: c.dark ? "#ffaaa4" : "#a5554c" },
}));
