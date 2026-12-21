import assert from "node:assert/strict";
import path from "node:path";

export async function checkMobileFilesUi(page, fixture, evidence, report) {
  const click = (name) =>
    page.getByRole("button", { name, exact: true }).click();
  const text = (value) => page.getByText(value, { exact: true }).waitFor();
  const open = (name) => click(`预览文件：${name}`);
  const dir = (name) => click(`打开目录：${name}`);
  const root = () => click("跳转目录：工作区");
  await page.getByRole("button", { name: "工作区工具", exact: true }).click();
  await page.getByRole("tab", { name: "文件", exact: true }).click();
  await page
    .getByRole("button", { name: "预览文件：README.md", exact: true })
    .waitFor();
  await page.screenshot({ path: path.join(evidence, "files-390.png") });
  await dir("empty");
  await text("此目录为空");
  await root();
  await page.getByLabel("筛选当前目录", { exact: true }).fill("不存在");
  await text("没有找到匹配项");
  await page.getByLabel("筛选当前目录", { exact: true }).fill("");
  await click("显示隐藏文件");
  await open(".hidden.txt");
  await page
    .getByTestId("file-source")
    .getByText("隐藏的工作区文件", { exact: true })
    .waitFor();
  await root();
  await open("README.md");
  await page
    .getByTestId("file-markdown")
    .getByText("手机文件浏览", { exact: true })
    .waitFor();
  await click("查看文件源码");
  await page
    .getByTestId("file-source")
    .getByText("# 手机文件浏览", { exact: true })
    .waitFor();
  await click("查看 Markdown 预览");
  await page.getByRole("link", { name: "外部链接", exact: true }).click();
  await text("此链接无法在工作区只读预览中打开。");
  await page.screenshot({ path: path.join(evidence, "file-markdown-390.png") });
  await page.getByRole("link", { name: "查看源代码", exact: true }).click();
  await page
    .getByTestId("file-source")
    .getByText('export const message = "真实文件预览";', { exact: true })
    .waitFor();
  for (const [width, height] of [
    [320, 568],
    [844, 390],
    [390, 844],
  ]) {
    await page.setViewportSize({ width, height });
    assert.ok(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
    );
    const refresh = await page
      .getByRole("button", { name: "刷新文件", exact: true })
      .boundingBox();
    assert.ok(refresh.height >= 44 && refresh.y + refresh.height <= height);
  }
  await page.screenshot({ path: path.join(evidence, "file-source-390.png") });
  report.checks.filesNavigationMarkdownSourceAndResponsive = true;
  await root();
  await dir("assets");
  await open("pixel.png");
  await page.waitForFunction(() => {
    const image = document.querySelector('[data-testid="file-image"] img');
    return image?.complete && image.naturalWidth > 0;
  });
  await click("放大图片");
  await click("适配图片");
  await page.screenshot({ path: path.join(evidence, "file-image-390.png") });
  report.checks.filesImageActualDecode = true;
  await root();
  await open("binary.bin");
  await text("暂不支持此文件预览");
  await root();
  await open("large.log");
  await text("文本超过 256 KiB，请在电脑端查看。");
  await root();
  await dir("many");
  await page.getByLabel("筛选当前目录", { exact: true }).fill("item-204");
  await text("没有找到匹配项");
  await click("加载更多文件");
  await open("item-204.txt");
  await page
    .getByTestId("file-source")
    .getByText("item 204", { exact: true })
    .waitFor();
  report.checks.filesHiddenFilterEmptyLimitsAndPagination = true;
  await root();
  await open("slow.txt");
  await fixture.files.waitSlow();
  await click("返回文件目录");
  await open("README.md");
  await page.getByTestId("file-markdown").waitFor();
  fixture.files.releaseSlow();
  // Flush the encrypted response and React commit; no timeout-dependent race.
  await page.waitForTimeout(120);
  assert.equal(
    await page.getByText("不应覆盖新选择的迟到内容", { exact: true }).count(),
    0,
  );
  await page.evaluate(() => window.dispatchEvent(new Event("offline")));
  await text("当前离线 · 仅显示已加载内容，恢复连接后会重新读取。");
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  await page.waitForFunction(
    () => !document.body.textContent.includes("当前离线"),
  );
  await page.getByTestId("file-markdown").waitFor();
  report.checks.filesStaleResponseAndReconnect = true;
  fixture.files.setLegacy(true);
  await click("刷新文件");
  await text("电脑端暂不支持文件浏览");
  fixture.files.setLegacy(false);
  await click("刷新文件");
  await page.getByTestId("file-markdown").waitFor();
  await page.getByRole("tab", { name: "会话", exact: true }).click();
  assert.equal(
    await page.getByLabel("任务消息", { exact: true }).inputValue(),
    "会话 B 独立的草稿",
  );
  assert.equal(fixture.calls.filter((c) => c.method === "turn.send").length, 1);
  assert.deepEqual(fixture.errors, []);
  report.checks.filesOldHostFallbackAndChatDraftPreserved = true;
}
