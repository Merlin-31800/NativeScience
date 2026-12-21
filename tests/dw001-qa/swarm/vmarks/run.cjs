// Exercise the actual Home ribbon, keyboard toggle and DOCX save/restore, offline.
const { localFiles, render, out } = require("../vtable/run.cjs");
const { build, sha } = require("../updesk/build.cjs");
const { chromium } = require("playwright");
const JSZip = require("jszip");
const fs = require("node:fs");
const assert = require("node:assert/strict");

async function fixture() {
  const zip = await JSZip.loadAsync(
    fs.readFileSync("tests/dw001-qa/layout/inputs/format.docx"),
  );
  const k = "word/document.xml";
  const xml = await zip.file(k).async("string");
  const body = `<w:p><w:r><w:t>实验标记</w:t></w:r></w:p>
  <w:p><w:r><w:t xml:space="preserve">A B  C&#xA0;D</w:t><w:tab/><w:t>制表</w:t><w:br/><w:t>下一行</w:t></w:r></w:p>
  <w:p><w:r><w:t>前</w:t></w:r><w:r><w:rPr><w:vanish/></w:rPr><w:t>HIDDEN</w:t></w:r><w:r><w:t>后</w:t></w:r></w:p>
  <w:p><w:r><w:t>对照</w:t></w:r></w:p>
  <w:p><w:pPr><w:sectPr><w:pgSz w:w="11906" w:h="16838"/></w:sectPr></w:pPr><w:r><w:t>第一节</w:t></w:r></w:p>
  <w:p><w:r><w:t>分隔</w:t><w:br w:type="page"/><w:t>分页</w:t><w:br w:type="column"/><w:t>分栏</w:t></w:r></w:p>
  <w:sectPr><w:type w:val="continuous"/><w:pgSz w:w="11906" w:h="16838"/></w:sectPr>`;
  zip.file(
    k,
    xml.replace(
      /<w:body[^>]*>[\s\S]*?<\/w:body>/,
      "<w:body>" + body + "</w:body>",
    ),
    { date: new Date("2020-01-01T00:00:00Z") },
  );
  return zip.generateAsync({ type: "nodebuffer" });
}
function measure() {
  const root = document.querySelector(".doc-page");
  const find = (s) => [...document.querySelectorAll(s)];
  const content = (s, p) =>
    find(s).map((el) => getComputedStyle(el, p).content);
  const data = window.__aidocs?.editor;
  const dots = find(".doc-fmt-spaces path").map((e) => e.getAttribute("d"));
  const copy = root.cloneNode(true);
  copy.querySelectorAll(".page-gap").forEach((n) => n.remove());
  const rows = [...root.children]
    .filter((n) => n.matches("p,h1,h2"))
    .map((n) => [n.offsetTop, n.offsetHeight]);
  return {
    enabled: !!root.closest(".show-marks"),
    text: root.innerText,
    nonGapContent: copy.textContent,
    model: data?.state.doc.toJSON(),
    rows,
    paras: content(".doc-page p", "::after"),
    breaks: content(".doc-fmt-br", "::before"),
    chips: find(".doc-fmt-label").map((n) => n.innerText),
    tabs: content(".doc-page .doc-tab", "::after"),
    nbsp: content(".doc-fmt-nbsp", "::after"),
    dots,
    height: root.offsetHeight,
    pages: find(".doc-page .page-gap").length + 1,
  };
}
async function inspect(page, row) {
  const name = row.name;
  const button = page.locator('button[aria-label="显示/隐藏编辑标记"]').first();
  const root = page.locator(".doc-page").first();
  const snapshot = async (mode) => {
    await page.waitForTimeout(330);
    row[mode] = await page.evaluate(measure);
    await page.screenshot({ path: out + "/" + name + "-" + mode + ".png" });
    const box = await root.boundingBox();
    await page.screenshot({
      path: out + "/" + name + "-" + mode + "-area.png",
      clip: { x: box.x, y: box.y, width: box.width, height: 460 },
    });
  };
  await snapshot("off");
  await button.click();
  await snapshot("on");
  await root.locator("p").first().click();
  await page.keyboard.press("Control+Shift+8");
  await snapshot("restored");
  if (name === "local") {
    await button.click();
    await page.waitForTimeout(400);
    await page.keyboard.press("Control+p");
    const preview = page.locator(".print-preview-zoom .pv-page").first();
    await preview.waitFor();
    await page.waitForTimeout(400);
    row.preview = await preview.evaluate((p) => ({
      text: p.innerText,
      count: p.querySelectorAll(".doc-fmt-mark").length,
      visible: [...p.querySelectorAll(".doc-fmt-mark,.doc-fmt-spaces")].filter(
        (e) => e.checkVisibility({ visibilityProperty: true }),
      ).length,
    }));
    await page.screenshot({ path: out + "/preview.png" });
    await page.keyboard.press("Escape");
    await page.waitForTimeout(400);
  }
  console.log(
    name,
    JSON.stringify({ ...row.on, model: undefined }).slice(0, 750),
  );
}
async function main() {
  console.log(out);
  const { files, meta } = await build();
  const own = await localFiles(files["index.html"]);
  const browser = await chromium.launch({ channel: "chrome", headless: true });
  const bytes = await fixture();
  const report = {
    rev: meta.rev,
    input: sha(bytes),
    up: { name: "up" },
    local: { name: "local" },
  };
  try {
    for (const [name, bundle] of [
      ["up", files],
      ["local", own],
    ]) {
      const row = report[name];
      const result = await render(
        browser,
        bundle,
        name === "local",
        bytes,
        "marks",
        { ready: ".doc-page p", inspect: (page) => inspect(page, row) },
      );
      row.ms = result.visibleMs;
      fs.writeFileSync(out + "/report.json", JSON.stringify(report, null, 2));
    }
    for (const row of [report.up, report.local]) {
      assert.equal(row.off.enabled, false);
      assert.equal(row.on.enabled, true);
      assert.equal(row.restored.enabled, false);
      assert.deepEqual(row.off.model, row.on.model);
      assert.deepEqual(row.off.model, row.restored.model);
      assert.deepEqual(row.off.rows, row.restored.rows);
      assert.deepEqual(row.off.rows, row.on.rows);
      assert.equal(row.off.pages, row.on.pages);
      assert.equal(row.on.pages, 3);
      assert.equal(row.on.dots.join("").match(/M/g).length, 3);
      assert.equal(row.on.model.content.length, 6);
      assert.equal(row.restored.dots.length, 0);
      for (const mode of ["off", "on", "restored"])
        assert(!row[mode].text.includes("HIDDEN"));
      assert(row.on.nonGapContent.includes("HIDDEN"));
      assert(row.off.chips.length === 0 && row.restored.chips.length === 0);
    }
    for (const key of [
      "paras",
      "breaks",
      "chips",
      "tabs",
      "nbsp",
      "nonGapContent",
    ])
      assert.deepEqual(report.local.on[key], report.up.on[key], key);
    assert.equal(report.local.preview.visible, 0);
    assert.doesNotMatch(
      report.local.preview.text,
      /HIDDEN|分节符|分页符|分栏符/,
    );
    assert(fs.readFileSync(out + "/marks.docx").equals(bytes));
    // Editing while marks are on must update the overlay and persist only content.
    await render(browser, own, true, bytes, "edited", {
      ready: ".doc-page p",
      edit: async (page) => {
        await page
          .locator('button[aria-label="显示/隐藏编辑标记"]')
          .first()
          .click();
        await page.locator(".doc-page[contenteditable=true]").focus();
        await page.keyboard.press("Control+Home");
        await page.keyboard.insertText("新 文 本");
        await page.waitForTimeout(350);
        report.edited = await page.evaluate(measure);
        assert(report.edited.enabled);
        assert.equal(report.edited.nbsp.length, 2);
        assert.equal(report.edited.dots.join("").match(/M/g).length, 4);
      },
    });
    const saved = fs.readFileSync(out + "/edited.docx");
    const xml = await (await JSZip.loadAsync(saved))
      .file("word/document.xml")
      .async("string");
    assert.match(xml, /HIDDEN/);
    assert.doesNotMatch(xml, /分节符|分页符|分栏符|doc-fmt-|¶|↵|→/);
    report.savedHash = sha(saved);
    for (const [key, bundle] of [
      ["upReopened", files],
      ["localReopened", own],
    ]) {
      await render(
        browser,
        bundle,
        key === "localReopened",
        saved,
        "reopened",
        {
          ready: ".doc-page p",
          inspect: async (page) => {
            await page
              .locator('button[aria-label="显示/隐藏编辑标记"]')
              .first()
              .click();
            await page.waitForTimeout(350);
            const x = (report[key] = await page.evaluate(measure));
            assert.equal(x.nbsp.length, 2);
            assert.equal(x.dots.join("").match(/M/g).length, 4);
            assert.match(x.text, /新 文 本/);
            assert.doesNotMatch(x.text, /HIDDEN/);
            assert.equal(x.pages, 3);
            assert.deepEqual(x.chips, report.up.on.chips);
            await page.screenshot({ path: out + "/" + key + ".png" });
          },
        },
      );
    }
    fs.writeFileSync(out + "/report.json", JSON.stringify(report, null, 2));
  } finally {
    await browser.close();
  }
}
main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
