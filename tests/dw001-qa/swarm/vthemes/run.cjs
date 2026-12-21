// One offline DOCX through both full application renderers.
const fs = require("node:fs"),
  assert = require("node:assert/strict"),
  JSZip = require("jszip");
const { localFiles, render, out } = require("../vtable/run.cjs");
const { build, sha } = require("../updesk/build.cjs");
const { chromium } = require("playwright");
const samples = {
  auto: "",
  black: '<w:color w:val="000000"/>',
  red: '<w:color w:val="E01743"/>',
  theme: '<w:color w:val="DEADBE" w:themeColor="accent1"/>',
  tint: '<w:color w:val="DEADBE" w:themeColor="accent1" w:themeTint="80"/>',
  shade: '<w:color w:val="DEADBE" w:themeColor="accent1" w:themeShade="80"/>',
  yellow: '<w:highlight w:val="yellow"/>',
  cyan: '<w:highlight w:val="cyan"/>',
  dark: '<w:highlight w:val="darkBlue"/><w:color w:val="FFFFFF"/>',
  both: '<w:shd w:fill="F0C0C0"/><w:highlight w:val="green"/>',
  shading: '<w:shd w:val="clear" w:fill="F0C0C0"/>',
  strike: "<w:strike/>",
  dstrike: "<w:dstrike/>",
  caps: "<w:caps/>",
  small: "<w:smallCaps/>",
  shadow: "<w:shadow/>",
  outline: "<w:outline/>",
  emboss: "<w:emboss/>",
  imprint: "<w:imprint/>",
  emphasis: '<w:em w:val="dot"/>',
  ...Object.fromEntries(
    [
      "single",
      "double",
      "thick",
      "dotted",
      "dottedHeavy",
      "dash",
      "dashedHeavy",
      "dashLong",
      "dashLongHeavy",
      "dotDash",
      "dotDotDash",
      "dashDotHeavy",
      "dashDotDotHeavy",
      "wave",
      "wavyHeavy",
      "wavyDouble",
    ].map((line) => [line, '<w:u w:val="' + line + '" w:color="DB285C"/>']),
  ),
};
const keys = Object.keys(samples);
async function fixture() {
  const z = await JSZip.loadAsync(
    fs.readFileSync("tests/dw001-qa/layout/inputs/format.docx"),
  );
  const rewrite = async (file, from, to) =>
    z.file(file, (await z.file(file).async("string")).replace(from, to));
  const rows = [];
  for (let i = 0; i < keys.length; i += 2) {
    const r = keys
      .slice(i, i + 2)
      .map(
        (key) =>
          '<w:r><w:rPr><w:sz w:val="30"/>' +
          samples[key] +
          "</w:rPr><w:t>" +
          key +
          " Abc</w:t></w:r>",
      )
      .join('<w:r><w:t xml:space="preserve">       </w:t></w:r>');
    rows.push(
      '<w:p><w:pPr><w:spacing w:lineRule="exact" w:line="580" w:before="0" w:after="0"/></w:pPr>' +
        r +
        "</w:p>",
    );
  }
  rows.push("<w:p><w:r><w:t>End</w:t></w:r></w:p>");
  await rewrite(
    "word/document.xml",
    /<w:body>[\s\S]*?<\/w:body>/,
    "<w:body>" +
      rows.join("") +
      '<w:sectPr><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="720" w:bottom="720" w:left="720" w:right="720"/></w:sectPr></w:body>',
  );
  const colors = {
    dk1: "000000",
    lt1: "FFFFFF",
    dk2: "172038",
    lt2: "E6ECEA",
    accent1: "3377CC",
    accent2: "E01743",
    accent3: "188040",
    accent4: "801840",
    accent5: "88CC66",
    accent6: "223377",
    hlink: "0000FF",
    folHlink: "A033A0",
  };
  z.file(
    "word/theme/theme1.xml",
    '<a:theme xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" name="Test"><a:themeElements><a:clrScheme name="Test">' +
      Object.entries(colors)
        .map(
          ([k, c]) => "<a:" + k + '><a:srgbClr val="' + c + '"/></a:' + k + ">",
        )
        .join("") +
      '</a:clrScheme><a:fontScheme name="Test"/><a:fmtScheme name="Test"/></a:themeElements></a:theme>',
  );
  await rewrite(
    "word/_rels/document.xml.rels",
    "</Relationships>",
    '<Relationship Id="rIdTheme" Target="theme/theme1.xml" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/theme"/></Relationships>',
  );
  await rewrite(
    "[Content_Types].xml",
    "</Types>",
    '<Override PartName="/word/theme/theme1.xml" ContentType="application/vnd.openxmlformats-officedocument.theme+xml"/></Types>',
  );
  z.forEach((_, file) => {
    file.date = new Date("2020-01-01T00:00:00Z");
  });
  return z.generateAsync({ type: "nodebuffer" });
}
function collect() {
  const root = document.querySelector(".doc-page"),
    rect = root.getBoundingClientRect();
  const w = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const result = {};
  while (w.nextNode()) {
    const n = w.currentNode;
    if (!n.data.includes(" Abc")) continue;
    const key = n.data.split(" ")[0],
      el = n.parentElement,
      s = getComputedStyle(el);
    const t = getComputedStyle(el.closest("u,s,strike,del") || el);
    const r = document.createRange();
    r.selectNodeContents(n);
    const b = r.getBoundingClientRect();
    result[key] = {
      color: s.color,
      background: s.backgroundColor,
      line: t.textDecorationLine,
      style: t.textDecorationStyle,
      thickness: t.textDecorationThickness,
      lineColor: t.textDecorationColor,
      capital: s.textTransform,
      small: s.fontVariantCaps,
      shadow: s.textShadow,
      stroke: s.webkitTextStroke,
      em: s.textEmphasisStyle,
      box: [b.x - rect.x, b.y - rect.y, b.width, b.height],
    };
  }
  return result;
}
async function main() {
  console.log(out);
  const { files, meta } = await build(),
    local = await localFiles(files["index.html"]),
    input = await fixture();
  fs.writeFileSync(out + "/source.docx", input);
  const browser = await chromium.launch({ channel: "chrome", headless: true });
  const reports = {
    input: sha(input),
    rev: meta.rev,
    browser: browser.version(),
  };
  try {
    for (const stage of ["colors", "reopen"]) {
      const bytes =
        stage === "colors" ? input : fs.readFileSync(out + "/colors.docx");
      if (stage === "reopen") {
        const xml = await (await JSZip.loadAsync(bytes))
          .file("word/document.xml")
          .async("string");
        assert(xml.includes("End!"));
        const before = await (await JSZip.loadAsync(input))
          .file("word/document.xml")
          .async("string");
        assert.deepEqual(
          xml.match(/<w:u\b[^>]+>/g),
          before.match(/<w:u\b[^>]+>/g),
        );
        reports.saved = sha(bytes);
      }
      for (const own of [false, true]) {
        const id = own ? "local" : "up";
        const result = ((reports[stage] ??= {})[id] = {});
        const r = await render(
          browser,
          own ? local : files,
          own,
          bytes,
          stage,
          {
            ready: ".doc-page u",
            edit:
              own && stage === "colors"
                ? async (page) => {
                    await page.locator(".doc-page p").last().click();
                    await page.keyboard.press("Control+End");
                    await page.keyboard.insertText("!");
                  }
                : undefined,
            inspect: async (page) => {
              result.light = await page.evaluate(collect);
              await page.getByText("视图", { exact: true }).first().click();
              const button = page
                .locator("button.rb-big")
                .filter({ hasText: "深色模式" })
                .first();
              await button.click();
              await page.locator(".page-dark .doc-page").first().waitFor();
              await page.waitForTimeout(200);
              result.dark = await page.evaluate(collect);
              await page
                .locator(".doc-page")
                .first()
                .screenshot({
                  path: out + "/" + id + "-" + stage + "-dark.png",
                });
              await button.click();
              await page
                .locator(".page-dark .doc-page")
                .waitFor({ state: "detached" });
              await page.waitForTimeout(180);
              assert.deepEqual(await page.evaluate(collect), result.light);
            },
          },
        );
        result.ms = r.visibleMs;
      }
      const diff = (reports[stage].diff = []);
      let maxX = 0,
        maxY = 0,
        maxRelativeY = 0;
      for (const mode of ["light", "dark"]) {
        const a = reports[stage].up[mode],
          b = reports[stage].local[mode];
        assert.equal(
          a.theme.color,
          mode === "light" ? "rgb(51, 119, 204)" : "rgb(80, 140, 215)",
        );
        assert.equal(a.dotDash.style, "dashed");
        assert.equal(a.thick.thickness, "2.4px");
        assert.equal(a.single.lineColor, "rgb(219, 40, 92)");
        assert.equal(a.caps.capital, "uppercase");
        assert.equal(a.small.small, "small-caps");
        assert.equal(a.dstrike.style, "double");
        for (const key of keys) {
          assert(a[key] && b[key], key);
          maxX = Math.max(maxX, Math.abs(a[key].box[0] - b[key].box[0]));
          maxY = Math.max(maxY, Math.abs(a[key].box[1] - b[key].box[1]));
          const deltaY = a[key].box[1] - b[key].box[1];
          maxRelativeY = Math.max(
            maxRelativeY,
            Math.abs(deltaY - (a.auto.box[1] - b.auto.box[1])),
          );
          if (stage === "reopen")
            for (const name of ["up", "local"]) {
              const { box, ...rest } = reports.colors[name][mode][key];
              const { box: after, ...comp } = reports.reopen[name][mode][key];
              assert.deepEqual(rest, comp, key + " changes on reopen");
            }
          const delta = Object.keys(a[key])
            .filter((k) => k !== "box" && a[key][k] !== b[key][k])
            .map((k) => [k, a[key][k], b[key][k]]);
          if (delta.length) diff.push([mode, key, delta]);
        }
      }
      reports[stage].maxPositionDelta = { maxX, maxY, maxRelativeY };
      console.log(stage, { maxX, maxY, maxRelativeY }, JSON.stringify(diff));
      fs.writeFileSync(out + "/colors.json", JSON.stringify(reports, null, 2));
      assert.equal(diff.length, 0);
      // A shared page offset is reported separately from within-paragraph geometry.
      assert(maxX <= 1 && maxRelativeY <= 1);
    }
  } finally {
    await browser.close();
  }
}
main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
