// @vitest-environment jsdom
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { MobileReviewStore } from "../apps/mobile/src/MobileReviewStore";
import { reviewsFor } from "../apps/mobile/src/runtime";
import { WorkspaceGit } from "../apps/mobile/src/WorkspaceGit";
import type { GitChange, GitDiff } from "../src/shared/remoteGit";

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
  GlassModal: ({ children }: { children: (close: () => void) => unknown }) =>
    children(() => {}),
}));
vi.mock("../apps/mobile/node_modules/expo-crypto/build/Crypto.js", async () => {
  const { createHash } = await import("node:crypto");
  return {
    CryptoDigestAlgorithm: { SHA256: "sha256" },
    randomUUID: () => "review",
    digestStringAsync: async (_: string, text: string) =>
      createHash("sha256").update(text).digest("hex"),
  };
});
vi.mock("../apps/mobile/src/runtime", () => ({ reviewsFor: vi.fn() }));

const load = createRequire(resolve("apps/mobile/package.json"));
const { act, createElement: h } = load("react") as typeof import("react");
const { createRoot } = load(
  "react-dom/client",
) as typeof import("react-dom/client");
let root: ReturnType<typeof createRoot>;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  root = createRoot(document.body.appendChild(document.createElement("div")));
  vi.mocked(reviewsFor).mockReturnValue(
    new MobileReviewStore(
      {
        getItemAsync: async () => null,
        setItemAsync: async () => {},
        deleteItemAsync: async () => {},
      },
      "phone",
    ),
  );
});
afterEach(() => {
  act(() => root.unmount());
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

const file = (
  path: string,
  area: GitChange["area"] = "working",
): GitChange => ({ path, area, status: "M", version: "a".repeat(64) });
const patch = (f: GitChange): GitDiff => ({
  path: f.path,
  area: f.area,
  kind: "patch",
  additions: 1,
  deletions: 1,
  patch: "@@ -1 +1 @@\n-old\n+" + f.area + " " + f.path + "\n",
});
const both = [file("a.txt", "staged"), file("a.txt"), file("b.txt")];
function id(name: string) {
  return document.querySelector<HTMLElement>('[data-testid="' + name + '"]');
}
function button(name: string, scope: HTMLElement = document.body) {
  return [...scope.querySelectorAll<HTMLElement>('[role="button"]')].find(
    (el) => (el.getAttribute("aria-label") || el.textContent) === name,
  );
}
async function click(el: HTMLElement | null | undefined) {
  expect(el).toBeTruthy();
  await act(async () => {
    el!.click();
  });
}
type Props = Parameters<typeof WorkspaceGit>[0];
async function setup(
  files = both,
  read: (f: GitChange) => Promise<GitDiff> = async (f) => patch(f),
  writable: string[] = [],
  partial = { limited: false, omitted: 0 },
) {
  const onTotals = vi.fn();
  const appendFeedback = vi.fn(() => true);
  const requests: GitChange[] = [];
  const request = vi.fn(
    async ({ method, params }: { method: string; params: any }) => {
      if (method === "capabilities.get")
        return { git: { readOnly: true }, writableWorkspaceIds: writable };
      if (method === "git.status")
        return {
          branch: "main",
          changes: files,
          ...partial,
          readOnly: true,
        };
      if (method === "git.diff") {
        requests.push(params);
        return read(params);
      }
      throw Error(method);
    },
  );
  const base: Props = {
    hostId: "host",
    workspace: "/work",
    workspaceId: "space",
    sessionId: "session",
    deviceId: "device",
    online: true,
    active: true,
    onTotals,
    appendFeedback,
    remote: { request: async <T>(p: any) => (await request(p)) as T },
  };
  const render = async (overrides: Partial<Props> = {}) =>
    act(async () => root.render(h(WorkspaceGit, { ...base, ...overrides })));
  await render();
  return { render, appendFeedback, requests, onTotals };
}

it("groups both sides of a path in a single scroll view and folds files or hunks independently", async () => {
  const { requests } = await setup();
  expect(requests).toHaveLength(0);
  await click(id("git-continuous-open"));
  expect(id("git-continuous-scroll")).toBeTruthy();
  expect(id("git-continuous-lines-0")?.textContent).toContain("staged a.txt");
  expect(id("git-continuous-lines-1")?.textContent).toContain("working a.txt");
  expect(id("git-continuous-lines-2")?.textContent).toContain("working b.txt");
  await click(id("git-continuous-collapse-0"));
  expect(id("git-continuous-lines-0")).toBeNull();
  expect(id("git-continuous-lines-1")).toBeTruthy();
  await click(id("git-continuous-hunk-1-0"));
  expect(id("git-continuous-lines-1")?.textContent).not.toContain(
    "working a.txt",
  );
  expect(id("git-continuous-lines-2")?.textContent).toContain("working b.txt");
  await click(id("git-continuous-collapse-0"));
  expect(id("git-continuous-lines-0")).toBeTruthy();
  await click(button("返回变更列表"));
  expect(id("git-change-list")).toBeTruthy();
});
it("rechecks the exact side and retains selection scope when appending feedback", async () => {
  const { appendFeedback, requests } = await setup();
  await click(id("git-continuous-open"));
  await click(button("分段导航与批注", id("git-continuous-file-1")!));
  await click(button("选择差异行", id("git-continuous-file-1")!));
  await click(id("git-line--1"));
  await click(button("写评论"));
  await act(async () => {
    const field = document.querySelector("textarea")!;
    Object.getOwnPropertyDescriptor(
      HTMLTextAreaElement.prototype,
      "value",
    )!.set!.call(field, "check the change");
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await click(id("git-append-feedback"));
  expect(appendFeedback).toHaveBeenCalledExactlyOnceWith(
    "a.txt (working) +1\n" +
      "a".repeat(64) +
      "\n+working a.txt\n\ncheck the change",
  );
  expect(requests.at(-1)).toMatchObject({
    path: "a.txt",
    area: "working",
    workspaceId: "space",
    version: "a".repeat(64),
  });
  expect(button("编辑评论", id("git-continuous-file-0")!)).toBeUndefined();
  expect(button("编辑评论", id("git-continuous-file-1")!)).toBeTruthy();
});
it("loads only the nearby files and limits concurrent work", async () => {
  const wait = Promise.withResolvers<GitDiff>();
  const { requests } = await setup(
    Array.from({ length: 500 }, (_, i) => file(i + ".txt")),
    () => wait.promise,
  );
  await click(id("git-continuous-open"));
  expect(requests).toHaveLength(2);
  expect(id("git-continuous-file-499")).toBeNull();
  await click(button("返回变更列表"));
  await act(async () => wait.resolve(patch(file("0.txt"))));
  expect(requests).toHaveLength(2);
  expect(id("git-continuous-scroll")).toBeNull();
});
it("does not leak old replies across workspace changes or let a single bad patch hide the rest", async () => {
  const wait = Promise.withResolvers<GitDiff>();
  const { render } = await setup(both, async (f) => {
    if (f.area === "staged") return wait.promise;
    if (f.path === "a.txt") return patch(file("different.txt"));
    return patch(f);
  });
  await click(id("git-continuous-open"));
  expect(id("git-continuous-lines-1")).toBeNull();
  expect(id("git-continuous-lines-2")?.textContent).toContain("working b.txt");
  expect(document.body.textContent).not.toContain("different.txt");
  await render({ workspaceId: "changed" });
  await act(async () => wait.resolve(patch(file("private.txt", "staged"))));
  expect(document.body.textContent).not.toContain("private.txt");
  expect(id("git-change-list")).toBeTruthy();
});
it("never mounts a write action under a different grant or when offline", async () => {
  const { render } = await setup(both, undefined, ["other"]);
  expect(id("git-actions-trigger")).toBeNull();
  await render({ workspaceId: "other" });
  expect(id("git-actions-trigger")).toBeTruthy();
  await render({ workspaceId: "other", online: false });
  expect(id("git-actions-trigger")).toBeNull();
});
it("reuses full diff totals when returning to chat and clears them on clean refresh", async () => {
  const files = [...both];
  const { requests, onTotals, render } = await setup(files);
  expect(onTotals).toHaveBeenLastCalledWith(undefined);
  await click(id("git-continuous-open"));
  expect(onTotals).toHaveBeenLastCalledWith({ additions: 3, deletions: 3 });
  await render({ active: false });
  expect(onTotals).toHaveBeenLastCalledWith({ additions: 3, deletions: 3 });
  expect(requests).toHaveLength(3);
  files.length = 0;
  await render({ active: true });
  expect(onTotals).toHaveBeenLastCalledWith(undefined);
});

it("does not report a workspace total when a patch is unavailable", async () => {
  const { onTotals } = await setup(both, async f => f.path === "b.txt"
    ? { ...patch(f), kind: "unavailable", reason: "binary" } : patch(f));
  await click(id("git-continuous-open"));
  expect(onTotals.mock.calls.every(([total]) => total === undefined)).toBe(true);
});

it("preserves partial status notices when reading changes in sequence", async () => {
  const { onTotals } = await setup(both, undefined, [], { limited: true, omitted: 3 });
  await click(id("git-continuous-open"));
  expect(onTotals.mock.calls.every(([total]) => total === undefined)).toBe(true);
  expect(document.body.textContent).toContain("仅显示前 500 项");
  expect(document.body.textContent).toContain("3 项路径无法安全预览");
});
it("requires an actual workspace grant list, never a substring match", async () => {
  await setup(both, undefined, "other-space" as unknown as string[]);
  expect(id("git-actions-trigger")).toBeNull();
});
it("keeps blocked paths as status-only and leaves continuous mode on a clean refresh", async () => {
  const files = [
    { ...file("private.txt"), blocked: "protected file" },
    file("public.txt"),
  ];
  const { requests } = await setup(files);
  await click(id("git-continuous-open"));
  expect(requests.map((item) => item.path)).toEqual(["public.txt"]);
  expect(id("git-continuous-file-0")?.textContent).toContain("protected file");
  expect(id("git-continuous-lines-1")?.textContent).toContain(
    "working public.txt",
  );
  files.length = 0;
  await click(button("刷新 Git 变更"));
  expect(id("git-change-list")).toBeTruthy();
  expect(button("返回变更列表")).toBeUndefined();
});
it("jumps beyond the mounted files, switches wrapping and opens that single file", async () => {
  const { requests } = await setup(
    Array.from({ length: 16 }, (_, i) => file(i + ".txt")),
  );
  await click(id("git-continuous-open"));
  expect(id("git-continuous-file-9")).toBeNull();
  await click(id("git-continuous-jump"));
  await click(button("查找变更文件"));
  await act(async()=>{
    const search=document.querySelector<HTMLInputElement>('[aria-label="搜索变更文件"]')!;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,"value")!.set!.call(search,"9.txt");
    search.dispatchEvent(new Event("input",{bubbles:true}));
  });
  await click(button("切换到工作区：9.txt"));
  expect(id("git-continuous-lines-9")?.textContent).toContain("working 9.txt");
  expect(id("git-continuous-wrap")).toBeNull();
  await click(id("git-continuous-options"));
  expect(document.body.textContent).toContain("当前文件 10 / 16");
  expect(id("git-continuous-wrap")?.textContent).toContain("横向滚动");
  await click(id("git-continuous-wrap"));
  expect(id("git-continuous-wrap")?.textContent).toContain("自动换行");
  await click(id("git-continuous-single-9"));
  expect(id("git-continuous-scroll")).toBeNull();
  expect(id("git-diff-lines")?.textContent).toContain("working 9.txt");
  expect(requests.at(-1)).toMatchObject({ path: "9.txt", area: "working" });
});
it("bounds rendered line count for large files", async () => {
  await setup([file("large.txt")], async (f) => ({
    ...patch(f),
    patch: "@@ -0,0 +1,4999 @@\n" + "+line of text\n".repeat(4999),
  }));
  await click(id("git-continuous-open"));
  const lines =
    id("git-continuous-lines-0")!.textContent!.match(/line of text/g) ?? [];
  expect(lines.length).toBeGreaterThan(0);
  expect(lines.length).toBeLessThan(300);
});
