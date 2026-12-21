import assert from "node:assert/strict";
import path from "node:path";
export async function checkMobileGitUi(page, fixture, evidence, report) {
  const click = (name) =>
    page.getByRole("button", { name, exact: true }).click();
  const text = (value) => page.getByText(value, { exact: true }).waitFor();
  const diff = (area, file = "changes/tracked.txt") =>
    click(`查看${area}差异：${file}`);
  const composer = page.getByLabel("任务消息", { exact: true });
  const originalDraft = await composer.inputValue();
  assert.equal(originalDraft, "会话 B 独立的草稿");
  await page.getByRole("button", { name: "工作区工具", exact: true }).click();
  await page.getByRole("tab", { name: "变更", exact: true }).click();
  await page
    .getByRole("button", {
      name: "查看暂存区差异：changes/tracked.txt",
      exact: true,
    })
    .waitFor();
  await page.screenshot({ path: path.join(evidence, "git-changes-390.png") });
  await page.getByLabel("筛选 Git 变更", { exact: true }).fill("不存在");
  await text("没有匹配的变更");
  await click("清除 Git 筛选");
  await diff("暂存区");
  await page
    .getByTestId("git-diff-lines")
    .getByText("+staged example", { exact: true })
    .waitFor();
  await click("切换变更文件");
  const target = page.getByRole("button", { name: "切换到工作区：changes/tracked.txt", exact: true });
  await target.waitFor();
  await click("changes");
  await target.waitFor({ state: "hidden" });
  await click("查找变更文件");
  await page.getByLabel("搜索变更文件", { exact: true }).fill("tracked");
  await target.waitFor();
  await click("清除变更文件搜索");
  await target.waitFor({ state: "hidden" });
  await click("changes");
  await target.waitFor();
  await click("查找变更文件");
  await page.waitForTimeout(280);
  await page.screenshot({path: path.join(evidence,"git-tree-390.png")});
  await click("切换到暂存区：changes/tracked.txt");
  await target.waitFor({ state: "hidden" });
  report.checks.gitFolderCollapseAndSearch = true;
  assert.equal(
    await page
      .getByTestId("git-diff-lines")
      .getByText("+working example", { exact: true })
      .count(),
    0,
  );
  await click("返回变更列表");
  await diff("工作区");
  await page
    .getByTestId("git-diff-lines")
    .getByText("+working example", { exact: true })
    .waitFor();
  assert.equal(
    await page
      .getByTestId("git-diff-lines")
      .getByText("diff --git a/changes/tracked.txt b/changes/tracked.txt", {
        exact: true,
      })
      .count(),
    0,
  );
  await click("显示 Git 文件信息");
  await page
    .getByTestId("git-diff-lines")
    .getByText("diff --git a/changes/tracked.txt b/changes/tracked.txt", {
      exact: true,
    })
    .waitFor();
  await click("隐藏 Git 文件信息");
  assert.deepEqual(
    await page
      .getByTestId("git-diff-lines")
      .getByText("+working example", { exact: true })
      .evaluate((el) =>
        Array.from(el.parentElement.children)
          .slice(0, 2)
          .map((e) => e.textContent),
      ),
    ["", "2"],
  );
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
    const button = await page
      .getByRole("button", { name: "返回变更列表", exact: true })
      .boundingBox();
    assert.ok(button.height >= 44 && button.y + button.height <= height);
  }
  await page.screenshot({ path: path.join(evidence, "git-diff-wrap-390.png") });
  await click("关闭 diff 自动换行");
  await page.getByTestId("git-diff-lines").waitFor();
  assert.ok(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
  );
  await click("开启 diff 自动换行");
  report.checks.gitGroupsStagedWorkingSearchLineNumbersAndLayout = true;

  const sent = () =>
    fixture.calls.filter((c) => c.method === "turn.send").length;
  const sentBefore = sent();
  const source = fixture.calls.findLast((c) => c.method === "git.diff");
  const comment = "请保留这一行并补充示例说明。";
  await click("选择差异行");
  await page.getByTestId("git-line--2").click();
  await click("写评论");
  const review = page.getByTestId("git-review");
  await review.getByLabel("本地评论草稿", { exact: true }).fill(comment);
  const append = review.getByRole("button", {
    name: "加入对话草稿",
    exact: true,
  });
  await append.click({ trial: true });
  await page.screenshot({
    path: path.join(evidence, "git-review-comment-390.png"),
  });
  assert.equal(await composer.inputValue(), originalDraft);
  const start = fixture.calls.length;
  await append.click();
  await review.waitFor({ state: "hidden" });
  await click("展开编辑");
  await page.getByRole("button", { name: "收起编辑", exact: true }).waitFor();
  assert.equal(
    await composer.inputValue(),
    [
      originalDraft,
      "",
      "changes/tracked.txt (working) +2",
      source.params.version,
      "+working example",
      "",
      comment,
    ].join("\n"),
  );
  assert.deepEqual(
    fixture.calls.slice(start).filter((c) => c.method === "git.diff"),
    [source],
  );
  assert.equal(sent(), sentBefore);
  await page.screenshot({
    path: path.join(evidence, "git-review-draft-390.png"),
  });
  await composer.fill(originalDraft);
  await click("收起编辑");
  assert.equal(await composer.inputValue(), originalDraft);
  await click("工作区工具");
  await page.getByRole("tab", { name: "变更", exact: true }).click();
  await page.getByRole("button", { name: "编辑评论", exact: true }).waitFor();
  assert.equal(sent(), sentBefore);
  report.checks.gitReviewAppendsToExistingDraftWithoutSending = true;
  report.gitReview = { sentBefore, sentAfter: sent(), restoredDraft: true };

  await click("返回变更列表");
  await diff("工作区", "changes/deleted.txt");
  await page
    .getByTestId("git-diff-lines")
    .getByText("−deleted line", { exact: true })
    .waitFor();
  await click("返回变更列表");
  await diff("未跟踪", "changes/new 中文.txt");
  await page
    .getByTestId("git-diff-lines")
    .getByText("+new file", { exact: true })
    .waitFor();
  await click("返回变更列表");
  await diff("未跟踪", "changes/binary.dat");
  await text("暂不支持此差异预览");
  report.checks.gitDeletedUntrackedAndBinary = true;
  await click("返回变更列表");
  fixture.files.git.holdDiff();
  await diff("工作区");
  await fixture.files.git.waitDiff();
  await click("返回变更列表");
  await diff("未跟踪", "changes/new 中文.txt");
  await page
    .getByTestId("git-diff-lines")
    .getByText("+new file", { exact: true })
    .waitFor();
  fixture.files.git.releaseDiff();
  await page.waitForTimeout(120);
  assert.equal(
    await page
      .getByTestId("git-diff-lines")
      .getByText("+working example", { exact: true })
      .count(),
    0,
  );
  await click("返回变更列表");
  await page.waitForFunction(
    () =>
      document
        .querySelector('[aria-label="查看工作区差异：changes/tracked.txt"]')
        ?.getAttribute("aria-disabled") !== "true",
  );
  await page
    .getByText("正在读取电脑上的 Git 变更…", { exact: true })
    .waitFor({ state: "hidden" });
  await fixture.files.git.mutate();
  await diff("工作区");
  await text("文件变更已更新，请返回列表刷新后重试");
  await click("重新加载 Git 列表");
  await diff("工作区");
  await page
    .getByTestId("git-diff-lines")
    .getByText("+newer working content", { exact: true })
    .waitFor();
  await page.evaluate(() => window.dispatchEvent(new Event("offline")));
  await text("当前离线 · 显示已加载的 Git 内容，恢复后重新检查。");
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  await page.waitForFunction(
    () => !document.body.textContent.includes("当前离线"),
  );
  await page
    .getByTestId("git-diff-lines")
    .getByText("+newer working content", { exact: true })
    .waitFor();
  report.checks.gitStaleSelectionLateResponseAndReconnect = true;
  fixture.files.git.setLegacy(true);
  await click("刷新 Git 变更");
  await text("电脑端暂不支持 Git 预览");
  fixture.files.git.setLegacy(false);
  fixture.files.git.setNotRepo(true);
  await click("刷新 Git 变更");
  await text("此工作区不是 Git 仓库");
  fixture.files.git.setNotRepo(false);
  await fixture.files.git.clean();
  await click("刷新 Git 变更");
  await text("工作区干净");
  await page.getByRole("tab", { name: "会话", exact: true }).click();
  assert.equal(
    await page.getByLabel("任务消息", { exact: true }).inputValue(),
    "会话 B 独立的草稿",
  );
  assert.equal(fixture.calls.filter((c) => c.method === "turn.send").length, 1);
  assert.deepEqual(fixture.errors, []);
  report.checks.gitOldHostNonRepoCleanAndChatPreserved = true;
}
