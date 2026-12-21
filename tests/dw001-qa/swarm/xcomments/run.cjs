// Full local and upstream Docs renderers in offline Chrome, with the real local storage broker.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const { chromium } = require("playwright");
const JSZip = require("jszip");
const { build, sha } = require("../updesk/build.cjs");
const { localFiles, render, out } = require("../vtable/run.cjs");
const summary = { out };
const write = () =>
  fs.writeFileSync(out + "/cards.json", JSON.stringify(summary, null, 2));
const card = (page, id) =>
  page.locator(
    '.page-margin-annotations .comment-bubble[data-comment-id="' + id + '"]',
  );
const entry = (page, id) =>
  card(page, id === 3 ? 2 : id)
    .locator('[data-entry-id="' + id + '"]')
    .first();
const editText = "校对完成，样本 42。";
const replyText = "已确认，保留回复。";
const ready = ".doc-page .doc-comment";
async function inspect(page, side) {
  const report = (summary[side] = {});
  const shot = (name) =>
    page.screenshot({ path: out + "/" + side + "-" + name + ".png" });
  const menu = async (id, action) => {
    const row = entry(page, id);
    await row.hover();
    await row.locator(".comment-more").click();
    await row.locator(".comment-menu").waitFor();
    if (action === "edit" && id === 2 && !report.menu) {
      report.menu = await row.locator(".comment-menu button").allTextContents();
      const positions = await row
        .locator(".comment-menu button")
        .evaluateAll((items) =>
          items.map((b) => b.getBoundingClientRect().left),
        );
      assert.equal(positions[0], positions[1]);
      await shot("menu");
    }
    await row.locator(".comment-card-" + action).click();
  };
  const edit = async (id, value, key) => {
    await menu(id, "edit");
    const row = entry(page, id);
    const input = row.locator(".comment-edit-input");
    await input.fill(value);
    if (id === 2) await shot("edit");
    if (side === "local" && id === 3 && key === "Escape") {
      await input.evaluate((el) => el.setSelectionRange(1, 3));
      await input.dispatchEvent("keydown", {
        key: "Enter",
        ctrlKey: true,
        isComposing: true,
      });
      for (const zoom of [
        page.locator(".zoom-btn").first(),
        page.locator(".zoom-btn").last(),
      ]) {
        const old = await input.elementHandle();
        await zoom.evaluate((el) => el.click());
        await page.waitForTimeout(300);
        assert.equal(await old.evaluate((el) => el.isConnected), false);
        assert.deepEqual(
          await input.evaluate((el) => [
            el.value,
            el.selectionStart,
            el.selectionEnd,
            el === document.activeElement,
          ]),
          [value, 1, 3, true],
        );
        await old.dispose();
      }
      report.reflowDraft = true;
    }
    const start = performance.now();
    if (key) await input.press(key);
    else await row.locator(".comment-compose-actions .primary").click();
    await input.waitFor({ state: "detached" });
    if (key !== "Escape") {
      await row.getByText(value, { exact: true }).waitFor();
      report["edit" + id + "Ms"] = performance.now() - start;
    }
    write();
  };
  const icon = page.locator('.comment-balloon[data-comment-id="1"]');
  assert.equal(await page.locator(".comment-balloon").count(), 2);
  assert.equal(await page.locator(".comment-leader").count(), 2);
  await icon.click();
  await page.locator('.comment-balloon.on[data-comment-id="1"]').waitFor();
  report.geometry = await page.evaluate(() => {
    const pageBox = document.querySelector(".doc-page").getBoundingClientRect();
    const box = (sel) => {
      const b = document.querySelector(sel).getBoundingClientRect();
      return [b.left - pageBox.right, b.top - pageBox.top, b.width, b.height];
    };
    return {
      icon: box(".comment-balloon"),
      card: box(".comment-bubble"),
      avatar: getComputedStyle(
        document.querySelector(".comment-bubble .comment-avatar"),
      ).backgroundColor,
    };
  });
  await card(page, 1).locator(".comment-reply-input").waitFor();
  await edit(1, "放弃草稿", "Escape");
  await card(page, 1).getByText("Keep this thread", { exact: true }).waitFor();
  await edit(1, editText);
  await edit(2, "二号批注", "Control+Enter");
  await edit(3, replyText);
  if (side === "local") await edit(3, "缩放时保留草稿", "Escape");
  await entry(page, 3).getByText(replyText, { exact: true }).waitFor();
  console.log(side, report);
  const like = card(page, 1).locator(".comment-like");
  await card(page, 1).hover();
  await like.click();
  assert.equal(await like.getAttribute("aria-pressed"), "true");
  await like.click();
  assert.equal(await like.getAttribute("aria-pressed"), "false");
  await menu(3, "del");
  await entry(page, 3).waitFor({ state: "detached" });
  await entry(page, 2).waitFor();
  report.deleteReply = true;
  const undo = async () => {
    await page.locator(".doc-page p").nth(1).click();
    await page.keyboard.press("Control+z");
  };
  if (side === "local") {
    await undo();
    await entry(page, 3).getByText(replyText, { exact: true }).waitFor();
    await menu(2, "del");
    await card(page, 2).waitFor({ state: "detached" });
    await card(page, 1).waitFor();
    await undo();
    await entry(page, 3).getByText(replyText, { exact: true }).waitFor();
    report.undoCascade = true;
    await menu(2, "edit");
    await entry(page, 2).locator("textarea").fill("解决前修改已保留");
    await card(page, 2).locator(".comment-resolve").click();
    await card(page, 2).waitFor({ state: "detached" });
    await undo();
    await entry(page, 2).getByText("二号批注", { exact: true }).waitFor();
    report.undoResolve = true;
    await menu(3, "del");
    await entry(page, 3).waitFor({ state: "detached" });
  }
  await menu(2, "edit");
  await entry(page, 2).locator("textarea").fill("解决前修改已保留");
  await card(page, 2).hover();
  const start = performance.now();
  await card(page, 2).locator(".comment-resolve").click();
  await card(page, 2).waitFor({ state: "detached" });
  report.resolveMs = performance.now() - start;
  await card(page, 1).getByText(editText, { exact: true }).waitFor();
  await shot("resolved");
  write();
}
async function main() {
  console.log(out);
  const baseline = fs.readFileSync(
    process.env.DW001_SEED ||
      "../integration/.tmp/blackbox/run-f7KG3g/seed.docx",
  );
  assert.equal(
    sha(baseline),
    "8cc8772abde294a348ebf99a92158bdac763d6f015de46d375da3f86e2f01e58",
  );
  const input = await require("../commentdesk/cases.cjs")
    .find((c) => c.name === "add_comment")
    .seed(baseline);
  const { files, meta } = await build();
  const own = await localFiles(files["index.html"]);
  Object.assign(summary, {
    rev: meta.rev,
    input: sha(input),
    localJs: sha(own["main.js"]),
    localCss: sha(own["main.css"]),
  });
  fs.writeFileSync(out + "/input.docx", input);
  write();
  const browser = await chromium.launch({ channel: "chrome", headless: true });
  try {
    for (const local of [true, false]) {
      const side = local ? "local" : "up";
      await render(browser, local ? own : files, local, input, "cards", {
        ready,
        [local ? "edit" : "inspect"]: (page) => inspect(page, side),
      });
    }
    assert.deepEqual(summary.local.menu, summary.up.menu);
    assert.equal(summary.local.geometry.avatar, summary.up.geometry.avatar);
    for (const kind of ["icon", "card"]) {
      const deltas = summary.local.geometry[kind].map(
        (v, i) => v - summary.up.geometry[kind][i],
      );
      console.log(kind, "geometry deltas (px)", deltas);
      assert.ok(
        deltas.every((n) => Math.abs(n) <= 1),
        kind + " geometry drifted",
      );
    }
    const saved = fs.readFileSync(out + "/cards.docx");
    const zip = await JSZip.loadAsync(saved, { checkCRC32: true });
    const comments = await zip.file("word/comments.xml").async("string");
    const state = await zip.file("word/commentsExtended.xml").async("string");
    const body = await zip.file("word/document.xml").async("string");
    assert.ok(
      comments.includes(editText) && comments.includes("解决前修改已保留"),
    );
    assert.ok(
      !comments.includes(replyText) && !comments.includes("Earlier reply"),
    );
    assert.equal((comments.match(/<w:comment /g) || []).length, 2);
    assert.equal((state.match(/w15:done="1"/g) || []).length, 1);
    assert.equal((body.match(/<w:commentReference /g) || []).length, 2);
    summary.saved = sha(saved);
    for (const local of [true, false]) {
      const side = local ? "local" : "up";
      await render(browser, local ? own : files, local, saved, "reopen", {
        ready,
        inspect: async (page) => {
          await card(page, 1).getByText(editText, { exact: true }).waitFor();
          assert.equal(await card(page, 2).count(), 0);
          summary[side].reopen = true;
          if (local) {
            await page.getByText("视图", { exact: true }).first().click();
            await page.getByText("阅读视图", { exact: true }).first().click();
            await page
              .locator(".doc-page[contenteditable=false]")
              .first()
              .waitFor();
            await page.locator(ready).first().click();
            await page.waitForTimeout(250);
            assert.equal(
              await page
                .locator(
                  ".page-margin-annotations .comment-bubble button, .page-margin-annotations .comment-reply-input",
                )
                .count(),
              0,
            );
            await page.screenshot({ path: out + "/read.png" });
            summary[side].readMode = true;
          }
        },
      });
    }
    for (const local of [true, false]) {
      const side = local ? "local" : "up";
      await render(browser, local ? own : files, local, input, "cascade", {
        ready,
        [local ? "edit" : "inspect"]: async (page) => {
          await entry(page, 3).waitFor();
          await card(page, 2).hover();
          await entry(page, 2).locator(".comment-more").click();
          const start = performance.now();
          await entry(page, 2).locator(".comment-card-del").click();
          await card(page, 2).waitFor({ state: "detached" });
          await card(page, 1).waitFor();
          assert.equal(await page.locator(".comment-balloon").count(), 1);
          summary[side].cascadeMs = performance.now() - start;
        },
      });
    }
    const cascade = await JSZip.loadAsync(
      fs.readFileSync(out + "/cascade.docx"),
    );
    assert.equal(
      (
        (await cascade.file("word/comments.xml").async("string")).match(
          /<w:comment /g,
        ) || []
      ).length,
      1,
    );
    assert.equal(
      (
        (await cascade.file("word/document.xml").async("string")).match(
          /<w:commentReference /g,
        ) || []
      ).length,
      1,
    );
    for (const mode of ["readOnly", "comments"]) {
      const doc = await JSZip.loadAsync(input);
      doc.file(
        "word/settings.xml",
        '<w:settings xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:documentProtection w:edit="' +
          mode +
          '" w:enforcement="1"/></w:settings>',
      );
      const settings = await doc.generateAsync({ type: "nodebuffer" });
      await render(browser, own, true, settings, mode, {
        ready,
        inspect: async (page) => {
          await page
            .locator(".doc-page[contenteditable=false]")
            .first()
            .waitFor();
          await page.locator('.comment-balloon[data-comment-id="1"]').click();
          await card(page, 1).waitFor();
          await page.waitForTimeout(250);
          if (mode === "readOnly") {
            assert.equal(
              await page
                .locator(
                  ".page-margin-annotations .comment-bubble button, .page-margin-annotations .comment-reply-input",
                )
                .count(),
              0,
            );
          } else {
            const first = card(page, 1);
            await first.locator(".comment-more").click();
            await first.locator(".comment-card-edit").click();
            const input = first.locator(".comment-edit-input");
            await input.fill("仅批注可编辑");
            await input.press("Control+Enter");
            await first.getByText("仅批注可编辑", { exact: true }).waitFor();
            assert.equal(
              await page
                .locator(".doc-page")
                .first()
                .getAttribute("contenteditable"),
              "false",
            );
          }
          summary.local[mode] = true;
          await page.screenshot({ path: out + "/permission-" + mode + ".png" });
        },
      });
    }
    write();
    console.log(summary);
  } finally {
    await browser.close();
  }
}
main().catch((e) => {
  console.error(e);
  write();
  process.exitCode = 1;
});
