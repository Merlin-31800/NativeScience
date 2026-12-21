// Paired full Docs renderer print previews. No system printing or printer access.
const fs = require("node:fs");
const assert = require("node:assert/strict");
const { chromium } = require("playwright");
const JSZip = require("jszip");
const { build, sha } = require("../updesk/build.cjs");
const { localFiles, render, out } = require("../vtable/run.cjs");
console.log(out);
// Two sections and four pages with odd/even markers based on the vpage fixture.
async function fixture(kind) {
  const zip = await JSZip.loadAsync(
    fs.readFileSync("tests/dw001-qa/layout/inputs/format.docx"),
  );
  const w = "http://schemas.openxmlformats.org/wordprocessingml/2006/main",
    r = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
  const rel = "word/_rels/document.xml.rels",
    ct = "[Content_Types].xml";
  let rels = await zip.file(rel).async("string"),
    types = await zip.file(ct).async("string");
  function part(kind, id, xml) {
    const file = kind === "settings" ? "settings.xml" : kind + id + ".xml";
    rels = rels.replace(
      "</Relationships>",
      '<Relationship Id="rId' +
        id +
        '" Type="' +
        r +
        "/" +
        kind +
        '" Target="' +
        file +
        '"/></Relationships>',
    );
    types = types.replace(
      "</Types>",
      '<Override PartName="/word/' +
        file +
        '" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.' +
        kind +
        '+xml"/></Types>',
    );
    zip.file("word/" + file, xml);
  }
  const run = (t) => "<w:r><w:t>" + t + "</w:t></w:r>";
  const field =
    '<w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText> PAGE </w:instrText></w:r><w:r><w:fldChar w:fldCharType="separate"/></w:r>' +
    run(1) +
    '<w:r><w:fldChar w:fldCharType="end"/></w:r>';
  const hdr = (text, wm = "") =>
    '<w:hdr xmlns:w="' +
    w +
    '" xmlns:v="urn:schemas-microsoft-com:vml"><w:p w:rsidR="0123ABCD">' +
    run(text) +
    field +
    wm +
    "</w:p></w:hdr>";
  const mark =
    '<w:r><w:pict><v:shape id="PowerPlusWaterMarkObject1" type="#_x0000_t136" style="position:absolute;width:185pt;height:76pt;rotation:315;z-index:-251656192;mso-position-horizontal:center;mso-position-horizontal-relative:margin;mso-position-vertical:center;mso-position-vertical-relative:margin" fillcolor="silver" stroked="f"><v:fill opacity="0.5"/><v:textpath style="font-family:Arial;font-size:1pt" string="DRAFT"/></v:shape></w:pict></w:r>';
  const ftr = (t) =>
    '<w:ftr xmlns:w="' + w + '"><w:p>' + run(t) + field + "</w:p></w:ftr>";
  part("header", 11, hdr("HEAD-A", mark));
  part("header", 12, hdr("HEAD-EVEN", mark));
  part("header", 13, hdr("HEAD-B", mark));
  part("footer", 14, ftr("PAGE-A"));
  part("footer", 15, ftr("PAGE-EVEN"));
  part("footer", 16, ftr("PAGE-B"));
  if (kind !== "plain")
    part(
      "settings",
      17,
      '<w:settings xmlns:w="' + w + '"><w:evenAndOddHeaders/></w:settings>',
    );
  const ref = (k, id, type = "default") =>
    "<w:" + k + 'Reference w:type="' + type + '" r:id="rId' + id + '"/>';
  const section = (second) =>
    "<w:sectPr>" +
    (second
      ? ref("header", 13) + ref("footer", 16)
      : ref("header", 11) +
        ref("header", 12, "even") +
        ref("footer", 14) +
        ref("footer", 15, "even")) +
    '<w:type w:val="nextPage"/><w:pgSz ' +
    (kind === "landscape" || (kind === "mixed" && second)
      ? 'w:w="9600" w:h="8640" w:orient="landscape"'
      : 'w:w="8640" w:h="9600"') +
    '/><w:pgMar w:top="1200" w:bottom="1200" w:left="1050" w:right="1050" w:header="500" w:footer="500" w:gutter="0"/><w:pgNumType w:start="' +
    (second ? 7 : 1) +
    '"/></w:sectPr>';
  let body = "";
  for (let i = 1; i <= 4; i++) {
    body +=
      "<w:p><w:pPr>" +
      (i % 2 === 0 ? "<w:pageBreakBefore/>" : "") +
      "</w:pPr>" +
      run("ROW-" + i + "-TOP  章节测试") +
      "</w:p>";
    body +=
      "<w:p><w:pPr>" +
      (kind === "control" && i % 2 === 1 ? '<w:spacing w:after="280"/>' : "") +
      (i === 2 ? section(false) : "") +
      "</w:pPr>" +
      run("ROW-" + i + "-END  Page body") +
      "</w:p>";
  }
  zip.file(
    "word/document.xml",
    '<w:document xmlns:w="' +
      w +
      '" xmlns:r="' +
      r +
      '"><w:body>' +
      body +
      section(true) +
      "</w:body></w:document>",
  );
  zip.file(ct, types);
  zip.file(rel, rels);
  zip.forEach((name, file) => (file.date = new Date("2024-05-15T00:00:00Z")));
  return zip.generateAsync({ type: "nodebuffer" });
}

function measure() {
  const paper = document.querySelector(".print-preview-zoom .pv-page");
  const box = paper.getBoundingClientRect();
  const host = paper.closest(".print-preview-page").getBoundingClientRect();
  const visible =
    box.left >= host.left &&
    box.right <= host.right &&
    box.top >= host.top &&
    box.bottom <= host.bottom;
  const zoom = +getComputedStyle(paper.parentElement).zoom;
  const nav = [
    ...document.querySelectorAll(".print-preview-nav,.print-preview-nav *"),
  ].map((e) => [
    e.tagName,
    e.className,
    e.offsetHeight,
    getComputedStyle(e).padding,
    getComputedStyle(e).margin,
  ]);
  const blocks = [
    ...paper.querySelectorAll(".pv-clip,.pv-content,.pv-content > p"),
  ].map((e) => {
    const style = getComputedStyle(e),
      r = e.getBoundingClientRect();
    return [
      e.className,
      style.marginTop,
      style.marginBottom,
      style.paddingTop,
      style.visibility,
      style.overflowY,
      style.top,
      (r.top - box.y) / zoom,
      r.height / zoom,
      style.transform,
      style.clipPath,
    ];
  });
  const walk = document.createTreeWalker(paper, NodeFilter.SHOW_TEXT);
  const content = [];
  while (walk.nextNode()) {
    const node = walk.currentNode;
    if (
      !node.data.trim() ||
      getComputedStyle(node.parentElement).visibility !== "visible"
    )
      continue;
    const range = document.createRange();
    range.selectNodeContents(node);
    const r = range.getBoundingClientRect();
    if (!r.width || !r.height || r.top >= box.bottom || r.bottom <= box.top)
      continue;
    let opacity = 1;
    for (let el = node.parentElement; el !== paper; el = el.parentElement)
      opacity *= Number(getComputedStyle(el).opacity);
    const clip = node.parentElement
      .closest(".pv-clip")
      ?.getBoundingClientRect();
    if (clip && (r.top >= clip.bottom || r.bottom <= clip.top)) continue;
    content.push({
      opacity,
      text: node.data,
      cls: node.parentElement.className,
      rect: [r.x - box.x, r.y - box.y, r.width, r.height].map((n) => n / zoom),
    });
  }
  return {
    width: paper.offsetWidth,
    height: paper.offsetHeight,
    zoom,
    visible,
    content,
    nav,
    blocks,
  };
}
async function inspect(page, name) {
  await page.evaluate(() => {
    window.desktop.listPrinters = async () => [];
    window.print = window.desktop.print = () => {
      throw Error("unexpected print");
    };
  });
  await page.locator(".doc-page").first().focus();
  const now = performance.now();
  await page.evaluate(() => window.menu("print"));
  await page.locator(".print-preview-zoom .pv-page").waitFor();
  const readyMs = performance.now() - now;
  const rows = [];
  const n = await page.locator(".pagination-preview .pv-page").count();
  for (let i = 0; i < n; i++) {
    if (i) await page.locator(".print-preview-nav > button").nth(1).click();
    await page.waitForTimeout(150);
    await page
      .locator(".print-preview-zoom .pv-page")
      .screenshot({ path: out + "/" + name + "-p" + (i + 1) + ".png" });
    const result = await page.evaluate(measure);
    rows.push(result);
    console.log(
      name,
      i + 1,
      result.width,
      result.height,
      result.zoom,
      result.visible,
      result.content.map((c) => c.text).join(" "),
    );
    if (i === 0)
      await page.screenshot({ path: out + "/" + name + "-dialog.png" });
  }
  // Exercise custom and current-page ranges without contacting a print service.
  const radios = page.locator(".print-options input[type=radio]");
  await radios.nth(1).check();
  assert.match(await page.locator(".print-page-count").innerText(), /1/);
  await radios.nth(2).check();
  const custom = page.locator(".print-options input[placeholder]");
  await custom.fill("2,4");
  assert.match(await page.locator(".print-page-count").innerText(), /2/);
  await custom.fill("9");
  assert(
    await page.locator(".print-dialog .modal-actions .primary").isDisabled(),
  );
  await page.keyboard.press("Escape");
  await page.locator(".print-dialog").waitFor({ state: "detached" });
  await page
    .locator(".doc-page > p")
    .filter({ hasText: "ROW-4-END" })
    .first()
    .click();
  await page.evaluate(() => window.menu("print"));
  await page.locator(".print-preview-zoom .pv-page").waitFor();
  const initialPage = await page
    .locator(".print-preview-nav > span")
    .first()
    .innerText();
  const ids = await page
    .locator(".pagination-preview .pv-page")
    .evaluateAll((pages) =>
      pages.map((p) =>
        [...p.querySelectorAll("[data-idx]")].map((e) => e.dataset.idx),
      ),
    );
  console.log(name, "initial after selecting fourth", initialPage);
  await page.keyboard.press("Escape");
  await page.locator(".print-dialog").waitFor({ state: "detached" });
  return { readyMs, rows, initialPage, ids };
}
async function main() {
  const { files } = await build();
  files["index.html"] = Buffer.from(
    files["index.html"]
      .toString()
      .replace("</head>", '<script src="./menu.js"></script></head>'),
  );
  const own = await localFiles(files["index.html"]);
  files["menu.js"] = own["menu.js"] = Buffer.from(
    "window.desktop.onMenuCommand=fn=>{window.menu=fn;return ()=>{if(window.menu===fn)delete window.menu}}",
  );
  const browser = await chromium.launch({ channel: "chrome", headless: true });
  const report = {};
  try {
    for (const kind of ["even", "plain", "landscape", "mixed", "control"]) {
      const doc = await fixture(kind);
      report[kind] = { input: sha(doc) };
      for (const local of [false, true]) {
        const side = local ? "local" : "up";
        await render(browser, local ? own : files, local, doc, kind, {
          ready: ".doc-page > p",
          height: 970,
          inspect: async (page) => {
            report[kind][side] = await inspect(page, side + "-" + kind);
            fs.writeFileSync(
              out + "/print.json",
              JSON.stringify(report, null, 2),
            );
          },
        });
      }
      const { up, local } = report[kind];
      assert.equal(up.rows.length, 4);
      assert.equal(local.rows.length, 4);
      const suffix =
        kind === "plain"
          ? ["A1", "A2", "B7", "B8"]
          : ["A1", "EVEN2", "B7", "EVEN8"];
      report[kind].offsets = local.rows.map((row, i) => {
        const ref = up.rows[i],
          horizontal = kind === "landscape" || (kind === "mixed" && i >= 2);
        for (const p of [row, ref]) {
          assert.equal(p.visible, true);
          assert.equal(p.width, horizontal ? 640 : 576);
          assert.equal(p.height, horizontal ? 576 : 640);
          assert.equal(
            p.content.map((c) => c.text).join(""),
            "DRAFTHEAD-" +
              suffix[i] +
              "ROW-" +
              (i + 1) +
              "-TOP  章节测试ROW-" +
              (i + 1) +
              "-END  Page bodyPAGE-" +
              suffix[i],
          );
          assert(p.content.every((c) => c.opacity === 1));
        }
        assert.equal(row.zoom, ref.zoom);
        const xy = (p, t) => p.content.find((c) => c.text.startsWith(t)).rect;
        const deltas = {};
        for (const key of ["DRAFT", "HEAD-", "PAGE-", "ROW-"]) {
          const a = xy(row, key),
            b = xy(ref, key);
          deltas[key] = [a[0] - b[0], a[1] - b[1]];
          assert(Math.abs(deltas[key][0]) <= 1);
          if (key !== "ROW-") assert(Math.abs(deltas[key][1]) <= 2);
        }
        // Preserve the intended 1200 twip margin. GenOffice can shift later
        // rows by 8px per break, so log the difference instead of hiding it.
        assert(Math.abs(xy(row, "ROW-")[1] - 80) < 2);
        return deltas;
      });
      fs.writeFileSync(out + "/print.json", JSON.stringify(report, null, 2));
    }
  } finally {
    await browser.close();
  }
}
main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
