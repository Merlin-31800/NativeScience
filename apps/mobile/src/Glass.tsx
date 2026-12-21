import React, {
  createContext,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  AccessibilityInfo,
  Animated,
  Easing,
  Platform,
  Pressable,
  StyleSheet,
  View,
  type StyleProp,
  type ViewProps,
  type ViewStyle,
} from "react-native";
import { BlurTargetView, BlurView } from "expo-blur";
import { LinearGradient } from "expo-linear-gradient";
import MaskedView from "@react-native-masked-view/masked-view";
import { useTheme } from "./Theme";
import { useReducedMotion } from "./useReducedMotion";
import { SystemGlass } from "./nativeGlass";
import Svg, { Path } from "react-native-svg";

const web = Platform.OS === "web";
const android = Platform.OS === "android";
const ease = Easing.bezier(0.22, 1, 0.36, 1);
const LiquidGlass = SystemGlass
  ? Animated.createAnimatedComponent(SystemGlass)
  : null;

type GlassEnvironment = {
  dark: boolean;
  solid: boolean;
  target?: React.RefObject<View | null>;
};
const GlassContext = createContext<GlassEnvironment>({
  dark: false,
  solid: false,
});

function useSolidSurfaces() {
  const [solid, setSolid] = useState(!!LiquidGlass);
  useEffect(() => {
    if (web) {
      const media = window.matchMedia?.(
        "(prefers-reduced-transparency: reduce), (prefers-contrast: more), (forced-colors: active)",
      );
      if (!media) return;
      const update = () => setSolid(media.matches);
      update();
      media.addEventListener?.("change", update);
      return () => media.removeEventListener?.("change", update);
    }
    let awaitingInitial = true;
    const events = AccessibilityInfo.addEventListener(
      android ? "highTextContrastChanged" : "reduceTransparencyChanged",
      (value) => {
        awaitingInitial = false;
        setSolid(value);
      },
    );
    const query = android
      ? AccessibilityInfo.isHighTextContrastEnabled()
      : AccessibilityInfo.isReduceTransparencyEnabled();
    void query.then(
      (value) => {
        if (awaitingInitial) setSolid(value);
      },
      () => {},
    );
    return () => {
      awaitingInitial = false;
      events?.remove();
    };
  }, []);
  return solid;
}

export function GlassProvider({ children }: React.PropsWithChildren) {
  const { dark } = useTheme();
  const solid = useSolidSurfaces();
  const target = useRef<View>(null);
  const value = useMemo(() => ({ dark, solid, target }), [dark, solid]);
  return (
    <GlassContext.Provider value={value}>{children}</GlassContext.Provider>
  );
}

// Mount the scrolling content first. All sibling glass surfaces can then share
// one Android capture target without sampling themselves recursively.
export function GlassBackdrop(props: ViewProps) {
  const { target } = useContext(GlassContext);
  return android && target ? (
    <BlurTargetView {...props} ref={target} collapsable={false} />
  ) : (
    <View {...props} />
  );
}

const icons = {
  copy: "M9 9h12v12H9zM5 15H3V3h12v2",
  panel: "M3 5h18v14H3zM15 5v14",
  history: "M3 5v6h6M3 11a9 9 0 1 1 2 7M12 7v5l3 2",
  clock: "M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0M12 6v6l4 2",
  settings:
    "M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8M9 4l1-2h4l1 2 3 2 2 .1 2 4-1.6 1v3l1 1-2 4h-2l-3 1-1 2h-4l-1-2-3-1H4l-2-4 1-1v-3L2 10l2-4h2z",
  file: "M5 3h9l5 5v13H5zM14 3v6h5M9 13h6M9 17h4",
  read: "M2 12Q12 -2 22 12Q12 26 2 12ZM15 12a3 3 0 1 1-6 0 3 3 0 1 1 6 0",
  edit: "M4 16 16 4l4 4L8 20H4zM13 7l4 4",
  terminal: "M4 5h16v14H4zM7 9l3 3-3 3M13 15h4",
  search: "M16.5 10a6.5 6.5 0 1 1-13 0 6.5 6.5 0 0 1 13 0ZM15 15l6 6",
  tool: "M4 8h7M16 8h4M4 16h3M12 16h8M11 6h5v4h-5zM7 14h5v4H7z",
  right: "M9 6l6 6-6 6",
  tick: "M4 12l5 5L20 6",
  tree: "M5 4v13h5M5 8h5M11 5h9v6h-9zM11 14h9v6h-9z",
  shield: "M12 2.5 20 6v5c0 5-3 8.5-8 10.5C7 19.5 4 16 4 11V6Z",
  sun: "M12 2v2M12 20v2M2 12h2M20 12h2M5 5l1.4 1.4M17.6 17.6L19 19M5 19l1.4-1.4M17.6 6.4L19 5M17 12a5 5 0 1 1-10 0 5 5 0 1 1 10 0",
  moon: "M21 13A9 9 0 1 1 11 3a7 7 0 0 0 10 10Z",
  menu: "M3 8.5h18M3 15.5h18",
  write:
    "M12 4H9a7 7 0 0 0-7 7v3a7 7 0 0 0 7 7h5a7 7 0 0 0 7-7v-1 M11 9l7-7a2.1 2.1 0 0 1 3 3l-7 7-4 1z",
  refresh: "M20 11a8 8 0 1 0-2 6M20 4v7h-7",
  model: "M12 2v20M2 12h20M5 5l14 14M5 19 19 5M8 3l8 18M3 16l18-8M3 8l18 8M8 21l8-18",
  more: "M4 12h.1M12 12h.1M20 12h.1",
  plus: "M3 12h18M12 3v18",
  clip: "M20.5 11.5 12 20a6 6 0 0 1-8.5-8.5l9.3-9.3a4 4 0 0 1 5.7 5.7l-9.3 9.3a2 2 0 1 1-2.8-2.8l8.2-8.2",
  queue: "M3 5h17M3 11h9M3 17h6M18 12v10M13 17h10",
  expand: "M14 4h6v6M20 4l-6 6M10 20H4v-6M4 20l6-6",
  collapse: "M20 10h-6V4m0 6 6-6M4 14h6v6m0-6-6 6",
  mic: "M9 5a3 3 0 0 1 6 0v6a3 3 0 0 1-6 0ZM5 10v1a7 7 0 0 0 14 0v-1M12 18v4",
  wave: "M6 10v4M10 6v12M14 8v8M18 10v4",
  send: "M12 21V3M4 11l8-8 8 8",
  down: "M12 3v18m-8-8 8 8 8-8",
  close: "M6 6l12 12m0-12L6 18",
  caret: "M6 9l6 6 6-6",
  folder: "M3 5h7l2 2h9v12H3Z",
  changes:
    "M6 3v12m12-6c0 5-3 8-8 8M6 21a3 3 0 1 0 0-6 3 3 0 0 0 0 6M18 9a3 3 0 1 0 0-6 3 3 0 0 0 0 6",
  stop: "M7 7h10v10H7z",
};
type IconProps = {
  name: keyof typeof icons;
  size?: number;
  color?: string;
};
export function Icon({ name, size = 23, color }: IconProps) {
  const { dark } = useContext(GlassContext);
  const ink = color ?? (dark ? "#f1f2f4" : "#161616");
  return (
    <Svg width={size} height={size} viewBox="0 0 24 24" accessible={false}>
      <Path
        d={icons[name]}
        fill={name === "stop" ? ink : "none"}
        stroke={ink}
        strokeLinecap="round"
        strokeLinejoin="round"
        strokeWidth={name === "more" ? 3 : name === "wave" ? 2.2 : 1.7}
      />
    </Svg>
  );
}

export function IconButton({
  label,
  onPress,
  disabled,
  style,
  ...icon
}: IconProps & {
  label: string;
  onPress(): void;
  disabled?: boolean;
  style?: StyleProp<ViewStyle>;
}) {
  const scale = useRef(new Animated.Value(1)).current;
  const reduced = useReducedMotion();
  useEffect(() => {
    if (reduced) scale.setValue(1);
    return () => scale.stopAnimation();
  }, [reduced, scale]);
  const press = (down: boolean) => {
    if (reduced) return;
    Animated.timing(scale, {
      toValue: down ? 0.92 : 1,
      duration: down ? 120 : 150,
      easing: ease,
      useNativeDriver: !web,
    }).start();
  };
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      disabled={disabled}
      onPress={onPress}
      onPressIn={() => press(true)}
      onPressOut={() => press(false)}
      style={({ pressed }) => [
        s.touch,
        style,
        pressed && s.pressed,
        disabled && s.disabled,
      ]}
    >
      <Animated.View style={{ transform: [{ scale }] }}>
        <Icon {...icon} />
      </Animated.View>
    </Pressable>
  );
}

type Variant = "button" | "composer" | "panel" | "drawer" | "voice";
const frost = {
  voice: { blur: 24, saturation: 0 },
  button: { blur: 22, saturation: 180 },
  composer: { blur: 26, saturation: 190 },
  panel: { blur: 28, saturation: 190 },
  drawer: { blur: 28, saturation: 180 },
};

const shadows = {
  light: {
    button: "0 6px 20px rgba(0,0,0,0.08), 0 1px 3px rgba(0,0,0,0.05)",
    surface: "0 8px 28px rgba(0,0,0,0.08), 0 1.5px 4px rgba(0,0,0,0.04)",
    drawer: "12px 0 40px rgba(0,0,0,0.14)",
    buttonHighlight: "inset 0 1px 1.5px rgba(255,255,255,0.96)",
    highlight: "inset 0 1px 1.5px rgba(255,255,255,0.95)",
  },
  dark: {
    button: "0 8px 24px rgba(0,0,0,0.50)",
    surface: "0 12px 32px rgba(0,0,0,0.55)",
    drawer: "12px 0 40px rgba(0,0,0,0.45)",
    buttonHighlight: "inset 0 1px 1px rgba(255,255,255,0.18)",
    highlight: "inset 0 1px 1px rgba(255,255,255,0.16)",
  },
};

function NativeBlur({ radius }: { radius: number }) {
  const { dark, target } = useContext(GlassContext);
  return (
    <BlurView
      style={StyleSheet.absoluteFill}
      tint={
        dark ? "systemUltraThinMaterialDark" : "systemUltraThinMaterialLight"
      }
      intensity={radius * 3}
      blurMethod={android && target ? "dimezisBlurView" : "none"}
      blurTarget={android ? target : undefined}
      // RenderScript on older Android releases only accepts radii up to 25.
      blurReductionFactor={android && Number(Platform.Version) < 31 ? 3.5 : 3}
    />
  );
}

function webFilter(blur: number, saturation?: number) {
  const filter = `blur(${blur}px)${saturation ? ` saturate(${saturation}%)` : ""}`;
  return {
    backdropFilter: filter,
    WebkitBackdropFilter: filter,
  };
}

export function Glass({
  children,
  style,
  testID,
  variant = "button",
  focused = false,
  edge = false,
  toolbar = false,
  multiline = false,
}: React.PropsWithChildren<{
  style?: StyleProp<ViewStyle>;
  testID?: string;
  variant?: Variant;
  multiline?: boolean;
  focused?: boolean;
  edge?: boolean;
  toolbar?: boolean;
}>) {
  const { dark, solid } = useContext(GlassContext);
  const reduced = useReducedMotion();
  const { blur, saturation } = frost[variant];
  const theme = dark ? shadows.dark : shadows.light;
  const panel = variant !== "button" && variant !== "composer";
  const highlight =
    variant === "button" ? theme.buttonHighlight : theme.highlight;
  const shadow =
    variant === "button"
      ? theme.button
      : variant === "drawer"
        ? theme.drawer
        : theme.surface;
  const radius = useRef(new Animated.Value(multiline ? 28 : 30)).current;
  useEffect(() => {
    if (variant !== "composer") return;
    if (reduced) {
      radius.setValue(multiline ? 28 : 30);
      return;
    }
    const transition = Animated.timing(radius, {
      toValue: multiline ? 28 : 30,
      duration: 180,
      easing: Easing.ease,
      useNativeDriver: false,
    });
    transition.start();
    return () => transition.stop();
  }, [multiline, radius, variant, reduced]);

  const layout = StyleSheet.flatten(style);
  const shape = {
    borderRadius:
      variant === "composer"
        ? toolbar
          ? 15
          : radius
        : (layout?.borderRadius ?? (variant === "drawer" ? 0 : 28)),
    borderTopLeftRadius: layout?.borderTopLeftRadius,
    borderTopRightRadius: layout?.borderTopRightRadius,
    borderBottomLeftRadius: layout?.borderBottomLeftRadius,
    borderBottomRightRadius: layout?.borderBottomRightRadius,
  };
  const border = {
    borderWidth: 0.5,
    borderColor: dark ? "rgba(255,255,255,0.08)" : "rgba(0,0,0,0.06)",
  };
  if (edge && Platform.OS === "web") {
    return (
      <View testID={testID} style={[style, { backgroundColor: dark ? "#181B1A" : "#fff" }]}>
        {children}
      </View>
    );
  }
  if (LiquidGlass) {
    // Keep the native contentView and its input mounted across preference
    // changes. UIKit supplies refraction, edge highlights and touch feedback.
    return (
      <LiquidGlass
        testID={testID}
        glassEffectStyle={solid ? "none" : "regular"}
        colorScheme={dark ? "dark" : "light"}
        isInteractive={variant === "button" && !solid && !reduced}
        style={[
          !panel && s.row,
          style,
          shape,
          solid && {
            ...border,
            backgroundColor: dark ? "#1a1c20" : "#ffffff",
            boxShadow: shadow,
          },
        ]}
      >
        {children}
      </LiquidGlass>
    );
  }
  const backgroundColor =
    variant === "voice"
      ? "transparent"
      : dark
        ? panel
          ? "rgba(20,23,22,0.96)"
          : "rgba(30,33,32,0.87)"
        : panel
          ? "rgba(250,250,250,0.96)"
          : "rgba(250,250,250,0.88)";
  return (
    <View testID={testID} style={[!panel && s.row, style]}>
      <Animated.View
        pointerEvents="none"
        testID={`glass-${variant}`}
        style={[
          StyleSheet.absoluteFill,
          shape,
          solid
            ? {
                ...border,
                backgroundColor: dark ? "#1a1c20" : "#ffffff",
                boxShadow: shadow,
              }
            : web
              ? {
                  ...webFilter(blur, saturation),
                  backgroundColor,
                  ...(variant !== "voice" && border),
                  ...(variant === "voice"
                    ? { boxShadow: shadow }
                    : {
                        backgroundImage:
                          variant === "composer" || variant === "drawer"
                            ? "linear-gradient(160deg, rgba(255,255,255,.006), transparent 55%)"
                            : dark
                              ? "linear-gradient(155deg, rgba(192,215,255,.16), rgba(156,173,215,.02) 42%, rgba(155,192,239,.07) 85%, rgba(232,246,255,.13))"
                              : "linear-gradient(150deg, rgba(255,255,255,.82), rgba(229,241,253,.17) 44%, rgba(189,212,243,.15) 75%, rgba(255,255,255,.66))",
                        ...(variant === "composer" && !reduced
                          ? {
                              transitionProperty: "border-color",
                              transitionDuration: "200ms",
                              transitionTimingFunction: "ease-in-out",
                            }
                          : {}),
                        borderColor: focused
                          ? dark
                            ? "rgba(250,250,250,.12)"
                            : "rgba(26,26,30,.18)"
                          : variant === "composer"
                            ? dark
                              ? "rgba(250,250,250,.055)"
                              : "rgba(26,26,30,.08)"
                            : dark
                              ? "rgba(210,228,255,.20)"
                              : "rgba(160,181,208,.34)",
                        boxShadow:
                          variant === "composer" || variant === "drawer"
                            ? "0 1px 4px rgba(0,0,0,.045), inset 0 1px rgba(255,255,255,.035)"
                            : shadow +
                              ", " +
                              highlight +
                              (dark
                                ? ", inset 1px 1px 2px rgba(238,246,255,.18), inset -1px -2px 3px rgba(170,201,255,.10)"
                                : ", inset 2px 2px 3px rgba(255,255,255,.98), inset -1px -2px 3px rgba(145,170,207,.19), inset 0 -1px 1px white"),
                      }),
                }
              : { boxShadow: shadow },
        ]}
      >
        {!web && !solid && (
          <Animated.View style={[StyleSheet.absoluteFill, shape, s.clip]}>
            <NativeBlur radius={blur} />
            {/* The native effect already includes a tint. Layer a lighter wash on top. */}
            <View
              style={[
                StyleSheet.absoluteFill,
                dark ? s.darkWash : s.lightWash,
                panel && (dark ? s.darkPanel : s.lightPanel),
                variant === "voice" && { backgroundColor: "transparent" },
              ]}
            />
            <Animated.View
              style={[
                StyleSheet.absoluteFill,
                shape,
                border,
                { boxShadow: highlight },
              ]}
            />
          </Animated.View>
        )}
      </Animated.View>
      {children}
    </View>
  );
}

export function GlassScrim({
  edge,
  style,
}: {
  edge: "top" | "bottom";
  style?: StyleProp<ViewStyle>;
}) {
  const { dark, solid } = useContext(GlassContext);
  const rgb = dark ? "17,18,20" : "255,255,255";
  const tint = (opacity: number) => `rgba(${rgb},${opacity})`;
  const top = edge === "top";
  const mask = "linear-gradient(to bottom, black 55%, transparent 100%)";
  const webStyle = top
    ? {
        ...webFilter(12),
        maskImage: mask,
        WebkitMaskImage: mask,
        backgroundImage: `linear-gradient(to bottom, ${tint(1)}, ${tint(0.82)} 48%, ${tint(0.3)} 78%, ${tint(0)})`,
      }
    : {
        backgroundImage: `linear-gradient(to top, ${tint(1)}, ${tint(0.75)} 55%, ${tint(0)})`,
      };

  return (
    <View
      testID={`glass-scrim-${edge}`}
      pointerEvents="none"
      style={[
        s.scrim,
        top ? s.top : s.bottom,
        solid
          ? { backgroundColor: tint(1), maxHeight: top ? 52 : 44 }
          : web && (webStyle as ViewStyle),
        style,
      ]}
    >
      {!web &&
        !solid &&
        (top ? (
          <MaskedView
            style={StyleSheet.absoluteFill}
            maskElement={
              <LinearGradient
                style={StyleSheet.absoluteFill}
                colors={["black", "black", "transparent"]}
                locations={[0, 0.55, 1]}
              />
            }
          >
            <NativeBlur radius={12} />
            <LinearGradient
              style={StyleSheet.absoluteFill}
              colors={[tint(1), tint(0.82), tint(0.3), tint(0)]}
              locations={[0, 0.48, 0.78, 1]}
            />
          </MaskedView>
        ) : (
          <LinearGradient
            style={StyleSheet.absoluteFill}
            colors={[tint(0), tint(0.75), tint(1)]}
            locations={[0, 0.45, 1]}
          />
        ))}
    </View>
  );
}

const s = StyleSheet.create({
  row: { flexDirection: "row", alignItems: "center" },
  clip: { overflow: "hidden" },
  touch: {
    width: 44,
    height: 44,
    borderRadius: 22,
    alignItems: "center",
    justifyContent: "center",
  },
  pressed: { backgroundColor: "rgba(128,128,128,0.14)" },
  disabled: { opacity: 0.42 },
  lightWash: { backgroundColor: "rgba(255,255,255,0.36)" },
  darkWash: { backgroundColor: "rgba(34,36,42,0.32)" },
  lightPanel: { backgroundColor: "rgba(255,255,255,0.54)" },
  darkPanel: { backgroundColor: "rgba(30,32,38,0.56)" },
  scrim: { position: "absolute", left: 0, right: 0 },
  top: { top: 0, height: 118 },
  bottom: { bottom: 0, height: 126 },
});
