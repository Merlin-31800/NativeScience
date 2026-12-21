import React, { useEffect, useRef, useState } from "react";
import {
  Platform,
  Pressable,
  ScrollView,
  View,
  useWindowDimensions,
  type GestureResponderEvent,
  type ViewStyle,
} from "react-native";
import { Glass, Icon, IconButton } from "./Glass";
import { Glyph } from "./paseo/Glyph";
import { themedStyles, useTheme } from "./Theme";
import { Text, type TextInput } from "./Typography";
import { SessionList } from "./SessionList";
import { t } from "./mobileText";
import {
  RECENT_HEIGHT,
  launcherChoice,
  workspaceKey,
  type MobileWorkspace,
} from "./workspaceNavigation";
import { panelWidths } from "./panelMotion";
import { blockPanelSwipe } from "./MobilePanels";

const gap = 10;
function QuickCreate({
  recent,
  disabled,
  choose,
  create,
}: {
  recent: MobileWorkspace[];
  disabled: boolean;
  choose(): void;
  create(workspace: MobileWorkspace): void;
}) {
  const s = useStyles();
  const { colors } = useTheme();
  const { width, height } = useWindowDimensions();
  const menuWidth = Math.min(294, panelWidths(width).left - 36);
  const [highlight, setHighlight] = useState<number | null>(null);
  const press = useRef<
    | {
        timer: ReturnType<typeof setTimeout>;
        left: number;
        top: number;
        long: boolean;
        items: MobileWorkspace[];
      }
    | undefined
  >(undefined);
  const cancel = () => {
    if (press.current) clearTimeout(press.current.timer);
    press.current = undefined;
    setHighlight(null);
  };
  useEffect(() => cancel, [disabled, width, height]);
  function start(event: GestureResponderEvent) {
    if (disabled) return;
    cancel();
    const { pageX, pageY, locationX, locationY } = event.nativeEvent;
    press.current = {
      left: pageX - locationX,
      top: pageY - locationY,
      items: recent,
      long: false,
      timer: setTimeout(() => {
        if (!press.current) return;
        press.current.long = true;
        setHighlight(-1);
      }, 180),
    };
  }
  function update(event: GestureResponderEvent, released: boolean) {
    const down = press.current;
    if (!down) return;
    const { pageX, pageY, touches } = event.nativeEvent;
    if (touches.length > 1 || disabled) {
      cancel();
      return;
    }
    const x = pageX - down.left,
      y = pageY - down.top;
    if (!down.long) {
      if (x < 0 || x > 46 || y < 0 || y > 46) cancel();
      else if (released) {
        cancel();
        choose();
      }
      return;
    }
    const index = launcherChoice(
      46 - x,
      -gap - y,
      menuWidth,
      down.items.length,
    );
    if (released) {
      cancel();
      if (index >= 0) create(down.items[index]);
    } else setHighlight(index);
  }
  return (
    <View style={s.createSlot} onTouchStart={blockPanelSwipe}>
      {highlight !== null && (
        <Glass
          variant="panel"
          testID="recent-workspaces"
          style={[s.recent, { width: menuWidth }]}
        >
          {press.current?.items.length ? (
            press.current.items.map((item, index) => (
              <View
                key={workspaceKey(item)}
                style={[s.recentRow, index === highlight && s.pressed]}
              >
                <Icon name="folder" size={18} />
                <View style={s.label}>
                  <Text numberOfLines={1} style={s.text}>
                    {item.name}
                  </Text>
                  <Text numberOfLines={1} style={s.caption}>
                    {item.projectName || item.path}
                  </Text>
                </View>
              </View>
            ))
          ) : (
            <Text style={[s.caption, s.empty]}>
              {t("No recent workspaces")}
            </Text>
          )}
        </Glass>
      )}
      <View
        testID="quick-create"
        accessible
        accessibilityRole="button"
        accessibilityLabel={t("New chat")}
        accessibilityHint={t("Long press to create in a recent workspace")}
        accessibilityState={{ disabled }}
        onAccessibilityTap={() => {
          if (!disabled) choose();
        }}
        {...(Platform.OS === "web"
          ? {
              tabIndex: disabled ? -1 : 0,
              onKeyDown: (event: KeyboardEvent) => {
                if (
                  !disabled &&
                  !event.repeat &&
                  ["Enter", " "].includes(event.key)
                ) {
                  event.preventDefault();
                  choose();
                }
              },
            }
          : {})}
        onStartShouldSetResponder={() => !disabled}
        onResponderGrant={start}
        onResponderMove={(event) => update(event, false)}
        onResponderRelease={(event) => update(event, true)}
        onResponderTerminationRequest={() => false}
        onResponderTerminate={cancel}
        style={[
          s.plus,
          disabled && s.disabled,
          Platform.OS === "web" &&
            ({
              touchAction: "none",
              cursor: "pointer",
              userSelect: "none",
            } as ViewStyle),
        ]}
      >
        <View pointerEvents="none">
          <Icon name="write" size={19} color={colors.ink} />
        </View>
      </View>
    </View>
  );
}

export function WorkspaceDrawer({
  active,
  workspace,
  hostName,
  recent,
  choose,
  create,
  settings,
  more,
  workspaces,
  close,
  list,
}: {
  active: boolean;
  workspace?: MobileWorkspace;
  hostName: string;
  recent: MobileWorkspace[];
  choose(): void;
  create(workspace: MobileWorkspace): void;
  settings(): void;
  more(): void;
  workspaces(): void;
  close(): void;
  list: React.ComponentProps<typeof SessionList>;
}) {
  const s = useStyles();
  const { dark, toggleTheme, colors } = useTheme();
  const search = useRef<TextInput>(null);
  const body = useRef<ScrollView>(null);
  const [history, setHistory] = useState(false);
  const [searching, setSearching] = useState(false);
  useEffect(() => {
    if (searching && active) search.current?.focus();
  }, [searching, active]);
  const theme = dark ? t("Light mode") : t("Dark mode");
  return (
    <Glass
      variant="drawer"
      testID={active ? "session-drawer" : undefined}
      style={s.drawer}
    >
      <View style={s.row}>
        <Pressable
          accessibilityRole="button"
          style={[s.entry, s.label]}
          onPress={choose}
          disabled={!list.online || list.loading}
        >
          <Glyph name="plus" size={16} color={colors.muted} />
          <Text style={s.text}>{t("New chat")}</Text>
        </Pressable>
        <Pressable accessibilityRole="button" accessibilityLabel={t("Close")} onPress={close} style={[s.icon, { height: 34 }]}>
          <Icon name="close" size={18} />
        </Pressable>
      </View>
      <ScrollView
        ref={body}
        keyboardShouldPersistTaps="handled"
        style={s.list}
        contentContainerStyle={s.content}
      >
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ selected: history }}
          onPress={() => setHistory(!history)}
          style={s.entry}
        >
          <Glyph name="clock-3" size={16} color={colors.muted} />
          <Text style={s.text}>{history ? "按状态分组" : "历史记录"}</Text>
        </Pressable>
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ expanded: searching || !!list.query }}
          style={s.entry}
          onPress={() => {
            if (searching || list.query) {
              list.setQuery("");
              setSearching(false);
            } else setSearching(true);
          }}
        >
          <Glyph name="search" size={16} color={colors.muted} />
          <Text style={s.text}>
            {searching || list.query ? "收起搜索" : t("Search")}
          </Text>
        </Pressable>
        <Pressable
          style={s.entry}
          accessibilityRole="button"
          onPress={workspaces}
        >
          <Glyph name="folder-git-2" size={16} color={colors.muted} />
          <Text style={[s.text, s.label]} numberOfLines={1}>
            {t("Workspaces")}
          </Text>
          <Icon name="caret" size={14} />
        </Pressable>
        <Pressable
          accessibilityRole="button"
          style={s.workspace}
          onPress={workspaces}
          accessibilityHint={hostName}
        >
          <Text numberOfLines={1} style={[s.caption, s.label]}>
            {workspace?.name || hostName}
          </Text>
          <Icon name="tool" color={colors.muted} size={15} />
        </Pressable>
        <SessionList
          {...list}
          searchRef={search}
          byStatus={!history}
          searchVisible={searching || !!list.query}
        />
      </ScrollView>
      <View style={s.footer}>
        <IconButton
          name="folder"
          size={18}
          label={t("Workspaces")}
          onPress={workspaces}
        />
        <IconButton name="more" size={19} label={t("More")} onPress={more} />
        <Pressable
          testID={active ? "toggle-theme" : undefined}
          accessibilityRole="button"
          accessibilityLabel={theme}
          style={s.icon}
          onPress={toggleTheme}
        >
          <Icon name={dark ? "sun" : "moon"} size={18} />
        </Pressable>
        <View style={{ flex: 1 }} />
        <QuickCreate
          recent={recent}
          choose={choose}
          create={create}
          disabled={!active || !list.online || list.loading || !workspace}
        />
        <IconButton
          name="settings"
          size={18}
          label={t("Settings")}
          onPress={settings}
        />
      </View>
    </Glass>
  );
}
const useStyles = themedStyles((c) => ({
  drawer: { flex: 1, paddingHorizontal: 8, paddingTop: 6, paddingBottom: 24 },
  entry: {
    flexDirection: "row",
    alignItems: "center",
    minHeight: 34,
    paddingHorizontal: 10,
    gap: 6,
  },
  brand: { fontSize: 18, fontWeight: "600", color: c.ink },
  row: { flexDirection: "row", alignItems: "center" },
  workspace: {
    flexDirection: "row",
    gap: 10,
    padding: 10,
    alignItems: "center",
    borderTopWidth: 1,
    borderColor: c.line,
    marginVertical: 6,
  },
  label: { flex: 1, minWidth: 0 },
  caption: { color: c.muted, fontSize: 12, lineHeight: 18 },
  text: { fontSize: 14, fontWeight: "400", color: c.dark?"#A1A5A4":c.muted, lineHeight: 20 },
  icon: {
    height: 44,
    width: 44,
    alignItems: "center",
    justifyContent: "center",
  },
  list: { flex: 1, minHeight: 0 },
  content: { paddingTop: 0, paddingBottom: 12 },
  footer: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    borderTopWidth: 1,
    borderColor: c.line,
    paddingTop: 6,
  },
  options: { flexShrink: 1, paddingHorizontal: 4 },
  shortcut: {
    minWidth: 44,
    height: 44,
    justifyContent: "center",
    alignItems: "center",
    paddingHorizontal: 6,
  },
  createSlot: { height: 46, width: 46 },
  plus: {
    backgroundColor: "transparent",
    width: 46,
    height: 46,
    borderRadius: 23,
    alignItems: "center",
    justifyContent: "center",
  },
  disabled: { opacity: 0.45 },
  recent: {
    position: "absolute",
    right: 0,
    bottom: 46 + gap,
    flexDirection: "column-reverse",
    borderRadius: 18,
  },
  recentRow: {
    height: RECENT_HEIGHT,
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
    paddingHorizontal: 12,
    borderRadius: 16,
  },
  empty: { padding: 14 },
  pressed: { backgroundColor: c.bubble },
}));
