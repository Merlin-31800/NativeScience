import React, { useEffect, useState } from "react";
import { Keyboard, Pressable, ScrollView, View } from "react-native";
import { Text, TextInput } from "./Typography";
import { themedStyles, useTheme } from "./Theme";
import { Icon } from "./Glass";
import { GlassModal } from "./GlassModal";
import { t } from "./mobileText";
import type {
  RemoteModelCatalog,
  RemoteModelSelection,
} from "../../../src/shared/remoteProtocol";

export function ModelSelector({
  catalog,
  selected,
  onSelect,
  refresh,
  disabled,
  error,
}: {
  catalog?: RemoteModelCatalog;
  selected?: RemoteModelSelection;
  onSelect(value?: RemoteModelSelection): void;
  refresh?(): void;
  disabled?: boolean;
  error?: string;
}) {
  const s = useStyles();
  const { colors, dark } = useTheme();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  useEffect(() => {
    if (disabled) setOpen(false);
  }, [disabled]);
  useEffect(() => {
    if (!open) setQuery("");
  }, [open]);
  const matching =
    catalog?.models.filter((model) =>
      `${model.providerName} ${model.modelName} ${model.modelId}`
        .toLocaleLowerCase()
        .includes(query.trim().toLocaleLowerCase()),
    ) ?? [];
  const current = catalog?.models.find(
    (m) =>
      m.providerId === selected?.providerId && m.modelId === selected?.modelId,
  );
  const desktop = catalog?.models.find(
    (m) =>
      m.providerId === catalog.defaultModel?.providerId &&
      m.modelId === catalog.defaultModel?.modelId,
  );
  const label = selected
    ? current
      ? current.modelName
      : t("Selected model unavailable")
    : desktop
      ? `${t("Follow desktop")} · ${desktop.modelName}`
      : t("Follow desktop");
  const displayName = selected ? label : desktop?.modelName || label;
  const suffix = displayName.indexOf(" ");
  function choose(value?: RemoteModelSelection) {
    Keyboard.dismiss();
    onSelect(value);
    setOpen(false);
  }
  return (
    <>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`${t("Select model")}：${label}`}
        accessibilityState={{ expanded: open, disabled: !!disabled }}
        disabled={disabled}
        style={({ pressed }) => [s.trigger, (disabled || pressed) && s.dim]}
        onPress={() => {
          Keyboard.dismiss();
          setOpen(true);
          refresh?.();
        }}
      >
        <Icon name="model" size={16} color={colors.muted} />
        <Text numberOfLines={1} style={s.triggerText}>
          {suffix === -1 ? (
            displayName
          ) : (
            <>
              {displayName.slice(0, suffix)}
              <Text style={s.suffix}>{displayName.slice(suffix)}</Text>
            </>
          )}
        </Text>
        <Icon name="caret" size={16} />
      </Pressable>
      {open && (
        <GlassModal
          placement="models"
          closeLabel={t("Close model selector")}
          testID="model-sheet"
          onClose={() => setOpen(false)}
        >
          {(dismiss) => (
            <>
              <View style={s.heading}>
                <Text style={s.title}>{t("Select model")}</Text>
                <Pressable accessibilityRole="button" onPress={dismiss}>
                  <Text style={s.close}>{t("Done")}</Text>
                </Pressable>
              </View>
              <View style={s.searchRow}>
                <TextInput
                  accessibilityLabel={t("Search models")}
                  placeholder={t("Search models or providers")}
                  placeholderTextColor={colors.subtle}
                  keyboardAppearance={dark ? "dark" : "light"}
                  value={query}
                  onChangeText={setQuery}
                  style={s.search}
                />
                {!!query && (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={t("Clear model search")}
                    onPress={() => setQuery("")}
                    style={s.clear}
                  >
                    <Text style={s.clearText}>×</Text>
                  </Pressable>
                )}
              </View>
              <ScrollView style={s.list} keyboardShouldPersistTaps="handled">
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={t("Follow desktop model")}
                  accessibilityState={{ selected: !selected }}
                  onPress={() => choose()}
                  style={({ pressed }) => [
                    s.option,
                    !selected && s.selected,
                    pressed && s.pressed,
                  ]}
                >
                  <View style={s.optionLabel}>
                    <Text style={s.name}>{t("Follow desktop")}</Text>
                    <Text style={s.caption}>
                      {desktop
                        ? `${desktop.providerName} · ${desktop.modelName}`
                        : t("Use the current desktop default model")}
                    </Text>
                  </View>
                  {!selected && <Text style={s.check}>✓</Text>}
                </Pressable>
                {matching.map((model) => (
                  <Pressable
                    key={JSON.stringify([model.providerId, model.modelId])}
                    accessibilityRole="button"
                    accessibilityLabel={`${model.providerName} · ${model.modelName}`}
                    onPress={() =>
                      choose({
                        providerId: model.providerId,
                        modelId: model.modelId,
                      })
                    }
                    accessibilityState={{ selected: current === model }}
                    style={({ pressed }) => [
                      s.option,
                      current === model && s.selected,
                      pressed && s.pressed,
                    ]}
                  >
                    <View style={s.optionLabel}>
                      <Text style={s.name}>{model.modelName}</Text>
                      <Text style={s.caption}>{model.providerName}</Text>
                    </View>
                    {current === model && <Text style={s.check}>✓</Text>}
                  </Pressable>
                ))}
                {error && (
                  <Text accessibilityRole="alert" style={s.error}>
                    {error}
                  </Text>
                )}
                {catalog && !catalog.models.length && (
                  <Text style={s.empty}>{t("No enabled models")}</Text>
                )}
                {!!catalog?.models.length && !matching.length && (
                  <Text accessibilityLiveRegion="polite" style={s.empty}>
                    {t("No matching models")}
                  </Text>
                )}
                <Text style={s.note}>
                  {t("Model changes apply to your next task")}
                </Text>
                {refresh && (
                  <Pressable
                    accessibilityRole="button"
                    onPress={refresh}
                    style={s.refresh}
                  >
                    <Text style={s.close}>{t("Refresh models")}</Text>
                  </Pressable>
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
    minHeight: 44,
    flexDirection: "row",
    alignSelf: "flex-start",
    alignItems: "center",
    maxWidth: "100%",
    gap: 4,
    paddingVertical: 6,
    paddingHorizontal: 4,
    backgroundColor: "transparent",
    borderRadius: 10,
  },
  triggerText: {
    flexShrink: 1,
    fontSize: 14,
    fontWeight: "500",
    color: c.ink,
  },

  suffix: { color: c.muted, fontWeight: "400" },
  dim: { opacity: 0.5 },
  heading: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    marginBottom: 8,
    paddingLeft: 8,
  },
  title: { fontSize: 18, fontWeight: "600", color: c.ink },
  close: { color: c.ink, fontSize: 14, padding: 12, minHeight: 44 },
  caption: { color: c.muted, fontSize: 12, lineHeight: 20 },
  list: { marginTop: 10, flexGrow: 0, flexShrink: 1, minHeight: 0 },
  note: {
    fontSize: 12,
    lineHeight: 20,
    marginTop: 8,
    color: c.muted,
    paddingHorizontal: 14,
  },
  searchRow: {
    borderRadius: 16,
    backgroundColor: c.dark ? "rgba(184,193,213,.14)" : "rgba(125,132,153,.10)",
    flexDirection: "row",
    alignItems: "center",
  },
  search: {
    flex: 1,
    minWidth: 0,
    minHeight: 44,
    paddingHorizontal: 10,
    fontSize: 16,
    color: c.ink,
  },
  clear: {
    minWidth: 44,
    minHeight: 44,
    justifyContent: "center",
    alignItems: "center",
  },
  clearText: { fontSize: 24, color: c.muted },
  option: {
    paddingVertical: 12,
    paddingHorizontal: 14,
    minHeight: 44,
    borderRadius: 14,
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
  },
  optionLabel: { flex: 1, minWidth: 0 },
  selected: { backgroundColor: c.live },
  pressed: { backgroundColor: "rgba(114,130,161,.18)" },
  name: { color: c.ink, fontSize: 15, fontWeight: "600", lineHeight: 22 },
  check: { color: c.liveText, fontSize: 20 },
  error: {
    color: c.error,
    fontSize: 12,
    lineHeight: 20,
    paddingVertical: 12,
  },
  empty: { color: c.muted, paddingVertical: 14 },
  refresh: { alignSelf: "center", marginTop: 10 },
}));
