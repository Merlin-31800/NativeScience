// @vitest-environment jsdom
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ThemeProvider, useTheme } from "../apps/mobile/src/Theme";
import { FilePreview } from "../apps/mobile/src/FilePreview";
import { WorkspaceGit } from "../apps/mobile/src/WorkspaceGit";

const rn = await vi.hoisted(async () => {
  const { createRequire } = await import("node:module");
  const { resolve } = await import("node:path");
  return createRequire(resolve("apps/mobile/package.json"))("react-native-web");
});
vi.mock("../apps/mobile/node_modules/react-native/index.js", () => rn);
vi.mock("../apps/mobile/src/Typography", () => ({
  Text: rn.Text,
  TextInput: rn.TextInput,
}));
vi.mock("../apps/mobile/src/MessageContent", () => ({
  MessageMarkdown: () => null,
}));
// The file action sheet imports native glass modules unavailable in jsdom.
// Keep the real source and diff rows, including the actual token renderer.
vi.mock("../apps/mobile/src/GlassModal", () => ({
  GlassModal: ({ children }: { children: (close: () => void) => unknown }) =>
    children(() => {}),
}));
vi.mock("../apps/mobile/src/GitReviewSheets", () => ({
  SwitchFile: () => null,
  ReviewComment: ({ draft }: { draft: { range: unknown } }) =>
    JSON.stringify(draft.range),
  CommentList: () => null,
}));
vi.mock("../apps/mobile/node_modules/expo-crypto/build/Crypto.js", () => ({
  CryptoDigestAlgorithm: { SHA256: "SHA-256" },
  randomUUID: () => "unique",
  digestStringAsync: async () => "f".repeat(64),
}));
vi.mock("../apps/mobile/src/runtime", () => {
  const state = { status: "ready", items: [] };
  return {
    reviewsFor: () => ({
      subscribe: () => () => {},
      snapshot: () => state,
      load: async () => {},
    }),
  };
});

const load = createRequire(resolve("apps/mobile/package.json"));
const { act, createElement: h } = load("react") as typeof import("react");
const { createRoot } = load(
  "react-dom/client",
) as typeof import("react-dom/client");
let root: ReturnType<typeof createRoot>;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  root = createRoot(document.body.appendChild(document.createElement("div")));
});
afterEach(() => {
  act(() => root.unmount());
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

function Toggle() {
  return h("button", { id: "toggle", onClick: useTheme().toggleTheme });
}
function keyword(list: string) {
  return Array.from(
    document.querySelectorAll<HTMLElement>('[data-testid="' + list + '"] span'),
  ).find((span) => span.textContent === "const");
}
async function waitForColor(list: string) {
  const deadline = Date.now() + 3000;
  while (!keyword(list) && Date.now() < deadline)
    await act(() => new Promise<void>((resolve) => setTimeout(resolve, 16)));
  expect(keyword(list)).toBeDefined();
  return keyword(list)!;
}

it("keeps one selectable source line, recolors on theme switch and clears stale spans", async () => {
  const preview = (path: string, content: string) =>
    h(
      ThemeProvider,
      {},
      h(Toggle),
      h(FilePreview, {
        file: {
          path,
          content,
          bytes: content.length,
          updatedAt: 0,
          kind: "text",
          language: "TypeScript",
          markdown: false,
        },
        open: vi.fn(),
      }),
    );
  await act(async () =>
    root.render(preview("a.ts", '\tconst name = "<tag>";\r\n')),
  );
  const span = await waitForColor("file-source");
  expect(span.style.color).toBe("rgb(207, 34, 46)");
  expect(span.parentElement?.textContent).toBe('    const name = "<tag>";');
  expect(document.querySelector("tag")).toBeNull();
  expect(getComputedStyle(span.parentElement!).userSelect).toBe("text");
  await act(async () => document.getElementById("toggle")!.click());
  expect(keyword("file-source")?.style.color).toBe("rgb(255, 123, 114)");
  await act(async () => root.render(preview("a.txt", "plain replacement")));
  expect(keyword("file-source")).toBeUndefined();
  expect(document.body.textContent).toContain("plain replacement");
  expect(document.body.textContent).not.toContain("<tag>");
});

it("preserves diff signs, selectable text and both themes after loading a patch", async () => {
  const file = {
    path: "a.ts",
    area: "working",
    status: "M",
    version: "a".repeat(64),
  };
  const remote = {
    async request<T>({ method }: { method: string }): Promise<T> {
      if (method === "capabilities.get")
        return { git: { readOnly: true } } as T;
      if (method === "git.status")
        return { branch: "main", changes: [file] } as T;
      if (method === "git.diff")
        return {
          ...file,
          kind: "patch",
          additions: 1,
          deletions: 1,
          patch: "@@ -1 +1 @@\n-const a = 1;\n+const a = 2;\n",
        } as T;
      throw new Error("unexpected request");
    },
  };
  await act(async () =>
    root.render(
      h(
        ThemeProvider,
        {},
        h(Toggle),
        h(WorkspaceGit, {
          hostId: "test-host",
          deviceId: "test-device",
          workspace: "/tmp/example",
          active: true,
          online: true,
          remote,
        }),
      ),
    ),
  );
  await act(async () =>
    document.querySelector<HTMLElement>('[aria-label$="a.ts"]')!.click(),
  );
  const span = await waitForColor("git-diff-lines");
  expect(span.parentElement?.textContent).toBe("−const a = 1;");
  expect(getComputedStyle(span.parentElement!).userSelect).toBe("text");
  expect(document.body.textContent).toContain("+const a = 2;");
  expect(span.style.color).toBe("rgb(207, 34, 46)");
  await act(async () => document.getElementById("toggle")!.click());
  expect(keyword("git-diff-lines")?.style.color).toBe("rgb(255, 123, 114)");
  await act(async () =>
    document.querySelector<HTMLElement>('[aria-label="选择差异行"]')!.click(),
  );
  const deleted = keyword("git-diff-lines")!;
  expect(getComputedStyle(deleted.parentElement!).userSelect).toBe("none");
  await act(async () => deleted.click());
  const write = Array.from(
    document.querySelectorAll<HTMLElement>('[role="button"]'),
  ).find((element) => element.textContent === "写评论");
  await act(async () => write!.click());
  expect(document.body.textContent).toContain(
    JSON.stringify({ start: 1, end: 1, hunk: 0 }),
  );
});
