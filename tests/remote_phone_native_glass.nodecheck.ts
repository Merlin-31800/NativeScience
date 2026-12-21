// @vitest-environment jsdom
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { GlassProvider, Glass } from "../apps/mobile/src/Glass";
import { ThemeProvider, useTheme } from "../apps/mobile/src/Theme";
import {
  MobilePanels,
  Retained,
  type PanelHandle,
} from "../apps/mobile/src/MobilePanels";

const { rn, NativeView, os, listeners, blur, dismiss } = await vi.hoisted(
  async () => {
    const { createRequire } = await import("node:module");
    const { resolve } = await import("node:path");
    const load = createRequire(resolve("apps/mobile/package.json"));
    const React = load("react") as typeof import("react");
    const rn = load("react-native-web");
    const NativeView = React.forwardRef<HTMLElement, any>((props, ref) =>
      React.createElement(
        "div",
        {
          ref,
          "data-surface": props.testID,
          "data-scheme": props.colorScheme,
          "data-interactive": String(props.isInteractive),
          "data-effect": props.glassEffectStyle,
          "data-radius": rn.StyleSheet.flatten(props.style).borderRadius,
        },
        props.children,
      ),
    );
    return {
      rn,
      NativeView,
      os: { OS: "ios", Version: "26.1" },
      listeners: new Map<string, (value: boolean) => void>(),
      blur: vi.fn(() => null),
      dismiss: vi.fn(),
    };
  },
);
vi.mock("../apps/mobile/node_modules/react-native/index.js", () => ({
  ...rn,
  Keyboard: { dismiss },
  BackHandler: { addEventListener: () => ({ remove: vi.fn() }) },
  Platform: os,
  useWindowDimensions: () => ({ width: 390, height: 844 }),
  AccessibilityInfo: {
    isReduceMotionEnabled: async () => false,
    isReduceTransparencyEnabled: async () => false,
    addEventListener: (name: string, callback: (value: boolean) => void) => {
      listeners.set(name, callback);
      return { remove: () => listeners.delete(name) };
    },
  },
}));
vi.mock("../apps/mobile/node_modules/expo-blur", () => ({
  BlurView: blur,
  BlurTargetView: rn.View,
}));
vi.mock("../apps/mobile/node_modules/expo-linear-gradient", () => ({
  LinearGradient: () => null,
}));
vi.mock(
  "../apps/mobile/node_modules/@react-native-masked-view/masked-view",
  () => ({ default: rn.View }),
);
vi.mock("../apps/mobile/node_modules/react-native-svg", () => ({
  default: () => null,
  Path: () => null,
}));
vi.mock("../apps/mobile/src/nativeGlass", () => ({ SystemGlass: NativeView }));

const load = createRequire(resolve("apps/mobile/package.json"));
const {
  act,
  createElement: h,
  createRef,
} = load("react") as typeof import("react");
const { createRoot } = load(
  "react-dom/client",
) as typeof import("react-dom/client");
let root: ReturnType<typeof createRoot>;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  root = createRoot(document.body.appendChild(document.createElement("div")));
});
afterEach(() => {
  act(() => root.unmount());
  document.body.replaceChildren();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
  listeners.clear();
});
it("requires an iOS 26 binary and both Expo capability checks, including beta and missing module fallbacks", async () => {
  const { resolveSystemGlass } = await vi.importActual<
    typeof import("../apps/mobile/src/nativeGlass")
  >("../apps/mobile/src/nativeGlass");
  const api = {
    GlassView: NativeView,
    isLiquidGlassAvailable: vi.fn(() => true),
    isGlassEffectAPIAvailable: vi.fn(() => true),
  };
  const loadModule = vi.fn(() => api);
  for (const [platform, version] of [
    ["android", 36],
    ["web", 26],
    ["ios", "18.6"],
  ] as const)
    expect(resolveSystemGlass(platform, version, loadModule)).toBeNull();
  expect(loadModule).not.toHaveBeenCalled();
  expect(
    resolveSystemGlass("ios", "26.1", () => {
      throw new Error("old native binary");
    }),
  ).toBeNull();
  api.isLiquidGlassAvailable.mockReturnValueOnce(false);
  expect(resolveSystemGlass("ios", "26.2", loadModule)).toBeNull();
  api.isGlassEffectAPIAvailable.mockReturnValueOnce(false);
  expect(resolveSystemGlass("ios", 26, loadModule)).toBeNull();
  expect(resolveSystemGlass("ios", "26.1", loadModule)).toBe(NativeView);
});
const surface = (name: string) =>
  document.querySelector<HTMLElement>('[data-surface="' + name + '"]');
function Toggle() {
  const { toggleTheme } = useTheme();
  return h("button", { onClick: toggleTheme }, "theme");
}
it("renders one native material around each surface, preserves interaction and updates the theme in place", async () => {
  await act(async () =>
    root.render(
      h(
        ThemeProvider,
        {},
        h(
          GlassProvider,
          {},
          h(Glass, { testID: "button" }, h(Toggle)),
          h(Glass, { testID: "composer", variant: "composer" }, h("input")),
          h(Glass, { testID: "panel", variant: "panel" }),
          h(Glass, { testID: "drawer", variant: "drawer" }),
          h(Glass, { testID: "voice", variant: "voice" }),
        ),
      ),
    ),
  );
  for (const name of ["button", "composer", "panel", "drawer", "voice"]) {
    expect(surface(name)?.dataset.effect).toBe("regular");
    expect(surface(name)?.dataset.scheme).toBe("light");
    expect(surface(name)?.dataset.interactive).toBe(String(name === "button"));
  }
  expect(blur).not.toHaveBeenCalled();
  const field = surface("composer")!.querySelector("input")!;
  act(() => field.focus());
  act(() => surface("button")!.querySelector("button")!.click());
  expect(surface("composer")!.dataset.scheme).toBe("dark");
  act(() => listeners.get("reduceMotionChanged")!(true));
  expect(surface("button")!.dataset.interactive).toBe("false");
  act(() => listeners.get("reduceTransparencyChanged")!(true));
  expect(surface("composer")!.dataset.effect).toBe("none");
  expect(blur).not.toHaveBeenCalled();
  act(() => listeners.get("reduceTransparencyChanged")!(false));
  expect(surface("composer")!.dataset.effect).toBe("regular");
  expect(document.activeElement).toBe(field);
});
it("keeps hidden native pages mounted offstage, excludes hit testing and restores content", async () => {
  const render = (active: boolean) =>
    act(async () =>
      root.render(
        h(Retained, { active }, h(Glass, { testID: "kept" }, h("input"))),
      ),
    );
  await render(true);
  const input = document.querySelector("input")!;
  input.value = "draft";
  await render(false);
  const offscreen = input.closest<HTMLElement>('[aria-hidden="true"]')!;
  expect(offscreen).not.toBeNull();
  expect(getComputedStyle(offscreen).opacity).not.toBe("0");
  expect(getComputedStyle(offscreen).pointerEvents).toBe("none");
  // A negative offset would cancel the right panel's own slide-out.
  expect(getComputedStyle(offscreen).transform).toMatch(/^translateX\([1-9]/);
  await render(true);
  expect(input.isConnected).toBe(true);
  expect(input.value).toBe("draft");
  expect(input.closest('[aria-hidden="true"]')).toBeNull();
});
it("slides the drawer without hiding a native material behind a zero-alpha view", async () => {
  const ref = createRef<PanelHandle>(),
    settle = vi.fn();
  await act(async () =>
    root.render(
      h(
        MobilePanels,
        {
          ref,
          enabled: true,
          tools: false,
          onBack: () => false,
          onSettled: settle,
          left: h("button", { id: "left" }),
        },
        h("button", { id: "body" }),
      ),
    ),
  );
  const left = document.querySelector("#left")!;
  const drawer = left.parentElement!;
  expect(drawer.getAttribute("aria-hidden")).toBe("true");
  expect(getComputedStyle(drawer).opacity).not.toBe("0");
  const resting = getComputedStyle(drawer);
  const offset = Number.parseFloat(
    resting.transform.slice("translateX(".length),
  );
  expect(-offset).toBeGreaterThan(Number.parseFloat(resting.width));
  act(() => listeners.get("reduceMotionChanged")!(true));
  act(() => ref.current!.show("left"));
  expect(left.closest('[aria-hidden="true"]')).toBeNull();
  expect(
    document.querySelector("#body")?.closest('[aria-hidden="true"]'),
  ).not.toBeNull();
  act(() => ref.current!.show("center"));
  expect(dismiss).toHaveBeenCalledTimes(2);
  expect(settle.mock.calls).toEqual([["left"], ["center"]]);
  expect(drawer.getAttribute("aria-hidden")).toBe("true");
  expect(getComputedStyle(drawer).opacity).not.toBe("0");
});
