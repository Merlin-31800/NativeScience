import React, { useEffect, useMemo, useState } from "react";
import {
  ActivityIndicator,
  Keyboard,
  Platform,
  Pressable,
  ScrollView,
  useWindowDimensions,
  View,
} from "react-native";
import type { ApprovalRequest } from "../../../src/shared/types";
import { Glass, Icon } from "./Glass";
import { GlassModal } from "./GlassModal";
import { MessageMarkdown } from "./MessageContent";
import { blockPanelSwipe } from "./MobilePanels";
import { themedStyles, useTheme } from "./Theme";
import { Text, TextInput } from "./Typography";
import { t } from "./mobileText";

interface Props {
  approvals: ApprovalRequest[];
  online: boolean;
  loading?: boolean;
  approvalBusy?: string[];
  compact: boolean;
  planFeedback?: boolean;
  runId?: string;
  planDraft?: { current: { key: string; text: string } | undefined };
  respond(request: ApprovalRequest, approved: boolean, feedback?: string): void;
}

// Keep untrusted tool data in plain text. Expose bidi overrides instead of
// allowing them to change the apparent order of a command or path.
function visible(value: string) {
  return value.replace(
    /[\u202a-\u202e\u2066-\u2069]/g,
    (char) => "\\u" + char.charCodeAt(0).toString(16),
  );
}

function describe(args: ApprovalRequest["arguments"]) {
  const field = (...values: unknown[]) => {
    const text = values.find(
      (value): value is string => typeof value === "string" && !!value.trim(),
    );
    return text && visible(text);
  };
  try {
    if (args && typeof args === "object" && !Array.isArray(args)) {
      return {
        subject: field(
          args.CommandLine,
          args.command,
          args.file_path,
          args.filePath,
          args.path,
        ),
        directory: field(
          args.cwd,
          args.Cwd,
          args.workdir,
          args.workingDirectory,
          args.working_directory,
        ),
        json: visible(JSON.stringify(args, null, 2)),
      };
    }
  } catch {
    // Never allow an action whose full inputs cannot be inspected.
  }
  return {};
}

export function ApprovalDock(props: Props) {
  const { approvals } = props;
  const [selected, setSelected] = useState(approvals[0]?.id);
  const index = Math.max(
    0,
    approvals.findIndex((item) => item.id === selected),
  );
  const request = approvals[index];
  useEffect(() => setSelected(request?.id), [request?.id]);
  if (!request) return null;
  const draftKey = props.runId
    ? JSON.stringify([props.runId, request.id])
    : undefined;

  // A remote resolution may remove the visible request mid-gesture. Remount
  // its controls and dismiss its details before showing a different request.
  return (
    <CurrentApproval
      key={draftKey ?? request.id}
      {...props}
      draftKey={draftKey}
      index={index}
      select={setSelected}
    />
  );
}

function CurrentApproval({
  approvals,
  index,
  select,
  online,
  loading,
  approvalBusy,
  compact,
  planFeedback,
  planDraft,
  draftKey,
  respond,
}: Props & { index: number; select(id: string): void; draftKey?: string }) {
  const s = useStyles();
  const { colors } = useTheme();
  const { width, height } = useWindowDimensions();
  const [details, setDetails] = useState<"view" | "edit" | null>(null);
  const [feedback, setFeedback] = useState("");
  const [raw, setRaw] = useState(false);
  const planMetrics = React.useRef({ height: 0, content: 0, offset: 0 });
  const [hasMore, setHasMore] = useState(false);
  function measurePlan(patch: Partial<typeof planMetrics.current>) {
    const metrics = Object.assign(planMetrics.current, patch);
    setHasMore(
      metrics.height > 0 &&
        metrics.content - metrics.offset > metrics.height + 4,
    );
  }
  const request = approvals[index];
  const isPlan =
    request.toolName === "ExitPlanMode" ||
    request.toolName === "exit_plan_mode";
  const small = compact || width < 350 || height < 620;
  const inline = isPlan || small;
  const plan = useMemo(() => {
    const value = request.arguments?.plan;
    return isPlan && typeof value === "string" && value.trim()
      ? visible(value)
      : "";
  }, [isPlan, request.arguments]);
  const scopes = isPlan ? request.arguments?.allowedPrompts : undefined;
  const planLabel = request.planReadOnly
    ? t("Confirm plan")
    : t("Approve and implement");
  const { subject, directory, json } = useMemo(
    () => describe(request.arguments),
    [request.arguments],
  );
  const busy = !!approvalBusy?.includes(request.id);
  const blocked = !online || !!loading || busy;
  const canSendFeedback = !!planFeedback && !!feedback.trim() && !blocked;
  const status = busy
    ? t("Submitting decision")
    : !online
      ? t("Offline, reconnecting")
      : loading
        ? t("Syncing approvals")
        : undefined;
  const name = isPlan
    ? plan
        .trim()
        .split("\n", 1)[0]
        .replace(/^#+\s*/, "") || t("Plan review")
    : visible(request.toolName);
  const prompt =
    request.promptMessage ===
    'Tool "' + request.toolName + '" requires your authorization.'
      ? ""
      : visible(request.promptMessage);
  const multiple = approvals.length > 1;

  // Reconnection deliberately remounts the controls. Only restore unsubmitted
  // text, never a gesture, focus, or the decision itself.
  function openDetails(mode: "view" | "edit") {
    measurePlan({ offset: 0 });
    const draft = planDraft?.current;
    if (isPlan && draft && draft.key === draftKey) setFeedback(draft.text);
    if (mode === "view") Keyboard.dismiss();
    setDetails(mode);
  }

  function updateFeedback(text: string) {
    if (draftKey && planDraft) {
      planDraft.current = text ? { key: draftKey, text } : undefined;
    }
    setFeedback(text);
  }

  function planBody(testID: "plan-preview" | "plan-markdown") {
    return (
      <>
        {plan ? (
          <View testID={testID}>
            <MessageMarkdown content={plan} preview disableImages />
          </View>
        ) : (
          <Text style={s.warning}>{t("Plan unavailable")}</Text>
        )}
        {Array.isArray(scopes) && scopes.length > 0 && (
          <>
            <Text style={s.label}>{t("Plan scope")}</Text>
            {scopes.map((scope, i) => (
              <Text key={i} selectable style={[s.code, s.codePanel]}>
                {scope?.tool === "Bash" && typeof scope.prompt === "string"
                  ? visible(scope.tool + " · " + scope.prompt)
                  : visible(
                      JSON.stringify(scope) ?? t("Arguments unavailable"),
                    )}
              </Text>
            ))}
          </>
        )}
      </>
    );
  }

  function move(previous: boolean) {
    const target = approvals[index + (previous ? -1 : 1)];
    return (
      <Pressable
        testID={previous ? "approval-previous" : "approval-next"}
        accessibilityRole="button"
        accessibilityLabel={
          previous ? t("Previous approval") : t("Next approval")
        }
        accessibilityState={{ disabled: !target }}
        disabled={!target}
        onPress={() => select(target.id)}
        style={({ pressed }) => [
          s.arrow,
          !target && s.dim,
          pressed && s.pressed,
        ]}
      >
        <View
          style={{ transform: [{ rotate: previous ? "90deg" : "-90deg" }] }}
        >
          <Icon name="caret" size={20} />
        </View>
      </Pressable>
    );
  }

  return (
    <View onTouchStart={blockPanelSwipe} style={[s.frame, compact && s.short]}>
      <Glass
        variant="panel"
        testID="approval-dock"
        style={[s.card, compact && s.tight]}
      >
        <View style={s.row}>
          {multiple ? (
            <View style={[s.row, s.pager]}>
              {move(true)}
              <Text
                accessibilityLiveRegion="polite"
                numberOfLines={1}
                style={status ? s.status : s.counter}
              >
                {status ?? [index + 1, approvals.length].join(" / ")}
              </Text>
              {move(false)}
            </View>
          ) : (
            <View style={s.notice}>
              {busy ? (
                <ActivityIndicator color={colors.warningText} size="small" />
              ) : (
                <View style={s.dot} />
              )}
              <Text
                accessibilityLiveRegion="polite"
                numberOfLines={1}
                style={s.status}
              >
                {status ?? (isPlan ? t("Plan review") : t("Approval required"))}
              </Text>
            </View>
          )}
          <Pressable
            testID="approval-open-details"
            accessibilityRole="button"
            accessibilityLabel={
              isPlan ? t("Review plan") : t("View action details")
            }
            accessibilityState={{ expanded: !!details }}
            onPress={() => openDetails("view")}
            style={({ pressed }) => [s.details, pressed && s.pressed]}
          >
            <Text style={s.link}>
              {isPlan ? t("Review plan") : t("Action details")}
            </Text>
            <Icon name="caret" color={colors.muted} size={16} />
          </Pressable>
        </View>
        <ScrollView
          style={[s.scroll, isPlan && s.planPreview]}
          contentContainerStyle={s.summary}
          keyboardShouldPersistTaps="handled"
        >
          {isPlan && request.planReadOnly && (
            <Text style={s.planNote}>{t("Read-only plan")}</Text>
          )}
          {isPlan && (!small || !plan) ? (
            planBody("plan-preview")
          ) : (
            <Text
              accessibilityRole="header"
              accessibilityLiveRegion="polite"
              numberOfLines={compact && subject ? 2 : 1}
              style={s.title}
            >
              {name}
              {!isPlan && compact && subject && (
                <Text style={s.body}>
                  {" · "}
                  {subject}
                </Text>
              )}
            </Text>
          )}
          {!json && (
            <Text accessibilityRole="alert" style={s.warning}>
              {t("Arguments unavailable")}
            </Text>
          )}
          {!isPlan && !compact && !!subject && (
            <View style={s.codePanel}>
              <Text selectable numberOfLines={inline ? 2 : 3} style={s.code}>
                {subject}
              </Text>
            </View>
          )}
          {!isPlan && !compact && !!directory && (
            <View style={s.path}>
              <Icon name="folder" size={16} color={colors.muted} />
              <Text numberOfLines={1} ellipsizeMode="middle" style={s.pathText}>
                {directory}
              </Text>
            </View>
          )}
          {!isPlan && !compact && !!prompt && (
            <Text numberOfLines={2} style={s.body}>
              {prompt}
            </Text>
          )}
        </ScrollView>
        <View style={[s.actions, inline && s.inline]}>
          {isPlan && planFeedback && (
            <Pressable
              testID="plan-edit"
              accessibilityRole="button"
              accessibilityState={{ disabled: busy }}
              disabled={busy}
              onPress={() => openDetails("edit")}
              style={({ pressed }) => [
                s.button,
                s.equal,
                busy && s.dim,
                pressed && s.pressed,
              ]}
            >
              <Text style={s.editLabel}>{t("Request changes")}</Text>
            </Pressable>
          )}
          {[false, true].map((approved) => {
            const disabled =
              blocked || (approved && (!json || (isPlan && !plan)));
            const allowLabel = isPlan ? planLabel : t("Allow once");
            return (
              <Pressable
                key={String(approved)}
                testID={approved ? "approval-allow" : "approval-deny"}
                accessibilityRole="button"
                accessibilityLabel={approved ? allowLabel : t("Deny once")}
                accessibilityState={{ disabled, busy }}
                disabled={disabled}
                onPress={() => respond(request, approved)}
                style={({ pressed }) => [
                  s.button,
                  approved && s.primary,
                  inline && s.equal,
                  disabled && s.dim,
                  pressed && s.pressed,
                ]}
              >
                <Text
                  style={[
                    s.actionText,
                    isPlan && s.planAction,
                    approved && s.primaryText,
                  ]}
                >
                  {approved ? allowLabel : t("Deny")}
                </Text>
              </Pressable>
            );
          })}
        </View>
      </Glass>
      {details && isPlan && (
        <GlassModal
          placement="tools"
          testID="plan-sheet"
          closeLabel={t("Done")}
          onClose={() => setDetails(null)}
        >
          {(dismiss) => (
            <>
              <View style={s.row}>
                <Text accessibilityRole="header" style={s.title}>
                  {t("Plan review")}
                </Text>
                {hasMore && (
                  <Text style={s.scrollHint} numberOfLines={1}>
                    {t("Scroll to see more")} ↓
                  </Text>
                )}
                <Pressable
                  testID="plan-close"
                  accessibilityRole="button"
                  style={s.details}
                  onPress={dismiss}
                >
                  <Text style={s.link}>{t("Done")}</Text>
                </Pressable>
              </View>
              <ScrollView
                style={s.scroll}
                keyboardShouldPersistTaps="handled"
                contentContainerStyle={s.content}
                onLayout={(e) =>
                  measurePlan({ height: e.nativeEvent.layout.height })
                }
                onContentSizeChange={(_, content) => measurePlan({ content })}
                onScroll={(e) =>
                  measurePlan({ offset: e.nativeEvent.contentOffset.y })
                }
                scrollEventThrottle={64}
              >
                {request.planReadOnly && (
                  <Text style={s.warning}>{t("Read-only plan")}</Text>
                )}
                {raw ? (
                  <Text selectable style={[s.code, s.codePanel]}>
                    {json ?? t("Arguments unavailable")}
                  </Text>
                ) : (
                  planBody("plan-markdown")
                )}
                <Pressable
                  testID="plan-toggle-source"
                  accessibilityRole="button"
                  style={s.details}
                  onPress={() => setRaw(!raw)}
                >
                  <Text style={s.link}>
                    {raw ? t("Show plan") : t("Full arguments")}
                  </Text>
                </Pressable>
              </ScrollView>
              {planFeedback && (
                <View style={s.actions}>
                  <TextInput
                    testID="plan-feedback-input"
                    autoFocus={details === "edit"}
                    editable={!busy}
                    accessibilityLabel={t("Plan revision note")}
                    placeholder={t("Plan revision note")}
                    placeholderTextColor={colors.muted}
                    multiline
                    maxLength={2000}
                    value={feedback}
                    onChangeText={updateFeedback}
                    style={s.editor}
                  />
                  <Pressable
                    testID="plan-submit-feedback"
                    accessibilityRole="button"
                    accessibilityState={{ disabled: !canSendFeedback, busy }}
                    disabled={!canSendFeedback}
                    onPress={() => respond(request, false, feedback.trim())}
                    style={({ pressed }) => [
                      s.button,
                      s.primary,
                      !canSendFeedback && s.dim,
                      pressed && s.pressed,
                    ]}
                  >
                    <Text style={[s.actionText, s.primaryText]}>
                      {status ?? t("Send feedback")}
                    </Text>
                  </Pressable>
                </View>
              )}
            </>
          )}
        </GlassModal>
      )}
      {details && !isPlan && (
        <GlassModal
          placement="tools"
          testID="approval-details"
          closeLabel={t("Close action details")}
          onClose={() => setDetails(null)}
        >
          {(dismiss) => (
            <>
              <View style={s.row}>
                <Text accessibilityRole="header" style={s.title}>
                  {t("Action details")}
                </Text>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={t("Done")}
                  style={s.details}
                  onPress={dismiss}
                >
                  <Text style={s.link}>{t("Done")}</Text>
                </Pressable>
              </View>
              <ScrollView style={s.scroll} contentContainerStyle={s.content}>
                <Text selectable style={s.title}>
                  {name}
                </Text>
                {!!prompt && (
                  <Text selectable style={s.body}>
                    {prompt}
                  </Text>
                )}
                <Text style={s.warning}>
                  {t("Check the action before allowing")}
                </Text>
                <Text style={s.label}>{t("Working directory")}</Text>
                <Text
                  selectable
                  style={directory ? [s.code, s.codePanel] : s.body}
                >
                  {directory ?? t("Directory unspecified")}
                </Text>
                <Text style={s.label}>{t("Full arguments")}</Text>
                <Text
                  testID="approval-arguments"
                  selectable
                  style={json ? [s.code, s.codePanel] : s.warning}
                >
                  {json ?? t("Arguments unavailable")}
                </Text>
              </ScrollView>
            </>
          )}
        </GlassModal>
      )}
    </View>
  );
}

const wrap = Platform.OS === "web" ? { overflowWrap: "anywhere" as const } : {};
const useStyles = themedStyles((c) => ({
  frame: {
    width: "100%",
    maxWidth: 768,
    alignSelf: "center",
    maxHeight: "47%",
    flexShrink: 1,
    minHeight: 0,
    paddingHorizontal: 16,
    paddingBottom: 12,
  },
  short: { maxHeight: "40%", paddingBottom: 6 },
  card: {
    flexShrink: 1,
    minHeight: 0,
    borderRadius: 24,
    paddingHorizontal: 14,
    paddingBottom: 12,
  },
  tight: { paddingHorizontal: 10, paddingBottom: 6 },
  row: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    minWidth: 0,
  },
  notice: { flexDirection: "row", alignItems: "center", gap: 7, flexShrink: 1 },
  pager: { flexShrink: 1 },
  dot: { width: 7, height: 7, borderRadius: 4, backgroundColor: c.warningText },
  status: {
    color: c.warningText,
    fontSize: 14,
    fontWeight: "500",
    flexShrink: 1,
  },
  counter: { color: c.ink, fontWeight: "500", fontSize: 14 },
  arrow: {
    minHeight: 44,
    minWidth: 44,
    justifyContent: "center",
    alignItems: "center",
  },
  details: {
    minHeight: 44,
    minWidth: 44,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 2,
  },
  link: { color: c.muted, fontSize: 15, fontWeight: "500" },
  scroll: { flexGrow: 0, flexShrink: 1, minHeight: 0 },
  scrollHint: { flexShrink: 1, fontSize: 12, color: c.muted },
  planPreview: { maxHeight: 164 },
  summary: { gap: 5, paddingHorizontal: 2, paddingBottom: 2 },
  content: { gap: 10, paddingBottom: 6 },
  title: {
    fontSize: 17,
    lineHeight: 27,
    fontWeight: "600",
    color: c.ink,
    ...wrap,
  },
  body: {
    fontSize: 17,
    lineHeight: 27,
    fontWeight: "400",
    color: c.muted,
    ...wrap,
  },
  codePanel: { padding: 10, borderRadius: 12, backgroundColor: c.code },
  code: {
    fontFamily: Platform.OS === "ios" ? "Menlo" : "monospace",
    fontSize: 14,
    lineHeight: 22,
    color: c.codeText,
    ...wrap,
  },
  path: { flexDirection: "row", gap: 6, alignItems: "center" },
  pathText: { flexShrink: 1, fontSize: 14, lineHeight: 22, color: c.muted },
  warning: {
    color: c.warningText,
    backgroundColor: c.warning,
    padding: 10,
    borderRadius: 12,
    fontSize: 15,
    lineHeight: 23,
  },
  label: { fontSize: 15, fontWeight: "600", color: c.ink, marginTop: 4 },
  actions: { gap: 8, marginTop: 8 },
  inline: { flexDirection: "row", marginTop: 4 },
  equal: { flex: 1, minWidth: 0 },
  button: {
    alignItems: "center",
    justifyContent: "center",
    minHeight: 44,
    paddingVertical: 6,
    borderRadius: 15,
    backgroundColor: c.card,
    borderColor: c.line,
    borderWidth: 1,
  },
  primary: { backgroundColor: c.send, borderColor: c.send },
  planAction: { fontSize: 15, lineHeight: 23 },
  editLabel: { color: c.ink, fontWeight: "500", fontSize: 15, lineHeight: 23 },
  planNote: { color: c.muted, fontSize: 14, lineHeight: 21 },
  editor: {
    fontSize: 16,
    lineHeight: 22,
    color: c.ink,
    minHeight: 48,
    maxHeight: 108,
    backgroundColor: c.card,
    borderColor: c.line,
    borderWidth: 1,
    borderRadius: 14,
    paddingHorizontal: 12,
    paddingVertical: 12,
    textAlignVertical: "top",
  },
  actionText: {
    color: c.error,
    fontWeight: "500",
    fontSize: 17,
    lineHeight: 27,
    textAlign: "center",
  },
  primaryText: { color: c.sendText },
  dim: { opacity: 0.48 },
  pressed: { opacity: 0.72 },
}));
