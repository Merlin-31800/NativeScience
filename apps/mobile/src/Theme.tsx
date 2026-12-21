import React, { createContext, useContext, useMemo, useState } from "react";
import { StyleSheet } from "react-native";

export const light = {
  dark: false,
  canvas: "#ffffff",
  ink: "#1a1a1e",
  muted: "#5b5d60",
  subtle: "#8a8d91",
  bubble: "#e4e4e7",
  code: "#f0f2f4",
  codeText: "#3c4043",
  card: "#f7f8fa",
  line: "#e4e4e9",
  live: "#e2ecff",
  liveText: "#1d2b4f",
  send: "#18191b",
  sendText: "#ffffff",
  warning: "#fff4db",
  warningText: "#765315",
  error: "#a6402c",
  link: "#1763c3",
};
export type Palette = typeof light;
export const night: Palette = {
  dark: true,
  canvas: "#181B1A",
  ink: "#fafafa",
  muted: "#a1a5ac",
  subtle: "#969ba4",
  bubble: "#434645",
  code: "#23262c",
  codeText: "#d7dce2",
  card: "#1a1c20",
  line: "#363941",
  live: "#253452",
  liveText: "#bdd4ff",
  send: "#f1f2f4",
  sendText: "#111214",
  warning: "#362c1f",
  warningText: "#ffda9c",
  error: "#ffac96",
  link: "#91bfff",
};

export const ThemeContext = createContext({
  dark: false,
  colors: light,
  toggleTheme: () => {},
});
export function ThemeProvider({ children }: React.PropsWithChildren) {
  const [dark, setDark] = useState(false);
  const value = useMemo(
    () => ({
      dark,
      colors: dark ? night : light,
      toggleTheme: () => setDark((active) => !active),
    }),
    [dark],
  );
  return (
    <ThemeContext.Provider value={value}>{children}</ThemeContext.Provider>
  );
}
export function useTheme() {
  return useContext(ThemeContext);
}

// Cache both sheets once, including for cells in a long conversation.
export function themedStyles<T extends StyleSheet.NamedStyles<T>>(
  factory: (palette: Palette) => T & StyleSheet.NamedStyles<any>,
) {
  const day = StyleSheet.create<T>(factory(light));
  const evening = StyleSheet.create<T>(factory(night));
  return function useThemeStyles() {
    return useTheme().dark ? evening : day;
  };
}
