import React, { useMemo, useState } from "react";
import { Glyph } from "./paseo/Glyph";
import { Pressable, View } from "react-native";
import { Icon } from "./Glass";
import { Text, TextInput } from "./Typography";
import { themedStyles, useTheme } from "./Theme";
import type { SessionSummary } from "../../../src/shared/types";
import { groupSessions } from "./sessionPresentation";
import { t } from "./mobileText";
import { blockPanelSwipe } from "./MobilePanels";
import type { MobileDraftStore } from "./MobileDraftStore";

export function SessionList({
  sessions,
  query,
  setQuery,
  online,
  loading,
  hostId,
  draftScope,
  drafts,
  selected,
  searchRef,
  byStatus = false,
  searchVisible = true,
  selectedStatus,
  open,
}: {
  sessions: SessionSummary[];
  query: string;
  setQuery(value: string): void;
  online: boolean;
  loading: boolean;
  hostId: string;
  draftScope?: string;
  drafts?: MobileDraftStore;
  selected?: string;
  searchRef?: React.Ref<TextInput>;
  byStatus?: boolean;
  searchVisible?: boolean;
  selectedStatus?: string;
  open(id: string): void;
}) {
  const s = useStyles();
  const { colors, dark } = useTheme();
  // Recompute dates at render as well: reopening the list after midnight must
  // not preserve yesterday's bucket just because the session array is stable.
  const day = new Date().toDateString();
  const dates = useMemo(
    () => groupSessions(sessions, query),
    [sessions, query, day],
  );
  const groups = byStatus ? groupByStatus() : dates;
  const [details, setDetails] = useState<string>();
  const [folded, setFolded] = useState<string[]>([]);
  const statusColor = (label: string) =>
    label === "进行中" ? "#639ad7" : label === "已完成" ? "#329b69"
      : label === "需要处理" || label === "待发送" ? "#cc9442" : colors.muted;
  function groupByStatus() {
    const order = ["需要处理", "待发送", "进行中", "已完成", "历史会话"];
    const buckets = new Map(
      order.map((title) => [title, [] as SessionSummary[]]),
    );
    for (const day of dates)
      for (const item of day.sessions) {
        const known = item.id === selected ? selectedStatus : undefined;
        const attention = drafts?.pendingFor(hostId, item.id, draftScope);
        const draft =
          drafts?.draft(hostId, item.id, draftScope) ||
          drafts?.uploadsFor?.(hostId, item.id, draftScope)?.length;
        const name =
          attention || known === "需要处理"
            ? "需要处理"
            : known === "进行中"
              ? known
              : draft
                ? "待发送"
                : known || "历史会话";
        (buckets.get(name) ?? buckets.get("历史会话")!).push(item);
      }
    return [...buckets]
      .filter(([, items]) => items.length)
      .map(([title, sessions]) => ({ title, sessions }));
  }
  return (
    <View style={s.root}>
      {searchVisible && (
        <View style={s.search} onTouchStart={blockPanelSwipe}>
          <TextInput
            ref={searchRef}
            accessibilityLabel={t("Search sessions")}
            placeholder={t("Search names or messages")}
            placeholderTextColor={colors.subtle}
            keyboardAppearance={dark ? "dark" : "light"}
            value={query}
            onChangeText={setQuery}
            style={s.input}
          />
          {!!query && (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t("Clear session search")}
              onPress={() => setQuery("")}
              style={s.clear}
            >
              <Text style={s.clearText}>×</Text>
            </Pressable>
          )}
        </View>
      )}
      {(!byStatus || loading) && (
        <Text accessibilityLiveRegion="polite" style={s.count}>
          {loading
            ? "正在读取会话…"
            : `${groups.reduce((total, group) => total + group.sessions.length, 0)} 个会话`}
        </Text>
      )}
      {groups.map((group) => (
        <View key={group.title} style={s.group}>
          <Pressable accessibilityRole="button" accessibilityLabel={group.title}
            accessibilityState={{expanded:!folded.includes(group.title)}} style={s.groupHeading}
            onPress={()=>setFolded(old=>old.includes(group.title)?old.filter(x=>x!==group.title):[...old,group.title])}>
            {byStatus && <Glyph name={folded.includes(group.title) ? "chevron-right" :
              group.title==="需要处理"?"circle-alert":group.title==="进行中"?"circle-dot":
              group.title==="历史会话"?"clock-3":group.title==="待发送"?"circle-dashed":"circle-check"}
              size={15} color={statusColor(group.title)} />}
            <Text accessibilityRole="header" style={s.groupTitle}>
              {group.title}
            </Text>
          </Pressable>
          {!folded.includes(group.title) && group.sessions.map((item) => {
            const pending = drafts?.pendingFor(hostId, item.id, draftScope);
            const draft =
              drafts?.draft(hostId, item.id, draftScope) ||
              drafts?.uploadsFor?.(hostId, item.id, draftScope)?.[0]?.name;
            return (
              <View key={item.id}>
              <Pressable
                accessibilityRole="button"
                accessibilityState={{ selected: item.id === selected }}
                accessibilityLabel={`打开会话：${item.customTitle || item.title}`}
                accessibilityHint={
                  pending
                    ? "有待确认的发送"
                    : draft
                      ? "有未发送的草稿"
                      : undefined
                }
                disabled={!online || loading}
                onPress={() => open(item.id)}
                style={({ pressed }) => [
                  byStatus ? s.compactRow : s.row,
                  (pressed || item.id === selected) &&
                    (byStatus ? s.compactActive : s.pressed),
                ]}
              >
                {byStatus ? (
                  <>
                    <View>
                      <Icon name="terminal" color={colors.muted} size={17} />
                      <View style={[s.dot, s.marker, { backgroundColor: statusColor(group.title) }]} />
                    </View>
                    <Text style={s.compactTitle} numberOfLines={1}>
                      {item.customTitle || item.title}
                    </Text>
                    {pending ? (
                      <Text style={s.pending}>发送待确认</Text>
                    ) : draft ? (
                      <Text style={s.draft}>未发送草稿</Text>
                    ) : null}
                    <View style={{width:20}} />
                  </>
                ) : (
                  <>
                    <View style={s.titleRow}>
                      <Text numberOfLines={1} style={s.title}>
                        {item.customTitle || item.title}
                      </Text>
                      <Text style={s.date}>
                        {new Date(item.updatedAt).toLocaleString(
                          [],
                          group.title === "今天"
                            ? { hour: "2-digit", minute: "2-digit" }
                            : {
                                month: "short",
                                day: "numeric",
                                ...(new Date(item.updatedAt).getFullYear() !==
                                new Date().getFullYear()
                                  ? { year: "numeric" as const }
                                  : {}),
                              },
                        )}
                      </Text>
                    </View>
                    <Text
                      numberOfLines={2}
                      style={[s.preview, !!draft && !pending && s.draft]}
                    >
                      {pending
                        ? pending.prompt
                        : draft || item.lastPrompt || "还没有消息"}
                    </Text>
                    <View style={s.meta}>
                      <Text style={s.metaText}>
                        {item.messageCount ?? 0} 条消息
                      </Text>
                      {pending ? (
                        <Text style={s.pending}>发送待确认</Text>
                      ) : draft ? (
                        <Text style={s.draft}>未发送草稿</Text>
                      ) : null}
                    </View>
                  </>
                )}
              </Pressable>
              {byStatus && <Pressable accessibilityRole="button"
                accessibilityLabel={"会话操作："+(item.customTitle||item.title)}
                accessibilityState={{expanded:details===item.id}} style={s.more}
                onPress={()=>setDetails(details===item.id ? undefined : item.id)}>
                <Glyph name="ellipsis-vertical" color={colors.muted} />
              </Pressable>}
              {byStatus && details===item.id && <View style={s.detail}>
                <Text selectable style={s.date}>{new Date(item.updatedAt).toLocaleString()} · {item.messageCount ?? 0} 条消息</Text>
                <Text selectable style={s.preview}>{pending?.prompt || draft || item.lastPrompt || "还没有消息"}</Text>
                <Pressable accessibilityRole="button" disabled={!online||loading} style={s.continue}
                  onPress={()=>{setDetails(undefined);open(item.id)}}>
                  <Text style={s.compactTitle}>继续此会话</Text>
                </Pressable>
              </View>}
              </View>
            );
          })}
        </View>
      ))}
      {!loading && !groups.length && (
        <View style={s.empty}>
          <Text style={s.emptyTitle}>
            {query.trim()
              ? "没有找到匹配的会话"
              : online
                ? "从一个新任务开始"
                : "暂时没有缓存的会话"}
          </Text>
          <Text style={s.hint}>
            {query.trim()
              ? "换个关键词，或清除搜索查看所有会话。"
              : online
                ? "点击上方“新建会话”，Agent 会在电脑上处理。"
                : "恢复连接后，可以重新读取电脑上的会话。"}
          </Text>
        </View>
      )}
    </View>
  );
}
const useStyles = themedStyles((c) => ({
  root: { gap: 12 },
  search: {
    flexDirection: "row",
    alignItems: "center",
    borderWidth: 1,
    borderColor: c.line,
    backgroundColor: c.card,
    borderRadius: 12,
  },
  input: {
    flex: 1,
    minWidth: 0,
    minHeight: 44,
    fontSize: 16,
    color: c.ink,
    paddingHorizontal: 12,
  },
  clear: {
    minWidth: 44,
    minHeight: 44,
    justifyContent: "center",
    alignItems: "center",
  },
  clearText: { color: c.muted, fontSize: 24 },
  count: { color: c.muted, fontSize: 12 },
  group: { gap: 2 },
  more: {position:"absolute",top:0,right:0,width:38,height:39,alignItems:"center",justifyContent:"center"},
  detail: {backgroundColor:c.card, padding:12, gap:6,borderRadius:8},
  continue: {flexDirection:"row", alignItems:"center",minHeight:34},
  groupHeading: {
    minHeight:32,
    flexDirection: "row",
    alignItems: "center",
    gap: 7,
    paddingHorizontal: 10,
  },
  dot: { width: 7, height: 7, borderRadius: 4 },
  marker: { position: "absolute", right: -2, bottom: -1, borderWidth: 1, borderColor: c.canvas },
  compactRow: {
    flexDirection: "row",
    alignItems: "center",
    minHeight: 39,
    paddingHorizontal: 12,
    gap: 10,
    borderRadius: 8,
  },
  compactTitle: {
    flex: 1,
    minWidth: 0,
    color: c.ink,
    fontSize: 14,
    lineHeight: 19,
  },
  compactActive: { backgroundColor: c.dark ? "#272A29" : "#eaeaec" },
  groupTitle: {
    color: c.muted,
    fontSize: 12,
    lineHeight: 18,
    fontWeight: "400",
    paddingTop: 4,
    paddingBottom: 6,
  },
  row: {
    paddingVertical: 14,
    paddingHorizontal: 12,
    borderRadius: 12,
    gap: 6,
    minHeight: 86,
  },
  pressed: { backgroundColor: c.bubble },
  titleRow: { flexDirection: "row", gap: 10, alignItems: "center" },
  title: {
    flex: 1,
    minWidth: 0,
    color: c.ink,
    fontSize: 15,
    lineHeight: 22,
    fontWeight: "400",
  },
  date: { color: c.muted, fontSize: 11 },
  preview: { color: c.muted, fontSize: 13, lineHeight: 20 },
  meta: { flexDirection: "row", gap: 12 },
  metaText: { color: c.muted, fontSize: 11 },
  draft: { color: c.muted, fontSize: 12 },
  pending: { color: c.warningText, fontSize: 11 },
  empty: { paddingVertical: 30, paddingHorizontal: 12, gap: 9 },
  emptyTitle: { fontSize: 16, fontWeight: "600", color: c.ink },
  hint: { fontSize: 13, lineHeight: 21, color: c.muted },
}));
