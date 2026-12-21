import React, { useState } from "react";
import { Keyboard, Pressable, ScrollView, View } from "react-native";
import type { PermissionMode } from "../../../src/shared/types";
import { Glass, Icon } from "./Glass";
import { GlassModal } from "./GlassModal";
import { Text } from "./Typography";
import { themedStyles, useTheme } from "./Theme";
import { t } from "./permissionText";

interface Props {
  mode?: PermissionMode;
  desktopMode?: PermissionMode;
  options: readonly PermissionMode[];
  disabled: boolean;
  onOpen?(): void;
  onSelect(mode: PermissionMode | undefined): void;
}

const modes = ["follow", "ask", "plan", "guarded", "bypass"] as const;
type Choice = (typeof modes)[number];
const names = {
  follow: t("Follow desktop"),
  ask: t("Ask"),
  plan: t("Plan"),
  guarded: t("Guarded"),
  bypass: t("Full access"),
};
const hints = {
  follow: t("Use the desktop default"),
  ask: t("Ask description"),
  plan: t("Plan description"),
  guarded: t("Guarded description"),
  bypass: t("Full access description"),
};

// A changed grant or desktop default invalidates an in-progress confirmation,
// including a pointer that is still held down over its action.
export function PermissionControl(props: Props) {
  const { mode, desktopMode, options, disabled } = props;
  return (
    <Picker
      key={[mode, desktopMode, disabled, ...options].join(":")}
      {...props}
    />
  );
}

function Picker({
  mode,
  desktopMode,
  options,
  disabled,
  onSelect,
  onOpen,
}: Props) {
  const s = useStyles();
  const { colors } = useTheme();
  const [page, setPage] = useState<
    "list" | "guarded" | "bypass" | "follow" | null
  >(null);
  const selected = mode ?? "follow";
  const effective = mode ?? desktopMode;
  const elevated = effective === "guarded" || effective === "bypass";
  const color = elevated ? colors.error : colors.muted;
  const label = (choice: Choice) =>
    choice === "follow" && desktopMode
      ? names.follow + " · " + names[desktopMode]
      : names[choice];
  const allowed = (choice: Choice) =>
    choice === "follow" || options.includes(choice);
  const target = page === "follow" ? desktopMode : page;
  function choose(choice: Choice) {
    if (disabled || !allowed(choice)) return;
    if (choice === selected) {
      setPage(null);
      return;
    }
    if (
      page === "list" &&
      (choice === "guarded" || choice === "bypass" || choice === "follow")
    ) {
      setPage(choice);
      return;
    }
    setPage(null);
    onSelect(choice === "follow" ? undefined : choice);
  }
  return (
    <>
      <Pressable
        testID="permission-trigger"
        accessibilityRole="button"
        accessibilityLabel={t("Choose permissions") + "，" + label(selected)}
        aria-expanded={!!page}
        disabled={disabled}
        style={({ pressed }) => [s.trigger, (disabled || pressed) && s.dim]}
        onPress={() => {
          Keyboard.dismiss();
          setPage("list");
          onOpen?.();
        }}
      >
        <Glass style={s.chip}>
          <View>
            <Icon name="shield" size={16} color={color} />
          </View>
          <Text style={[s.chipText, { color }]}>{label(selected)}</Text>
          <View>
            <Icon name="caret" size={15} color={color} />
          </View>
        </Glass>
      </Pressable>
      {page && (
        <GlassModal
          placement="tools"
          testID="permission-sheet"
          closeLabel={t("Close permissions")}
          onClose={() => setPage(null)}
        >
          {(dismiss) => (
            <>
              <View style={s.header}>
                <Text
                  accessibilityRole="header"
                  accessibilityLiveRegion="polite"
                  style={s.heading}
                >
                  {page === "list" ? t("Choose permissions") : label(page)}
                </Text>
                <Pressable
                  testID="permission-close"
                  accessibilityRole="button"
                  onPress={dismiss}
                  style={s.close}
                >
                  <Text style={s.done}>{t("Done")}</Text>
                </Pressable>
              </View>
              <ScrollView
                key={page}
                style={s.list}
                keyboardShouldPersistTaps="handled"
              >
                {page === "list" ? (
                  modes.map((choice) => {
                    const available = allowed(choice);
                    const current = selected === choice;
                    const hint = available ? hints[choice] : t("Unavailable");
                    return (
                      <Pressable
                        key={choice}
                        testID={"permission-" + choice}
                        accessibilityRole="radio"
                        accessibilityLabel={label(choice)}
                        accessibilityHint={hint}
                        aria-checked={current}
                        aria-disabled={!available}
                        disabled={!available}
                        style={({ pressed }) => [
                          s.row,
                          current && s.selected,
                          pressed && s.pressed,
                        ]}
                        onPress={() => choose(choice)}
                      >
                        <View style={s.copy}>
                          <Text style={[s.name, !available && s.unavailable]}>
                            {label(choice)}
                          </Text>
                          <Text style={s.hint}>{hint}</Text>
                        </View>
                        {current && <Text style={s.check}>✓</Text>}
                      </Pressable>
                    );
                  })
                ) : (
                  <View style={s.callout} accessibilityRole="alert">
                    {(target === "guarded" || target === "bypass") && (
                      <Text style={s.warning}>
                        {target === "guarded"
                          ? t("Guarded warning")
                          : t("Full access warning")}
                      </Text>
                    )}
                    {page === "follow" && (
                      <Text style={s.warning}>{t("Follow warning")}</Text>
                    )}
                  </View>
                )}
                <Text style={s.note}>{t("Scope")}</Text>
                {page !== "list" && (
                  <>
                    <Pressable
                      testID="permission-confirm"
                      accessibilityRole="button"
                      onPress={() => choose(page)}
                      style={({ pressed }) => [
                        s.action,
                        s.primary,
                        pressed && s.dim,
                      ]}
                    >
                      <Text style={s.confirm}>
                        {page === "follow"
                          ? t("Follow confirmation")
                          : page === "guarded"
                            ? t("Enable guarded")
                            : t("Enable full access")}
                      </Text>
                    </Pressable>
                    <Pressable
                      testID="permission-cancel"
                      accessibilityRole="button"
                      onPress={() => setPage("list")}
                      style={({ pressed }) => [s.action, pressed && s.pressed]}
                    >
                      <Text style={s.name}>{t("Cancel")}</Text>
                    </Pressable>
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
  trigger: {
    alignSelf: "flex-start",
    minHeight: 44,
    justifyContent: "center",
    maxWidth: "100%",
  },
  chip: {
    paddingHorizontal: 10,
    paddingVertical: 6,
    gap: 5,
    borderRadius: 20,
    maxWidth: "100%",
  },
  chipText: { fontWeight: "500", fontSize: 13, lineHeight: 19, flexShrink: 1 },
  dim: { opacity: 0.55 },
  header: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingLeft: 10,
    marginBottom: 6,
  },
  heading: { fontSize: 18, fontWeight: "600", color: c.ink, flexShrink: 1 },
  close: {
    minHeight: 44,
    minWidth: 44,
    alignItems: "center",
    justifyContent: "center",
  },
  done: { color: c.muted, fontSize: 15 },
  list: { minHeight: 0, flexShrink: 1, flexGrow: 0 },
  row: {
    minHeight: 44,
    paddingHorizontal: 12,
    paddingVertical: 10,
    borderRadius: 16,
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
  },
  copy: { flex: 1, gap: 3 },
  name: { fontSize: 16, lineHeight: 22, fontWeight: "500", color: c.ink },
  unavailable: { color: c.muted },
  hint: { fontSize: 13, lineHeight: 19, color: c.muted },
  selected: { backgroundColor: c.live },
  pressed: { backgroundColor: c.bubble },
  check: { color: c.link, fontWeight: "600", fontSize: 18 },
  note: {
    fontSize: 13,
    lineHeight: 19,
    color: c.muted,
    paddingHorizontal: 12,
    paddingVertical: 12,
  },
  callout: {
    backgroundColor: c.warning,
    padding: 14,
    gap: 8,
    borderRadius: 16,
  },
  warning: { color: c.warningText, fontSize: 15, lineHeight: 23 },
  action: {
    minHeight: 46,
    justifyContent: "center",
    alignItems: "center",
    padding: 10,
    borderRadius: 16,
  },
  primary: { backgroundColor: c.send, marginBottom: 6 },
  confirm: {
    color: c.sendText,
    fontWeight: "600",
    textAlign: "center",
    fontSize: 16,
  },
}));
