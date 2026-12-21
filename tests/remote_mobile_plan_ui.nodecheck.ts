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
const size = vi.hoisted(() => ({ width: 390, height: 844 }));
vi.mock("../apps/mobile/node_modules/react-native/index.js", () => ({
  ...rn,
  useWindowDimensions: () => size,
}));
vi.mock("../apps/mobile/src/Typography", () => ({
  Text: rn.Text,
  TextInput: rn.TextInput,
}));
vi.mock("../apps/mobile/src/Glass", () => ({
  Glass: rn.View,
  Icon: () => null,
}));
const markdown = vi.hoisted(() =>
  vi.fn(({ content }: { content: string }) => content),
);
vi.mock("../apps/mobile/src/MessageContent", () => ({
  MessageMarkdown: markdown,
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
const review: ApprovalRequest = {
  id: "review",
  toolName: "ExitPlanMode",
  timestamp: 1,
  toolCallId: "p",
  promptMessage: "Review this plan",
  arguments: {
    plan: "# 文件迁移\n\n- 只处理 **选定** 的文件\n\n![preview](https://example.invalid/img)",
    allowedPrompts: [{ tool: "Bash", prompt: "仅运行单元测试" }],
  },
};
beforeEach(() => {
  Object.assign(size, { width: 390, height: 844 });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  root = createRoot(document.body.appendChild(document.createElement("div")));
  respond.mockClear();
  markdown.mockClear();
});
afterEach(() => {
  act(() => root.unmount());
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});
function render(
  req: ApprovalRequest = review,
  extra: Partial<Parameters<typeof ApprovalDock>[0]> = {},
  generation = 1,
) {
  return act(async () =>
    root.render(
      h(ApprovalDock, {
        key: generation,
        approvals: [req],
        online: true,
        compact: false,
        respond,
        planFeedback: true,
        ...extra,
      }),
    ),
  );
}
const get = (id: string) =>
  document.querySelector<HTMLElement>('[data-testid="' + id + '"]');
const click = (id: string) => act(async () => get(id)!.click());
function fill(value: string) {
  const input = get("plan-feedback-input")!;
  return act(async () => {
    Object.getOwnPropertyDescriptor(
      HTMLTextAreaElement.prototype,
      "value",
    )!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
it("renders the complete inert Markdown, scopes and explicit implementation action", async () => {
  await render();
  expect(get("approval-dock")?.textContent).toContain("文件迁移");
  expect(get("plan-preview")?.textContent).toContain("选定");
  expect(get("approval-dock")?.textContent).toContain("仅运行单元测试");
  expect(get("approval-allow")?.textContent).toBe("批准执行");
  await click("approval-open-details");
  expect(get("plan-markdown")?.textContent).toContain("选定");
  expect(markdown.mock.calls.at(-1)?.[0]).toMatchObject({
    disableImages: true,
    preview: true,
    content: review.arguments.plan,
  });
  expect(document.body.textContent).toContain("仅运行单元测试");
  expect(document.querySelector("img,a")).toBeNull();
  await click("plan-close");
  await click("approval-allow");
  expect(respond).toHaveBeenCalledExactlyOnceWith(review, true);
});
it("sends a trimmed revision note with a denial, never as a new turn", async () => {
  await render();
  await click("plan-edit");
  expect(get("plan-submit-feedback")?.getAttribute("aria-disabled")).toBe(
    "true",
  );
  await fill("   再核对样本   ");
  await click("plan-submit-feedback");
  expect(respond).toHaveBeenCalledExactlyOnceWith(review, false, "再核对样本");
});
it("does not imply implementation within a read-only plan", async () => {
  const read = { ...review, toolName: "exit_plan_mode", planReadOnly: true };
  await render(read, { compact: true });
  expect(get("plan-preview")).toBeNull();
  expect(get("approval-allow")?.textContent).toBe("确认计划");
  await click("approval-open-details");
  expect(document.body.textContent).toContain("只读");
  await click("plan-close");
  await click("approval-allow");
  expect(respond).toHaveBeenCalledExactlyOnceWith(read, true);
});
it("keeps a narrow viewport readable with a summary and an expandable review", async () => {
  Object.assign(size, { width: 320, height: 568 });
  await render();
  expect(get("plan-preview")).toBeNull();
  expect(get("approval-dock")?.textContent).toContain("文件迁移");
  await click("approval-open-details");
  expect(get("plan-markdown")?.textContent).toContain("选定");
});
it("keeps old hosts on allow/deny and ordinary tools on their usual inspector", async () => {
  await render(review, { planFeedback: false });
  expect(get("plan-edit")).toBeNull();
  await click("approval-open-details");
  expect(get("plan-feedback-input")).toBeNull();
  await render({ ...review, id: "other", toolName: "Bash" });
  expect(get("plan-markdown")).toBeNull();
  await click("approval-open-details");
  expect(get("approval-arguments")?.textContent).toContain("文件迁移");
});
it("does not approve an empty plan", async () => {
  await render({ ...review, arguments: { plan: " " } });
  expect(get("approval-allow")?.getAttribute("aria-disabled")).toBe("true");
  await click("approval-deny");
  expect(respond).toHaveBeenCalledTimes(1);
  expect(respond.mock.calls[0][1]).toBe(false);
});
it("restores the unsent plan note after a keyed reconnect without restoring pending actions", async () => {
  const planDraft = { current: undefined };
  const context = { runId: "run-a", planDraft };
  await render(review, context);
  await click("plan-edit");
  await fill("先讲明限制");
  await render(review, { ...context, online: false }, 2);
  expect(get("plan-feedback-input")).toBeNull();
  await render(review, { ...context, loading: true, runId: undefined }, 3);
  await render(review, context, 4);
  expect(get("plan-feedback-input")).toBeNull();
  await click("plan-edit");
  expect((get("plan-feedback-input") as HTMLTextAreaElement).value).toBe(
    "先讲明限制",
  );
  expect(respond).not.toHaveBeenCalled();
  await render(review, { ...context, runId: "run-b" }, 4);
  expect(get("plan-feedback-input")).toBeNull();
  await click("plan-edit");
  expect((get("plan-feedback-input") as HTMLTextAreaElement).value).toBe("");
  await render({ ...review, id: "other" }, context, 5);
  await click("plan-edit");
  expect((get("plan-feedback-input") as HTMLTextAreaElement).value).toBe("");
});
it("keeps edits in the current controls only when there is no run identity", async () => {
  const planDraft = { current: undefined };
  await render(review, { planDraft });
  await click("plan-edit");
  await fill("不跨回合复用");
  await render(review, { planDraft }, 2);
  await click("plan-edit");
  expect((get("plan-feedback-input") as HTMLTextAreaElement).value).toBe("");
  expect(planDraft.current).toBeUndefined();
});
it("locks the submit button on disconnect and discards the editor on a different approval", async () => {
  await render();
  await click("plan-edit");
  await fill("仅供本请求");
  for (const extra of [
    { online: false },
    { loading: true },
    { approvalBusy: ["review"] },
  ]) {
    await render(review, extra);
    expect(get("plan-submit-feedback")?.getAttribute("aria-disabled")).toBe(
      "true",
    );
    await click("plan-submit-feedback");
  }
  expect(respond).not.toHaveBeenCalled();
  await render({ ...review, id: "new" });
  expect(get("plan-feedback-input")).toBeNull();
  await click("plan-edit");
  expect((get("plan-feedback-input") as HTMLTextAreaElement).value).toBe("");
});
