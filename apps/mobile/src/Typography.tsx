import React, { forwardRef } from "react";
import { useFonts } from "expo-font";
import { useTheme } from "./Theme";
import {
  Platform,
  StyleSheet,
  Text as NativeText,
  TextInput as NativeInput,
  type TextProps,
  type TextInputProps,
  type TextStyle,
} from "react-native";

// Use the desktop variable font on web. Android and iOS resolve each weight
// by its Expo family name and use their installed CJK fonts for Chinese.
const fonts: Record<string, number> =
  Platform.OS === "web"
    ? {
        "Inter Variable": require("../../../src/renderer/src/assets/fonts/inter-latin-wght-normal-Dx4kXJAl.woff2"),
      }
    : {
        Inter_400Regular: require("@expo-google-fonts/inter/400Regular/Inter_400Regular.ttf"),
        Inter_500Medium: require("@expo-google-fonts/inter/500Medium/Inter_500Medium.ttf"),
        Inter_600SemiBold: require("@expo-google-fonts/inter/600SemiBold/Inter_600SemiBold.ttf"),
        Inter_700Bold: require("@expo-google-fonts/inter/700Bold/Inter_700Bold.ttf"),
      };
const webFamily =
  '"Inter Variable", "Microsoft YaHei UI", "Microsoft YaHei", "PingFang SC", "Noto Sans SC", "MiSans", sans-serif';

export function useAppFonts() {
  const [ready, error] = useFonts(fonts);
  return ready || !!error;
}

export function typography(weight: TextStyle["fontWeight"] = "400"): TextStyle {
  const value = weight === "bold" ? 700 : Number(weight);
  const family =
    value >= 700
      ? "Inter_700Bold"
      : value >= 600
        ? "Inter_600SemiBold"
        : value >= 500
          ? "Inter_500Medium"
          : "Inter_400Regular";
  return { fontFamily: Platform.OS === "web" ? webFamily : family };
}

export const Text = forwardRef<NativeText, TextProps>(function Text(
  { style, ...props },
  ref,
) {
  return (
    <NativeText
      {...props}
      ref={ref}
      style={[typography(StyleSheet.flatten(style)?.fontWeight), style]}
    />
  );
});

export type TextInput = NativeInput;
export const TextInput = forwardRef<NativeInput, TextInputProps>(
  function TextInput({ style, ...props }, ref) {
    const { colors } = useTheme();
    return (
      <NativeInput
        {...props}
        ref={ref}
        style={[
          typography(StyleSheet.flatten(style)?.fontWeight),
          Platform.OS === "web" && {
            outlineColor: colors.link,
            outlineWidth: 1,
          },
          style,
        ]}
      />
    );
  },
);
