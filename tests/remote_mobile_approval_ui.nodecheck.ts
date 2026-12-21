// @vitest-environment jsdom
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ApprovalRequest } from "../src/shared/types";
import { ApprovalDock } from "../apps/mobile/src/ApprovalDock";

const rn = await vi.hoisted(async () => {
  const { createRequire } = await import("node:module");
  const { resolve } = await import("node:path");
  return createRequire(resolve("apps/mobile/package.json"))("react-native-web");
});
vi.mock("../apps/mobile/node_modules/react-native/index.js", () => rn);
vi.mock("../apps/mobile/src/MessageContent", () => ({ MessageMarkdown: () => null }));
vi.mock("../apps/mobile/src/Typography", () => ({ Text: rn.Text }));
vi.mock("../apps/mobile/src/Glass", () => ({
  Glass: rn.View,
  Icon: () => null,
}));
vi.mock("../apps/mobile/src/GlassModal", () => ({
  GlassModal: ({
    children,
    onClose,
  }: {
    children: (close: () => void) => unknown;
    onClose(): void;
  }) => children(onClose),
}));

const load = createRequire(resolve("apps/mobile/package.json"));
const { act, createElement: h } = load("react") as typeof import("react");
const { createRoot } = load(
  "react-dom/client",
) as typeof import("react-dom/client");
let root: ReturnType<typeof createRoot>;
const respond = vi.fn();
const first: ApprovalRequest = {
  id: "one",
  toolCallId: "tool-one",
  toolName: "run_command",
  timestamp: 1,
  promptMessage: "Review this command",
  availableDecisions: ["approved", "approved-for-session", "denied"],
  suggestedPrefix: ["npm", "run"],
  arguments: { CommandLine: "npm run check", cwd: "/work/research" },
};
const other = {
  ...first,
  id: "two",
  toolCallId: "tool-two",
  toolName: "Write",
  arguments: { file_path: "/work/notes.txt", content: "A" },
};

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  root = createRoot(document.body.appendChild(document.createElement("div")));
  respond.mockClear();
});
afterEach(() => {
  act(() => root.unmount());
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});
function render(
  approvals: ApprovalRequest[],
  props: Partial<Parameters<typeof ApprovalDock>[0]> = {},
) {
  return act(async () =>
    root.render(
      h(ApprovalDock, {
        approvals,
        compact: false,
        online: true,
        respond,
        ...props,
      }),
    ),
  );
}
function byId(id: string) {
  return document.querySelector<HTMLElement>(
    '[data-testid="approval-' + id + '"]',
  );
}
function click(id: string) {
  return act(async () => byId(id)!.click());
}

it("offers only one-time decisions and preserves the original request object", async () => {
  await render([]);
  expect(byId("dock")).toBeNull();
  await render([first]);
  expect(byId("dock")?.textContent).toContain("npm run check");
  expect(byId("dock")?.textContent).toContain("/work/research");
  expect(byId("dock")?.querySelectorAll('[role="button"]')).toHaveLength(3);
  expect(byId("allow")?.getAttribute("aria-label")).toBe("允许此次操作");
  expect(byId("deny")?.getAttribute("aria-label")).toBe("拒绝此次操作");
  await click("allow");
  expect(respond).toHaveBeenCalledExactlyOnceWith(first, true);
  expect(respond.mock.calls[0][0]).toBe(first);
});

it("keeps selection by id across updates and closes stale details on resolution", async () => {
  await render([first, other], { compact: true });
  expect(byId("previous")!.getAttribute("aria-disabled")).toBe("true");
  await click("next");
  expect(byId("next")!.getAttribute("aria-disabled")).toBe("true");
  await render([other, first], { compact: true, approvalBusy: ["one"] });
  expect(byId("dock")!.textContent).toContain("Write");
  await click("deny");
  expect(respond).toHaveBeenCalledExactlyOnceWith(other, false);
  await click("open-details");
  expect(byId("arguments")!.textContent).toContain("/work/notes.txt");
  expect(document.body.textContent).toContain("请求未提供工作目录");
  await render([first]);
  expect(byId("arguments")).toBeNull();
  expect(byId("dock")!.textContent).toContain("run_command");
});

it("shows all arguments as inert, selectable text, including the middle of large payloads", async () => {
  const args = {
    command: "echo ok",
    workdir: "/work/α",
    value: "a".repeat(8100) + '<a href="example">middle</a>' + "b".repeat(8150),
  };
  await render([{ ...first, arguments: args }]);
  expect(byId("arguments")).toBeNull();
  await click("open-details");
  expect(byId("arguments")!.textContent).toBe(JSON.stringify(args, null, 2));
  expect(document.body.textContent).toContain("此操作可能更改文件或访问网络");
  expect(document.querySelector("a")).toBeNull();
  expect(respond).not.toHaveBeenCalled();
});

it.each([{ online: false }, { loading: true }, { approvalBusy: ["one"] }])(
  "blocks both decisions while unavailable, then allows retry (%o)",
  async (props) => {
    await render([first], props);
    for (const id of ["allow", "deny"]) {
      expect(byId(id)!.getAttribute("aria-disabled")).toBe("true");
      await click(id);
    }
    expect(respond).not.toHaveBeenCalled();
    await render([first]);
    await click("deny");
    expect(respond).toHaveBeenCalledExactlyOnceWith(first, false);
  },
);

it("allows denial but never approval when arguments cannot be inspected", async () => {
  const args: Record<string, unknown> = {};
  args.circular = args;
  const invalid = { ...first, arguments: args };
  await render([invalid]);
  expect(byId("allow")!.getAttribute("aria-disabled")).toBe("true");
  await click("open-details");
  expect(document.body.textContent).toContain("无法显示完整参数");
  await click("deny");
  expect(respond).toHaveBeenCalledExactlyOnceWith(invalid, false);
});

it("exposes direction overrides without changing submitted data", async () => {
  const args = { command: "echo \u202etest", cwd: "/work/\u2066name" };
  const request = { ...first, arguments: args };
  await render([request]);
  expect(byId("dock")!.textContent).toContain("echo \\u202etest");
  await click("open-details");
  const text = byId("arguments")!.textContent!;
  expect(text).toContain("\\u2066name");
  expect(JSON.parse(text)).toEqual(args);
});

it("prevents a second response in flight without blocking another request", async () => {
  await render([first, other]);
  await click("allow");
  await render([first, other], { approvalBusy: ["one"] });
  await click("allow");
  await click("deny");
  expect(respond).toHaveBeenCalledTimes(1);
  await click("next");
  await click("deny");
  expect(respond.mock.calls).toEqual([
    [first, true],
    [other, false],
  ]);
});
