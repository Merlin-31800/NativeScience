// Offline renderer test. MacIntel selects the Mac shortcut map on Windows.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const JSZip = require("jszip");
const { chromium } = require("playwright");
const { build, sha } = require("../updesk/build.cjs");
const { localFiles, render, out } = require("../vtable/run.cjs");
async function fixture() {
  const zip = await JSZip.loadAsync(
    fs.readFileSync("tests/dw001-qa/layout/inputs/format.docx"),
  );
  const run = (s) => '<w:r><w:t xml:space="preserve">' + s + "</w:t></w:r>";
  const para = (s) => "<w:p>" + s + "</w:p>";
  const xe =
    '<w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText xml:space="preserve"> XE "Index" </w:instrText></w:r><w:r><w:fldChar w:fldCharType="end"/></w:r>';
  zip.file(
    "word/document.xml",
    '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>' +
      para(run("Sample one") + xe) +
      para(run("Sample two")) +
      para(run("End")) +
      '<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:left="1440" w:right="1440" w:top="1440" w:bottom="1440"/></w:sectPr></w:body></w:document>',
    { date: new Date("2024-01-01Z"), createFolders: false },
  );
  return zip.generateAsync({ type: "nodebuffer" });
}
async function select(p, second) {
  const r = await second.evaluate((el) => {
    const text = document.createTreeWalker(el, NodeFilter.SHOW_TEXT).nextNode();
    const range = document.createRange();
    range.setStart(text, 0);
    range.setEnd(text, 6);
    return range.getBoundingClientRect().toJSON();
  });
  await p.mouse.move(r.x + 1, r.y + r.height / 2);
  await p.mouse.down();
  await p.mouse.move(r.right - 1, r.y + r.height / 2, { steps: 7 });
  await p.mouse.up();
  await p.waitForTimeout(120);
}
async function main() {
  const { files, meta } = await build(),
    own = await localFiles(files["index.html"]),
    bytes = await fixture();
  const report = { rev: meta.rev, input: sha(bytes), states: {} };
  fs.writeFileSync(out + "/input.docx", bytes);
  console.log(out);
  const browser = await chromium.launch({ channel: "chrome", headless: true });
  const mac = {
    newPage: async (opts) => {
      const p = await browser.newPage(opts);
      await p.addInitScript(() =>
        Object.defineProperty(navigator, "platform", { get: () => "MacIntel" }),
      );
      return p;
    },
  };
  try {
    const instruction = '"Sample" \\f D \\l 3';
    for (const again of [false, true]) {
      const b = again ? fs.readFileSync(out + "/mark.docx") : bytes;
      if (again) {
        const xml = await (await JSZip.loadAsync(b))
          .file("word/document.xml")
          .async("string");
        fs.writeFileSync(out + "/saved.xml", xml);
        const parts = xml.match(/<w:p(?:\s[^>]*)?>[\s\S]*?<\/w:p>/g);
        assert.equal(parts.length, 3);
        assert.match(parts[0], / XE /);
        assert.doesNotMatch(parts[0], / TC /);
        assert.doesNotMatch(parts[1], / XE /);
        const plain = parts[1]
          .replace(/<[^>]+>/g, "")
          .replaceAll("&quot;", '"');
        assert.equal(plain, "Sample TC " + instruction + "  two");
        assert.equal(xml.split(" TC ").length, 2);
      }
      for (const local of [false, true]) {
        const key = again ? "reopen" : "mark",
          side = (local ? "local" : "up") + "-" + key;
        const state = (report.states[side] = { input: sha(b) });
        const act = async (p, s) => {
          state.visibleMs = s.visibleMs;
          const second = p.locator(".doc-page > p").nth(1),
            marker = second.locator("[data-tc]");
          assert.equal(
            await p.locator('.doc-page [data-xe-term="Index"]').count(),
            1,
          );
          if (!again) {
            await select(p, second);
            assert.equal(
              await p.evaluate(() => getSelection().toString()),
              "Sample",
            );
            const modal = p.locator(".mark-toc-entry-dialog");
            const trigger = async () => {
              const t = performance.now();
              await p.keyboard.press("Meta+Alt+Shift+o");
              await modal.waitFor({ timeout: 1800 });
              const ms = performance.now() - t;
              assert.equal(
                await modal.locator("[name=entry]").inputValue(),
                "Sample",
              );
              assert.equal(
                await modal.locator("[name=table]").inputValue(),
                "C",
              );
              assert.equal(
                await modal.locator("[name=level]").inputValue(),
                "1",
              );
              return ms;
            };
            state.openMs = await trigger();
            state.modal = await modal.boundingBox();
            state.children = await modal
              .locator(
                "h2, .modal-row, .modal-actions, input, select, button, label",
              )
              .evaluateAll((xs) =>
                xs.map((e) => {
                  const b = e.getBoundingClientRect(),
                    s = getComputedStyle(e);
                  return [
                    e.tagName,
                    b.x,
                    b.y,
                    b.width,
                    b.height,
                    s.margin,
                    s.padding,
                    s.fontSize,
                    s.lineHeight,
                  ];
                }),
              );
            await p.screenshot({ path: out + "/" + side + "-dialog.png" });
            await p.keyboard.press("Escape");
            await modal.waitFor({ state: "hidden" });
            await p.waitForTimeout(180);
            assert.equal(await p.locator(".doc-page [data-tc]").count(), 0);
            await select(p, second);
            await trigger();
            await modal.locator("[name=table]").selectOption("D");
            await modal.locator("[name=level]").selectOption("3");
            const t = performance.now();
            await modal.locator("button[type=submit]").click();
            await marker.waitFor({ state: "attached", timeout: 1500 });
            state.submitMs = performance.now() - t;
          }
          state.anchor = await second.evaluate((el) => {
            const r = document.createRange();
            r.setStart(el, 0);
            r.setEndBefore(el.querySelector("[data-tc]"));
            return r.toString();
          });
          state.instruction = await marker.getAttribute("data-tc");
          state.text = await second.textContent();
          assert.equal(state.anchor, "Sample");
          assert.equal(state.instruction, instruction);
          assert.equal(state.text, "Sample two");
          await p.screenshot({ path: out + "/" + side + "-done.png" });
          console.log(side, state.anchor, state.openMs, state.submitMs);
        };
        await render(mac, local ? own : files, local, b, key, {
          height: 900,
          ready: ".doc-page > p",
          [local && !again ? "edit" : "inspect"]: act,
        });
      }
    }
    assert.deepEqual(
      report.states["up-mark"].modal,
      report.states["local-mark"].modal,
    );
    assert.deepEqual(
      report.states["up-mark"].children,
      report.states["local-mark"].children,
    );
    await render(browser, own, true, bytes, "win", {
      height: 900,
      ready: ".doc-page > p",
      inspect: async (p) => {
        const second = p.locator(".doc-page > p").nth(1);
        await select(p, second);
        assert.equal(
          await p.evaluate(() => getSelection().toString()),
          "Sample",
        );

        await p.getByText("引用", { exact: true }).first().click();
        await p.locator('[data-tip="标记索引项并插入索引"]').click();
        await p.getByText("标记目录项", { exact: true }).click();
        const modal = p.locator(".mark-toc-entry-dialog");
        await modal.waitFor();
        report.winSelection = await modal.locator("[name=entry]").inputValue();
        assert.equal(report.winSelection, "Sample");
        await modal.locator("[name=entry]").fill("  ");
        assert(await modal.locator("button[type=submit]").isDisabled());
        await modal.locator("button[type=button]").click();
        assert.equal(await p.locator("[data-tc]").count(), 0);
      },
    });
  } finally {
    fs.writeFileSync(out + "/tc.json", JSON.stringify(report, null, 2));
    await browser.close();
  }
}
main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
