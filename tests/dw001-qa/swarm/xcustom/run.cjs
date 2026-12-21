// Offline full-application comparison. The saved specimen goes through DocxStorage.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const JSZip = require("jszip");
const { chromium } = require("playwright");
const { loadImage, createCanvas } = require("@napi-rs/canvas");
const { build, sha } = require("../updesk/build.cjs");
const { localFiles, render, out } = require("../vtable/run.cjs");
const uri = "http://schemas.microsoft.com/office/word/2010/wordprocessingShape";
const emu = (n) => n * 9525;
const pt = (x, y) => `<a:pt x="${x}" y="${y}"/>`;
const move = (x, y) => `<a:moveTo>${pt(x, y)}</a:moveTo>`;
const line = (x, y) => `<a:lnTo>${pt(x, y)}</a:lnTo>`;
const path = (cmds, opts = "", size = 'w="100" h="100"') =>
  `<a:path ${size} ${opts}>${cmds}</a:path>`;
const arrow = path(
  move(3, 5) +
    line(75, 5) +
    line(97, 50) +
    line(75, 95) +
    line(3, 95) +
    line(21, 50) +
    "<a:close/>",
);
const drop = path(
  move(5, 50) +
    `<a:quadBezTo>${pt(50, -32)}${pt(95, 50)}</a:quadBezTo><a:cubicBezTo>${pt(95, 99)}${pt(5, 99)}${pt(5, 50)}</a:cubicBezTo><a:close/>`,
);
const layers =
  path(
    move(5, 5) + line(95, 5) + line(95, 95) + line(5, 95) + "<a:close/>",
    'stroke="0"',
  ) +
  path(
    move(25, 12) + line(75, 12) + line(75, 86) + line(25, 86) + "<a:close/>",
    'fill="none"',
  );
const guided = path(
  move("l", "vc") +
    line("hc", "t") +
    line("r", "vc") +
    line("hc", "b") +
    "<a:close/>",
  "",
  "",
);
const arc = (angle) =>
  path(
    move(95, 50) + `<a:arcTo wR="45" hR="38" stAng="0" swAng="${angle}"/>`,
    'fill="none"',
  );
const shapes = [
  { d: arrow, label: "Plain" },
  { d: drop, label: "Curve", rot: 18 },
  { d: layers, label: "Layers", width: 5 },
  { d: arrow, label: "Down", vert: "vert", flip: 'flipH="1"' },
  { d: arrow, label: "Up", vert: "vert270", flip: 'flipV="1"' },
  { d: guided, label: "竖排", vert: "eaVert" },
  { d: drop, label: "ABC", vert: "wordArtVert", rot: -12 },
  {
    d: arrow,
    label: "ABC",
    vert: "wordArtVertRtl",
    color: "E4C594",
    alpha: 50000,
  },
  { d: layers, label: "Top", vert: "mongolianVert" },
  { d: arc(21600000), label: "Arc" },
  { d: arc(48600000), label: "Two+" },
  { d: arc(-48600000), label: "Back" },
];
function shape(
  {
    d,
    label,
    vert,
    flip,
    rot = 0,
    color = "82DAD0",
    alpha = 100000,
    width = 3,
  },
  i,
) {
  const x = 112 + (i % 3) * 210,
    y = 155 + Math.floor(i / 3) * 205;
  const extent = `cx="${emu(150)}" cy="${emu(148)}"`;
  return `<w:r><w:drawing><wp:anchor distT="0" distB="0" distL="0" distR="0" simplePos="0" relativeHeight="${i + 10}" behindDoc="0" locked="0" layoutInCell="1" allowOverlap="1">
<wp:simplePos x="0" y="0"/><wp:positionH relativeFrom="page"><wp:posOffset>${emu(x)}</wp:posOffset></wp:positionH><wp:positionV relativeFrom="page"><wp:posOffset>${emu(y)}</wp:posOffset></wp:positionV>
<wp:extent ${extent}/><wp:wrapNone/><wp:docPr id="${i + 1}" name="custom${i + 1}"/>
<a:graphic><a:graphicData uri="${uri}"><wps:wsp><wps:cNvSpPr/><wps:spPr>
<a:xfrm rot="${rot * 60000}" ${flip || ""}><a:off x="0" y="0"/><a:ext ${extent}/></a:xfrm>
<a:custGeom><a:avLst/><a:gdLst/><a:ahLst/><a:cxnLst/><a:rect l="l" t="t" r="r" b="b"/><a:pathLst>${d}</a:pathLst></a:custGeom>
<a:solidFill><a:srgbClr val="${color}"><a:alpha val="${alpha}"/></a:srgbClr></a:solidFill>
<a:ln w="${emu(width)}"><a:solidFill><a:srgbClr val="103C5E"/></a:solidFill></a:ln></wps:spPr>
<wps:txbx><w:txbxContent><w:p><w:pPr><w:jc w:val="center"/></w:pPr><w:r><w:t>${label}</w:t></w:r></w:p></w:txbxContent></wps:txbx>
<wps:bodyPr anchor="ctr" vert="${vert || "horz"}"><a:noAutofit/></wps:bodyPr></wps:wsp></a:graphicData></a:graphic></wp:anchor></w:drawing></w:r>`.replace(
    />\s+</g,
    "><",
  );
}
async function input() {
  const zip = await JSZip.loadAsync(
    fs.readFileSync("tests/dw001-qa/layout/inputs/wrap.docx"),
  );
  const xml = await zip.file("word/document.xml").async("string");
  const header = xml
    .slice(0, xml.indexOf("<w:body>"))
    .replace("<w:document ", `<w:document xmlns:wps="${uri}" `);
  const body = `<w:body><w:p><w:r><w:t>Custom drawing</w:t></w:r></w:p><w:p>${shapes.map(shape).join("")}</w:p><w:p><w:r><w:t>End</w:t></w:r></w:p><w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720" w:gutter="0"/></w:sectPr></w:body></w:document>`;
  zip.file("word/document.xml", header + body, {
    date: new Date("2024-01-01T00:00:00Z"),
    createFolders: false,
  });
  return zip.generateAsync({ type: "nodebuffer" });
}
async function inspect(page, report) {
  report.items = await page.evaluate(() => {
    const paper = document.querySelector(".doc-page").getBoundingClientRect();
    const rect = (b) => [b.x - paper.x, b.y - paper.y, b.width, b.height];
    return [...document.querySelectorAll(".doc-page .doc-textbox")].map(
      (el) => {
        const css = getComputedStyle(el),
          p = el.querySelector(".doc-textbox-para");
        const r = document.createRange();
        r.selectNodeContents(p);
        return {
          label: p.textContent,
          box: rect(el.getBoundingClientRect()),
          transform: css.transform,
          mode: css.writingMode,
          orient: css.textOrientation,
          svg: decodeURIComponent(css.backgroundImage),
          text: rect(r.getBoundingClientRect()),
        };
      },
    );
  });
}
async function pixels(s, k) {
  const img = await loadImage(out + "/" + s + "-" + k + "-paper.png");
  const ctx = createCanvas(img.width, img.height).getContext("2d");
  ctx.drawImage(img, 0, 0);
  return [
    [118, 229],
    [159, 229],
    [240, 229],
    [545, 185],
    [569, 185],
    [569, 195],
    [236, 434],
    [118, 434],
  ].map(([x, y]) => Array.from(ctx.getImageData(x, y, 1, 1).data));
}
async function edit(page) {
  await page.locator(".doc-page > p").first().click();
  await page.keyboard.press("End");
  await page.keyboard.type("-edited");
  assert.equal(
    await page.locator(".doc-page > p").first().innerText(),
    "Custom drawing-edited",
  );
}
async function xml(b) {
  return (await JSZip.loadAsync(b)).file("word/document.xml").async("string");
}
async function main() {
  console.log(out);
  const { files, meta } = await build(),
    own = await localFiles(files["index.html"]),
    bytes = await input();
  const browser = await chromium.launch({ channel: "chrome", headless: true });
  const results = {
    input: sha(bytes),
    rev: meta.rev,
    local: sha(own["main.js"]),
    browser: browser.version(),
  };
  fs.writeFileSync(out + "/input.docx", bytes);
  try {
    for (const key of ["custom", "reopen"]) {
      const b =
        key === "custom" ? bytes : fs.readFileSync(out + "/custom.docx");
      if (key === "reopen") {
        const saved = await xml(b),
          orig = await xml(bytes),
          drawings = (s) => s.match(/<w:drawing\b[\s\S]*?<\/w:drawing>/g);
        assert.match(saved, /drawing-edited/);
        assert.equal(drawings(saved).length, shapes.length);
        assert.deepEqual(drawings(saved), drawings(orig));
        results.saved = sha(b);
      }
      const pair = (results[key] = {});
      for (const local of [false, true]) {
        const side = local ? "local" : "up";
        const r = await render(browser, local ? own : files, local, b, key, {
          inspect,
          ready: ".doc-page .doc-textbox",
          edit: local && key === "custom" ? edit : undefined,
        });
        pair[side] = {
          ms: r.visibleMs,
          items: r.items,
          samples: await pixels(side, key),
        };
        console.log(
          side,
          r.visibleMs,
          r.items.map((o) => [
            o.label,
            o.mode,
            o.orient,
            (o.svg.match(/ C /g) || []).length,
          ]),
          pair[side].samples,
        );
      }
      const { local, up } = pair;
      assert.equal(local.items.length, shapes.length);
      assert.equal(up.items.length, shapes.length);
      assert.deepEqual(local.samples, up.samples);
      assert.deepEqual(local.samples[0], [255, 255, 255, 255]);
      assert.deepEqual(local.samples[1], [130, 218, 208, 255]);
      assert.deepEqual(
        local.items.slice(3, 9).map((v) => [v.mode, v.orient]),
        [
          ["vertical-rl", "sideways"],
          ["sideways-lr", "sideways"],
          ["vertical-rl", "mixed"],
          ["vertical-lr", "upright"],
          ["vertical-rl", "upright"],
          ["vertical-lr", "sideways"],
        ],
      );
      assert.deepEqual(
        local.items.slice(-3).map((v) => (v.svg.match(/ C /g) || []).length),
        [4, 5, 5],
      );
      assert.match(local.items[2].svg, /stroke-width="5"/);
      assert.notEqual(local.items[1].transform, "none");
      assert.match(local.items[3].svg, /scale\(-1 1\)/);
      pair.maxTextDelta = 0;
      for (let i = 0; i < shapes.length; i++) {
        const { text: ta, ...a } = local.items[i],
          { text: tb, ...b } = up.items[i];
        assert.deepEqual(a, b);
        assert.equal(a.label, shapes[i].label);
        assert.match(a.svg, /data:image\/svg/);
        pair.maxTextDelta = Math.max(
          pair.maxTextDelta,
          ...ta.map((v, j) => Math.abs(v - tb[j])),
        );
      }
      console.log(key, pair.maxTextDelta);
      assert(pair.maxTextDelta <= 2);
      if (key === "reopen")
        for (const side of ["local", "up"])
          assert.deepEqual(pair[side].items, results.custom[side].items);
    }
  } finally {
    fs.writeFileSync(out + "/custom.json", JSON.stringify(results, null, 2));
    await browser.close();
  }
}
main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
