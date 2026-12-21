import React, {
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import {
  Animated,
  BackHandler,
  Easing,
  Keyboard,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  View,
  useWindowDimensions,
  type GestureResponderEvent,
  type ScrollViewProps,
} from "react-native";
import { useTheme } from "./Theme";
import { t } from "./mobileText";
import { useReducedMotion } from "./useReducedMotion";
import { SystemGlass } from "./nativeGlass";
import {
  anchor,
  intent,
  panelWidths,
  PanelMotion,
  type Drag,
  type Panel,
} from "./panelMotion";

const web = Platform.OS === "web";
const ease = Easing.bezier(0.22, 1, 0.36, 1);
export interface PanelHandle {
  show(target: Panel): void;
}
interface Contact {
  x: number;
  y: number;
  time: number;
  lastX: number;
  speed: number;
  drag?: Drag;
}

// Mark this specific touch, without stopping the document-level responder
// dispatch that React Native Web also needs for buttons and horizontal lists.
const claimedTouches = new WeakSet<object>();
export function blockPanelSwipe(event: GestureResponderEvent) {
  claimedTouches.add(event.nativeEvent);
}

// Keep nested horizontal content in charge of its whole touch, even at x=0.
export function HorizontalScroll(props: ScrollViewProps) {
  return <ScrollView {...props} horizontal onTouchStart={blockPanelSwipe} />;
}

// Hidden scroll views stay laid out so their offsets survive a drawer,
// Settings, or an appearance change. A zero-alpha ancestor would prevent
// UIVisualEffectView from rendering again when the panel returns.
export function Retained({
  active,
  children,
}: React.PropsWithChildren<{ active: boolean }>) {
  return (
    <View
      {...visibility(active)}
      collapsable={false}
      style={[StyleSheet.absoluteFill, !active && styles.hidden]}
    >
      {children}
    </View>
  );
}
function visibility(active: boolean) {
  return {
    pointerEvents: active ? ("auto" as const) : ("none" as const),
    "aria-hidden": !active,
    accessibilityElementsHidden: !active,
    importantForAccessibility: active
      ? ("auto" as const)
      : ("no-hide-descendants" as const),
    ref: (node: View | null) => {
      if (web && node) (node as unknown as HTMLElement).inert = !active;
    },
  };
}

export function MobilePanels({
  ref,
  enabled,
  tools,
  children,
  left,
  right,
  onSettled,
  onBack,
}: React.PropsWithChildren<{
  ref: React.Ref<PanelHandle>;
  enabled: boolean;
  tools: boolean;
  left: React.ReactNode;
  right: React.ReactNode;
  onSettled(panel: Panel): void;
  onBack(): boolean;
}>) {
  const { width, height } = useWindowDimensions();
  const { dark, colors } = useTheme();
  const widths = panelWidths(width);
  const position = useRef(new Animated.Value(0)).current;
  const motion = useRef(new PanelMotion()).current;
  const contact = useRef<Contact | undefined>(undefined);
  const reduced = useReducedMotion();
  const focus = useRef<HTMLElement | null>(null);
  const [active, setActive] = useState<Panel | null>("center");
  const onSettle = useRef(onSettled);
  onSettle.current = onSettled;
  const lastActive = useRef<Panel>("center");

  function show(request: Panel, immediate = false) {
    const target =
      !enabled || (request === "right" && !tools) ? "center" : request;
    if (
      !immediate &&
      motion.settled &&
      motion.target === target &&
      !contact.current?.drag
    )
      return;
    if (web && motion.target === "center" && target !== "center")
      focus.current = document.activeElement as HTMLElement | null;
    contact.current = undefined;
    const revision = motion.command(target);
    position.stopAnimation();
    const finish = () => {
      if (!motion.settle(revision)) return;
      setActive(target);
      if (lastActive.current !== target) {
        lastActive.current = target;
        onSettle.current(target);
      }
      if (web && target === "center" && focus.current) {
        const saved = focus.current;
        focus.current = null;
        requestAnimationFrame(() => {
          if (
            motion.revision === revision &&
            saved.isConnected &&
            !saved.closest("[inert]")
          )
            saved.focus({ preventScroll: true });
        });
      }
    };
    if (!immediate) Keyboard.dismiss();
    if (immediate || reduced) {
      position.setValue(anchor[target]);
      finish();
      return;
    }
    setActive(null);
    Animated.timing(position, {
      toValue: anchor[target],
      duration: 220,
      useNativeDriver: !web,
      easing: ease,
    }).start(({ finished }) => {
      if (finished) finish();
    });
  }
  useImperativeHandle(ref, () => ({ show }));
  useLayoutEffect(() => {
    if (!web || !enabled) return;
    // A horizontal overscroll must not navigate away from a paired session.
    // Vertical scrolling and nested horizontal content keep their defaults.
    const style = document.documentElement.style;
    const previous = style.overscrollBehaviorX;
    style.overscrollBehaviorX = "none";
    return () => {
      style.overscrollBehaviorX = previous;
    };
  }, [enabled]);
  useLayoutEffect(() => {
    show(motion.target, true);
  }, [enabled, width, height, dark]);
  useLayoutEffect(() => {
    if (reduced && !motion.settled) show(motion.target, true);
  }, [reduced]);
  useLayoutEffect(() => {
    if (!tools && (motion.target === "right" || contact.current?.drag))
      show("center", true);
  }, [tools]);
  useEffect(() => {
    return () => {
      motion.command("center");
      position.stopAnimation();
    };
  }, [position, motion]);
  useEffect(() => {
    function back() {
      if (motion.target !== "center" || !motion.settled) {
        show("center");
        return true;
      }
      return onBack();
    }
    function escape(event: KeyboardEvent) {
      if (
        event.key === "Escape" &&
        !event.defaultPrevented &&
        !document.querySelector('[aria-modal="true"]') &&
        back()
      )
        event.preventDefault();
    }
    if (web) {
      window.addEventListener("keydown", escape);
      return () => window.removeEventListener("keydown", escape);
    }
    const sub = BackHandler.addEventListener("hardwareBackPress", back);
    return () => sub.remove();
  });

  function cancel() {
    const drag = contact.current?.drag;
    contact.current = undefined;
    if (drag && motion.owns(drag)) show(motion.target);
  }
  function start(event: GestureResponderEvent) {
    const { touches } = event.nativeEvent;
    if (touches.length !== 1) {
      cancel();
      return;
    }
    if (!enabled || !motion.settled) return;
    contact.current = undefined;
    if (claimedTouches.delete(event.nativeEvent)) return;
    const touch = touches[0];
    if ((touch as { touchType?: string }).touchType === "stylus") return;
    if (web) {
      const node = event.target as unknown as HTMLElement;
      if (
        node.closest("input,textarea,[contenteditable=true]") ||
        !(event.currentTarget as unknown as HTMLElement).contains(node)
      )
        return;
    }
    contact.current = {
      x: touch.pageX,
      y: touch.pageY,
      lastX: touch.pageX,
      time: event.timeStamp,
      speed: 0,
    };
  }
  function capture(event: GestureResponderEvent) {
    const start = contact.current;
    const { touches } = event.nativeEvent;
    if (!start || touches.length !== 1) return false;
    if (start.drag) return motion.owns(start.drag);
    const to = intent({
      origin: motion.target,
      startX: start.x,
      width,
      web,
      tools,
      dx: touches[0].pageX - start.x,
      dy: touches[0].pageY - start.y,
    });
    if (to === "reject") contact.current = undefined;
    if (to === "reject" || to === "wait") return false;
    start.drag = motion.begin(to, widths);
    return !!start.drag;
  }
  function update(event: GestureResponderEvent, end = false) {
    const start = contact.current;
    if (!start?.drag || !motion.owns(start.drag)) return;
    const touch = event.nativeEvent.changedTouches[0];
    if (!touch || event.nativeEvent.touches.length > 1) {
      cancel();
      return;
    }
    const elapsed = event.timeStamp - start.time;
    const delta = touch.pageX - start.lastX;
    if (elapsed > 0 && delta !== 0) {
      start.speed = (delta * 1000) / elapsed;
      start.lastX = touch.pageX;
      start.time = event.timeStamp;
    } else if (elapsed > 90) start.speed = 0;
    const dx = touch.pageX - start.x;
    if (end) show(start.drag.release(dx, start.speed));
    else position.setValue(start.drag.position(dx));
  }
  const projection = (values: number[]) =>
    position.interpolate({
      inputRange: [-1, 0, 1],
      outputRange: values,
      extrapolate: "clamp",
    });
  // At rest, move the native drawer's shadow offscreen too. During a
  // gesture keep the visible edge under the finger without fading UIKit.
  const leftOffset = SystemGlass
    ? position.interpolate({
        inputRange: [-1, -0.001, 0],
        outputRange: [0, -widths.left, -widths.left - 80],
        extrapolate: "clamp",
      })
    : projection([0, -widths.left, -widths.left]);
  return (
    <View
      style={styles.root}
      onTouchStart={start}
      onTouchEnd={() => {
        if (!contact.current?.drag) contact.current = undefined;
      }}
      onTouchCancel={cancel}
      onMoveShouldSetResponderCapture={capture}
      onResponderGrant={(event) => update(event)}
      onResponderMove={(event) => update(event)}
      onResponderRelease={(event) => update(event, true)}
      onResponderTerminationRequest={() => false}
      onResponderReject={cancel}
      onResponderTerminate={cancel}
    >
      <View {...visibility(active === "center")} style={styles.center}>
        {children}
      </View>
      {enabled && (
        <>
          <Animated.View
            style={[
              StyleSheet.absoluteFill,
              {
                backgroundColor: dark ? "rgba(0,0,0,.42)" : "rgba(0,0,0,.24)",
                opacity: projection([1, 0, 1]),
              },
            ]}
            {...visibility(active !== "center")}
          >
            <Pressable
              style={StyleSheet.absoluteFill}
              testID="panel-backdrop"
              accessibilityRole="button"
              accessibilityLabel={t("Close")}
              onPress={() => show("center")}
            />
          </Animated.View>
          <Animated.View
            {...visibility(active === "left")}
            accessibilityViewIsModal={active === "left"}
            onAccessibilityEscape={() => show("center")}
            style={[
              styles.left,
              {
                width: widths.left,
                opacity: SystemGlass
                  ? 1
                  : position.interpolate({
                      inputRange: [-0.001, 0],
                      outputRange: [1, 0],
                      extrapolate: "clamp",
                    }),
                transform: [{ translateX: leftOffset }],
              },
            ]}
          >
            {left}
          </Animated.View>
          {!!right && (
            <Animated.View
              {...visibility(active === "right")}
              accessibilityViewIsModal={active === "right"}
              onAccessibilityEscape={() => show("center")}
              style={[
                StyleSheet.absoluteFill,
                {
                  backgroundColor: colors.canvas,
                  transform: [{ translateX: projection([width, width, 0]) }],
                },
              ]}
            >
              {right}
            </Animated.View>
          )}
        </>
      )}
    </View>
  );
}
const styles = StyleSheet.create({
  root: { flex: 1, minHeight: 0, overflow: "hidden" },
  center: { flex: 1, minHeight: 0 },
  // Hidden pages in the right panel must travel in the same direction as it.
  hidden: SystemGlass
    ? { transform: [{ translateX: "120%" }] }
    : { opacity: 0 },
  left: { position: "absolute", left: 0, top: 0, bottom: 0 },
});
