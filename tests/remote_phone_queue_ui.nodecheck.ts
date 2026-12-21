// @vitest-environment jsdom
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { TaskQueue } from "../apps/mobile/src/TaskQueue";
import type {
  RemoteTaskQueueState,
  QueueAction,
} from "../src/shared/remoteTaskQueue";

const rn = await vi.hoisted(async () => {
  const { createRequire } = await import("node:module");
  const { resolve } = await import("node:path");
  return createRequire(resolve("apps/mobile/package.json"))("react-native-web");
});
vi.mock("../apps/mobile/node_modules/react-native/index.js", () => rn);
vi.mock("../apps/mobile/src/Glass", () => ({
  Glass: rn.View,
  Icon: () => null,
}));
vi.mock("../apps/mobile/src/Typography", () => ({
  Text: rn.Text,
  TextInput: rn.TextInput,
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
const refresh = vi.fn();
const change = vi.fn<(action: QueueAction) => Promise<boolean>>();
const queue: RemoteTaskQueueState = {
  revision: 4,
  paused: false,
  items: [
    { id: "a", prompt: "先读文件" },
    {
      id: "b",
      prompt: "解释修改",
      permissionMode: "plan",
      model: { providerId: "sample", modelId: "tiny-model" },
    },
    { id: "c", prompt: "最后做总结" },
  ],
};
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  refresh.mockReset();
  change.mockReset().mockResolvedValue(true);
  root = createRoot(document.body.appendChild(document.createElement("div")));
});
afterEach(() => {
  act(() => root.unmount());
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});
type Props = Parameters<typeof TaskQueue>[0];
function render(props: Partial<Props> = {}) {
  return act(async () =>
    root.render(
      h(TaskQueue, {
        queue,
        disabled: false,
        busy: false,
        onRefresh: refresh,
        onChange: change,
        ...props,
      }),
    ),
  );
}
function find(name: string) {
  return document.querySelector<HTMLElement>(
    '[data-testid="queue-' + name + '"]',
  );
}
const press = (name: string) => act(async () => find(name)!.click());
function type(value: string) {
  return act(async () => {
    const field = find("input")!;
    Object.getOwnPropertyDescriptor(
      HTMLTextAreaElement.prototype,
      "value",
    )!.set!.call(field, value);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
const value = () => (find("input") as HTMLTextAreaElement).value;
const empty = { revision: 0, paused: false, items: [] };
it("shows only upload names in the queue and confirmations, keeping edits text-only", async () => {
  const upload = {
    id: "one",
    name: "图表.png",
    relativePath: "Mobile uploads/one/图表.png",
    size: 3,
    sha256: "a".repeat(64),
  };
  const task = { ...queue.items[0], uploads: [upload] };
  const props = {
    queue: { ...queue, items: [task] },
    expectedRunId: "initial",
  };
  await render(props);
  expect(find("trigger")?.textContent).toContain(upload.name);
  await press("trigger");
  for (const control of ["now-a", "remove-a", "edit-a"]) {
    expect(document.body.textContent).toContain(upload.name);
    await press(control);
    expect(document.body.textContent).toContain(upload.name);
    expect(document.body.textContent).not.toContain(upload.relativePath);
    expect(document.body.textContent).not.toContain(upload.sha256);
    if (control !== "edit-a") await press("cancel");
  }
  await type("更新内容");
  await press("save");
  expect(change).toHaveBeenCalledExactlyOnceWith({
    action: "edit",
    id: "a",
    prompt: "更新内容",
  });
  await press("now-a");
  await render({
    ...props,
    queue: {
      ...queue,
      items: [{ ...task, uploads: [{ ...upload, sha256: "b".repeat(64) }] }],
    },
  });
  expect(find("confirm-now")?.getAttribute("aria-disabled")).toBe("true");
});
it("hides a healthy empty queue, offers retry on load failure, resumes even when paused without items", async () => {
  await render({ queue: empty });
  expect(find("trigger")).toBeNull();
  await render({ queue: empty, error: "未能加载队列" });
  expect(document.body.textContent).toContain("未能加载队列");
  await press("refresh");
  expect(refresh).toHaveBeenCalledTimes(1);
  await render({ queue: { ...empty, paused: true } });
  await press("resume");
  expect(change).toHaveBeenCalledExactlyOnceWith({ action: "resume" });
});
it("shows a compact preview, then all rows and their queued model and permissions", async () => {
  await render();
  expect(find("trigger")?.textContent).toContain("先读文件");
  expect(find("trigger")?.textContent).toContain("3");
  expect(find("edit-c")).toBeNull();
  await press("trigger");
  expect(document.body.textContent).toContain("tiny-model");
  expect(document.body.textContent).toContain("计划模式");
  expect(find("edit-b")?.getAttribute("aria-label")).toContain("编辑");
  expect(find("next-a")?.getAttribute("aria-disabled")).toBe("true");
  await press("up-a");
  await press("down-c");
  await press("next-a");
  expect(change).not.toHaveBeenCalled();
  await press("up-b");
  await press("down-b");
  await press("next-c");
  expect(change.mock.calls.map(([a]) => a)).toEqual([
    { action: "move", id: "b", index: 0 },
    { action: "move", id: "b", index: 2 },
    { action: "move", id: "c", index: 0 },
  ]);
  await press("close");
  expect(find("edit-b")).toBeNull();
});
it("distinguishes send now from move-to-front and sends exactly once after confirmation", async () => {
  await render({ expectedRunId: "run-1" });
  await press("trigger");
  expect(document.body.textContent).toContain("关闭电脑端后不会保留排队任务");
  await press("now-b");
  expect(document.body.textContent).toContain("中断当前任务？");
  expect(document.body.textContent).toContain("解释修改");
  expect(document.body.textContent).toContain("已完成的操作不会撤销");
  expect(find("confirm-remove")).toBeNull();
  await press("cancel");
  expect(change).not.toHaveBeenCalled();
  await press("next-b");
  expect(change).toHaveBeenCalledExactlyOnceWith({
    action: "move",
    id: "b",
    index: 0,
  });
  change.mockClear();
  await press("now-b");
  await act(async () => {
    find("confirm-now")!.click();
    find("confirm-now")!.click();
  });
  expect(change).toHaveBeenCalledExactlyOnceWith({
    action: "interrupt",
    id: "b",
    expectedRunId: "run-1",
    confirmed: true,
  });
  expect(find("confirm-now")).toBeNull();
});
it.each([
  { expectedRunId: undefined },
  { expectedRunId: "" },
  { error: "离线" },
  { queue: { ...queue, paused: true } },
  { queue: { ...queue, error: "发送失败" } },
  { queue: { ...queue, dispatching: "a" } },
])(
  "hides interruption and rejects an open confirmation if unavailable (%o)",
  async (props) => {
    const initial = { expectedRunId: "run-1" };
    await render(initial);
    await press("trigger");
    await press("now-b");
    await render({ ...initial, ...props });
    expect(find("confirm-now")?.getAttribute("aria-disabled")).toBe("true");
    expect(document.body.textContent).toContain(
      "任务或队列已变化，请返回重新选择。",
    );
    await press("confirm-now");
    await press("cancel");
    expect(find("now-b")).toBeNull();
    expect(change).not.toHaveBeenCalled();
  },
);
it.each([
  { expectedRunId: "run-2" },
  { queue: { ...queue, revision: 5 } },
  { queue: { ...queue, items: queue.items.slice(2) } },
  { queue: { ...queue, items: [{ id: "b", prompt: "替换任务" }] } },
])(
  "never interrupts a different run, queue revision or selection (%o)",
  async (props) => {
    const initial = { expectedRunId: "run-1" };
    await render(initial);
    await press("trigger");
    await press("now-b");
    await render({ ...initial, ...props });
    await press("confirm-now");
    expect(change).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain(
      "任务或队列已变化，请返回重新选择。",
    );
  },
);
it("does not replay a rejected interruption on refresh", async () => {
  await render({ expectedRunId: "run-1" });
  await press("trigger");
  await press("now-c");
  change.mockResolvedValueOnce(false);
  await press("confirm-now");
  expect(find("confirm-now")).toBeNull();
  await press("sheet-refresh");
  expect(refresh).toHaveBeenCalledTimes(1);
  expect(change).toHaveBeenCalledTimes(1);
  expect(find("edit-c")).not.toBeNull();
});
it("pauses the queue and only removes a queued task after explicit confirmation", async () => {
  await render();
  await press("pause");
  await press("trigger");
  await press("remove-b");
  expect(document.body.textContent).toContain("解释修改");
  await press("cancel");
  expect(change.mock.calls).toEqual([[{ action: "pause" }]]);
  await press("remove-b");
  await press("confirm-remove");
  expect(change).toHaveBeenLastCalledWith({ action: "remove", id: "b" });
});
it("keeps a failed edit available for correction without submitting another message", async () => {
  await render();
  await press("trigger");
  await press("edit-b");
  expect(value()).toBe("解释修改");
  await type("  ");
  await press("save");
  expect(change).not.toHaveBeenCalled();
  await type("先整理\n再解释");
  change.mockResolvedValueOnce(false);
  await press("save");
  expect(value()).toBe("先整理\n再解释");
  expect(document.body.textContent).toContain("未能更新队列");
  await press("save");
  expect(change.mock.calls.map(([a]) => a)).toEqual(
    Array(2).fill({ action: "edit", id: "b", prompt: "先整理\n再解释" }),
  );
  expect(find("input")).toBeNull();
});
it("protects a dispatching row and never moves another ahead of it", async () => {
  await render({ queue: { ...queue, dispatching: "a" } });
  await press("trigger");
  for (const name of ["edit-a", "remove-a", "down-a", "up-b", "next-b"]) {
    await press(name);
  }
  expect(change).not.toHaveBeenCalled();
  await press("next-c");
  expect(change).toHaveBeenCalledExactlyOnceWith({
    action: "move",
    id: "c",
    index: 1,
  });
});
it.each(["missing", "changed", "dispatching"])(
  "retains edit text and refuses stale writes for a %s target",
  async (kind) => {
    await render();
    await press("trigger");
    await press("edit-a");
    await type("本地尚未保存");
    await render({
      queue: {
        ...queue,
        revision: 5,
        items:
          kind === "missing"
            ? []
            : kind === "changed"
              ? [{ id: "a", prompt: "另一个设备已编辑" }]
              : queue.items,
        dispatching: kind === "dispatching" ? "a" : undefined,
      },
    });
    expect(value()).toBe("本地尚未保存");
    await press("save");
    expect(change).not.toHaveBeenCalled();
    expect(value()).toBe("本地尚未保存");
  },
);
it("does not remove a changed prompt or reuse its confirmation when another host action arrives", async () => {
  await render();
  await press("trigger");
  await press("remove-b");
  await render({
    queue: { ...queue, revision: 5, items: [{ id: "b", prompt: "新内容" }] },
  });
  await press("confirm-remove");
  expect(change).not.toHaveBeenCalled();
});
it.each([{ disabled: true }, { busy: true }])(
  "does not mutate when disabled or busy (%o)",
  async (props) => {
    await render(props);
    await press("trigger");
    await press("next-b");
    await press("remove-b");
    await press("edit-b");
    expect(find("input")).toBeNull();
    expect(find("confirm-remove")).toBeNull();
    expect(change).not.toHaveBeenCalled();
  },
);
it("never dispatches twice while waiting and does not discard entries on a rejected change", async () => {
  await render();
  await press("trigger");
  let reject!: (error: Error) => void;
  change.mockImplementationOnce(
    () =>
      new Promise((_resolve, fail) => {
        reject = fail;
      }),
  );
  await act(async () => {
    find("next-b")!.click();
    find("next-b")!.click();
  });
  expect(change).toHaveBeenCalledTimes(1);
  await act(async () => reject(new Error("断线")));
  expect(document.body.textContent).toContain("未能更新队列");
  expect(find("edit-c")).not.toBeNull();
});
