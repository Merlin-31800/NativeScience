// Paired offline GenOffice + Native Science renderer, real local DocxStorage.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const JSZip = require("jszip");
const { chromium } = require("playwright");
const { build, sha } = require("../updesk/build.cjs");
const { localFiles, render, out } = require("../vtable/run.cjs");
async function fixture(equalWidth) {
  const zip = await JSZip.loadAsync(
    fs.readFileSync("tests/dw001-qa/layout/inputs/format.docx"),
  );
  const w = "http://schemas.openxmlformats.org/wordprocessingml/2006/main",
    r = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
  const rel = "word/_rels/document.xml.rels",
    ct = "[Content_Types].xml";
  const file = (p, c) =>
    zip.file(p, c, { date: new Date("2020-04-01Z"), createFolders: false });
  let types = await zip.file(ct).async("string"),
    rels = await zip.file(rel).async("string");
  function part(kind, n) {
    const id = kind + n,
      tag = kind === "header" ? "hdr" : "ftr";
    rels = rels.replace(
      "</Relationships>",
      '<Relationship Id="' +
        id +
        '" Type="' +
        r +
        "/" +
        kind +
        '" Target="' +
        id +
        '.xml"/></Relationships>',
    );
    types = types.replace(
      "</Types>",
      '<Override PartName="/word/' +
        id +
        '.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.' +
        kind +
        '+xml"/></Types>',
    );
    file(
      "word/" + id + ".xml",
      "<w:" +
        tag +
        ' xmlns:w="' +
        w +
        '"><w:p><w:r><w:t>' +
        id +
        "</w:t></w:r></w:p></w:" +
        tag +
        ">",
    );
    return "<w:" + kind + 'Reference w:type="default" r:id="' + id + '"/>';
  }
  const sec = (n) =>
    "<w:sectPr>" +
    part("header", n) +
    part("footer", n) +
    '<w:type w:val="nextPage"/><w:pgSz w:w="' +
    (!equalWidth && n === 2 ? 9000 : 8640) +
    '" w:h="9600"/><w:pgMar w:top="1500" w:bottom="1500" w:left="1050" w:right="1050" w:header="' +
    (n === 1 ? 450 : 500) +
    '" w:footer="' +
    (n === 1 ? 600 : 550) +
    '" w:gutter="0"/></w:sectPr>';
  let body = "";
  for (let i = 1; i <= 4; i++)
    body +=
      "<w:p><w:pPr>" +
      (i % 2 === 0 ? "<w:pageBreakBefore/>" : "") +
      "</w:pPr><w:r><w:t>Section " +
      Math.ceil(i / 2) +
      " page " +
      i +
      "</w:t></w:r></w:p><w:p><w:pPr>" +
      (i === 2 ? sec(1) : "") +
      "</w:pPr><w:r><w:t>Bottom of " +
      i +
      "</w:t></w:r></w:p>";
  file(
    "word/document.xml",
    '<w:document xmlns:w="' +
      w +
      '" xmlns:r="' +
      r +
      '"><w:body>' +
      body +
      sec(2) +
      "</w:body></w:document>",
  );
  file(ct, types);
  file(rel, rels);
  return zip.generateAsync({ type: "nodebuffer" });
}
const data = {};
const persist = () =>
  fs.writeFileSync(out + "/dist.json", JSON.stringify(data, null, 2));
async function main() {
  const { files, meta } = await build(),
    own = await localFiles(files["index.html"]);
  data.rev = meta.rev;
  for (const equal of [true, false])
    fs.writeFileSync(
      out + (equal ? "/input.docx" : "/mixed.docx"),
      await fixture(equal),
    );
  const browser = await chromium.launch({ channel: "chrome", headless: true });
  try {
    for (const [kind, page, equal] of [
      ["header", 3, false],
      ["footer", 3, false],
      ["header", 1, false],
      ["footer", 4, true],
    ]) {
      const bytes = fs.readFileSync(
        out + (equal ? "/input.docx" : "/mixed.docx"),
      );
      const id = kind + page;
      const idx = kind === "header" ? 0 : 1;
      const row = (data[id] = {});
      for (const reopen of [false, true]) {
        const b = reopen ? fs.readFileSync(out + "/" + id + ".docx") : bytes;
        const key = id + (reopen ? "-reopen" : "");
        for (const local of [false, true]) {
          const name = (local ? "local" : "up") + "-" + key;
          const rec = (row[name] = { input: sha(b) });
          await render(browser, local ? own : files, local, b, key, {
            ready: ".page-hf-footer",
            height: 1050,
            inspect: async (p, report) => {
              rec.visibleMs = report.visibleMs;
              const shot = async (stage) =>
                p.screenshot({ path: out + "/" + name + "-" + stage + ".png" });
              async function read() {
                return p.evaluate(() => {
                  const root = document.querySelector(".page-wrap");
                  const box = root.getBoundingClientRect();
                  const find = (s) =>
                    Array.from(root.querySelectorAll(s), (el) => {
                      const r = el.getBoundingClientRect();
                      return {
                        text: el.innerText,
                        x: r.x - box.x,
                        y: r.y - box.y,
                        w: r.width,
                        h: r.height,
                      };
                    });
                  return {
                    header: find(".page-hf-header .page-hf-para"),
                    footer: find(".page-hf-footer .page-hf-para"),
                    body: find(".doc-page > p"),
                  };
                });
              }
              rec.before = await read();
              persist();
              if (reopen) return;
              await p
                .locator(".doc-page > p")
                .nth(page === 1 ? 5 : 0)
                .click();
              const strip = p.locator(".page-hf-" + kind).nth(page - 1);
              await strip.scrollIntoViewIfNeeded();
              const box = await strip
                .locator(".page-hf-para")
                .first()
                .boundingBox();
              await p.mouse.dblclick(box.x + 12, box.y + 10);
              await p.waitForTimeout(450);
              await shot("edit");
              const controls = p.locator(".ribbon .hf-distances input");
              rec.initial = await controls.evaluateAll((inputs) =>
                inputs.map((e) => [e.value, e.getAttribute("aria-label")]),
              );
              rec.strip = await p
                .locator(".page-hf-editing")
                .evaluateAll((els) => els.map((el) => el.className));
              assert.equal(rec.initial.length, 2);
              if (local)
                assert(
                  await strip.evaluate((el) =>
                    el.classList.contains("page-hf-editing"),
                  ),
                  "wrong target " + name,
                );
              console.log(name, rec.initial);
              persist();
              const input = controls.nth(idx);
              await input.click();
              await p.keyboard.press("Control+a");
              await p.keyboard.type(idx ? "0.6 in" : "1.5 cm");
              rec.typed = await input.inputValue();
              assert.equal(rec.typed, idx ? "0.6 in" : "1.5 cm");
              const start = performance.now();
              await p.keyboard.press(idx ? "Enter" : "Tab");
              await p.evaluate(
                () =>
                  new Promise((resolve) =>
                    requestAnimationFrame(() =>
                      requestAnimationFrame(() => resolve(true)),
                    ),
                  ),
              );
              rec.twoFramesMs = performance.now() - start;
              await p.waitForTimeout(500);
              rec.active = await p.locator(".page-hf-editing").count();
              await shot("changed");
              rec.current = await controls.evaluateAll((inputs) =>
                inputs.map((e) => e.value),
              );
              console.log("active", rec.active, rec.current);
              assert.equal(rec.active, 1);
              await p.locator(".rb-close-hf, .hf-close").click();
              await p.waitForTimeout(400);
              rec.after = await read();
              console.log(rec.after[kind].map((o) => o.y));
              await shot("done");
              persist();
            },
            edit: local && !reopen ? async () => {} : undefined,
          });
        }
      }
      const saved = fs.readFileSync(out + "/" + id + ".docx");
      const inspectZip = async (bytes) => {
        const z = await JSZip.loadAsync(bytes);
        const xml = await z.file("word/document.xml").async("string");
        return {
          margins: [...xml.matchAll(/<w:pgMar\b[^>]+>/g)].map(([m]) =>
            Object.fromEntries(
              [...m.matchAll(/w:(\w+)="(-?\d+)"/g)].map(([, k, v]) => [k, +v]),
            ),
          ),
          parts: await Promise.all(
            ["header1", "header2", "footer1", "footer2"].map(async (n) =>
              sha(await z.file("word/" + n + ".xml").async("nodebuffer")),
            ),
          ),
        };
      };
      const expected = await inspectZip(bytes);
      const actual = await inspectZip(saved);
      const section = page === 1 ? 0 : 1;
      const change = idx ? 864 : 850;
      const delta =
        ((change - expected.margins[section][kind]) * (idx ? -1 : 1)) / 15;
      expected.margins[section][kind] = change;
      row.saved = actual;
      persist();
      assert.deepEqual(actual, expected);
      const up = row["up-" + id],
        local = row["local-" + id];
      assert.deepEqual(local.initial, up.initial);
      assert.deepEqual(local.current, up.current);
      let maxAbs = 0,
        maxMovement = 0;
      const lastFooter = [];
      for (const side of ["up", "local"]) {
        const first = row[side + "-" + id],
          reopen = row[side + "-" + id + "-reopen"];
        for (const prop of ["header", "footer", "body"]) {
          const target = first.before[prop];
          assert.equal(target.length, prop === "body" ? 8 : 4);
          for (const state of [first.after, reopen.before]) {
            assert.deepEqual(
              state[prop].map((o) => o.text),
              target.map((o) => o.text),
            );
            for (const [i, before] of target.entries()) {
              const dy =
                prop === kind && Math.floor(i / 2) === section ? delta : 0;
              const moved = state[prop][i].y - before.y;
              // GenOffice uses the first section's footer distance for the last page
              // when both sections have equal content widths and symmetric margins.
              if (equal && prop === "footer" && i === 3)
                lastFooter.push({ side, moved, expected: dy });
              if (equal && prop === "footer" && i === 3 && side === "up") {
                assert(Math.abs(moved) < 0.25 || Math.abs(moved - dy) < 0.25);
              } else maxMovement = Math.max(maxMovement, Math.abs(moved - dy));
            }
          }
          for (const stage of ["before", "after", "reopen"]) {
            const pos = (s) =>
              stage === "reopen"
                ? row[s + "-" + id + "-reopen"].before[prop]
                : row[s + "-" + id][stage][prop];
            const a = pos("up"),
              b = pos("local");
            maxAbs = Math.max(
              maxAbs,
              ...a.map((v, i) =>
                equal && prop === "footer" && i === 3
                  ? 0
                  : Math.abs(v.y - b[i].y),
              ),
            );
          }
        }
      }
      row.result = {
        lastFooter,
        maxOtherYDifference: maxAbs,
        maxMovementError: maxMovement,
        expectedDy: delta,
        openMs: [up.visibleMs, local.visibleMs],
        twoFramesMs: [up.twoFramesMs, local.twoFramesMs],
      };
      console.log(id, row.result);
      persist();
      assert(maxMovement < 0.25, "distance movement mismatch");
    }
    if (process.argv.includes("--strict-layout"))
      for (const row of Object.values(data))
        if (row.result)
          assert(
            row.result.maxOtherYDifference < 1,
            "other page positions differ by more than 1px",
          );
  } finally {
    await browser.close();
  }
}
main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
