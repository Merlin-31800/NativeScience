// @vitest-environment jsdom
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { PermissionControl } from "../apps/mobile/src/PermissionControl";

const rn = await vi.hoisted(async () => {
  const { createRequire } = await import("node:module");
  const { resolve } = await import("node:path");
  return createRequire(resolve("apps/mobile/package.json"))("react-native-web");
});
vi.mock("../apps/mobile/node_modules/react-native/index.js", () => rn);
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
const select = vi.fn();
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  root = createRoot(document.body.appendChild(document.createElement("div")));
  select.mockClear();
});
afterEach(() => {
  act(() => root.unmount());
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});
function render(props: Partial<Parameters<typeof PermissionControl>[0]> = {}) {
  return act(async () =>
    root.render(
      h(PermissionControl, {
        mode: undefined,
        desktopMode: "ask",
        disabled: false,
        onSelect: select,
        options: ["ask", "plan", "guarded", "bypass"],
        ...props,
      }),
    ),
  );
}
function find(id: string) {
  return document.querySelector<HTMLElement>(
    '[data-testid="permission-' + id + '"]',
  );
}
function press(id: string) {
  return act(async () => find(id)!.click());
}

it("exposes the desktop default and lets the user choose or reset a per-session override", async () => {
  await render();
  expect(find("trigger")?.textContent).toContain("跟随电脑 · 询问模式");
  await press("trigger");
  expect(find("follow")?.getAttribute("aria-checked")).toBe("true");
  expect(find("plan")?.textContent).toContain("只读");
  await press("plan");
  expect(select).toHaveBeenCalledExactlyOnceWith("plan");
  expect(find("plan")).toBeNull();
  await render({ mode: "plan" });
  expect(find("trigger")?.textContent).toContain("计划模式");
  await press("trigger");
  await press("ask");
  await render({ mode: "ask" });
  await press("trigger");
  await press("follow");
  expect(select.mock.calls).toEqual([["plan"], ["ask"]]);
  expect(find("confirm")?.textContent).toContain("确认跟随电脑");
  await press("confirm");
  expect(select.mock.calls).toEqual([["plan"], ["ask"], [undefined]]);
});

it("requires confirmation even when the cached desktop policy is restrictive", async () => {
  await render({ mode: "plan", desktopMode: "ask" });
  await press("trigger");
  await press("follow");
  expect(select).not.toHaveBeenCalled();
  expect(document.body.textContent).toContain("完全访问");
  await render({ mode: "plan", desktopMode: "bypass" });
  expect(find("confirm")).toBeNull();
  expect(select).not.toHaveBeenCalled();
});

it.each(["guarded", "bypass"] as const)(
  "requires explicit confirmation for %s and forgets canceled choices",
  async (mode) => {
    await render();
    await press("trigger");
    await press(mode);
    expect(select).not.toHaveBeenCalled();
    expect(find("confirm")?.textContent).toContain(
      mode === "guarded" ? "启用智能防护" : "启用完全访问",
    );
    await press("cancel");
    expect(select).not.toHaveBeenCalled();
    await press(mode);
    await press("close");
    await press("trigger");
    expect(find("confirm")).toBeNull();
    await press(mode);
    await press("confirm");
    expect(select).toHaveBeenCalledExactlyOnceWith(mode);
    expect(find("confirm")).toBeNull();
  },
);

it.each(["guarded", "bypass"] as const)(
  "also checks elevation via a %s desktop default",
  async (desktopMode) => {
    await render({ mode: "plan", desktopMode });
    await press("trigger");
    await press("follow");
    expect(select).not.toHaveBeenCalled();
    expect(find("confirm")?.textContent).toContain("确认跟随电脑");
    expect(document.body.textContent).toContain(
      desktopMode === "guarded" ? "智能防护" : "完全访问",
    );
    await press("confirm");
    expect(select).toHaveBeenCalledExactlyOnceWith(undefined);
  },
);

it("does not offer unavailable overrides even if the desktop default is active", async () => {
  await render({ options: ["ask", "plan"] });
  await press("trigger");
  for (const mode of ["guarded", "bypass"]) {
    expect(find(mode)?.getAttribute("aria-disabled")).toBe("true");
    expect(find(mode)?.textContent).toContain("电脑");
    await press(mode);
  }
  expect(find("confirm")).toBeNull();
  expect(select).not.toHaveBeenCalled();
});

it.each([
  { options: ["plan"] as const },
  { disabled: true },
  { desktopMode: "plan" as const },
  { mode: "plan" as const },
])(
  "discards pending confirmations when the target or policy changes (%o)",
  async (props) => {
    await render();
    await press("trigger");
    await press("bypass");
    const old = find("confirm")!;
    await render(props);
    expect(old.isConnected).toBe(false);
    await act(async () => old.click());
    expect(select).not.toHaveBeenCalled();
    await render({ disabled: true });
    expect(find("trigger")?.getAttribute("aria-disabled")).toBe("true");
    await press("trigger");
    expect(find("bypass")).toBeNull();
  },
);
