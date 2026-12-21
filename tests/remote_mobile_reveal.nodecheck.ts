// @vitest-environment jsdom
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import type { ChatMessage, MessageBlock } from "../src/shared/types";
import { MessageContent } from "../apps/mobile/src/MessageContent";
import { toolState } from "../apps/mobile/src/messagePresentation";
import {
  advanceReveal,
  revealFrame,
  revealTarget,
  visiblePrefix,
} from "../apps/mobile/src/textReveal";
import { createMarkdownSplit } from "../apps/mobile/src/streamingMarkdown";

const mobile = await vi.hoisted(async () => {
  const { createRequire } = await import("node:module");
  const { resolve } = await import("node:path");
  const load = createRequire(resolve("apps/mobile/package.json"));
  const rn = load("react-native-web");
  return {
    rn,
    MarkdownIt: load("markdown-it"),
    render: vi.fn(({ children }) => children),
    motion: { change: (_enabled: boolean) => {} },
    app: { change: (_state: string) => {} },
  };
});
vi.mock("../apps/mobile/node_modules/react-native/index.js", () => ({
  ...mobile.rn,
  AccessibilityInfo: {
    isReduceMotionEnabled: async () => false,
    addEventListener: (_event: string, change: (enabled: boolean) => void) => {
      mobile.motion.change = change;
      return { remove: vi.fn() };
    },
  },
  AppState: {
    currentState: "active",
    addEventListener: (_event: string, change: (state: string) => void) => {
      mobile.app.change = change;
      return { remove: vi.fn() };
    },
  },
}));
vi.mock("../apps/mobile/src/Glass",()=>({Icon:()=>null}));
vi.mock("../apps/mobile/src/GlassModal",()=>({GlassModal:({children}:{children:(close:()=>void)=>unknown})=>children(vi.fn())}));
vi.mock("../apps/mobile/src/Typography", () => ({
  Text: mobile.rn.Text,
  typography: () => ({}),
}));
vi.mock("../apps/mobile/src/MobilePanels", () => ({
  HorizontalScroll: mobile.rn.View,
}));
vi.mock("../apps/mobile/node_modules/react-native-markdown-display", () => ({
  default: mobile.render,
  MarkdownIt: mobile.MarkdownIt,
  renderRules: {},
}));
const load = createRequire(resolve("apps/mobile/package.json"));
const { act, createElement: h } = load("react") as typeof import("react");
const { createRoot } = load(
  "react-dom/client",
) as typeof import("react-dom/client");
let root: ReturnType<typeof createRoot> | undefined;
afterEach(() => {
  if (root) act(() => root?.unmount());
  root = undefined;
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

const tool = (id: string): Extract<MessageBlock, { type: "tool" }> => ({
  id,
  type: "tool",
  status: "running",
  toolCall: { id, name: id, arguments: {} },
});
const complete = (id: string): Extract<MessageBlock, { type: "tool" }> => ({
  ...tool(id),
  status: "completed",
  result: { toolCallId: id, name: id, isError: false, output: "stdout " + id },
});
const text = (content: string, id = "a"): MessageBlock => ({
  type: "text",
  id,
  content,
});
const burst = "start" + "增长".repeat(100);
function mount() {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const queue = new Map<number, FrameRequestCallback>();
  let id = 0;
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
    queue.set(++id, cb);
    return id;
  });
  vi.stubGlobal("cancelAnimationFrame", (n: number) => queue.delete(n));
  const mount = document.createElement("div");
  document.body.append(mount);
  root = createRoot(mount);
  const onToggleDetail = vi.fn();
  const render = async (
    blocks: MessageBlock[],
    overrides: Partial<ChatMessage> & { responseError?: string } = {},
    paceText = true,
  ) => {
    const message: ChatMessage = {
      id: "turn",
      role: "assistant",
      timestamp: 0,
      blocks,
      isStreaming: true,
      content: "",
      ...overrides,
    };
    await act(async () =>
      root?.render(h(MessageContent, { message, paceText, onToggleDetail })),
    );
  };
  return {
    render,
    mount,
    queue,
    onToggleDetail,
    frame(ms: number) {
      const callbacks = Array.from(queue.values());
      queue.clear();
      act(() => {
        for (const cb of callbacks) cb(ms);
      });
    },
    visible: () =>
      mount.querySelector('[data-testid="message-text-a"]')?.textContent,
  };
}

it("immediately paints existing text; paces appends and settles a burst without idle timers", async () => {
  const m = mount();
  await m.render([text("start")]);
  expect(m.visible()).toBe("start");
  expect(m.queue.size).toBe(0);
  await m.render([text(burst)]);
  expect(m.visible()).toBe("start");
  m.frame(1);
  expect(m.visible()!.length).toBeGreaterThan(5);
  expect(m.visible()!.length).toBeLessThan(burst.length);
  for (let i = 1; i <= 90; i++) m.frame(1 + i * 17);
  expect(m.visible()).toBe(burst);
  expect(m.queue.size).toBe(0);
});

it("uses elapsed time and backlog, caps high refresh, and never rewinds a frame", () => {
  expect(revealFrame(100, 108)).toBeNull();
  expect(revealFrame(100, 117)?.elapsed).toBe(17);
  const small = revealTarget(
    revealTarget(null, "", true),
    "a".repeat(10),
    true,
  );
  const large = revealTarget(small, "a".repeat(900), true);
  expect(advanceReveal(small, 17).offset).toBe(2);
  expect(advanceReveal(large, 17).offset).toBe(102);
  expect(advanceReveal(large, 0)).toBe(large);
  expect(advanceReveal(large, 500).offset).toBe(900);
});

it("reveals only whole graphemes, withholding unfinished flags, joiners and split surrogate pairs", () => {
  const graphemes = ["中", "e\u0301", "😄", "🇨🇳", "👨‍👩‍👧‍👦"];
  const state = revealTarget(
    revealTarget(null, "", true),
    graphemes.join(""),
    true,
  );
  let offset = 0;
  for (const glyph of graphemes) {
    for (let i = 0; i < glyph.length; i++) {
      expect(visiblePrefix({ ...state, offset: offset + i })).toBe(
        state.target.slice(0, offset),
      );
    }
    offset += glyph.length;
  }
  expect(visiblePrefix(revealTarget(null, "a\ud83d", false))).toBe("a");
  expect(visiblePrefix(revealTarget(null, "a\udc01b", false))).toBe("ab");
  expect(visiblePrefix(revealTarget(null, "a🇨", false))).toBe("a");
  expect(visiblePrefix(revealTarget(null, "a🇨🇳", false))).toBe("a🇨🇳");
  expect(visiblePrefix(revealTarget(null, "👨‍", false))).toBe("👨");
});

it("settles on correction, stop, a tool boundary, and a new turn even when a stale frame fires", async () => {
  const m = mount();
  await m.render([text("start")]);
  await m.render([text(burst)]);
  const stale = [...m.queue.values()][0];
  await m.render([text("edited")]);
  expect(m.visible()).toBe("edited");
  expect(m.queue.size).toBe(0);
  await m.render([text("edited" + burst)]);
  await m.render([text("edited" + burst), tool("run"), text("after", "b")]);
  expect(m.visible()).toBe("edited" + burst);
  expect(m.mount.textContent).toContain("after");
  expect(m.queue.size).toBe(0);
  await m.render([text("new")], { id: "next" });
  act(() => stale(80));
  expect(m.visible()).toBe("new");
  await m.render([text("new" + burst)]);
  await m.render([text("new" + burst)], { isStreaming: false });
  expect(m.visible()).toBe("new" + burst);
  expect(m.queue.size).toBe(0);
});

it("flushes when hidden, when reduced motion changes or when resynchronizing", async () => {
  const m = mount();
  await m.render([text("start")]);
  await m.render([text(burst)]);
  act(() => mobile.app.change("background"));
  expect(m.queue.size).toBe(0);
  expect(m.visible()).toBe(burst);
  act(() => mobile.app.change("active"));
  await m.render([text(burst + "first")]);
  act(() => mobile.motion.change(true));
  expect(m.visible()).toBe(burst + "first");
  expect(m.queue.size).toBe(0);
  act(() => mobile.motion.change(false));
  await m.render([text(burst + "first second")], {}, false);
  await m.render([text(burst + "first second resynced")], {}, true);
  expect(m.visible()).toBe(burst + "first second resynced");
  expect(m.queue.size).toBe(0);
});

it("keeps the live card expanded across completion; collapses only successful groups by default", async () => {
  const m = mount();
  await m.render([tool("alpha")]);
  const toggle = m.mount.querySelector<HTMLElement>(
    '[data-testid="tool-alpha"] [role=button]',
  )!;
  act(() => toggle.click());
  expect(m.onToggleDetail).toHaveBeenCalledOnce();
  await m.render([complete("alpha"), complete("beta")]);
  expect(m.mount.textContent).toContain("stdout alpha");
  const failed = { ...tool("failed"), status: "error" as const };
  const completed=["one","two","three","four","five","six"].map(name=>complete(name));
  await m.render(completed.slice(0,5),{id:"short"});
  expect(m.mount.querySelectorAll('[data-testid^="tool-"]')).toHaveLength(5);
  await m.render([...completed, failed, tool("active")], {
    id: "next",
  });
  expect(m.mount.textContent).toContain("已完成 6 项操作");
  expect(m.mount.textContent).toContain("失败");
  expect(m.mount.textContent).toContain("执行中");
  expect(m.mount.textContent).not.toContain("stdout one");
  expect(toolState({ ...tool("stopped"), status: "completed" }, false)).toBe(
    "未完成",
  );
});

it("renders a late structured error exactly once and never repeats the body", async () => {
  const m = mount();
  for (const blocks of [[text("prefix")], []]) {
    await m.render(blocks, {
      content: "prefix\n\n[Error: failed]",
      responseError: "failed",
      isStreaming: false,
    });
    expect(m.mount.textContent?.match(/prefix/g)).toHaveLength(1);
    expect(m.mount.textContent?.match(/failed/g)).toHaveLength(1);
  }
  await m.render([text("prefix")], {
    content: "prefix\n\n[Error: legacy]",
    isStreaming: false,
  });
  expect(m.mount.textContent).toContain("legacy");
  await m.render([text("next")], { id: "next" });
  expect(m.mount.textContent).not.toContain("legacy");
});

it("seals only closed Markdown blocks and invalidates old references and same-ID edits", () => {
  const parser = new mobile.MarkdownIt().disable("inline");
  const parse = vi.spyOn(parser, "parse");
  const split = createMarkdownSplit(parser);
  const initial = "## Title\n\n[see][key]\n\nBody\n";
  const first = split(initial);
  expect(first.head.join("")).toContain("[see][key]");
  const calls = parse.mock.calls.length;
  expect(split(initial + "growing").head).toEqual(first.head);
  expect(parse).toHaveBeenCalledTimes(calls);
  const changed = initial + "\n[key]: https://example.com";
  expect(split(changed)).toEqual({ head: [], tail: changed });
  const correction = "new\n\nsource\n";
  expect(split(correction).head.join("") + split(correction).tail).toBe(
    correction,
  );
});

it("keeps lists, tables, display math and open fences together without injecting delimiters", () => {
  for (const body of [
    "- one\n\n- two\n",
    "| a | b |\n|---|---|\n| c | d |\n",
    "$$\nx+y\n\n=z\n",
    "\\[\nA\n\nB\n",
    "```ts\nconst x = 1\n\nconst y = 2\n",
  ]) {
    const split = createMarkdownSplit(
      new mobile.MarkdownIt().disable("inline"),
    );
    const input = "Introduction\n\n" + body;
    const parts = split(input);
    expect(parts.tail).toContain(body);
    expect(parts.head.join("") + parts.tail).toBe(input);
    if (body.startsWith("```")) {
      expect(split(input + "``").tail).toBe(body);
      expect(split(input + "```").tail).toBe(body + "```");
    }
  }
});

it("reuses the stable head while text streams and parses the original whole document on completion", async () => {
  const m = mount();
  const head = "Title\n\n";
  await m.render([text(head + "first\n")]);
  mobile.render.mockClear();
  await m.render([text(head + "first\n[broken](https://")]);
  m.frame(0);
  expect(
    mobile.render.mock.calls.some(([props]) => props.children === head),
  ).toBe(false);
  const finished = head + "first\n[valid](https://example.com)";
  await m.render([text(finished)], { isStreaming: false });
  expect(mobile.render.mock.calls.at(-1)?.[0].children).toBe(finished);
});

it("stays on the current tool when an earlier successful group is folded, replacing only its own live output", async () => {
  const m = mount();
  const folded = Array.from({length:6},(_,i)=>complete("old"+(i+1)));
  const running = { ...tool("running"), liveOutput: "progress 10%" };
  await m.render([...folded, running]);
  const toggle = m.mount.querySelector<HTMLElement>(
    '[data-testid="tool-running"] [role=button]',
  )!;
  act(() => toggle.click());
  expect(m.mount.textContent).toContain("progress 10%");
  expect(m.mount.querySelector('[data-testid="tool-old1"]')).toBeNull();
  await m.render([...folded, { ...running, liveOutput: "progress 80%" }]);
  expect(m.mount.textContent).toContain("progress 80%");
  await m.render([...folded, { ...complete("running"), liveOutput: "stale" }], {
    isStreaming: false,
  });
  expect(m.mount.textContent).toContain("stdout running");
  expect(m.mount.textContent).not.toContain("stale");
  expect(m.mount.querySelector('[data-testid="tool-old1"]')).toBeNull();
  const bad = {
    ...tool("active"),
    result: {
      toolCallId: "another",
      name: "another",
      isError: true,
      error: "wrong",
    },
  };
  expect(toolState(bad, true)).toBe("执行中");
});

it("does not duplicate a transport failure already present in the final legacy block", async () => {
  const m = mount();
  const content = "result\n\n[Error: timeout]";
  await m.render([text(content)], {
    content,
    responseError: "timeout",
    isStreaming: false,
  });
  expect(m.mount.textContent?.match(/timeout/g)).toHaveLength(1);
  expect(m.mount.textContent).toContain("回复失败");
});

it("never makes a pending tail link actionable and restores the normal renderer when complete", async () => {
  const m = mount();
  const content = "[article](https://example";
  await m.render([text(content)]);
  const preview = mobile.render.mock.calls.at(-1)?.[0];
  const link = preview.rules.link(
    { key: "l", attributes: { href: "https://example" } },
    ["article"],
    [],
    { link: {} },
  );
  expect(link.props.onPress).toBeUndefined();
  await m.render([text(content + ".com)")], { isStreaming: false });
  expect(mobile.render.mock.calls.at(-1)?.[0].rules.link).toBeUndefined();
});

it("falls back to intact arrival chunks without an Intl segmenter", async () => {
  vi.resetModules();
  vi.stubGlobal("Intl", {});
  const fallback = await import("../apps/mobile/src/textReveal");
  const first = fallback.revealTarget(null, "initial", true);
  const partial = fallback.revealTarget(first, "initial-🇨🇳-\ud83d", true);
  expect(partial.offset).toBe(partial.target.length);
  expect(fallback.visiblePrefix(partial)).toBe("initial-🇨🇳-");
  const next = fallback.revealTarget(partial, "initial-🇨🇳-😄", true);
  expect(fallback.visiblePrefix(next)).toBe("initial-🇨🇳-😄");
});
