import React, { useLayoutEffect, useRef, useState } from "react";
import {
  FlatList,
  Keyboard,
  Platform,
  Pressable,
  ScrollView,
  View,
} from "react-native";
import type { GitChange, GitArea } from "../../../src/shared/remoteGit";
import { Icon } from "./Glass";
import type { Counts } from "./paseo/DiffStat";
import { ReviewTree } from "./paseo/ReviewRows";
import { Glyph } from "./paseo/Glyph";
import { GlassModal } from "./GlassModal";
import { Text, TextInput } from "./Typography";
import { themedStyles, useTheme } from "./Theme";
import {
  changedFiles,
  feedbackText,
  lineLabel,
  type ReviewDraft,
  type reviewRows,
} from "./gitReview";
import { t } from "./gitReviewText";
import type { StoredReview } from "./MobileReviewStore";

export function SwitchFile({
  files,
  stats,
  file,
  areas,
  choose,
  close,
}: {
  files: GitChange[];
  stats?: ReadonlyMap<GitChange, Counts>;
  file: GitChange;
  areas: Record<GitArea, string>;
  choose(value: GitChange): void;
  close(): void;
}) {
  const s = useStyles();
  const { colors } = useTheme();
  const [query, setQuery] = useState("");
  const [searching, setSearching] = useState(false);
  const filtered = React.useMemo(()=>changedFiles(files,query),[files,query]);
  return (
    <GlassModal
      testID="git-file-switch"
      placement="edge"
      closeLabel={t("Cancel")}
      onClose={close}
    >
      {(dismiss) => (
        <>
          <View style={[s.row, s.treeHeading]}>
            <Glyph name="folder-tree" size={16} color={colors.muted} />
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="查找变更文件"
              accessibilityState={{expanded:searching}}
              style={{flex:1,minHeight:44, justifyContent:"center"}}
              onPress={() => {
                setQuery("");
                setSearching(!searching);
              }}
            >
              <Text style={[s.title, {fontSize:14, fontWeight:"500"}]}>{searching ? "收起搜索" : "跳转文件"}</Text>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              style={s.control}
              accessibilityLabel={t("Done")}
              onPress={dismiss}
            >
              <Icon name="close" size={18} />
            </Pressable>
          </View>
          {searching && (
            <View style={s.searchRow}>
              <TextInput
                autoFocus
                value={query}
                onChangeText={setQuery}
                autoCorrect={false}
                autoCapitalize="none"
                accessibilityLabel={t("Search changed files")}
                placeholder={t("Search changed files")}
                placeholderTextColor={colors.muted}
                style={[s.field, s.search]}
              />
              {!!query && (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={t("Clear changed file search")}
                  style={s.control}
                  onPress={() => setQuery("")}
                >
                  <Text style={s.label}>×</Text>
                </Pressable>
              )}
            </View>
          )}
          <View style={[s.list,{flex:1,marginLeft:2,marginRight:14,marginTop:8}]}>
            <ReviewTree files={filtered} stats={stats} areas={areas} filtering={!!query.trim()}
              empty={<Text style={s.note}>{t("No matches")}</Text>} choose={item=>{
                Keyboard.dismiss();
                close();
                if(item.area!==file.area || item.path!==file.path) choose(item);
              }}/>
          </View>
        </>
      )}
    </GlassModal>
  );
}

export function CommentList({
  drafts,
  lines,
  edit,
  close,
}: {
  drafts: StoredReview[];
  lines: ReturnType<typeof reviewRows>["lines"];
  edit(draft: StoredReview): void;
  close(): void;
}) {
  const s = useStyles();
  return (
    <GlassModal
      placement="models"
      testID="git-comments"
      closeLabel={t("Cancel")}
      onClose={close}
    >
      {(dismiss) => (
        <>
          <View style={s.row}>
            <Text style={s.title}>{t("Local comments")}</Text>
            <Pressable
              accessibilityRole="button"
              style={s.control}
              onPress={dismiss}
            >
              <Text style={s.label}>{t("Done")}</Text>
            </Pressable>
          </View>
          <FlatList
            data={drafts}
            style={s.list}
            keyExtractor={(item) => item.id}
            renderItem={({ item }) => (
              <Pressable
                accessibilityRole="button"
                onPress={() => edit(item)}
                style={({ pressed }) => [s.option, pressed && s.active]}
              >
                <Text style={s.caption}>
                  {lineLabel(lines.slice(item.range.start, item.range.end + 1))}
                </Text>
                <Text numberOfLines={2} style={s.label}>
                  {item.text}
                </Text>
              </Pressable>
            )}
          />
        </>
      )}
    </GlassModal>
  );
}

export interface ReviewDestination {
  verify(): Promise<boolean>;
  append(text: string): boolean;
}

export function ReviewComment({
  file,
  lines,
  draft,
  update,
  verified,
  destination,
  saving,
  failed,
  retry,
  close,
}: {
  file: GitChange;
  lines: ReturnType<typeof reviewRows>["lines"];
  draft: ReviewDraft;
  update(value?: ReviewDraft): void;
  verified: boolean;
  destination?: ReviewDestination;
  saving: boolean;
  failed: boolean;
  retry(): void;
  close(): void;
}) {
  const s = useStyles();
  const { colors } = useTheme();
  const [copied, setCopied] = useState("");
  const [manual, setManual] = useState(false);
  const feedback = verified ? feedbackText(file, lines, draft) : "";
  const [checking, setChecking] = useState(false);
  const [appendError, setAppendError] = useState("");
  const pending = useRef(false);
  const available = !!destination && verified;
  useLayoutEffect(() => {
    return () => {
      // Editing, closing or losing the target invalidates the pending tap.
      pending.current = false;
    };
  }, [draft, available]);
  async function append() {
    if (!destination || !feedback || checking || pending.current) return;
    pending.current = true;
    setChecking(true);
    setAppendError("");
    const current = await destination.verify().catch(() => false);
    setChecking(false);
    if (!pending.current) return;
    pending.current = false;
    if (!current) {
      setAppendError(t("Check failed"));
    } else if (!destination.append(feedback)) {
      setAppendError(t("Append failed"));
    } else {
      Keyboard.dismiss();
      close();
    }
  }
  const canCopy =
    Platform.OS === "web" &&
    typeof navigator.clipboard?.writeText === "function";
  async function copy() {
    if (!feedback) return;
    setCopied("");
    setManual(false);
    try {
      if (canCopy) {
        await navigator.clipboard.writeText(feedback);
        setCopied(feedback);
        return;
      }
    } catch {
      /* Manual text selection works when clipboard permission is denied. */
    }
    Keyboard.dismiss();
    setManual(true);
  }
  return (
    <GlassModal
      placement="models"
      testID="git-review"
      closeLabel={t("Cancel")}
      onClose={close}
    >
      {(dismiss) => (
        <>
          <View style={s.row}>
            <Text style={s.title}>{t("Local comment draft")}</Text>
            <Pressable
              accessibilityRole="button"
              style={s.control}
              onPress={() => {
                pending.current = false;
                dismiss();
              }}
            >
              <Text style={s.label}>{t("Done")}</Text>
            </Pressable>
          </View>
          <ScrollView style={s.list} keyboardShouldPersistTaps="handled">
            <Text style={s.caption} numberOfLines={1} ellipsizeMode="middle">
              {file.path} ·{" "}
              {lineLabel(lines.slice(draft.range.start, draft.range.end + 1))}
            </Text>
            <TextInput
              multiline
              maxLength={2000}
              accessibilityLabel={t("Local comment draft")}
              placeholder={t("Draft hint")}
              placeholderTextColor={colors.muted}
              value={draft.text}
              onChangeText={(text) => {
                setCopied("");
                setManual(false);
                setAppendError("");
                update({ ...draft, text });
              }}
              style={[s.field, s.comment]}
            />
            {failed ? (
              <Pressable
                accessibilityRole="button"
                onPress={retry}
                style={s.control}
              >
                <Text style={s.remove}>
                  {t("Save failed")} · {t("Retry")}
                </Text>
              </Pressable>
            ) : (
              !!draft.text.trim() && (
                <Text style={s.note} accessibilityLiveRegion="polite">
                  {saving
                    ? t("Saving locally")
                    : Platform.OS === "web"
                      ? t("Saved in browser")
                      : t("Saved locally")}
                </Text>
              )
            )}
            {manual && !!feedback && (
              <>
                <Text style={s.note}>{t("Select to copy")}</Text>
                <Text testID="git-copy-text" selectable style={s.feedback}>
                  {feedback}
                </Text>
              </>
            )}
          </ScrollView>
          <View style={s.row}>
            <Pressable
              accessibilityRole="button"
              style={s.control}
              onPress={() => {
                Keyboard.dismiss();
                close();
                update();
              }}
            >
              <Text style={s.remove}>{t("Delete draft")}</Text>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={
                canCopy ? t("Copy feedback") : t("Preview feedback")
              }
              style={[destination ? s.control : s.primary, !feedback && s.dim]}
              disabled={!feedback}
              onPress={copy}
            >
              <Text
                style={destination ? s.link : s.primaryText}
                accessibilityLiveRegion="polite"
              >
                {copied && copied === feedback
                  ? t("Copied")
                  : canCopy
                    ? t("Copy feedback")
                    : t("Preview feedback")}
              </Text>
            </Pressable>
          </View>
          {destination && (
            <>
              {!!appendError && (
                <Text accessibilityRole="alert" style={s.remove}>
                  {appendError}
                </Text>
              )}
              <Pressable
                testID="git-append-feedback"
                accessibilityRole="button"
                accessibilityLabel={t("Add to conversation draft")}
                accessibilityState={{
                  disabled: !feedback || checking,
                  busy: checking,
                }}
                disabled={!feedback || checking}
                style={[s.primary, (!feedback || checking) && s.dim]}
                onPress={append}
              >
                <Text style={s.primaryText}>
                  {checking
                    ? t("Checking diff")
                    : t("Add to conversation draft")}
                </Text>
              </Pressable>
            </>
          )}
        </>
      )}
    </GlassModal>
  );
}
const useStyles = themedStyles((c) => ({
  row: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 6,
  },
  title: { fontWeight: "600", fontSize: 17, color: c.ink, flexShrink: 1 },
  label: { fontSize: 15, color: c.ink },
  control: {
    minWidth: 44,
    minHeight: 44,
    justifyContent: "center",
    alignItems: "center",
  },
  primary: {
    minHeight: 44,
    minWidth: 88,
    borderRadius: 22,
    backgroundColor: c.send,
    justifyContent: "center",
    alignItems: "center",
    paddingHorizontal: 16,
  },
  primaryText: { fontSize: 14, fontWeight: "600", color: c.sendText },
  link: { fontSize: 14, fontWeight: "600", color: c.link },
  dim: { opacity: 0.45 },
  remove: { color: c.error, fontSize: 14 },
  list: { minHeight: 0, flexGrow: 0, flexShrink: 1, marginVertical: 6 },
  treeHeading: {
    borderBottomWidth: 1, borderColor: c.line, paddingTop:4, paddingBottom:10,
    marginHorizontal: -10, paddingLeft: 24,paddingRight:16,
  },
  option: {
    minHeight: 54,
    paddingHorizontal: 10,
    paddingVertical: 6,
    justifyContent: "center",
    borderRadius: 12,
  },
  active: { backgroundColor: c.live },
  caption: { color: c.muted, fontSize: 12, lineHeight: 19 },
  note: { fontSize: 13, color: c.muted, paddingVertical: 8 },
  searchRow: {
    flexDirection: "row",
    backgroundColor: c.bubble,
    borderRadius: 14,
  },
  search: { flex: 1, minWidth: 0 },
  field: {
    fontSize: 16,
    minHeight: 44,
    paddingHorizontal: 12,
    borderRadius: 14,
    backgroundColor: c.bubble,
    color: c.ink,
  },
  comment: {
    marginTop: 8,
    height: 82,
    paddingVertical: 10,
    textAlignVertical: "top",
  },
  feedback: {
    fontSize: 14,
    lineHeight: 21,
    color: c.ink,
    ...(Platform.OS === "web" ? ({ overflowWrap: "anywhere" } as any) : {}),
  },
}));
