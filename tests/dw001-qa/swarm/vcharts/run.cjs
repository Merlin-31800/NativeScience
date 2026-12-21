// Real GenOffice and local Docs UIs, offline. Run from an isolated DW-001 tree.
const fs = require("node:fs"),
  assert = require("node:assert/strict"),
  zip = require("jszip");
const { chromium } = require("playwright");
const { build, sha } = require("../updesk/build.cjs");
const { out, render, localFiles } = require("../vtable/run.cjs");
const load = require("jiti")(__filename, { fsCache: false });
const { buildChartPartXml, buildChartWorkbookXlsxBase64 } = load(
  "../../../../src/packages/docx-engine/chart.ts",
);
const { buildBlankDocx } = load(
  "../../../../src/packages/docx-engine/blank.ts",
);
const { createCanvas, loadImage } = require("@napi-rs/canvas");
const cx = "http://schemas.microsoft.com/office/drawing/2014/chartex";
const file = "word/charts/chart1.xml";
const base = [
  "bar",
  "line",
  "pie",
  "horizontal",
  "stacked",
  "area",
  "radar",
  "doughnut",
  "scatter",
  "bubble",
  "stock",
  "surface",
];
const extras = [
  "waterfall",
  "funnel",
  "treemap",
  "sunburst",
  "boxWhisker",
  "histogram",
  "pareto",
];
const all = [...base, ...extras];
const categories = ["甲", "乙", "丙", "丁"];
const data = [
  { name: "High", values: [8, 6, 5, 9] },
  { name: "Low", values: [2, 1, 3, 4] },
  { name: "Close", values: [6, 4, 5, 7] },
];
const put = (z, n, s) =>
  z.file(n, s, {
    createFolders: false,
    date: new Date("2026-01-01T00:00:00Z"),
  });
async function replace(z, n, fn) {
  put(z, n, fn(await z.file(n).async("string")));
}
async function pack(z) {
  for (const item of Object.values(z.files))
    item.date = new Date("2026-01-01T00:00:00Z");
  return z.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
}
async function seed() {
  const z = await zip.loadAsync(await buildBlankDocx());
  await replace(z, "word/document.xml", (s) =>
    s.replace(
      "<w:p/>",
      ["left", "middle", "right"]
        .map((v) => "<w:p><w:r><w:t>" + v + "</w:t></w:r></w:p>")
        .join(""),
    ),
  );
  return require("../chartdesk/cases.cjs")[1].seed(await pack(z));
}
function extended(key, title) {
  const layout = ["histogram", "pareto"].includes(key)
    ? "clusteredColumn"
    : key;
  const pts = (arr) =>
    '<cx:lvl ptCount="4">' +
    arr.map((v, i) => '<cx:pt idx="' + i + '">' + v + "</cx:pt>").join("") +
    "</cx:lvl>";
  return (
    '<cx:chartSpace xmlns:cx="' +
    cx +
    '" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><cx:chartData><cx:data id="0"><cx:strDim type="cat">' +
    pts(categories) +
    '</cx:strDim><cx:numDim type="val">' +
    pts(key === "waterfall" ? [9, -2, 4, -1] : data[0].values) +
    "</cx:numDim></cx:data></cx:chartData><cx:chart><cx:title><cx:tx><cx:rich><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>" +
    title +
    '</a:t></a:r></a:p></cx:rich></cx:tx></cx:title><cx:plotArea><cx:plotAreaRegion><cx:series layoutId="' +
    layout +
    '"><cx:tx><cx:txData><cx:v>High</cx:v></cx:txData></cx:tx><cx:dataId val="0"/></cx:series>' +
    (key === "pareto"
      ? '<cx:series layoutId="paretoLine"><cx:dataId val="0"/></cx:series>'
      : "") +
    "</cx:plotAreaRegion></cx:plotArea></cx:chart></cx:chartSpace>"
  );
}
async function fixture(bytes, key) {
  const z = await zip.loadAsync(bytes),
    title = "测量 " + key;
  if (extras.includes(key)) {
    await replace(z, "word/document.xml", (s) =>
      s
        .replace("http://schemas.openxmlformats.org/drawingml/2006/chart", cx)
        .replace(/<c:chart xmlns:c="[^"]+"/, '<cx:chart xmlns:cx="' + cx + '"'),
    );
    await replace(z, "word/_rels/document.xml.rels", (s) =>
      s.replace(
        "http://schemas.openxmlformats.org/officeDocument/2006/relationships/chart",
        "http://schemas.microsoft.com/office/2014/relationships/chartEx",
      ),
    );
    await replace(z, "[Content_Types].xml", (s) =>
      s.replace(
        "application/vnd.openxmlformats-officedocument.drawingml.chart+xml",
        "application/vnd.ms-office.chartex+xml",
      ),
    );
    put(z, file, extended(key, title));
  } else {
    const kind = ["pie", "doughnut"].includes(key)
      ? "pie"
      : ["bar", "horizontal", "stacked"].includes(key)
        ? "bar"
        : "line";
    const xy = ["bubble", "scatter"].includes(key);
    const series = data.slice(
      0,
      kind === "pie" ? 1 : ["stock", "surface"].includes(key) ? 3 : 2,
    );
    const cats = xy ? ["1", "2", "3", "4"] : categories;
    let xml = buildChartPartXml(
      { kind, title, categories: cats, series },
      "rId1",
    );
    if (key === "horizontal")
      xml = xml
        .replace('barDir val="col"', 'barDir val="bar"')
        .replace('legendPos val="b"', 'legendPos val="r"');
    if (key === "stacked")
      xml = xml
        .replace("clustered", "stacked")
        .replace("<c:axId", '<c:dLbls><c:showVal val="1"/></c:dLbls><c:axId');
    if (key === "bar")
      xml = xml.replace(
        '<c:axPos val="l"/>',
        '<c:axPos val="l"/><c:majorGridlines/><c:title><c:tx><c:rich><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>Value</a:t></a:r></a:p></c:rich></c:tx></c:title>',
      );
    if (key === "pie")
      xml = xml.replace(
        "<c:firstSliceAng",
        '<c:dLbls><c:showCatName val="1"/><c:showPercent val="1"/></c:dLbls><c:firstSliceAng',
      );
    if (key === "doughnut")
      xml = xml
        .replaceAll("pieChart", "doughnutChart")
        .replace(
          "</c:doughnutChart>",
          '<c:holeSize val="50"/></c:doughnutChart>',
        );
    if (kind === "line" && key !== "line") {
      xml = xml
        .replaceAll("lineChart", key + "Chart")
        .replace('<c:marker val="1"/>', "")
        .replace(
          '<c:grouping val="standard"/>',
          {
            radar: '<c:radarStyle val="marker"/>',
            area: '<c:grouping val="standard"/>',
            scatter: '<c:scatterStyle val="marker"/>',
            surface: '<c:wireframe val="0"/>',
          }[key] || "",
        );
      if (xy)
        xml = xml
          .replace(
            /<c:cat>.*?<\/c:cat>/g,
            '<c:xVal><c:numLit><c:ptCount val="4"/>' +
              cats
                .map(
                  (v, i) => '<c:pt idx="' + i + '"><c:v>' + v + "</c:v></c:pt>",
                )
                .join("") +
              "</c:numLit></c:xVal>",
          )
          .replaceAll("c:val>", "c:yVal>")
          .replaceAll("c:catAx>", "c:valAx>");
      if (key === "bubble")
        xml = xml.replaceAll(
          "</c:ser>",
          '<c:bubbleSize><c:numLit><c:ptCount val="4"/>' +
            cats
              .map(
                (v, i) => '<c:pt idx="' + i + '"><c:v>' + v + "</c:v></c:pt>",
              )
              .join("") +
            "</c:numLit></c:bubbleSize></c:ser>",
        );
    }
    const workbook = await zip.loadAsync(
      Buffer.from(await buildChartWorkbookXlsxBase64(cats, series), "base64"),
    );
    put(z, "word/embeddings/rate.xlsx", await pack(workbook));
    put(z, file, xml);
  }
  return pack(z);
}
async function inspectChart(page, report) {
  const node = page.locator(".doc-page .doc-chart-frame").first();
  if ((await node.count()) === 0) {
    report.missing = true;
    return;
  }
  Object.assign(
    report,
    await node.evaluate((e) => {
      const svg = e.querySelector("svg");
      const titleEl = e.querySelector(".doc-chart-title"),
        css = getComputedStyle(titleEl),
        range = document.createRange();
      range.selectNodeContents(titleEl);
      const page = e.closest(".doc-page").getBoundingClientRect();
      const b = e.getBoundingClientRect();
      return {
        titleStyle: [
          css.fontFamily,
          css.fontSize,
          css.lineHeight,
          css.color,
          css.fontWeight,
          css.letterSpacing,
          range.getBoundingClientRect().width,
        ],
        title: e.querySelector(".doc-chart-title")?.textContent,
        frame: [b.x - page.x, b.y - page.y, b.width, b.height],
        svg: svg?.outerHTML,
        labels: [...e.querySelectorAll("svg text")].map((t) => t.textContent),
        series: [...e.parentElement.querySelectorAll(".doc-chart-name")].map(
          (t) => t.textContent,
        ),
        values: [...e.parentElement.querySelectorAll(".doc-chart-val")].map(
          (t) => t.textContent,
        ),
      };
    }),
  );
  const png = await node.screenshot({ animations: "disabled" });
  const image = await loadImage(png),
    ctx = createCanvas(image.width, image.height).getContext("2d");
  ctx.drawImage(image, 0, 0);
  report.ink = sha(ctx.getImageData(0, 0, image.width, image.height).data);
  report.plotInk = sha(
    ctx.getImageData(0, 24, image.width, image.height - 25).data,
  );
  report.image = png;
}
async function roundtrip(browser, files, own, bytes, key, expected) {
  const trial = key + "-edited";
  const filename = out + "/" + trial + ".docx";
  await render(browser, own, true, bytes, trial, {
    ready: ".doc-page .doc-chart-svg",
    async edit(page) {
      const first = page.locator(".doc-page[contenteditable=true] > p").first();
      await first.click();
      await page.keyboard.press("End");
      await page.keyboard.insertText("改");
      assert.equal(await first.innerText(), "left改");
    },
  });
  const edited = fs.readFileSync(filename);
  assert.notEqual(sha(edited), sha(bytes));
  const a = await zip.loadAsync(bytes),
    b = await zip.loadAsync(edited);
  for (const entry of [file, "word/embeddings/rate.xlsx"]) {
    assert(
      (await a.file(entry).async("nodebuffer")).equals(
        await b.file(entry).async("nodebuffer"),
      ),
    );
  }
  for (const [bundle, local] of [
    [files, false],
    [own, true],
  ]) {
    const reopened = await render(
      browser,
      bundle,
      local,
      edited,
      trial + "-open",
      {
        ready: ".doc-page .doc-chart-svg",
        async inspect(page, report) {
          assert.equal(
            await page.locator(".doc-page > p").first().innerText(),
            "left改",
          );
          await inspectChart(page, report);
        },
      },
    );
    assert.equal(reopened.svg, expected.svg);
    assert.equal(reopened.title, expected.title);
    assert.deepEqual(reopened.values, expected.values);
  }
  return {
    input: sha(bytes),
    edited: sha(edited),
    chartPreserved: true,
    workbookPreserved: true,
  };
}
async function main() {
  console.log(out);
  const { files, meta } = await build(),
    own = await localFiles(files["index.html"]),
    bytes = await seed();
  const cases = process.argv.length > 2 ? process.argv.slice(2) : all;
  const browser = await chromium.launch({ channel: "chrome", headless: true });
  const result = {
    rev: meta.rev,
    local: sha(own["main.js"]),
    up: sha(files["main.js"]),
    browser: browser.version(),
    cases: [],
  };
  try {
    for (const key of cases) {
      assert(all.includes(key));
      const input = await fixture(bytes, key);
      const sides = [];
      for (const [name, bundle, local] of [
        ["up", files, false],
        ["local", own, true],
      ]) {
        const r = await render(browser, bundle, local, input, key, {
          ready: ".doc-page[contenteditable=true] p",
          inspect: inspectChart,
        });
        if (r.image)
          fs.writeFileSync(
            out + "/" + name + "-" + key + "-chart.png",
            r.image,
          );
        delete r.image;
        fs.writeFileSync(
          out + "/" + name + "-" + key + "-data.json",
          JSON.stringify(r, null, 2),
        );
        sides.push(r);
      }
      const [a, b] = sides;
      const ok =
        !!a.svg &&
        !!b.svg &&
        !/NaN|Infinity/.test(a.svg) &&
        !!a.labels?.length &&
        a.values?.length >= 4 &&
        Math.abs(a.frame[1] - b.frame[1]) < 1 &&
        a.frame[0] === b.frame[0] &&
        a.svg === b.svg &&
        a.title === "测量 " + key &&
        a.title === b.title &&
        JSON.stringify(a.values) === JSON.stringify(b.values) &&
        JSON.stringify(a.series) === JSON.stringify(b.series) &&
        a.frame.slice(2).every((x, i) => x === b.frame[i + 2]);
      const row = {
        key,
        input: sha(input),
        ok,
        ms: sides.map((v) => v.visibleMs),
        plotImageEqual: !!a.plotInk && a.plotInk === b.plotInk,
        imageEqual: !!a.ink && a.ink === b.ink,
        frame: sides.map((v) => v.frame),
        labels: a.labels,
      };
      if (ok && ["bar", "stock", "waterfall"].includes(key))
        row.reopened = await roundtrip(browser, files, own, input, key, a);
      result.cases.push(row);
      console.log(key, ok, row.imageEqual, row.frame, row.labels);
      fs.writeFileSync(out + "/charts.json", JSON.stringify(result, null, 2));
    }
    assert(result.cases.every((v) => v.ok));
  } finally {
    await browser.close();
  }
}
main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
