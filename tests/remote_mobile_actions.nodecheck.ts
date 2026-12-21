// @vitest-environment jsdom
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { GlassModal } from "../apps/mobile/src/GlassModal";
import { VoiceControls } from "../apps/mobile/src/VoiceControls";
import { Glass, GlassProvider, IconButton } from "../apps/mobile/src/Glass";
import { useReducedMotion } from "../apps/mobile/src/useReducedMotion";

const { rn, accessibility, app, platform } = await vi.hoisted(async () => {
  const { createRequire } = await import("node:module");
  const { resolve } = await import("node:path");
  return {
    rn: createRequire(resolve("apps/mobile/package.json"))("react-native-web"),
    accessibility: {
      isReduceMotionEnabled: vi.fn(async () => true),
      isReduceTransparencyEnabled: vi.fn(async () => false),
      addEventListener: vi.fn(),
    },
    app: { currentState: "active", addEventListener: vi.fn() },
    platform: { OS: "ios" },
  };
});
vi.mock("../apps/mobile/node_modules/react-native/index.js", () => ({
  ...rn,
  Platform: platform,
  AccessibilityInfo: accessibility,
  AppState: app,
  useWindowDimensions: () => ({ width: 390, height: 844 }),
}));
vi.mock("../apps/mobile/node_modules/react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));
vi.mock("../apps/mobile/node_modules/expo-blur", () => ({
  BlurTargetView: rn.View,
  BlurView: () => null,
}));
vi.mock("../apps/mobile/node_modules/expo-linear-gradient", () => ({
  LinearGradient: () => null,
}));
vi.mock(
  "../apps/mobile/node_modules/@react-native-masked-view/masked-view",
  () => ({
    default: rn.View,
  }),
);
vi.mock("../apps/mobile/src/Typography", () => ({ Text: rn.Text }));
vi.mock("../apps/mobile/node_modules/react-native-svg", () => ({
  default: () => null,
  Path: () => null,
  Defs: () => null,
  Stop: () => null,
  Circle: () => null,
  RadialGradient: () => null,
  Rect: () => null,
}));
const load = createRequire(resolve("apps/mobile/package.json"));
const modulePath = load.resolve("expo-speech-recognition");
const savedModule = load.cache[modulePath];
const { act, createElement: h } = load("react") as typeof import("react");
const { createRoot } = load(
  "react-dom/client",
) as typeof import("react-dom/client");
let root: ReturnType<typeof createRoot>;
let setMotion: (value: boolean) => void;
let setTransparency: (value: boolean) => void;
const removeMotion = vi.fn();
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const mount = document.createElement("div");
  document.body.append(mount);
  root = createRoot(mount);
  platform.OS = "ios";
  accessibility.addEventListener.mockImplementation((event, notify) => {
    if (event === "reduceTransparencyChanged") {
      setTransparency = notify;
      return { remove: vi.fn() };
    }
    setMotion = notify;
    return { remove: removeMotion };
  });
});
afterEach(() => {
  act(() => root.unmount());
  if (savedModule) load.cache[modulePath] = savedModule;
  else delete load.cache[modulePath];
  document.body.replaceChildren();
  vi.clearAllMocks();
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("shares one motion subscription and gives live changes precedence over a late initial query", async () => {
  const pending = Promise.withResolvers<boolean>();
  accessibility.isReduceMotionEnabled.mockReturnValueOnce(pending.promise);
  function Consumer() {
    return h("span", {}, useReducedMotion() ? "off" : "on");
  }
  await act(async () => root.render(h("div", {}, h(Consumer), h(Consumer))));
  expect(accessibility.addEventListener).toHaveBeenCalledTimes(1);
  act(() => setMotion(true));
  await act(async () => pending.resolve(false));
  expect(document.body.textContent).toBe("offoff");
  act(() => setMotion(false));
  expect(document.body.textContent).toBe("onon");
  act(() => root.render(null));
  expect(removeMotion).toHaveBeenCalledOnce();
});

it("honors reduced transparency and keeps the control mounted on changes", async () => {
  accessibility.isReduceTransparencyEnabled.mockResolvedValueOnce(true);
  const timing = vi.spyOn(rn.Animated, "timing");
  await act(async () =>
    root.render(
      h(
        GlassProvider,
        {},
        h(
          Glass,
          { variant: "composer" },
          h("input"),
          h(IconButton, { name: "mic", label: "test", onPress: vi.fn() }),
        ),
      ),
    ),
  );
  const button = document.querySelector<HTMLElement>('[aria-label="test"]')!;
  expect(byId("glass-composer").style.backgroundColor).toBe(
    "rgb(255, 255, 255)",
  );
  touch(button, "start", 20, 20);
  touch(button, "end", 20, 20);
  expect(timing).not.toHaveBeenCalled();
  const field = document.querySelector("input")!;
  act(() => field.focus());
  act(() => setTransparency(false));
  expect(byId("glass-composer").style.backgroundColor).toBe("");
  expect(button.isConnected).toBe(true);
  expect(document.activeElement).toBe(field);
});

const byId = (id: string) =>
  document.querySelector<HTMLElement>(`[data-testid="${id}"]`)!;
const click = (id: string) => act(() => byId(id).click());

function touch(target: HTMLElement, phase: string, x: number, y: number) {
  const point = {
    pageX: x,
    pageY: y,
    clientX: x,
    clientY: y,
    identifier: 1,
    target,
  };
  const touches = phase === "end" || phase === "cancel" ? [] : [point];
  const event = Object.assign(
    new Event("touch" + phase, { bubbles: true, cancelable: true }),
    { touches, changedTouches: [point], targetTouches: touches },
  );
  act(() => {
    target.dispatchEvent(event);
  });
}

async function sheet(placement: "models" | "tools" | "more" = "models") {
  const onClose = vi.fn();
  await act(async () =>
    root.render(
      h(GlassModal, {
        placement,
        testID: "sheet",
        closeLabel: "close",
        onClose,
        children: () => h("div", { "data-testid": "content" }),
      }),
    ),
  );
  return onClose;
}

it("drags only from the handle, rolls back on interruption, and dismisses just once", async () => {
  const close = await sheet();
  const drag = (node: HTMLElement, dx: number, dy: number, end = "end") => {
    touch(node, "start", 50, 120);
    touch(node, "move", 50 + dx, 120 + dy);
    touch(node, end, 50 + dx, 120 + dy);
  };
  drag(byId("content"), 0, 360);
  const handle = byId("sheet-handle");
  expect(handle).toBeTruthy();
  const surface = byId("sheet").parentElement!;
  const rest = surface.style.transform;
  touch(handle, "start", 50, 120);
  touch(handle, "move", 50, 194);
  expect(surface.style.transform).not.toBe(rest);
  touch(handle, "end", 50, 194);
  expect(surface.style.transform).toBe(rest);
  drag(handle, 230, 145);
  drag(handle, 0, -120);
  drag(handle, 0, 5);
  drag(handle, 0, 360, "cancel");
  expect(close).not.toHaveBeenCalled();
  drag(handle, 0, 360);
  drag(handle, 0, 360);
  expect(close).toHaveBeenCalledOnce();
});

it("keeps free popovers out of sheet gesture handling", async () => {
  await sheet("more");
  expect(byId("sheet-handle")).toBeNull();
});

it("returns focus to the opener and dismisses only the top sheet on Escape", async () => {
  platform.OS = "web";
  const { MobilePanels } = await import("../apps/mobile/src/MobilePanels");
  const back = vi.fn(() => true);
  const close = vi.fn();
  const render = (open: boolean) =>
    root.render(
      h(
        MobilePanels,
        {
          ref: null,
          enabled: true,
          tools: false,
          onBack: back,
          onSettled: vi.fn(),
          left: null,
          right: null,
        },
        h("button", { "data-testid": "open" }),
        open &&
          h(GlassModal, {
            placement: "tools",
            testID: "top",
            closeLabel: "close",
            onClose: () => {
              close();
              render(false);
            },
            children: () => null,
          }),
      ),
    );
  await act(async () => render(false));
  const button = byId("open");
  act(() => button.focus());
  await act(async () => render(true));
  expect(document.activeElement).not.toBe(button);
  for (const type of ["keydown", "keyup"]) {
    act(() => {
      document.dispatchEvent(
        new KeyboardEvent(type, { key: "Escape", bubbles: true }),
      );
    });
  }
  expect(back).not.toHaveBeenCalled();
  expect(close).toHaveBeenCalledOnce();
  expect(document.activeElement).toBe(button);
});

it("uses 220ms transitions and turns movement off immediately when requested", async () => {
  accessibility.isReduceMotionEnabled.mockResolvedValueOnce(false);
  function Host() {
    useReducedMotion();
    return null;
  }
  await act(async () => root.render(h(Host)));
  const timing = vi.spyOn(rn.Animated, "timing");
  const close = await sheet("tools");
  expect(timing).toHaveBeenCalledWith(
    expect.anything(),
    expect.objectContaining({ duration: 220 }),
  );
  act(() => setMotion(true));
  act(() =>
    document.querySelector<HTMLElement>('[aria-label="close"]')!.click(),
  );
  expect(close).toHaveBeenCalledOnce();
});

async function voice(
  options: { web?: boolean; panel?: boolean; preview?: boolean } = {},
) {
  platform.OS = options.web ? "web" : "ios";
  const permission = Promise.withResolvers<{ granted: boolean }>();
  const events = new Map<string, (value?: object) => void>();
  const speech = {
    isRecognitionAvailable: () => true,
    requestPermissionsAsync: vi.fn(() => permission.promise),
    addListener(name: string, fn: (value?: object) => void) {
      events.set(name, fn);
      return { remove: () => events.delete(name) };
    },
    start: vi.fn(),
    stop: vi.fn(),
    abort: vi.fn(),
  };
  // The recognizer is loaded lazily through CommonJS on an explicit press.
  load.cache[modulePath] = {
    loaded: true,
    exports: { ExpoSpeechRecognitionModule: speech },
  } as NodeJS.Module;
  let lifecycle: (state: string) => void;
  app.addEventListener.mockImplementation((_, notify) => {
    lifecycle = notify;
    return { remove: vi.fn() };
  });
  const insert = vi.fn();
  const render = (key: string) =>
    root.render(
      h(VoiceControls, { key, onTranscript: insert, preview: options.preview }),
    );
  await act(async () => render("first"));
  if (options.panel) click("voice-live");
  const id = options.panel ? "voice-panel-mic" : "voice-mic";
  return {
    press: () => click(id),
    label: () => byId(id)?.getAttribute("aria-label"),
    grant: (granted: boolean) =>
      act(async () => permission.resolve({ granted })),
    background: () => act(() => lifecycle("background")),
    switchSession: () => act(() => render("next")),
    emit: (name: string, value?: object) =>
      act(() => events.get(name)?.(value)),
    speech,
    insert,
    events,
  };
}
const transcript = { isFinal: true, results: [{ transcript: "草稿" }] };

it("never requests permission or starts speech in preview", async () => {
  const v = await voice({ preview: true });
  v.press();
  expect(byId("voice-panel")).toBeTruthy();
  expect(byId("voice-panel-mic")).toBeNull();
  expect(v.speech.requestPermissionsAsync).not.toHaveBeenCalled();
  expect(v.speech.start).not.toHaveBeenCalled();
});

it("accepts a synchronous final result on web without starting any default animation", async () => {
  const loop = vi.spyOn(rn.Animated, "loop");
  const v = await voice({ web: true });
  v.speech.start.mockImplementation(() => v.events.get("result")?.(transcript));
  v.press();
  expect(v.insert.mock.calls).toEqual([["草稿"]]);
  expect(loop).not.toHaveBeenCalled();
});

it.each(["listening", "finishing"])(
  "releases speech on background during %s, invalidating partial and delayed results",
  async (phase) => {
    const v = await voice();
    v.press();
    await v.grant(true);
    v.emit("start");
    v.emit("result", { ...transcript, isFinal: false });
    const result = v.events.get("result")!;
    vi.useFakeTimers();
    if (phase === "finishing") v.press();
    v.background();
    act(() => {
      result(transcript);
      vi.advanceTimersByTime(5000);
    });
    expect(v.speech.abort).toHaveBeenCalledOnce();
    expect(v.events.size).toBe(0);
    expect(v.label()).toBe("语音听写");
    expect(v.insert).not.toHaveBeenCalled();
    expect(byId("voice-panel")).toBeNull();
  },
);

it("waits for both permission and recognition start, then flushes exactly one final result", async () => {
  const v = await voice();
  v.press();
  expect(v.label()).toBe("取消听写");
  expect(v.speech.start).not.toHaveBeenCalled();
  await v.grant(true);
  expect(v.speech.start).toHaveBeenCalledOnce();
  expect(v.label()).toBe("取消听写");
  v.emit("start");
  expect(v.label()).toBe("停止听写");
  v.emit("result", { ...transcript, isFinal: false });
  expect(v.insert).not.toHaveBeenCalled();
  v.press();
  expect(v.speech.stop).toHaveBeenCalledOnce();
  const result = v.events.get("result")!;
  v.emit("result", transcript);
  act(() => result(transcript));
  expect(v.events.size).toBe(0);
  expect(v.insert.mock.calls).toEqual([["草稿"]]);
});

it("does not start or report listening while awaiting permission or on denial", async () => {
  const v = await voice({ panel: true });
  v.press();
  expect(document.body.textContent).toContain("正在准备听写");
  expect(document.body.textContent).not.toContain("正在聆听");
  await v.grant(false);
  expect(document.body.textContent).toContain("请在系统设置中允许使用麦克风");
  expect(v.speech.start).not.toHaveBeenCalled();
  expect(v.insert).not.toHaveBeenCalled();
});

it.each(["background", "cancel"])(
  "ignores a late permission grant after %s",
  async (action) => {
    const v = await voice();
    v.press();
    if (action === "cancel") v.press();
    else v.background();
    await v.grant(true);
    expect(v.speech.start).not.toHaveBeenCalled();
    expect(v.label()).toBe("语音听写");
  },
);

it.each(["background", "switch", "cancel"])(
  "discards late recognizer events after %s while waiting for start",
  async (action) => {
    const v = await voice();
    v.press();
    await v.grant(true);
    const result = v.events.get("result")!;
    const start = v.events.get("start")!;
    if (action === "cancel") v.press();
    else if (action === "background") v.background();
    else v.switchSession();
    expect(v.speech.abort).toHaveBeenCalledOnce();
    expect(v.events.size).toBe(0);
    act(() => {
      start();
      result(transcript);
    });
    expect(v.insert).not.toHaveBeenCalled();
    expect(v.label()).toBe("语音听写");
  },
);

it("keeps interim text out of live announcements and requires explicit insertion in the voice panel", async () => {
  const v = await voice({ web: true, panel: true });
  expect(v.speech.start).not.toHaveBeenCalled();
  v.press();
  expect(v.speech.requestPermissionsAsync).not.toHaveBeenCalled();
  v.emit("start");
  v.emit("result", { ...transcript, isFinal: false });
  expect(document.body.textContent).toContain("草稿");
  expect(
    [...document.querySelectorAll('[aria-live="polite"]')].some(
      (node) => node.textContent === "草稿",
    ),
  ).toBe(false);
  v.emit("result", transcript);
  expect(v.insert).not.toHaveBeenCalled();
  const insert = [
    ...document.querySelectorAll<HTMLElement>('[role="button"]'),
  ].find((node) => node.textContent === "写入草稿")!;
  act(() => insert.click());
  expect(v.insert.mock.calls).toEqual([["草稿"]]);
});
