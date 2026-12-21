import React from "react";
import { useAppFonts } from "./src/Typography";
import { ThemeProvider } from "./src/Theme";
import { GlassProvider } from "./src/Glass";
import { registerRootComponent } from "expo";
import App from "./src/App";
import { Platform } from "react-native";
import Preview from "./src/Preview";
const preview =
  Platform.OS === "web" &&
  typeof window !== "undefined" &&
  window.location.pathname === "/preview";
const Root = preview ? Preview : App;
function MobileRoot() {
  const ready = useAppFonts();
  if (!ready) return null;
  return React.createElement(
    ThemeProvider,
    null,
    React.createElement(GlassProvider, null, React.createElement(Root)),
  );
}
registerRootComponent(MobileRoot);
