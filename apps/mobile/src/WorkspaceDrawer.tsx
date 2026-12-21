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
          <Icon name="plus" size={23} color={colors.sendText} />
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
  const { dark, toggleTheme } = useTheme();
  const search = useRef<TextInput>(null);
  const body = useRef<ScrollView>(null);
  const theme = dark ? t("Light mode") : t("Dark mode");
  return (
    <Glass
      variant="drawer"
      testID={active ? "session-drawer" : undefined}
      style={s.drawer}
    >
      <View style={s.row}>
        <Text style={[s.brand, s.label]} numberOfLines={1}>
          {t("Native Science")}
        </Text>
        <Pressable
          testID={active ? "toggle-theme" : undefined}
          accessibilityRole="button"
          accessibilityLabel={theme}
          style={s.icon}
          onPress={toggleTheme}
        >
          <Icon name={dark ? "sun" : "moon"} size={20} />
        </Pressable>
        <IconButton name="close" label={t("Close")} onPress={close} />
      </View>
      <Pressable
        style={({ pressed }) => [s.workspace, pressed && s.pressed]}
        accessibilityRole="button"
        accessibilityLabel={t("Workspaces")}
        onPress={workspaces}
      >
        <Icon name="folder" size={20} />
        <View style={s.label}>
          <Text style={s.text} numberOfLines={1}>
            {workspace?.name || t("Workspaces")}
          </Text>
          <Text style={s.caption} numberOfLines={1}>
            {hostName}
            {workspace?.projectName && workspace.projectName !== workspace.name
              ? " · " + workspace.projectName
              : ""}
          </Text>
        </View>
        <Icon name="caret" size={16} />
      </Pressable>
      <ScrollView
        ref={body}
        keyboardShouldPersistTaps="handled"
        style={s.list}
        contentContainerStyle={s.content}
      >
        <SessionList {...list} searchRef={search} />
      </ScrollView>
      <View style={s.footer}>
        <Glass style={s.options}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t("Search")}
            style={s.shortcut}
            onPress={() => {
              body.current?.scrollTo({ y: 0, animated: false });
              search.current?.focus();
            }}
          >
            <Text numberOfLines={1} style={s.text}>
              {t("Search")}
            </Text>
          </Pressable>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t("Settings")}
            style={s.shortcut}
            onPress={settings}
          >
            <Text numberOfLines={1} style={s.text}>
              {t("Settings")}
            </Text>
          </Pressable>
          <IconButton name="more" label={t("More")} onPress={more} />
        </Glass>
        <QuickCreate
          recent={recent}
          choose={choose}
          create={create}
          disabled={!active || !list.online || list.loading || !workspace}
        />
      </View>
    </Glass>
  );
}
const useStyles = themedStyles((c) => ({
  drawer: { flex: 1, paddingHorizontal: 16, paddingVertical: 12 },
  brand: { fontSize: 18, fontWeight: "600", color: c.ink },
  row: { flexDirection: "row", alignItems: "center" },
  workspace: {
    flexDirection: "row",
    gap: 10,
    padding: 10,
    alignItems: "center",
    borderRadius: 14,
    marginVertical: 6,
  },
  label: { flex: 1, minWidth: 0 },
  caption: { color: c.muted, fontSize: 12, lineHeight: 18 },
  text: { fontSize: 15, fontWeight: "400", color: c.ink, lineHeight: 22 },
  icon: {
    height: 44,
    width: 44,
    alignItems: "center",
    justifyContent: "center",
  },
  list: { flex: 1, minHeight: 0 },
  content: { paddingTop: 6, paddingBottom: 12 },
  footer: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 10,
    paddingTop: 10,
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
    backgroundColor: c.send,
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
