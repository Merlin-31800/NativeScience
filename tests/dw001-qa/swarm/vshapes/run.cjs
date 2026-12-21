// Same file in both full offline renderers, including a real Ctrl+S through DocxStorage.
// Screenshots and reports share the vtable harness per-run output directory.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const JSZip = require("jszip");
const { chromium } = require("playwright");
const { localFiles, render, out } = require("../vtable/run.cjs");
const { build, sha } = require("../updesk/build.cjs");
const gallery = [
  ["roundRect", 108, 162, 150, 98, { text: "Rounded", rot: 15 }],
  ["ellipse", 320, 162, 150, 98, { text: "Oval", width: 6 }],
  ["triangle", 535, 162, 150, 98, { rot: -15, text: "A" }],
  ["rightArrow", 108, 318, 150, 98, { text: "Flip", flip: 'flipH="1"' }],
  ["hexagon", 320, 318, 150, 98, { text: "HEX" }],
  ["star5", 535, 318, 150, 98, { text: "Star", flip: 'flipV="1"' }],
  ["line", 113, 484, 0, 108, { tail: true, width: 4 }],
  [
    "straightConnector1",
    191,
    490,
    142,
    80,
    { flip: 'flipV="1"', head: true, width: 4 },
  ],
  ["line", 380, 535, 137, 0, { tail: true, rot: 18, width: 3 }],
  ["bentConnector3", 554, 492, 126, 88, { width: 4 }],
  ["rect", 108, 664, 236, 120, { fill: "1867CF", behind: true, z: 3 }],
  [
    "rect",
    237,
    717,
    160,
    124,
    { fill: "EB5D21", alpha: 50000, text: "Layer two", z: 4 },
  ],
  ["diamond", 467, 665, 201, 164, { text: "Center" }],
  ["ellipse", 108, 900, 166, 96, { pic: true, flip: 'flipH="1"' }],
  [
    "rightArrow",
    328,
    900,
    200,
    96,
    { pic: true, text: "Upright", flip: 'flipH="1"' },
  ],
];
const uri = "http://schemas.microsoft.com/office/word/2010/wordprocessingShape";
const emu = (v) => Math.round(v * 9525);
function shape([type, x, y, w, h, o], id) {
  const extent = 'cx="' + emu(w) + '" cy="' + emu(h) + '"';
  const fill = o.pic
    ? '<a:blipFill><a:blip r:embed="rImage"/><a:stretch><a:fillRect/></a:stretch></a:blipFill>'
    : /line|Connector/.test(type)
      ? "<a:noFill/>"
      : '<a:solidFill><a:srgbClr val="' +
        (o.fill || "A6DAD5") +
        '">' +
        (o.alpha ? '<a:alpha val="' + o.alpha + '"/>' : "") +
        "</a:srgbClr></a:solidFill>";
  const text = o.text
    ? '<wps:txbx><w:txbxContent><w:p><w:pPr><w:jc w:val="center"/></w:pPr><w:r><w:t>' +
      o.text +
      "</w:t></w:r></w:p></w:txbxContent></wps:txbx>"
    : "";
  return (
    '<w:r><w:drawing><wp:anchor distT="0" distB="0" distL="0" distR="0" simplePos="0" relativeHeight="' +
    (o.z ?? id + 10) +
    '" behindDoc="' +
    +!!o.behind +
    '" locked="0" layoutInCell="1" allowOverlap="1">' +
    '<wp:simplePos x="0" y="0"/><wp:positionH relativeFrom="page"><wp:posOffset>' +
    emu(x) +
    '</wp:posOffset></wp:positionH><wp:positionV relativeFrom="page"><wp:posOffset>' +
    emu(y) +
    "</wp:posOffset></wp:positionV>" +
    "<wp:extent " +
    extent +
    '/><wp:wrapNone/><wp:docPr id="' +
    (id + 1) +
    '" name="shape' +
    (id + 1) +
    '"/><a:graphic><a:graphicData uri="' +
    uri +
    '"><wps:wsp><wps:cNvSpPr/><wps:spPr>' +
    '<a:xfrm rot="' +
    60000 * (o.rot || 0) +
    '" ' +
    (o.flip || "") +
    '><a:off x="0" y="0"/><a:ext ' +
    extent +
    '/></a:xfrm><a:prstGeom prst="' +
    type +
    '"><a:avLst/></a:prstGeom>' +
    fill +
    '<a:ln w="' +
    emu(o.width || 2) +
    '"><a:solidFill><a:srgbClr val="103C5E"/></a:solidFill>' +
    (o.head ? '<a:headEnd type="triangle"/>' : "") +
    (o.tail ? '<a:tailEnd type="triangle"/>' : "") +
    "</a:ln></wps:spPr>" +
    text +
    '<wps:bodyPr anchor="ctr"><a:noAutofit/></wps:bodyPr></wps:wsp></a:graphicData></a:graphic></wp:anchor></w:drawing></w:r>'
  );
}
async function input() {
  const zip = await JSZip.loadAsync(
    fs.readFileSync("tests/dw001-qa/layout/inputs/wrap.docx"),
  );
  let xml = await zip.file("word/document.xml").async("string");
  xml =
    xml
      .slice(0, xml.indexOf("<w:body>"))
      .replace("<w:document ", '<w:document xmlns:wps="' + uri + '" ') +
    "<w:body><w:p><w:r><w:t>DrawingML test</w:t></w:r></w:p><w:p>" +
    gallery.map(shape).join("") +
    "</w:p><w:p><w:r><w:t>End</w:t></w:r></w:p>" +
    '<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720" w:gutter="0"/></w:sectPr></w:body></w:document>';
  zip.file("word/document.xml", xml, {
    date: new Date("2024-01-01T00:00:00Z"),
    createFolders: false,
  });
  return zip.generateAsync({ type: "nodebuffer" });
}
async function inspect(page, report) {
  report.shapes = await page.evaluate(() => {
    const paper = document.querySelector(".doc-page").getBoundingClientRect();
    return Array.from(
      document.querySelectorAll(".doc-page .doc-textbox"),
      (e) => {
        const css = getComputedStyle(e),
          box = e.getBoundingClientRect();
        const svg = decodeURIComponent(css.backgroundImage);
        const p = e.querySelector(".doc-textbox-para");
        let text;
        if (p?.firstChild) {
          const r = document.createRange();
          r.selectNodeContents(p);
          const b = r.getBoundingClientRect();
          text = [b.x - paper.x, b.y - paper.y, b.width, b.height];
        }
        return {
          rect: [box.x - paper.x, box.y - paper.y, box.width, box.height],
          clip: css.clipPath,
          z: css.zIndex,
          transform: css.transform,
          ink: svg,
          pad: css.padding,
          fill: css.backgroundColor,
          border: css.border,
          text,
          label: e.textContent,
        };
      },
    );
  });
}
async function main() {
  console.log(out);
  const { files, meta } = await build(),
    own = await localFiles(files["index.html"]);
  const browser = await chromium.launch({ channel: "chrome", headless: true });
  const bytes = await input();
  fs.writeFileSync(out + "/input.docx", bytes);
  const results = {
    input: sha(bytes),
    rev: meta.rev,
    localJs: sha(own["main.js"]),
    browser: browser.version(),
  };
  try {
    for (const key of ["shapes", "reopened"]) {
      const b =
        key === "shapes" ? bytes : fs.readFileSync(out + "/shapes.docx");
      if (key === "reopened") {
        results.reopened = sha(b);
        const xml = await (await JSZip.loadAsync(b))
          .file("word/document.xml")
          .async("string");
        assert.match(xml, /test-edited/);
        const original = await (await JSZip.loadAsync(bytes))
          .file("word/document.xml")
          .async("string");
        const drawings = (s) => s.match(/<w:drawing\b[\s\S]*?<\/w:drawing>/g);
        assert.equal(drawings(xml).length, gallery.length);
        assert.deepEqual(drawings(xml), drawings(original));
      }
      for (const local of [false, true]) {
        const edit =
          local && key === "shapes"
            ? async (page) => {
                await page.locator(".doc-page > p").first().click();
                await page.keyboard.press("End");
                await page.keyboard.type("-edited");
                assert.equal(
                  await page.locator(".doc-page > p").first().innerText(),
                  "DrawingML test-edited",
                );
              }
            : undefined;
        const r = await render(browser, local ? own : files, local, b, key, {
          ready: ".doc-page .doc-textbox",
          inspect,
          edit,
        });
        const k = (local ? "local" : "up") + key;
        results[k] = { ms: r.visibleMs, shapes: r.shapes };
        console.log(k, r.shapes.length, Math.round(r.visibleMs));
      }
      const ref = results["up" + key].shapes,
        actual = results["local" + key].shapes;
      assert.equal(ref.length, gallery.length);
      assert.equal(actual.length, ref.length);
      if (key === "reopened") {
        assert.deepEqual(actual, results.localshapes.shapes);
        assert.deepEqual(ref, results.upshapes.shapes);
      }
      const deltas = [];
      for (let i = 0; i < ref.length; i++) {
        const { text: a, ...left } = ref[i],
          { text: b, ...right } = actual[i];
        if (JSON.stringify(left) !== JSON.stringify(right))
          console.log(
            "diff",
            i,
            Object.keys(left).filter(
              (k) => JSON.stringify(left[k]) !== JSON.stringify(right[k]),
            ),
          );
        assert.deepEqual(left, right);
        if (a) {
          assert(b);
          deltas.push(...a.map((v, j) => Math.abs(v - b[j])));
        }
      }
      results[key + "TextDelta"] = Math.max(...deltas);
      assert(results[key + "TextDelta"] <= 2);
      assert.match(actual[1].ink, /stroke-width="6"/);
      assert.match(actual[3].ink, /scale\(-1 1\)/);
      assert.match(actual[5].ink, /scale\(1 -1\)/);
      assert.match(actual[6].ink, /M 5 0 L 5 106/);
      assert.notEqual(actual[8].transform, "none");
      assert.equal(actual[11].fill, "rgba(235, 93, 33, 0.5)");
      assert.equal(actual[13].transform, "matrix(-1, 0, 0, 1, 0, 0)");
      assert.equal(actual[14].transform, "none");
      assert.match(actual[13].clip, /^path/);
      const { loadImage, createCanvas } = require("@napi-rs/canvas");
      async function pixels(side) {
        const image = await loadImage(
          out + "/" + side + "-" + key + "-paper.png",
        );
        const ctx = createCanvas(image.width, image.height).getContext("2d");
        ctx.drawImage(image, 0, 0);
        return [
          [114, 529],
          [279, 757],
          [190, 730],
          [366, 762],
          [144, 949],
          [242, 949],
          [112, 903],
        ].map(([x, y]) => Array.from(ctx.getImageData(x, y, 1, 1).data));
      }
      results[key + "Samples"] = await pixels("local");
      assert.deepEqual(results[key + "Samples"], await pixels("up"));
      const [line, mix, blue, orange, mirrorLeft, mirrorRight, corner] =
        results[key + "Samples"];
      assert(line[2] < 180);
      assert(
        blue[2] > blue[0] &&
          orange[0] > orange[2] &&
          mix[0] > blue[0] &&
          mix[0] < orange[0],
      );
      assert(mirrorLeft[0] > mirrorLeft[2] && mirrorRight[0] < mirrorRight[2]);
      assert.deepEqual(corner, [255, 255, 255, 255]);
      console.log(results[key + "Samples"], results[key + "TextDelta"]);
    }
  } finally {
    fs.writeFileSync(out + "/shapes.json", JSON.stringify(results, null, 2));
    await browser.close();
  }
}
main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
