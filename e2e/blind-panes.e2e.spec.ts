import { test, expect } from "@playwright/test";
import { launchNexus, MARKER_ALPHA, MARKER_BETA } from "./helpers";
import type { Locator } from "playwright-core";
import { copyFileSync } from "node:fs";
import { join } from "node:path";

test("独立盲审 - 真实桌面操作", async () => {
  const nexus = await launchNexus({
    titleForLog: "blind-panes",
    routes: [
      {
        name: "mock",
        match: () => true,
        respond: (req) => ({
          content: req.text.includes("SIDE-USER") ? "SIDE-OK" : "MAIN-OK",
        }),
      },
    ],
    prepare: (ws) => {
      copyFileSync("docs/pane-preview/side.png", join(ws, "sample.png"));
    },
  });
  const w = nexus.win;
  w.setDefaultTimeout(7000);
  const shot = async (name: string) => {
    await w.waitForTimeout(220);
    await w.screenshot({
      timeout: 12000,
      path: "docs/pane-preview/blind-" + name + ".png",
    });
  };
  const dump = async () => {
    console.log(await w.locator("body").ariaSnapshot());
    console.log(
      await w
        .locator("[data-testid]:visible")
        .evaluateAll((els) => els.map((e) => e.getAttribute("data-testid"))),
    );
  };
  try {
    await nexus.app.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()[0].setSize(1460, 900),
    );
    await w.waitForTimeout(400);

    const btn = (name: string | RegExp) =>
      w.getByRole("button", { name, exact: typeof name === "string" });
    const panes = w.locator('[data-testid^="pane-pane_"]:visible');
    const main = panes.first();
    const single = await w.getByTestId("desktop-right").boundingBox();
    expect(single).toBeTruthy();
    await btn("打开右侧窗格").click();

    const tab = (prefix: string) => btn(new RegExp(prefix + ".*Close tab"));
    const plus = w.getByTestId("side-new-tab");
    const editor = w
      .getByTestId("source-file-editor")
      .filter({ visible: true });
    const zoom = w.getByTestId("pane-zoom");
    const right = w.getByTestId("desktop-right");
    const openFile = async (name: string) => {
      await w.getByTestId("new-tab-card-files").click();
      await btn(name).click();
    };
    const box = async (loc: Locator) => {
      const r = await loc.boundingBox();
      if (!r) throw Error("无界面元素 " + loc);
      return r;
    };
    const drag = async (
      src: Locator,
      dest: Locator,
      x: number,
      y: number,
      cancel = false,
    ) => {
      const rect = await box(dest);
      const start = await box(src);
      await w.mouse.move(
        start.x + start.width * 0.4,
        start.y + start.height * 0.5,
      );
      await w.mouse.down();
      await w.mouse.move(rect.x + rect.width * x, rect.y + rect.height * y, {
        steps: 18,
      });
      await w.mouse.move(
        rect.x + rect.width * x + 1,
        rect.y + rect.height * y + 1,
      );
      await w.waitForTimeout(80);
      if (cancel) await shot("preview");
      if (cancel) await w.keyboard.press("Escape");
      await w.mouse.up();
      await w.waitForTimeout(120);
    };
    const layout = () =>
      panes.evaluateAll((es) =>
        es.map((e) => [(e as HTMLElement).style.cssText, e.textContent]),
      );
    const paneFor = (name: string) => panes.filter({ has: tab(name) });
    const alpha = paneFor("alpha"),
      beta = paneFor("beta");
    await shot("two-retest");
    expect((await box(right)).x).toEqual(single!.x);
    expect((await box(zoom)).x).toBeLessThan(single!.x);
    await expect(right).toHaveAttribute("aria-expanded", "true");
    await expect(main.getByTestId("main-conversation-title")).toHaveCount(1);
    await expect(main.getByRole("button")).toHaveCount(0);
    await openFile("alpha-e2e.txt");
    await expect(editor).toHaveValue(MARKER_ALPHA + "\n", { timeout: 3000 });
    await editor.fill("Alpha 修订内容");
    const alphaNode = await editor.elementHandle();
    await plus.click();
    await openFile("beta-e2e.txt");
    await expect(editor).toHaveValue(MARKER_BETA + "\n", { timeout: 3000 });
    const betaNode = await editor.elementHandle();
    const intact = async () => {
      expect(await alphaNode!.evaluate((e) => e.isConnected)).toBeTruthy();
      expect(await betaNode!.evaluate((e) => e.isConnected)).toBeTruthy();
      expect(await alphaNode!.inputValue()).toBe("Alpha 修订内容");
      expect(await betaNode!.inputValue()).toBe(MARKER_BETA + "\n");
    };

    const original = await layout();
    await drag(tab("beta"), alpha, 0.98, 0.6, true);
    expect(await layout()).toEqual(original);
    await drag(tab("beta"), alpha, 0.98, 0.6);
    expect((await box(beta)).x).toBeGreaterThan((await box(alpha)).x);
    await expect(editor).toHaveCount(2);
    await shot("files");
    await expect(right).toBeHidden();
    const initialThree = await layout();
    await tab("alpha").click();
    await zoom.click();
    await shot("full");
    await expect(panes).toHaveCount(1);
    await expect(alpha).toBeVisible();
    expect(
      await nexus.app.evaluate(({ BrowserWindow }) =>
        BrowserWindow.getAllWindows()[0].isFullScreen(),
      ),
    ).toBeFalsy();
    await w.keyboard.press("Escape");
    expect(await layout()).toEqual(initialThree);
    await drag(tab("beta"), alpha, 0.5, 0.55);
    await expect(panes).toHaveCount(2);
    await expect(right).toBeVisible();
    await drag(tab("beta"), alpha, 0.04, 0.6);
    expect((await box(beta)).x).toBeLessThan((await box(alpha)).x);
    await drag(tab("beta"), alpha, 0.5, 0.55);
    await drag(tab("beta"), alpha, 0.5, 0.075);
    expect((await box(beta)).y).toBeLessThan((await box(alpha)).y);
    await drag(tab("beta"), alpha, 0.5, 0.55);
    await drag(tab("beta"), alpha, 0.5, 0.95);
    expect((await box(beta)).y).toBeGreaterThan((await box(alpha)).y);
    await intact();

    await right.click();
    await expect(right).toBeHidden();
    await shot("three");
    await tab("新建").getByRole("button").click();
    await expect(right).toBeVisible();
    await right.click();
    await btn("侧边聊天").click();

    const chats = w.locator('[data-testid^="chat-pane-"]:visible');
    await expect(chats).toHaveCount(2, { timeout: 3000 });
    const [m, s] = await chats.evaluateAll((els) =>
      els.map((e) => e.getAttribute("data-testid")!),
    );
    const firstBox = w.getByTestId(m).locator("textarea:visible");
    const sideBox = w.getByTestId(s).locator("textarea:visible");
    await firstBox.fill("MAIN-USER");
    await firstBox.press("Enter");
    await w.getByTestId(m).getByText("MAIN-OK").first().waitFor();
    await firstBox.fill("主窗格草稿");
    await sideBox.fill("SIDE-USER");
    await sideBox.press("Enter");
    await w.getByTestId(s).getByText("SIDE-OK").first().waitFor();
    await sideBox.fill("侧窗格草稿");
    const chatRequests = nexus.mock.requests.filter((req) =>
      req.messages.some((msg) => msg.role === "system"),
    );
    expect(
      chatRequests.some(
        (req) =>
          req.text.includes("SIDE-USER") && !req.text.includes("MAIN-USER"),
      ),
    ).toBeTruthy();
    await expect(firstBox).toHaveValue("主窗格草稿");
    await shot("chat");

    const nav = w.getByRole("complementary");
    const title = w.getByTestId("main-conversation-title");

    const sideChat = paneFor("SIDE-");
    await sideChat.getByTestId("side-new-tab").click();
    await btn("图片").click();
    await btn("sample.png").click();
    await tab("sample").waitFor();
    await drag(tab("SIDE-"), main, 0.55, 0.95);
    await expect(panes).toHaveCount(5);
    await paneFor("sample").getByTestId("side-new-tab").click();
    await w.getByTestId("new-tab-card-terminal").click();
    await tab("终端").waitFor();
    await drag(tab("终端"), paneFor("sample"), 0.55, 0.92);
    await expect(panes).toHaveCount(6);
    await expect(sideBox).toHaveValue("侧窗格草稿");
    await shot("six");

    const resize = async (index: number, dx: number, dy: number) => {
      const r = await box(w.getByTestId("resize-handle").nth(index));
      const x = r.x + r.width * 0.35,
        y = r.y + r.height * 0.35;
      await w.mouse.move(x, y);
      await w.mouse.down();
      await w.mouse.move(x + dx, y + dy, { steps: 12 });
      await w.mouse.up();
    };
    const originalMain = await box(main);
    const originalAlpha = await box(alpha);
    await resize(3, 0, 65);
    await resize(0, 45, 0);
    expect((await box(alpha)).height).toBeGreaterThan(
      originalAlpha.height + 30,
    );
    expect((await box(main)).height).toEqual(originalMain.height);
    expect((await box(main)).width).toBeGreaterThan(originalMain.width + 20);
    const resized = await layout();
    await sideBox.click();
    await zoom.click();
    await shot("sidezoom");
    await expect(panes).toHaveCount(1);
    await expect(sideBox).toBeVisible();
    await zoom.click();
    await expect(sideBox).toHaveValue("侧窗格草稿", { timeout: 2000 });
    expect(await layout()).toEqual(resized);
    await intact();
    await sideChat.getByTestId("side-new-tab").click();
    const limit = await layout();
    await drag(tab("新建"), beta, 0.5, 0.92);
    expect(await layout()).toEqual(limit);
    await drag(tab("新建"), main, 0.5, 0.5);
    expect(await layout()).toEqual(limit);
    await drag(tab("新建"), paneFor("sample"), 0.96, 0.6);
    expect(await layout()).toEqual(limit);
    await shot("boundary");

    const url = nexus.mock.baseURL.replace("/v1", "/__health");
    await w.getByPlaceholder(/搜索或输入网址/).fill(url);
    await w.getByPlaceholder(/搜索或输入网址/).press("Enter");
    await expect
      .poll(() =>
        nexus.app.evaluate(({ webContents }) =>
          webContents.getAllWebContents().map((c) => c.getURL()),
        ),
      )
      .toContain(url);
    await shot("web");
    await nexus.app.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()[0].setSize(980, 690),
    );
    await shot("small");

    await nexus.app.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()[0].setSize(1460, 900),
    );
    await tab("127").getByRole("button").click();
    await expect(sideBox).toHaveValue("侧窗格草稿");
    const geometry = async () => (await layout()).map(([style]) => style);
    const sixGeometry = await geometry();
    const checkHistory = async (name: string) => {
      await nav.getByText(name, { exact: true }).click();
      await expect(title).toHaveText(name, { timeout: 4000 });
      await expect(panes).toHaveCount(6, { timeout: 2000 });
      expect(await geometry()).toEqual(sixGeometry);
      await expect(firstBox).toHaveValue("主窗格草稿", { timeout: 3000 });
      await expect(sideBox).toHaveValue("侧窗格草稿", { timeout: 3000 });
      await intact();
    };
    await checkHistory("SIDE-OK");
    expect((await box(sideBox)).y).toBeLessThan((await box(firstBox)).y);
    await shot("history-side");
    await checkHistory("MAIN-OK");
    await btn("新聊天").click();
    await expect(title).toHaveText("新聊天");
    await expect(sideBox).toHaveValue("侧窗格草稿");
    await checkHistory("MAIN-OK");
    expect((await box(firstBox)).y).toBeLessThan((await box(sideBox)).y);
    await shot("history");
  } catch (e) {
    await shot("fail").catch(() => {});
    await dump().catch(() => {});
    throw e;
  } finally {
    await nexus.app
      .evaluate(({ BrowserWindow }) =>
        BrowserWindow.getAllWindows().forEach((win) => win.destroy()),
      )
      .catch(() => {});
    await nexus.cleanup();
  }
});
