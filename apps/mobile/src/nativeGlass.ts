import { Platform } from "react-native";

type GlassModule = Pick<
  typeof import("expo-glass-effect"),
  "GlassView" | "isLiquidGlassAvailable" | "isGlassEffectAPIAvailable"
>;

// A build made with an older SDK or compatibility mode can run on iOS 26.
// Some iOS 26 betas also lack the UIGlassEffect initializer.
export function resolveSystemGlass(
  os: string,
  version: string | number,
  load: () => GlassModule,
) {
  if (os !== "ios" || !(Number.parseInt(String(version), 10) >= 26))
    return null;
  try {
    const kit = load();
    return kit.isLiquidGlassAvailable() && kit.isGlassEffectAPIAvailable()
      ? kit.GlassView
      : null;
  } catch {
    // An older installed binary may have received JS without this native module.
    return null;
  }
}

export const SystemGlass = resolveSystemGlass(
  Platform.OS,
  Platform.Version,
  () => require("expo-glass-effect"),
);
