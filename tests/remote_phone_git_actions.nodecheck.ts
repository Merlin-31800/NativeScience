// @vitest-environment jsdom
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { GitActions } from "../apps/mobile/src/GitActions";
import type { GitChange, GitStatus } from "../src/shared/remoteGit";
import { remoteEnvelopeSchema } from "../src/shared/remoteProtocol";

const rn = await vi.hoisted(async () => {
  const { createRequire } = await import("node:module");
  const { resolve } = await import("node:path");
  return createRequire(resolve("apps/mobile/package.json"))("react-native-web");
});
vi.mock("../apps/mobile/node_modules/react-native/index.js", () => rn);
vi.mock(
  "../apps/mobile/node_modules/expo-crypto/build/Crypto.js",
  async () => ({
    randomUUID: (await import("node:crypto")).randomUUID,
  }),
);
vi.mock("../apps/mobile/src/Typography", () => ({
  Text: rn.Text,
  TextInput: rn.TextInput,
}));
vi.mock("../apps/mobile/src/GlassModal", () => ({
  GlassModal: ({
    children,
    onClose,
  }: {
    children: (dismiss: () => void) => unknown;
    onClose: () => void;
  }) => children(onClose),
}));
const load = createRequire(resolve("apps/mobile/package.json"));
const { act, createElement: h } = load("react") as typeof import("react");
const { createRoot } = load(
  "react-dom/client",
) as typeof import("react-dom/client");
let root: ReturnType<typeof createRoot>;
const request = vi.fn(),
  refresh = vi.fn();
const remote = { request };
const working: GitChange = {
  path: "src/one.ts",
  area: "working",
  status: "M",
  version: "a".repeat(64),
};
const added: GitChange = {
  path: "src/new.ts",
  area: "untracked",
  status: "?",
  version: "b".repeat(64),
};
const staged: GitChange = {
  ...working,
  area: "staged",
  version: "c".repeat(64),
};
const renamed: GitChange = {
  path: "new.txt",
  oldPath: "old.txt",
  area: "staged",
  status: "R",
  version: "d".repeat(64),
};
const status: GitStatus = {
  changes: [working, added, staged, renamed],
  branch: "work/review",
  readOnly: true,
  limited: false,
  omitted: 0,
};
const scope = { workspace: "/project", workspaceId: "w1" };
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  root = createRoot(document.body.appendChild(document.createElement("div")));
  request.mockReset().mockResolvedValue({});
  refresh.mockReset();
});
afterEach(() => {
  act(() => root.unmount());
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});
const render = (patch: Partial<Parameters<typeof GitActions>[0]> = {}) =>
  act(async () =>
    root.render(
      h(GitActions, {
        ...scope,
        status,
        remote,
        online: true,
        writable: true,
        onRefresh: refresh,
        ...patch,
      }),
    ),
  );
const item = (id: string) =>
  document.querySelector<HTMLElement>('[data-testid="git-' + id + '"]');
function press(id: string) {
  return act(async () => {
    expect(item(id), id).toBeTruthy();
    item(id)!.click();
  });
}
function message(value: string) {
  const field = item("message") as HTMLTextAreaElement;
  return act(async () => {
    Object.getOwnPropertyDescriptor(
      HTMLTextAreaElement.prototype,
      "value",
    )!.set!.call(field, value);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
function lastWrite() {
  const value = request.mock.calls.at(-1)![0];
  expect(value.method).toBe("git.mutate");
  expect(value.params.operationId).toMatch(/^[0-9a-f-]{36}$/);
  expect(
    remoteEnvelopeSchema.safeParse({
      version: 1,
      id: value.params.operationId,
      request: value,
    }).success,
  ).toBe(true);
  return value.params;
}

it("offers no write targets for a missing ID, old grants, empty changes or a disconnected peer", async () => {
  for (const patch of [
    { workspaceId: undefined },
    { remote: undefined },
    { writable: false },
    { online: false },
    { status: { ...status, changes: [] } },
  ]) {
    await render(patch);
    expect(item("actions-trigger")).toBeNull();
  }
  expect(request).not.toHaveBeenCalled();
});
it.each([
  ["stage", working],
  ["stage", added],
  ["unstage", staged],
  ["restore", working],
] as const)(
  "previews %s on a single file before a scoped versioned write",
  async (action, selected) => {
    await render({ selected });
    await press("actions-trigger");
    await press(action);
    expect(request).not.toHaveBeenCalled();
    expect(item("confirm-files")?.textContent).toContain(selected.path);
    expect(document.body.textContent).toContain(status.branch);
    if (action === "restore")
      expect(document.body.textContent).toContain("无法撤销");
    await press("cancel");
    expect(request).not.toHaveBeenCalled();
    await press(action);
    await press("confirm");
    expect(request).toHaveBeenCalledTimes(1);
    const { area, version, path } = selected;
    expect(lastWrite()).toEqual({
      ...scope,
      action,
      change: { area, version, path },
      operationId: expect.any(String),
    });
    expect(refresh).toHaveBeenCalledTimes(1);
  },
);
it("selects a list entry by area as well as path and excludes unsupported operations", async () => {
  await render();
  await press("actions-trigger");
  await press("pick-untracked-src/new.ts");
  expect(item("stage")).not.toBeNull();
  expect(item("restore")).toBeNull();
  await render({ selected: renamed });
  await press("actions-trigger");
  expect(item("unstage")).toBeNull();
  expect(item("restore")).toBeNull();
  expect(request).not.toHaveBeenCalled();
});
it("commits the entire displayed index on the same branch and nothing from the worktree", async () => {
  await render();
  await press("actions-trigger");
  await press("commit");
  expect(document.body.textContent).toContain(status.branch);
  const paths = item("confirm-files")!.textContent!;
  expect(paths).toContain("src/one.ts");
  expect(paths).toContain("old.txt");
  expect(paths).toContain("new.txt");
  expect(paths).not.toContain(added.path);
  await message("  ");
  await press("confirm");
  expect(request).not.toHaveBeenCalled();
  await message("  Record changes  ");
  request.mockResolvedValueOnce({ commit: "9".repeat(40) });
  await press("confirm");
  expect(lastWrite()).toEqual({
    ...scope,
    action: "commit",
    operationId: expect.any(String),
    branch: status.branch,
    staged: [staged, renamed].map(({ path, version }) => ({ path, version })),
    message: "Record changes",
  });
  expect(refresh).toHaveBeenCalledTimes(1);
});
it("does not commit a partial or protected index", async () => {
  for (const patch of [
    { limited: true },
    { omitted: 1 },
    { changes: [{ ...staged, blocked: "blocked" }] },
  ]) {
    await render({ status: { ...status, ...patch } });
    await press("actions-trigger");
    await press("commit");
    expect(item("confirm")).toBeNull();
    await render({ writable: false });
  }
  expect(request).not.toHaveBeenCalled();
});
it("rejects an old confirmation after a version change, workspace swap, or revocation", async () => {
  await render({ selected: working });
  await press("actions-trigger");
  await press("restore");
  const original = item("confirm")!;
  const next = { ...working, version: "f".repeat(64) };
  await render({ selected: next, status: { ...status, changes: [next] } });
  expect(original.isConnected).toBe(false);
  await act(async () => original.click());
  expect(request).not.toHaveBeenCalled();
  expect(item("operation-error")).not.toBeNull();
  await render({ workspaceId: "w2", selected: working });
  expect(item("confirm")).toBeNull();
  await press("actions-trigger");
  await press("restore");
  await render({ writable: false });
  expect(item("confirm")).toBeNull();
  expect(request).not.toHaveBeenCalled();
});
it("sends a double click once, ignores a late result after unmount and never retries automatically", async () => {
  let finish!: () => void;
  request.mockImplementationOnce(
    () =>
      new Promise<void>((resolve) => {
        finish = resolve;
      }),
  );
  await render({ selected: working });
  await press("actions-trigger");
  await press("stage");
  const confirm = item("confirm")!;
  await act(async () => {
    confirm.click();
    confirm.click();
  });
  expect(request).toHaveBeenCalledTimes(1);
  await render({ online: false });
  await act(async () => finish());
  await render({ selected: working });
  expect(request).toHaveBeenCalledTimes(1);
  expect(refresh).not.toHaveBeenCalled();
});
it("starts clean on a new peer and drops late responses from the old peer", async () => {
  let reject!: (reason: Error) => void;
  request.mockImplementationOnce(
    () =>
      new Promise<void>((_, fail) => {
        reject = fail;
      }),
  );
  await render({ selected: working });
  await press("actions-trigger");
  await press("stage");
  await press("confirm");
  const other = { request: vi.fn() };
  await render({ selected: working, remote: other });
  expect(item("confirm")).toBeNull();
  await press("actions-trigger");
  await press("stage");
  await act(async () => reject(new Error("late rejection")));
  expect(item("operation-error")).toBeNull();
  expect(other.request).not.toHaveBeenCalled();
  await press("confirm");
  expect(other.request).toHaveBeenCalledTimes(1);
  expect(refresh).toHaveBeenCalledTimes(1);
});
it.each([
  "GIT_STAGED_MISMATCH",
  "FORBIDDEN",
  "CONFLICT",
  "GIT_IDENTITY",
  "TIMEOUT",
])(
  "requires fresh review after %s and keeps the message available",
  async (code) => {
    request.mockRejectedValueOnce(
      Object.assign(new Error("private host data"), { code }),
    );
    await render();
    await press("actions-trigger");
    await press("commit");
    await message("note");
    await press("confirm");
    expect(item("operation-error")).not.toBeNull();
    expect(document.body.textContent).not.toContain("private host data");
    expect((item("message") as HTMLTextAreaElement).value).toBe("note");
    item("confirm")?.click();
    expect(request).toHaveBeenCalledTimes(1);
    await press("refresh");
    expect(refresh).toHaveBeenCalledTimes(1);
  },
);
