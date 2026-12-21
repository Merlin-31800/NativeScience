// @vitest-environment jsdom
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { MobileReviewStore } from "../apps/mobile/src/MobileReviewStore";
import { reviewsFor } from "../apps/mobile/src/runtime";
import { WorkspaceGit } from "../apps/mobile/src/WorkspaceGit";

const rn = await vi.hoisted(async () => {
  const { createRequire } = await import("node:module");
  const { resolve } = await import("node:path");
  return createRequire(resolve("apps/mobile/package.json"))("react-native-web");
});
vi.mock("../apps/mobile/node_modules/react-native/index.js", () => rn);
vi.mock("../apps/mobile/src/Glass",()=>({Icon:()=>null}));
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
vi.mock("../apps/mobile/node_modules/expo-crypto/build/Crypto.js", async () => {
  const { createHash } = await import("node:crypto");
  return {
    CryptoDigestAlgorithm: { SHA256: "sha256" },
    randomUUID: () => "comment-id",
    digestStringAsync: async (algorithm: string, text: string) =>
      createHash(algorithm).update(text).digest("hex"),
  };
});
vi.mock("../apps/mobile/src/runtime", () => ({ reviewsFor: vi.fn() }));

const load = createRequire(resolve("apps/mobile/package.json"));
const { act, createElement: h } = load("react") as typeof import("react");
const { createRoot } = load(
  "react-dom/client",
) as typeof import("react-dom/client");
let root: ReturnType<typeof createRoot>;
let store: MobileReviewStore;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  root = createRoot(document.body.appendChild(document.createElement("div")));
  store = new MobileReviewStore(
    {
      getItemAsync: async () => null,
      setItemAsync: async () => {},
      deleteItemAsync: async () => {},
    },
    "phone",
  );
  vi.mocked(reviewsFor).mockReturnValue(store);
});
afterEach(() => {
  act(() => root.unmount());
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

const file = {
  path: "src/file.txt",
  area: "working",
  status: "M",
  version: "a".repeat(64),
};
const diff = {
  path: file.path,
  area: file.area,
  kind: "patch",
  additions: 1,
  deletions: 1,
  patch: "@@ -1,2 +1,2 @@\n untouched\n-old\n+new\n",
};
const action = "加入对话草稿";
function button(label: string) {
  return Array.from(
    document.querySelectorAll<HTMLElement>('[role="button"]'),
  ).find((el) => (el.getAttribute("aria-label") || el.textContent) === label);
}
function click(label: string) {
  const el = button(label);
  expect(el, label).toBeDefined();
  return act(async () => el!.click());
}
function input() {
  return document.querySelector<HTMLTextAreaElement>("textarea");
}
function edit(value: string) {
  return act(async () => {
    const field = input()!;
    Object.getOwnPropertyDescriptor(
      HTMLTextAreaElement.prototype,
      "value",
    )!.set!.call(field, value);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
type Props = Parameters<typeof WorkspaceGit>[0];
async function openReview(overrides: Partial<Props> = {}) {
  const appendFeedback = vi.fn((_text: string) => true);
  const read = vi.fn(async () => diff);
  const request = vi.fn(async ({ method }: { method: string }) => {
    if (method === "capabilities.get") return { git: { readOnly: true } };
    if (method === "git.status") return { branch: "main", changes: [file] };
    if (method === "git.diff") return read();
    throw Error(method);
  });
  const props: Props = {
    hostId: "host",
    deviceId: "phone",
    workspace: "/work",
    sessionId: "session",
    workspaceId: "space",
    active: true,
    online: true,
    remote: {
      request: async <T>(value: { method: string }) =>
        (await request(value)) as T,
    },
    appendFeedback,
    ...overrides,
  };
  const render = (updates: Partial<Props>) =>
    act(async () => root.render(h(WorkspaceGit, { ...props, ...updates })));
  await render({});
  await click("查看工作区差异：src/file.txt");
  await click("选择差异行");
  await act(async () =>
    document.querySelector<HTMLElement>('[data-testid="git-line--2"]')!.click(),
  );
  await click("写评论");
  return { appendFeedback, read, request, render };
}

it("appends exactly the previewed feedback on demand and keeps the local review", async () => {
  const { appendFeedback, request } = await openReview();
  expect(button(action)?.getAttribute("aria-disabled")).toBe("true");
  await edit("  修改这一行  ");
  await click("预览反馈");
  const preview = document.querySelector(
    '[data-testid="git-copy-text"]',
  )!.textContent;
  expect(preview).toBe(
    "src/file.txt (working) +2\n" + file.version + "\n+new\n\n修改这一行",
  );
  expect(appendFeedback).not.toHaveBeenCalled();
  await click(action);
  expect(appendFeedback).toHaveBeenCalledExactlyOnceWith(preview);
  expect(input()).toBeNull();
  expect(store.snapshot().items).toMatchObject([{ text: "  修改这一行  " }]);
  await click("编辑评论");
  expect(input()?.value).toBe("  修改这一行  ");
  expect(request.mock.calls.map(([call]) => call.method)).toEqual([
    "capabilities.get",
    "git.status",
    "capabilities.get",
    "git.diff",
    "git.diff",
  ]);
  expect(request).toHaveBeenLastCalledWith({
    method: "git.diff",
    params: {
      workspace: "/work",
      workspaceId: "space",
      area: file.area,
      path: file.path,
      version: file.version,
    },
  });
});

it("keeps clipboard copy independent and falls back to selection after denial", async () => {
  const writeText = vi
    .fn()
    .mockResolvedValueOnce(undefined)
    .mockRejectedValueOnce(Error("denied"));
  vi.stubGlobal(
    "navigator",
    Object.assign(Object.create(navigator), { clipboard: { writeText } }),
  );
  const { appendFeedback, read } = await openReview();
  await edit("copy this");
  await click("复制反馈");
  expect(writeText).toHaveBeenCalledExactlyOnceWith(
    expect.stringContaining("copy this"),
  );
  await click("复制反馈");
  expect(
    document.querySelector('[data-testid="git-copy-text"]')?.textContent,
  ).toBe(writeText.mock.calls[0][0]);
  expect(appendFeedback).not.toHaveBeenCalled();
  expect(read).toHaveBeenCalledTimes(1);
});

it.each([{ appendFeedback: undefined }, { sessionId: "" }])(
  "keeps preview available without a conversation target (%o)",
  async (overrides) => {
    const { appendFeedback } = await openReview(overrides);
    await edit("copy this");
    expect(button(action)).toBeUndefined();
    await click("预览反馈");
    expect(
      document.querySelector('[data-testid="git-copy-text"]')?.textContent,
    ).toContain("copy this");
    expect(appendFeedback).not.toHaveBeenCalled();
  },
);

it("keeps the comment open and retryable when the destination refuses the append", async () => {
  const { appendFeedback } = await openReview();
  await edit("keep this");
  appendFeedback.mockReturnValueOnce(false);
  await click(action);
  expect(input()?.value).toBe("keep this");
  expect(document.querySelector('[role="alert"]')).not.toBeNull();
  await click(action);
  expect(input()).toBeNull();
});

it("keeps the editor mounted across edits and disables stale offline feedback", async () => {
  const { appendFeedback, read, render } = await openReview();
  const original = input();
  for (const value of ["a", "ab", "", "  ", "new"]) {
    await edit(value);
    expect(input()).toBe(original);
    expect(input()?.value).toBe(value);
  }
  await render({ online: false });
  expect(button(action)?.getAttribute("aria-disabled")).toBe("true");
  await click(action);
  expect(appendFeedback).not.toHaveBeenCalled();
  expect(read).toHaveBeenCalledTimes(1);
  expect(input()?.value).toBe("new");
});

it("refuses stale changes and failed access checks without dropping the comment", async () => {
  const { appendFeedback, read } = await openReview();
  await edit("keep this");
  read.mockResolvedValueOnce({
    ...diff,
    patch: diff.patch.replace("+new", "+later"),
  });
  await click(action);
  expect(input()?.value).toBe("keep this");
  expect(document.querySelector('[role="alert"]')).not.toBeNull();
  read.mockRejectedValueOnce(
    Object.assign(Error("denied"), { code: "FORBIDDEN" }),
  );
  await click(action);
  expect(appendFeedback).not.toHaveBeenCalled();
  expect(input()?.value).toBe("keep this");
});

it.each(["session", "offline", "close", "edit", "disabled", "device reset"])(
  "ignores a late recheck following %s and suppresses double taps",
  async (change) => {
    const { appendFeedback, read, render } = await openReview();
    await edit("old text");
    const check = Promise.withResolvers<typeof diff>();
    read.mockReturnValueOnce(check.promise);
    await click(action);
    await click(action);
    expect(read).toHaveBeenCalledTimes(2);
    if (change === "session") await render({ sessionId: "other" });
    if (change === "offline") await render({ online: false });
    if (change === "close") await click("完成");
    if (change === "edit") await edit("new text");
    if (change === "disabled") await render({ appendFeedback: undefined });
    if (change === "device reset") await act(async () => store.forget());
    await act(async () => check.resolve(diff));
    expect(appendFeedback).not.toHaveBeenCalled();
    if (change === "device reset") expect(input()).toBeNull();
    expect(store.snapshot().items).toHaveLength(
      change === "device reset" ? 0 : 1,
    );
  },
);
