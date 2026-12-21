// Run from repo root. Each run writes the paired renderers' screenshots,
// original & saved DOCX, and xrel.json under .tmp/vtable/run-*.
// Compare dimensions, ordinary picture placement and saved package parts.
// Full pixel equality remains a separate check.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const JSZip = require("jszip");
const { chromium } = require("playwright");
const { localFiles, render, out } = require("../vtable/run.cjs");
const { build, sha } = require("../updesk/build.cjs");

const behindCrop = process.argv.includes("--behind-crop");
const uri = "http://schemas.microsoft.com/office/word/2010/wordprocessingShape";
function drawing(id, y, from, w, h, picture) {
  const extent = 'cx="' + w * 9525 + '" cy="' + h * 9525 + '"';
  const graphic =
    picture ||
    `<a:graphic><a:graphicData uri="${uri}"><wps:wsp><wps:cNvSpPr/><wps:spPr>
 <a:xfrm><a:off x="0" y="0"/><a:ext ${extent}/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom>
 <a:blipFill><a:blip r:embed="rImage"/><a:stretch><a:fillRect/></a:stretch></a:blipFill></wps:spPr>
 <wps:txbx><w:txbxContent><w:p><w:r><w:t>${from}</w:t></w:r></w:p></w:txbxContent></wps:txbx>
 <wps:bodyPr anchor="ctr"><a:noAutofit/></wps:bodyPr></wps:wsp></a:graphicData></a:graphic>`;
  return `<w:p><w:r><w:drawing><wp:anchor distT="0" distB="0" distL="0" distR="0" simplePos="0" relativeHeight="${id}" behindDoc="0" locked="0" layoutInCell="1" allowOverlap="1">
 <wp:simplePos x="0" y="0"/><wp:positionH relativeFrom="page"><wp:posOffset>1143000</wp:posOffset></wp:positionH>
 <wp:positionV relativeFrom="page"><wp:posOffset>${9525 * y}</wp:posOffset></wp:positionV>
 <wp:extent ${extent}/><wp:wrapNone/><wp:docPr id="${id}" name="img${id}"/>${graphic}
 <wp14:sizeRelH relativeFrom="${from}"><wp14:pctWidth>20000</wp14:pctWidth></wp14:sizeRelH>
 <wp14:sizeRelV relativeFrom="${from}"><wp14:pctHeight>10000</wp14:pctHeight></wp14:sizeRelV>
 </wp:anchor></w:drawing></w:r></w:p>`;
}
async function input() {
  const zip = await JSZip.loadAsync(
    fs.readFileSync("tests/dw001-qa/layout/inputs/wrap.docx"),
  );
  const xml = await zip.file("word/document.xml").async("string");
  const header = xml
    .slice(0, xml.indexOf("<w:body>"))
    .replace(
      "<w:document ",
      '<w:document xmlns:wps="' +
        uri +
        '" xmlns:wp14="http://schemas.microsoft.com/office/word/2010/wordprocessingDrawing" ',
    );
  const picture = xml.match(/<a:graphic>[\s\S]*?<\/a:graphic>/)[0];
  const section =
    '<w:sectPr><w:pgSz w:w="9000" w:h="12000"/><w:pgMar w:top="900" w:right="900" w:bottom="900" w:left="900" w:header="450" w:footer="450" w:gutter="0"/></w:sectPr>';
  const fixed = drawing(5, 460, "fixed", 110, 42)
    .replace(/<wp14:sizeRelH[\s\S]*?<\/wp14:sizeRelV>/, "")
    .replace(
      /<a:prstGeom[\s\S]*?<\/a:prstGeom>/,
      '<a:custGeom><a:avLst/><a:gdLst/><a:ahLst/><a:cxnLst/><a:rect l="l" t="t" r="r" b="b"/><a:pathLst><a:path w="100" h="100"><a:moveTo><a:pt x="0" y="0"/></a:moveTo><a:lnTo><a:pt x="100" y="30"/></a:lnTo><a:lnTo><a:pt x="90" y="100"/></a:lnTo><a:lnTo><a:pt x="10" y="100"/></a:lnTo><a:close/></a:path></a:pathLst></a:custGeom>',
    );
  const photo = behindCrop
    ? drawing(
        3,
        390,
        "page",
        64,
        32,
        picture.replace(
          "<a:stretch>",
          '<a:srcRect l="25000" r="25000"/><a:stretch>',
        ),
      ).replace('behindDoc="0"', 'behindDoc="1"')
    : drawing(3, 390, "page", 64, 32, picture);
  const body =
    "<w:p><w:r><w:t>First section</w:t></w:r></w:p>" +
    drawing(1, 150, "page", 120, 80) +
    drawing(2, 280, "margin", 96, 68) +
    photo +
    fixed +
    "<w:p><w:pPr>" +
    section +
    "</w:pPr></w:p><w:p><w:r><w:t>Second section</w:t></w:r></w:p>" +
    drawing(4, 150, "page", 120, 80) +
    section;
  zip.file(
    "word/document.xml",
    header + "<w:body>" + body + "</w:body></w:document>",
    { date: new Date("2024-01-01"), createFolders: false },
  );
  return zip.generateAsync({ type: "nodebuffer" });
}

const selector =
  ".doc-page .doc-textbox,.doc-page " + (behindCrop ? ".doc-img-crop" : "img");
async function measure(page, label) {
  await page.waitForTimeout(600);
  const sizes = await page
    .locator(selector)
    .evaluateAll((els) =>
      els.map((el) => [el.tagName, el.offsetWidth, el.offsetHeight]),
    );
  const positions = await page.locator(selector).evaluateAll((els) =>
    els.map((el) => {
      const r = el.getBoundingClientRect(),
        paper = el.closest(".doc-page").getBoundingClientRect();
      return [r.left - paper.left, r.top - paper.top];
    }),
  );
  const images = [];
  for (let i = 0; i < sizes.length; i++) {
    const bytes = await page
      .locator(selector)
      .nth(i)
      .screenshot({ path: out + "/" + label + "-" + i + ".png" });
    images.push(sha(bytes));
  }
  console.log(
    label,
    sizes,
    positions,
    images.map((i) => i.slice(0, 8)),
  );
  return { sizes, positions, images };
}
async function act(page, name, expectedWidth) {
  const start = performance.now();
  await page.getByText(name, { exact: true }).first().click();
  await page.waitForFunction(
    (width) =>
      document.querySelectorAll(".doc-page .doc-textbox")[1]?.offsetWidth ===
      width,
    expectedWidth,
  );
  await page.evaluate(
    () =>
      new Promise((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      ),
  );
  return performance.now() - start;
}
async function packageEvidence(data) {
  const zip = await JSZip.loadAsync(data);
  const xml = await zip.file("word/document.xml").async("string");
  const media = await Promise.all(
    zip
      .file(/^word\/media\//)
      .map(async (entry) => sha(await entry.async("nodebuffer"))),
  );
  return {
    rels: xml.match(/<wp14:sizeRel[HV][^>]*>[\s\S]*?<\/wp14:sizeRel[HV]>/g),
    pictures: xml.match(/<pic:pic>[\s\S]*?<\/pic:pic>/g),
    custom: xml.match(/<a:custGeom>[\s\S]*?<\/a:custGeom>/g),
    media,
  };
}
async function main() {
  console.log(out);
  const bytes = await input();
  fs.writeFileSync(out + "/initial.docx", bytes);
  const { files } = await build(),
    own = await localFiles(files["index.html"]);
  const browser = await chromium.launch({ channel: "chrome", headless: true });
  const results = { input: sha(bytes), behindCrop };
  try {
    for (const key of ["change", "reopen"]) {
      const data =
        key === "change" ? bytes : fs.readFileSync(out + "/change.docx");
      for (const local of [false, true]) {
        const label = (local ? "local-" : "up-") + key;
        const state = (results[label] = {});
        const report = await render(
          browser,
          local ? own : files,
          local,
          data,
          key,
          {
            height: 2100,
            ready: ".doc-page .doc-textbox",
            inspect: async (page) => {
              state.start = await measure(page, label + "-start");
              if (key === "change") {
                await page
                  .getByText("First section", { exact: true })
                  .first()
                  .click();
                const click = async (text) =>
                  page.getByText(text, { exact: true }).first().click();
                await click("布局");
                await click("纸张方向");
                state.landscapeMs = await act(page, "横向", 136);
                state.landscape = await measure(page, label + "-landscape");
                await page.screenshot({
                  path: out + "/" + label + "-landscape.png",
                });
                await click("页边距");
                state.narrowMs = await act(page, "窄", 141);
                state.narrow = await measure(page, label + "-narrow");
                await page.screenshot({
                  path: out + "/" + label + "-narrow.png",
                });
              }
            },
            edit: local && key === "change" ? async () => {} : undefined,
          },
        );
        state.visibleMs = report.visibleMs;
      }
    }
    const expected = (w, h, mw, mh) => [
      ["DIV", w, h],
      ["DIV", mw, mh],
      [behindCrop ? "SPAN" : "IMG", 64, 32],
      ["DIV", 110, 42],
      ["DIV", 120, 80],
    ];
    const up = results["up-change"],
      local = results["local-change"];
    assert.deepEqual(up.start.sizes, expected(120, 80, 96, 68));
    assert.deepEqual(up.landscape.sizes, expected(160, 60, 136, 48));
    assert.deepEqual(up.narrow.sizes, expected(160, 60, 141, 50));
    assert.deepEqual(results["up-reopen"].start.sizes, up.narrow.sizes);
    const saved = fs.readFileSync(out + "/change.docx");
    results.saved = sha(saved);
    const original = await packageEvidence(bytes);
    assert.equal(original.rels.length, 8);
    assert.ok(original.media.length);
    assert.equal(original.custom.length, 1);
    assert.equal(original.pictures.length, 1);
    assert.deepEqual(await packageEvidence(saved), original);
    function compare(a, b) {
      assert.deepEqual(a.sizes, b.sizes);
      for (const index of [0, 1, 3, 4]) {
        for (const axis of [0, 1]) {
          const delta = a.positions[index][axis] - b.positions[index][axis];
          assert.ok(Math.abs(delta) < 1, "Shape shifted by " + delta);
        }
      }
      assert.equal(a.positions[2][0], 120);
      assert.equal(b.positions[2][0], 120);
      assert.ok(Math.abs(a.positions[2][1] - b.positions[2][1]) < 1);
    }
    for (const stage of ["start", "landscape", "narrow"])
      compare(local[stage], up[stage]);
    compare(results["local-reopen"].start, results["up-reopen"].start);
    results.customShapeYDeltaPx =
      local.narrow.positions[3][1] - up.narrow.positions[3][1];
    results.relativeSizeAndPicturePositionPass = true;
  } finally {
    fs.writeFileSync(out + "/xrel.json", JSON.stringify(results, null, 2));
    await browser.close();
  }
}
main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
