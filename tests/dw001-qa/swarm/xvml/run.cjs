const assert = require("node:assert/strict");
const fs = require("node:fs");
const JSZip = require("jszip");
const { chromium } = require("playwright");
const { localFiles, render, out } = require("../vtable/run.cjs");
const { build, sha } = require("../updesk/build.cjs");

function box(id, type, style, color, label) {
  const tx = label
    ? "<v:textbox><w:txbxContent><w:p><w:r><w:t>" +
      label +
      "</w:t></w:r></w:p></w:txbxContent></v:textbox>"
    : "";
  return (
    "<v:" +
    type +
    ' id="' +
    id +
    '" style="position:absolute;' +
    style +
    '" fillcolor="#' +
    color +
    '" strokecolor="#153249" strokeweight="1.5pt">' +
    tx +
    "</v:" +
    type +
    ">"
  );
}
const pict = (body) => "<w:r><w:pict>" + body + "</w:pict></w:r>";
const label = (t) => "<w:p><w:r><w:t>" + t + "</w:t></w:r></w:p>";
const line =
  '<v:line id="line1" style="position:absolute" from="300pt,9pt" to="15pt,9pt" strokeweight="3pt" strokecolor="#CE3928"/>';
function objects() {
  const title = box(
    "A",
    "rect",
    "margin-left:18pt;margin-top:55pt;width:115pt;height:47pt;rotation:30;flip:x",
    "BDEADC",
    "Rotated text",
  );
  const oval = box(
    "B",
    "oval",
    "margin-left:230pt;margin-top:55pt;width:115pt;height:47pt;rotation:-15;flip:y",
    "FAC65C",
    "Oval text",
  );
  const shape = box(
    "C",
    "roundrect",
    "margin-left:16pt;margin-top:165pt;width:105pt;height:44pt;rotation:1966080fd",
    "6CC2EE",
  );
  const shape2 = box(
    "D",
    "oval",
    "margin-left:228pt;margin-top:165pt;width:105pt;height:44pt;rotation:-45",
    "C496E0",
  );
  const group =
    '<v:group id="G" style="position:absolute;margin-left:12pt;margin-top:268pt;width:372pt;height:120pt;rotation:10;flip:x" coordsize="744,240">' +
    box(
      "E",
      "rect",
      "left:20;top:18;width:270;height:92;rotation:15",
      "2FC7B3",
      "Group text",
    ) +
    box("F", "oval", "left:50;top:148;width:200;height:81;flip:y", "F19767") +
    '<v:group id="N" style="position:absolute;left:330;top:28;width:395;height:179" coordsize="790,358">' +
    box(
      "I",
      "roundrect",
      "left:100;top:12;width:425;height:132;flip:x",
      "D8B6FF",
      "Nested text",
    ) +
    box(
      "J",
      "rect",
      "left:175;top:185;width:359;height:102;rotation:-22",
      "A7DA6B",
    ) +
    "</v:group></v:group>";
  return [title, oval, shape, shape2, group].map(pict).join("");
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
      '<w:document xmlns:v="urn:schemas-microsoft-com:vml" ',
    );
  zip.file(
    "word/document.xml",
    header +
      "<w:body>" +
      label("VML test") +
      "<w:p>" +
      pict(line) +
      "</w:p>" +
      label("After rule") +
      "<w:p>" +
      objects() +
      "</w:p>" +
      label("End") +
      xml.slice(xml.indexOf("<w:sectPr")),
  );
  return zip.generateAsync({ type: "nodebuffer" });
}
async function inspect(page, result) {
  result.vml = await page.evaluate(() => {
    const paper = document.querySelector(".doc-page"),
      origin = paper.getBoundingClientRect();
    const dims = (el) => {
      const r = el.getBoundingClientRect();
      return [r.x - origin.x, r.y - origin.y, r.width, r.height];
    };
    const items = (selector) =>
      [...paper.querySelectorAll(selector)].map((el) => {
        const s = getComputedStyle(el);
        return {
          text: el.textContent,
          rect: dims(el),
          size: [s.width, s.height],
          fill: s.backgroundColor,
          transform: s.transform,
          border: s.border,
          ink: s.backgroundImage,
        };
      });
    return {
      boxes: items(".doc-textbox"),
      rules: items(".doc-rule-line"),
      after: dims(
        [...paper.querySelectorAll("p")].find(
          (e) => e.textContent === "After rule",
        ),
      ),
    };
  });
}
async function checkRules() {
  const compiled = require("path").join(out, "rules.cjs");
  await require("esbuild").build({
    entryPoints: ["src/packages/docx-engine/parse-vml.ts"],
    bundle: true,
    platform: "node",
    format: "cjs",
    outfile: compiled,
  });
  const { vmlFloatingRule } = require(compiled);
  assert.equal(vmlFloatingRule(pict(line)).ruleWidthPx, 380);
  // Keep non-horizontal or non-paragraph anchored shapes on their existing paths.
  for (const other of [
    line + line,
    line.replace("300pt,9pt", "300pt,6pt"),
    line.replace("absolute", "absolute;visibility:hidden"),
    line.replace("absolute", "absolute;mso-position-horizontal-relative:page"),
    line.replace("absolute", "absolute;mso-position-vertical-relative:margin"),
    line.replace("300pt,9pt", "15pt,9pt"),
    line.replace("id=", 'stroked="f" id='),
    line.replace("absolute", "relative"),
    line + "<v:imagedata/>",
    line + "<w:txbxContent/>",
  ]) {
    assert.equal(vmlFloatingRule(pict(other)), null);
  }
}
function compare(row) {
  const { up, local } = row;
  assert.equal(up.rules.length, 1);
  assert.equal(up.boxes.length, 8);
  assert.equal(local.boxes.length, 8);
  assert.equal(local.rules.length, 1);
  assert.equal(up.rules[0].fill, "rgb(206, 57, 40)");
  assert.deepEqual(up.rules[0].size, ["380px", "4px"]);
  assert.deepEqual(
    up.boxes.map((x) => x.text),
    ["Rotated text", "Oval text", "", "", "Group text", "", "Nested text", ""],
  );
  assert.deepEqual(up.boxes[6].size, ["141px", "44px"]);
  assert.match(up.boxes[2].transform, /^matrix\(0\.866025, 0\.5,/);
  assert.match(up.boxes[3].transform, /^matrix\(0\.707107, -0\.707107,/);
  // Both pinned renderers currently ignore rotation and flip on text/group boxes.
  // This records the common limitation without asserting that Word would do so.
  row.noTransform = up.boxes.flatMap((x, i) =>
    x.transform === "none" ? [i] : [],
  );
  const diff = (a, b) => Math.max(...a.map((v, i) => Math.abs(v - b[i])));
  const itemDiff = ({ rect, ...rest }, { rect: other, ...otherRest }) => {
    assert.deepEqual(rest, otherRest);
    return diff(rect, other);
  };
  row.delta = {
    boxes: Math.max(...up.boxes.map((it, i) => itemDiff(it, local.boxes[i]))),
    rule: itemDiff(up.rules[0], local.rules[0]),
    after: diff(up.after, local.after),
  };
  assert(Math.max(...Object.values(row.delta)) <= 1, JSON.stringify(row.delta));
  console.log(row.delta);
}
async function main() {
  console.log(out);
  await checkRules();
  const { files, meta } = await build(),
    own = await localFiles(files["index.html"]);
  const browser = await chromium.launch({ channel: "chrome", headless: true });
  const original = await input();
  fs.writeFileSync(out + "/input.docx", original);
  const results = {
    rev: meta.rev,
    browser: browser.version(),
    local: sha(own["main.js"]),
  };
  try {
    for (const key of ["vml", "reopen"]) {
      const bytes =
        key === "vml" ? original : fs.readFileSync(out + "/vml.docx");
      if (key === "reopen") {
        const xml = async (b) =>
          (await JSZip.loadAsync(b)).file("word/document.xml").async("string");
        const pictures = (s) => s.match(/<w:pict\b[\s\S]*?<\/w:pict>/g);
        const changed = await xml(bytes),
          initial = await xml(original);
        assert.match(changed, /VML test-edited/);
        assert.equal(pictures(changed).length, 6);
        assert.deepEqual(pictures(changed), pictures(initial));
      }
      const row = (results[key] = { input: sha(bytes) });
      for (const local of [false, true]) {
        const edit =
          local && key === "vml"
            ? async (page) => {
                await page.locator(".doc-page > p").first().click();
                await page.keyboard.press("End");
                await page.keyboard.type("-edited");
                assert.equal(
                  await page.locator(".doc-page > p").first().innerText(),
                  "VML test-edited",
                );
              }
            : undefined;
        const r = await render(
          browser,
          local ? own : files,
          local,
          bytes,
          key,
          { ready: ".doc-page .doc-textbox", inspect, edit },
        );
        row[local ? "local" : "up"] = { visibleMs: r.visibleMs, ...r.vml };
        console.log(
          local ? "local" : "up",
          r.vml.boxes.length,
          r.vml.rules.length,
          r.visibleMs,
        );
        fs.writeFileSync(out + "/vml.json", JSON.stringify(results, null, 2));
      }
      compare(row);
      if (key === "reopen") {
        for (const side of ["local", "up"])
          for (const type of ["boxes", "rules", "after"])
            assert.deepEqual(row[side][type], results.vml[side][type]);
      }
      fs.writeFileSync(out + "/vml.json", JSON.stringify(results, null, 2));
    }
  } finally {
    await browser.close();
  }
}
main().catch((e) => {
  console.error(e.stack);
  process.exitCode = 1;
});
