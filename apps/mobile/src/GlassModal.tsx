import React, { useEffect, useRef, useState } from "react";
import {
  Animated,
  Easing,
  Keyboard,
  KeyboardAvoidingView,
  Modal,
  Platform,
  Pressable,
  StyleSheet,
  useWindowDimensions,
  View,
  type GestureResponderEvent,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { Glass } from "./Glass";
import { themedStyles } from "./Theme";
import { usePhoneViewport } from "./usePhoneViewport";
import { useReducedMotion } from "./useReducedMotion";

const spring = Easing.bezier(0.22, 1, 0.36, 1);

// Keep the backdrop separate from the material. Opacity on an ancestor would
// prevent the web backdrop filter from sampling the conversation behind it.
export function GlassModal({
  placement,
  onClose,
  closeLabel,
  testID,
  children,
}: {
  placement: "sessions" | "more" | "tools" | "models" | "edge";
  onClose(): void;
  closeLabel: string;
  testID: string;
  children(dismiss: () => void): React.ReactNode;
}) {
  const s = useStyles();
  const viewport = usePhoneViewport();
  const insets = useSafeAreaInsets();
  const { width, height } = useWindowDimensions();
  const edge = placement === "edge";
  const drawer = placement === "sessions";
  const popover = placement === "more";
  const reduced = useReducedMotion();
  const [sheetHeight, setSheetHeight] = useState(0);
  const travel =
    (sheetHeight || Math.min(height, 640)) + Math.max(24, insets.bottom);
  const progress = useRef(new Animated.Value(reduced ? 1 : 0)).current;
  const phase = useRef<"open" | "closing" | "closed">("open");
  const drag = useRef<{ x: number; y: number } | null>(null);

  function settle() {
    if (phase.current === "closed") return;
    const closing = phase.current === "closing";
    const finish = () => {
      if (!closing || phase.current !== "closing") return;
      phase.current = "closed";
      onClose();
    };
    const toValue = closing ? 0 : 1;
    if (reduced) {
      progress.setValue(toValue);
      finish();
      return;
    }
    Animated.timing(progress, {
      toValue,
      duration: 220,
      easing: closing ? Easing.out(Easing.quad) : spring,
      useNativeDriver: Platform.OS !== "web",
    }).start(({ finished }) => {
      if (finished) finish();
    });
  }
  useEffect(() => {
    settle();
    return () => progress.stopAnimation();
  }, [reduced, progress]);

  function dismiss() {
    if (phase.current !== "open") return;
    phase.current = "closing";
    drag.current = null;
    Keyboard.dismiss();
    settle();
  }

  // The handle owns the gesture. Never take it from scrolling or selectable
  // sheet content, even when the pointer later crosses the handle.
  function cancelDrag() {
    if (!drag.current) return;
    drag.current = null;
    settle();
  }
  function move(event: GestureResponderEvent, release = false) {
    const start = drag.current;
    if (!start) return;
    const { touches, changedTouches } = event.nativeEvent;
    const point = changedTouches[0];
    if (!point || touches.length > 1) return cancelDrag();
    const dy = point.pageY - start.y;
    const dx = Math.abs(point.pageX - start.x);
    if (dy < -8 || (dx > 8 && dx >= dy)) return cancelDrag();
    if (release) {
      if (dy >= Math.max(44, Math.min(96, travel / 3))) dismiss();
      else cancelDrag();
    } else {
      progress.setValue(1 - Math.min(1, Math.max(0, dy / travel)));
    }
  }

  const offset = progress.interpolate({
    inputRange: [0, 1],
    outputRange: [
      drawer ? -Math.min(width * 0.82, 372) * 1.04 : popover ? -24 : travel,
      0,
    ],
  });
  return (
    <Modal
      transparent
      visible
      animationType="none"
      statusBarTranslucent
      navigationBarTranslucent
      hardwareAccelerated
      onRequestClose={dismiss}
    >
      <KeyboardAvoidingView
        style={[s.viewport, viewport]}
        behavior={Platform.OS === "ios" ? "padding" : undefined}
      >
        <Animated.View style={[s.backdrop, { opacity: progress }]}>
          <Pressable
            style={StyleSheet.absoluteFill}
            accessibilityRole="button"
            accessibilityLabel={closeLabel}
            onPress={dismiss}
          />
        </Animated.View>
        <View
          pointerEvents="box-none"
          style={[
            s.layout,
            !drawer && {
              paddingTop: edge ? 0 : insets.top + (popover ? 60 : 12),
              paddingBottom: edge ? 0 : Math.max(24, insets.bottom),
              paddingLeft: edge ? 0 : insets.left + 12,
              paddingRight: edge ? 0 : insets.right + 12,
              justifyContent: popover ? "flex-start" : "flex-end",
            },
          ]}
        >
          <Animated.View
            accessibilityViewIsModal
            onAccessibilityEscape={dismiss}
            onLayout={
              drawer || popover
                ? undefined
                : (event) => setSheetHeight(event.nativeEvent.layout.height)
            }
            style={[
              drawer ? s.drawer : popover ? s.popover : s.sheet,
              edge && { height: "65%", maxWidth: undefined },
              {
                transform: drawer
                  ? [{ translateX: offset }]
                  : [{ translateY: offset }],
              },
            ]}
          >
            <Glass
              edge={edge}
              variant={drawer ? "drawer" : "panel"}
              testID={testID}
              style={[
                s.glass,
                edge && {
                  flex: 1,
                  paddingBottom: Math.max(8, insets.bottom),
                  paddingHorizontal: Math.max(10, insets.left, insets.right),
                  borderRadius: 0,
                  borderTopLeftRadius: 18,
                  borderTopRightRadius: 18,
                },
                drawer && {
                  flex: 1,
                  paddingTop: insets.top + 12,
                  paddingBottom: Math.max(12, insets.bottom),
                  paddingLeft: insets.left + 18,
                  paddingRight: 18,
                },
              ]}
            >
              {!drawer && !popover && (
                <View
                  testID={`${testID}-handle`}
                  style={[s.handleArea, edge && { height: 29 }]}
                  onStartShouldSetResponder={({ nativeEvent }) =>
                    phase.current === "open" && nativeEvent.touches.length === 1
                  }
                  onResponderGrant={({ nativeEvent }) => {
                    const point = nativeEvent.touches[0];
                    if (point)
                      drag.current = { x: point.pageX, y: point.pageY };
                  }}
                  onResponderStart={({ nativeEvent }) => {
                    if (nativeEvent.touches.length > 1) cancelDrag();
                  }}
                  onResponderMove={(event) => move(event)}
                  onResponderRelease={(event) => move(event, true)}
                  onResponderTerminate={cancelDrag}
                  onTouchCancel={cancelDrag}
                >
                  <View style={[s.handle, edge && s.edgeHandle]} />
                </View>
              )}
              {children(dismiss)}
            </Glass>
          </Animated.View>
        </View>
      </KeyboardAvoidingView>
    </Modal>
  );
}

const useStyles = themedStyles((c) => ({
  viewport: { flex: 1 },
  layout: { flex: 1, minHeight: 0 },
  backdrop: {
    ...StyleSheet.absoluteFillObject,
    backgroundColor: c.dark ? "rgba(0,0,0,0.42)" : "rgba(0,0,0,0.24)",
  },
  drawer: { width: "82%", maxWidth: 372, flex: 1 },
  popover: {
    alignSelf: "flex-end",
    minWidth: 206,
    maxWidth: "100%",
    flexShrink: 1,
  },
  sheet: {
    width: "100%",
    maxWidth: 560,
    alignSelf: "center",
    maxHeight: "100%",
    flexShrink: 1,
  },
  glass: { padding: 16, flexShrink: 1, minHeight: 0 },
  handleArea: {
    height: 44,
    marginTop: -16,
    justifyContent: "center",
    alignItems: "center",
    touchAction: "none",
  },
  edgeHandle: { width: 29, opacity: 1, backgroundColor: c.dark ? "#52525B" : "#bbbbbf" },
  handle: {
    width: 36,
    height: 4,
    borderRadius: 2,
    alignSelf: "center",
    backgroundColor: c.muted,
    opacity: 0.35,
  },
}));
