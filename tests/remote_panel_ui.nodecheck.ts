// @vitest-environment jsdom
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import {
  MobilePanels,
  HorizontalScroll,
  type PanelHandle,
} from "../apps/mobile/src/MobilePanels";
import { WorkspaceDrawer } from "../apps/mobile/src/WorkspaceDrawer";
import { Conversation } from "../apps/mobile/src/Conversation";

const rn = await vi.hoisted(async () => {
  const { createRequire } = await import("node:module");
  const { resolve } = await import("node:path");
  return createRequire(resolve("apps/mobile/package.json"))("react-native-web");
});
vi.mock("../apps/mobile/node_modules/react-native/index.js", () => ({
  ...rn,
  useWindowDimensions: () => ({
    width: 390,
    height: 844,
    scale: 1,
    fontScale: 1,
  }),
}));
// Native-only material and font imports are unrelated to touch dispatch.
vi.mock("../apps/mobile/node_modules/react-native-svg",()=>({default:()=>null,Path:()=>null}));
vi.mock("../apps/mobile/src/Glass", () => ({
  Glass: rn.View,
  GlassBackdrop: rn.View,
  GlassScrim: () => null,
  Icon: () => null,
  IconButton: () => null,
}));
vi.mock("../apps/mobile/src/Typography", () => ({
  Text: rn.Text,
  TextInput: rn.TextInput,
}));
vi.mock("../apps/mobile/src/MessageContent", () => ({
  MessageContent: () => null,
  ApprovalCard: () => null,
}));
vi.mock("../apps/mobile/src/VoiceControls", () => ({
  VoiceControls: () => null,
}));
vi.mock("../apps/mobile/src/ModelSelector", () => ({
  ModelSelector: () => null,
}));
vi.mock("../apps/mobile/node_modules/react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));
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
afterEach(() => {
  act(() => root.unmount());
  document.body.replaceChildren();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function setup(chat = false) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const onSettled = vi.fn(),
    choose = vi.fn(),
    create = vi.fn();
  const ref = createRef<PanelHandle>();
  const mount = document.createElement("div");
  document.body.append(mount);
  root = createRoot(mount);
  const ws = { name: "first", path: "/work", id: "a" };
  await act(async () =>
    root.render(
      h(
        MobilePanels,
        {
          ref,
          onSettled,
          onBack: () => false,
          enabled: true,
          tools: true,
          left: h(WorkspaceDrawer, {
            active: true,
            workspace: ws,
            hostName: "host",
            recent: [ws],
            choose,
            create,
            settings: vi.fn(),
            more: vi.fn(),
            workspaces: vi.fn(),
            close: vi.fn(),
            list: {
              sessions: [],
              query: "",
              setQuery: vi.fn(),
              online: true,
              loading: false,
              hostId: "host",
              open: vi.fn(),
            },
          }),
          right: h("button", { id: "right" }),
        },
        h("button", { id: "center" }),
        chat &&
          h(Conversation, {
            messages: [],
            status: "idle",
            online: true,
            approvals: [],
            draft: "first\nsecond\nthird",
            setDraft: vi.fn(),
            send: vi.fn(),
            stop: vi.fn(),
            respond: vi.fn(),
            selectModel: vi.fn(),
          }),
        h(HorizontalScroll, {}, h("div", { id: "table" })),
      ),
    ),
  );
  function touch(
    target: Element,
    phase: "start" | "move" | "end" | "cancel",
    x: number,
    y = 160,
  ) {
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
  const center = mount.querySelector("#center")!;
  const right = mount.querySelector("#right")!;
  const table = mount.querySelector("#table")!;
  const plus = mount.querySelector('[data-testid="quick-create"]')!;
  return {
    center,
    right,
    table,
    ref,
    touch,
    onSettled,
    plus,
    choose,
    create,
    ws,
  };
}
it("keeps composer and drawer search focused during layout-induced history scrolling", async () => {
  const { ref } = await setup(true);
  const history = document.querySelector(
    '[data-testid="conversation-history"]',
  )!;
  const field = document.querySelector("textarea")!;
  for (const panel of ["center","left"]) {
    if(panel==="left"){
      act(()=>ref.current!.show("left"));
      act(()=>[...document.querySelectorAll<HTMLElement>('[role="button"]')].find(el=>el.textContent==="搜索")!.click());
    }
    const target=panel==="left"?document.querySelector<HTMLInputElement>('[aria-label="搜索会话"]')!:field;
    act(() => target.focus());
    expect(document.activeElement).toBe(target);
    act(() => {
      history.dispatchEvent(new Event("scroll"));
    });
    expect(document.activeElement).toBe(target);
  }
});
it("responds to touch from either edge, retains the same center node, excludes mouse and horizontal scrolling", async () => {
  const { center, right, table, touch, onSettled, ref } = await setup();
  expect(document.documentElement.style.overscrollBehaviorX).toBe("none");
  const swipe = (node: Element, x: number, to: number) => {
    touch(node, "start", x);
    touch(node, "move", to);
    touch(node, "end", to);
  };
  expect(right.closest('[aria-hidden="true"]')).not.toBeNull();
  for (const [type, x] of [
    ["mousedown", 5],
    ["mousemove", 200],
    ["mouseup", 200],
  ] as const)
    act(() => {
      center.dispatchEvent(
        new MouseEvent(type, {
          bubbles: true,
          clientX: x,
          clientY: 100,
          buttons: 1,
        }),
      );
    });
  swipe(table, 5, 203);
  swipe(center, 80, 280);
  expect(onSettled).not.toHaveBeenCalled();
  swipe(center, 5, 200);
  expect(onSettled).toHaveBeenLastCalledWith("left");
  expect(center.closest('[aria-hidden="true"]')).not.toBeNull();
  act(() => ref.current!.show("center"));
  expect(center.isConnected).toBe(true);
  swipe(center, 380, 150);
  expect(onSettled).toHaveBeenLastCalledWith("right");
  swipe(right, 60, 300);
  expect(onSettled.mock.calls).toEqual([
    ["left"],
    ["center"],
    ["right"],
    ["center"],
  ]);
});

it("cancels a drag or supersedes it with another navigation command", async () => {
  const { center, touch, onSettled, ref } = await setup();
  touch(center, "start", 5);
  touch(center, "move", 170);
  touch(center, "cancel", 170);
  expect(onSettled).not.toHaveBeenCalled();
  touch(center, "start", 5);
  touch(center, "move", 170);
  act(() => ref.current!.show("right"));
  touch(center, "end", 201);
  expect(onSettled.mock.calls).toEqual([["right"]]);
});

it("opens the picker on a short touch, then long press and slide creates at most once", async () => {
  const { plus, touch, ref, choose, create, ws } = await setup();
  act(() => ref.current!.show("left"));
  vi.useFakeTimers();
  touch(plus, "start", 20, 24);
  touch(plus, "end", 20, 24);
  expect(choose).toHaveBeenCalledTimes(1);
  touch(plus, "start", 20, 24);
  act(() => vi.advanceTimersByTime(179));
  expect(
    document.querySelector('[data-testid="recent-workspaces"]'),
  ).toBeNull();
  act(() => vi.advanceTimersByTime(1));
  expect(
    document.querySelector('[data-testid="recent-workspaces"]'),
  ).not.toBeNull();
  touch(plus, "move", 16, -34);
  touch(plus, "end", 16, -34);
  expect(create.mock.calls).toEqual([[ws]]);
  touch(plus, "start", 20, 24);
  act(() => vi.advanceTimersByTime(185));
  touch(plus, "end", 20, 24);
  expect(choose).toHaveBeenCalledTimes(1);
  expect(create).toHaveBeenCalledTimes(1);
});

it("reveals the final caret when the keyboard shrinks a multiline draft, preserving an earlier selection", async () => {
  const observed = new Set<HTMLElement>();
  let resize: (entries: { target: HTMLElement }[]) => void;
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(callback: typeof resize) {
        resize = callback;
      }
      observe(node: HTMLElement) {
        observed.add(node);
      }
      unobserve(node: HTMLElement) {
        observed.delete(node);
      }
    },
  );
  await setup(true);
  vi.useFakeTimers();
  const field = document.querySelector("textarea")!;
  const history = document.querySelector(
    '[data-testid="conversation-history"]',
  )!;
  const pane = [...observed].find(
    (node) => node.contains(field) && node.contains(history),
  )!;
  let width = 220;
  Object.defineProperties(field, {
    offsetWidth: { get: () => width },
    scrollHeight: { get: () => (width < 220 ? 116 : 92) },
    clientHeight: { get: () => parseInt(field.style.height, 10) },
  });
  function resizeChat(height: number) {
    Object.defineProperty(pane, "offsetHeight", {
      value: height,
      configurable: true,
    });
    act(() => {
      resize([{ target: pane }, { target: field }]);
      vi.advanceTimersByTime(1);
    });
  }
  resizeChat(844);
  expect(field.style.height).toBe("92px");
  act(() => field.focus());
  field.setSelectionRange(field.value.length, field.value.length);
  resizeChat(430);
  expect(field.style.height).toBe("68px");
  expect(field.scrollTop).toBe(24);
  width = 160;
  resizeChat(430);
  expect(field.scrollTop).toBe(48);
  resizeChat(844);
  field.scrollTop = 0;
  field.setSelectionRange(2, 4);
  resizeChat(430);
  expect(field.scrollTop).toBe(0);
  expect(field.selectionStart).toBe(2);
  expect(field.selectionEnd).toBe(4);
});
