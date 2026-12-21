// @vitest-environment jsdom
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useConversationScroll } from "../apps/mobile/src/useConversationScroll";
import type { ChatMessage } from "../src/shared/types";
type Events = ReturnType<typeof useConversationScroll>["events"];
type LayoutChangeEvent = Parameters<Events["onLayout"]>[0];
type ScrollEvent = Parameters<Events["onScroll"]>[0];

const load = createRequire(resolve("apps/mobile/package.json"));
const { act, createElement } = load("react") as typeof import("react");
const { createRoot } = load(
  "react-dom/client",
) as typeof import("react-dom/client");
const roots: ReturnType<typeof createRoot>[] = [];
afterEach(() => {
  act(() => {
    for (const root of roots.splice(0)) root.unmount();
  });
  vi.unstubAllGlobals();
});

function messages(first: number, count: number): ChatMessage[] {
  return Array.from({ length: count }, (_, i) => ({
    id: "m" + (first + i),
    timestamp: i,
    content: "text",
    role: i % 2 ? "assistant" : "user",
  }));
}

function list(count = 80, web = false) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const frames = new Map<number, FrameRequestCallback>();
  let serial = 0;
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
    frames.set(++serial, cb);
    return serial;
  });
  vi.stubGlobal("cancelAnimationFrame", (id: number) => frames.delete(id));
  function frame() {
    act(() => {
      const pending = [...frames.values()];
      frames.clear();
      pending.forEach((cb) => cb(0));
    });
  }
  const props = {
    messages: messages(0, count),
    online: true,
    history: {
      hasOlder: true,
      loadingOlder: false,
      loadOlder: vi.fn(async (_show: (id: string) => void) => {}),
    },
  };
  const node = document.createElement("div");
  const scrollTo = vi.fn(({ y }: { y: number }) => {
    node.scrollTop = y;
  });
  Object.assign(node, { scrollTo });
  let hook!: ReturnType<typeof useConversationScroll>;
  function Harness() {
    hook = useConversationScroll(props, web, 0);
    hook.scroll.current = node as never;
    return null;
  }
  const root = createRoot(document.createElement("div"));
  roots.push(root);
  const render = () => act(() => root.render(createElement(Harness)));
  render();
  let height = 0,
    viewport = 0;
  const layout = (h: number, y = 0) =>
    ({
      nativeEvent: { layout: { y, height: h, width: 390 } },
    }) as LayoutChangeEvent;
  function size(content: number, visible = 400) {
    height = content;
    viewport = visible;
    Object.defineProperties(node, {
      scrollHeight: { configurable: true, value: height },
      clientHeight: { configurable: true, value: visible },
    });
    act(() => {
      hook.events.onLayout(layout(visible));
      hook.events.onContentSizeChange(390, content);
    });
  }
  function rows(first: number, count: number, top = 0) {
    for (let i = 0; i < count; i++)
      hook.rows.measure("m" + (first + i), layout(100, top + i * 100));
  }
  function event(offset: number) {
    node.scrollTop = offset;
    return {
      nativeEvent: {
        contentSize: { height },
        layoutMeasurement: { height: viewport },
        contentOffset: { y: offset },
      },
    } as ScrollEvent;
  }
  function drag(y: number, fling = false) {
    act(() => {
      hook.events.onScrollBeginDrag();
      hook.events.onScroll(event(y));
      hook.events.onScrollEndDrag(event(y));
      if (fling) hook.events.onMomentumScrollBegin();
    });
  }
  rows(hook.start, count - hook.start);
  return {
    props,
    scrollTo,
    node,
    frame,
    frames,
    size,
    event,
    drag,
    rows,
    layout,
    render,
    get hook() {
      return hook;
    },
  };
}

describe("conversation scroll ownership", () => {
  it("waits for real dimensions, coalesces layout and follows the tail through keyboard and dock changes", () => {
    const f = list();
    f.size(4000, 0);
    f.frame();
    expect(f.scrollTo).not.toHaveBeenCalled();
    f.size(4000);
    f.size(4060);
    f.frame();
    expect(f.scrollTo.mock.calls).toEqual([[{ y: 3660, animated: false }]]);
    f.size(4100, 250);
    f.frame();
    expect(f.node.scrollTop).toBe(3850);
    f.size(4100, 250);
    f.frame();
    expect(f.scrollTo).toHaveBeenCalledTimes(2);
    expect(f.frames.size).toBe(0);
  });

  it("yields even 6px from the end and ignores passive scroll or momentum events", () => {
    const f = list();
    f.size(4000);
    f.frame();
    f.drag(3594, true);
    f.size(4050);
    f.frame();
    expect(f.scrollTo).toHaveBeenCalledTimes(1);
    act(() => f.hook.events.onMomentumScrollEnd(f.event(3590)));
    f.frame();
    expect(f.hook.detached).toBe(true);
    act(() => {
      f.hook.events.onScroll(f.event(3650));
      f.hook.events.onMomentumScrollEnd(f.event(3650));
    });
    f.size(4200);
    f.frame();
    expect(f.hook.detached).toBe(true);
    expect(f.scrollTo).toHaveBeenCalledTimes(1);
    f.drag(3799);
    f.frame();
    expect(f.hook.detached).toBe(false);
  });

  it("pins an ID across local prepend, simultaneous live growth, late reflow and a smaller keyboard viewport", () => {
    const f = list();
    f.size(4000);
    f.frame();
    f.drag(60);
    f.frame();
    expect(f.hook.start).toBe(0);
    expect(f.props.history.loadOlder).not.toHaveBeenCalled();
    f.rows(0, 80);
    f.size(8260);
    f.frame();
    expect(f.node.scrollTop).toBe(4060);
    f.rows(40, 40, 4110);
    f.size(8430, 240);
    f.frame();
    expect(f.node.scrollTop).toBe(4170);
    expect(f.hook.detached).toBe(true);
    f.size(8700);
    f.frame();
    expect(f.scrollTo).toHaveBeenCalledTimes(3);
  });

  it("leaves a disclosure in place, ignores a late page reveal and cancels pending work on unmount", () => {
    const f = list(40);
    f.size(4000);
    f.frame();
    act(() => f.hook.rows.toggle("m38"));
    f.size(4300);
    f.frame();
    expect(f.node.scrollTop).toBe(3600);
    expect(f.hook.detached).toBe(true);
    f.drag(60);
    f.frame();
    expect(f.props.history.loadOlder).toHaveBeenCalledTimes(1);
    const show = f.props.history.loadOlder.mock.calls[0][0];
    act(() => {
      f.hook.latest();
      f.hook.latest();
      show("old");
    });
    f.frame();
    expect(f.node.scrollTop).toBe(3900);
    expect(f.scrollTo).toHaveBeenCalledTimes(2);
    expect(f.hook.detached).toBe(false);
    f.size(4500);
    act(() => roots.pop()!.unmount());
    expect(f.frames.size).toBe(0);
  });

  it("does not request older remote data when offline or already loading, and resets on branch replacement", () => {
    const f = list(40);
    f.size(4000);
    f.frame();
    f.props.online = false;
    f.render();
    f.drag(0);
    f.frame();
    act(() => f.hook.older());
    f.props.online = true;
    f.props.history.loadingOlder = true;
    f.render();
    act(() => f.hook.older());
    expect(f.props.history.loadOlder).not.toHaveBeenCalled();
    f.props.messages = messages(100, 80);
    f.render();
    f.frame();
    expect(f.hook.detached).toBe(false);
    expect(f.hook.start).toBe(40);
    expect(f.node.scrollTop).toBe(3600);
  });

  it("preserves manual Web paging, compensates for position-only changes and never counts tail growth as a prepend", () => {
    const f = list(80, true);
    const row = document.createElement("div");
    let top = 118;
    row.getBoundingClientRect = () =>
      new DOMRect(10, top - f.node.scrollTop, 350, 100);
    f.hook.rows.register("m40", row as never);
    f.size(4118);
    f.frame();
    act(() => f.hook.events.onScroll(f.event(0)));
    expect(f.hook.detached).toBe(true);
    expect(f.hook.start).toBe(40);
    act(() => f.hook.older());
    top += 4000;
    f.size(8550);
    f.frame();
    expect(f.hook.start).toBe(0);
    expect(f.node.scrollTop).toBe(4000);
    act(() => f.hook.latest());
    f.size(4390);
    f.frame();
    expect(f.hook.start).toBe(40);
    expect(f.node.scrollTop).toBe(3990);
    expect(f.hook.detached).toBe(false);
  });

  it("keeps the gesture owner when an older response arrives before the finger lifts", async () => {
    const f = list(40);
    f.size(4000);
    f.frame();
    f.drag(40);
    f.frame();
    const show = f.props.history.loadOlder.mock.calls[0][0];
    await act(async () => {
      f.hook.events.onScrollBeginDrag();
      f.hook.events.onScroll(f.event(160));
      show("m-40");
      f.props.messages = messages(-40, 80);
    });
    f.render();
    f.size(4010);
    f.frame();
    expect(f.hook.start).toBe(40);
    expect(f.node.scrollTop).toBe(160);
    act(() => f.hook.events.onScrollEndDrag(f.event(160)));
    f.frame();
    expect(f.hook.detached).toBe(true);
    expect(f.hook.start).toBe(40);
    expect(f.props.history.loadOlder).toHaveBeenCalledTimes(1);
  });

  it("does not release a native disclosure before the size change is measured", () => {
    const f = list(40);
    f.size(4000);
    f.frame();
    act(() => f.hook.rows.toggle("m38"));
    f.frame();
    f.size(4500);
    f.frame();
    expect(f.node.scrollTop).toBe(3600);
    expect(f.hook.detached).toBe(true);
  });

  it("gives a physical Web wheel priority over a live tail update in the same frame", () => {
    const f = list(40, true);
    f.size(4000);
    f.frame();
    act(() => {
      f.node.dispatchEvent(new WheelEvent("wheel", { deltaY: -24 }));
      f.node.scrollTop = 3576;
    });
    f.size(4200);
    f.frame();
    expect(f.node.scrollTop).toBe(3576);
    expect(f.hook.detached).toBe(true);
    expect(f.scrollTo).toHaveBeenCalledTimes(1);
  });

  it("keeps a Web reader detached through a transient viewport clamp", () => {
    const f = list(40, true);
    const row = document.createElement("div");
    row.getBoundingClientRect = () =>
      new DOMRect(0, 3500 - f.node.scrollTop, 350, 100);
    f.hook.rows.register("m35", row as never);
    for (let i = 0; i < 35; i++) {
      const r = document.createElement("div");
      r.getBoundingClientRect = () =>
        new DOMRect(0, 100 * i - f.node.scrollTop, 350, 100);
      f.hook.rows.register("m" + i, r as never);
    }
    f.size(4000);
    f.frame();
    act(() => f.hook.events.onScroll(f.event(3550)));
    expect(f.hook.detached).toBe(true);
    f.size(4000, 650);
    act(() => f.hook.events.onScroll(f.event(3350)));
    f.frame();
    f.size(4200, 400);
    f.frame();
    expect(f.hook.detached).toBe(true);
    expect(f.node.scrollTop).toBe(3550);
  });

  it("waits for native compaction and performs exactly one jump using its new measurement", () => {
    const f = list(2000);
    f.size(4000);
    f.frame();
    expect(f.hook.start).toBe(1960);
    f.drag(55);
    f.frame();
    expect(f.hook.start).toBe(1920);
    f.rows(1920, 80);
    f.size(8000);
    f.frame();
    expect(f.node.scrollTop).toBe(4055);
    f.scrollTo.mockClear();
    act(() => f.hook.latest());
    f.frame();
    expect(f.hook.start).toBe(1960);
    expect(f.scrollTo).not.toHaveBeenCalled();
    f.size(4100);
    f.frame();
    expect(f.scrollTo.mock.calls).toEqual([[{ y: 3700, animated: false }]]);
  });

  it("keeps following when released beyond the iOS end even if a delta arrives during the bounce", () => {
    const f = list(40);
    f.size(4000);
    f.frame();
    f.drag(3615, true);
    f.size(4050);
    f.frame();
    act(() => f.hook.events.onMomentumScrollEnd(f.event(3600)));
    f.frame();
    expect(f.hook.detached).toBe(false);
    expect(f.node.scrollTop).toBe(3650);
  });

  it("restores the top visible text position when a long Web row wraps", () => {
    const f = list(1, true);
    const row = document.createElement("div");
    row.textContent = "A long paragraph";
    row.getBoundingClientRect = () =>
      new DOMRect(0, -f.node.scrollTop, 350, 4000);
    f.hook.rows.register("m0", row as never);
    let baseline = 1800;
    Object.defineProperty(document, "caretPositionFromPoint", {
      configurable: true,
      value: () => ({ offsetNode: row.firstChild, offset: 4 }),
    });
    const createRange = document.createRange.bind(document);
    const spy = vi.spyOn(document, "createRange").mockImplementation(() => {
      const range = createRange();
      return Object.assign(range, {
        getClientRects: () => [{ top: baseline - f.node.scrollTop }],
      });
    });
    try {
      f.size(4000);
      f.frame();
      act(() => f.hook.events.onScroll(f.event(1795)));
      baseline += 211;
      f.size(4700, 340);
      f.frame();
      expect(f.node.scrollTop).toBe(2006);
    } finally {
      spy.mockRestore();
      Reflect.deleteProperty(document, "caretPositionFromPoint");
    }
  });
});
