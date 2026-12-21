// Offline layout regression. Real DOCX, real renderer editor and styles, same installed Chrome.
const fs = require("node:fs");
const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const { chromium } = require("playwright");
const JSZip = require("jszip");
const { bundle } = require("../../paired-tools.cjs");
const sha = (b) => createHash("sha256").update(b).digest("hex");
const dir = ".tmp/vstyle";
const source = "src/renderer/src/components/word";
const reference = ".tmp/dw001-upstream-0688a850/source/apps/docs/src/renderer";
const extra = (r) =>
  "export {parseDocx} from '@genoffice/docx-engine';" +
  "export {pmDocOptions,blocksToPmDoc} from './" +
  r +
  "/editor/convert';" +
  "export {docStyleCss} from './" +
  r +
  "/doc-style-css';";

async function fixture(mode) {
  const z = new JSZip();
  const put = (name, data) =>
    z.file(name, data, { date: new Date("2020-01-01T00:00:00Z") });
  const ns = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";
  const rels = "http://schemas.openxmlformats.org/package/2006/relationships";
  const rel =
    "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
  const parts = ["numbering", "styles", "settings"];
  put(
    "[Content_Types].xml",
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>' +
      ["document", ...parts]
        .map(
          (n) =>
            `<Override PartName="/word/${n}.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.${n === "document" ? "document.main" : n}+xml"/>`,
        )
        .join("") +
      "</Types>",
  );
  put(
    "_rels/.rels",
    `<Relationships xmlns="${rels}"><Relationship Id="rId1" Type="${rel}/officeDocument" Target="word/document.xml"/></Relationships>`,
  );
  put(
    "word/_rels/document.xml.rels",
    `<Relationships xmlns="${rels}">` +
      parts
        .map(
          (n, i) =>
            `<Relationship Id="rId${i + 1}" Type="${rel}/${n}" Target="${n}.xml"/>`,
        )
        .join("") +
      "</Relationships>",
  );
  put(
    "word/settings.xml",
    `<w:settings xmlns:w="${ns}"><w:defaultTabStop w:val="${mode === "zero" ? 0 : 480}"/><w:compat><w:doNotUseIndentAsNumberingTabStop w:val="${mode === "compat" ? 1 : 0}"/></w:compat></w:settings>`,
  );
  put(
    "word/styles.xml",
    `<w:styles xmlns:w="${ns}"><w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="24"/></w:rPr></w:style><w:style w:type="paragraph" w:styleId="Inset"><w:name w:val="Inset"/><w:pPr><w:ind w:hanging="240"/></w:pPr></w:style><w:style w:type="paragraph" w:styleId="Push"><w:name w:val="Push"/><w:pPr><w:ind w:firstLine="240"/></w:pPr></w:style></w:styles>`,
  );
  const nTabs = '<w:tabs><w:tab w:val="num" w:pos="840"/></w:tabs>';
  const levels = [
    ["decimal", "%1.", 720, 360],
    ["lowerLetter", "%1.%2)", 1440, 720],
    ["decimal", "", 1440, 720],
    ["bullet", "•", 720, 360, "", "Arial"],
    ["bullet", "▪", 1080, 360, "", "Arial"],
    ["decimal", "%6.", 240, 0],
    ["decimal", "%7.", 1440, 1080, nTabs],
    ["lowerLetter", "%8)", 720, 360, "", "", 0],
    ["bullet", "&#xF0B7;", 720, 360, "", "Symbol"],
  ];
  put(
    "word/numbering.xml",
    `<w:numbering xmlns:w="${ns}"><w:abstractNum w:abstractNumId="0">` +
      levels
        .map(
          ([fmt, label, left, hang, tabs = "", face, start = 1], i) =>
            `<w:lvl w:ilvl="${i}"><w:start w:val="${start}"/><w:numFmt w:val="${fmt}"/><w:lvlText w:val="${label}"/><w:pPr>${tabs}<w:ind w:left="${left}" w:hanging="${hang}"/></w:pPr>${face ? '<w:rPr><w:rFonts w:ascii="' + face + '" w:hAnsi="' + face + '"/></w:rPr>' : ""}</w:lvl>`,
        )
        .join("") +
      '</w:abstractNum><w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num></w:numbering>',
  );
  const p = (i, text, attrs = "", style = "") =>
    `<w:p><w:pPr>${style ? '<w:pStyle w:val="' + style + '"/>' : ""}${i === null ? "" : '<w:numPr><w:ilvl w:val="' + i + '"/><w:numId w:val="1"/></w:numPr>'}${attrs}</w:pPr><w:r><w:t>${text}</w:t></w:r></w:p>`;
  const body = [
    p(0, "Methods"),
    p(1, "Nested A"),
    p(1, "Nested B"),
    p(2, "Hidden number"),
    p(0, "Results"),
    p(1, "Restarted A"),
    p(3, "Round bullet"),
    p(4, "Square bullet"),
    p(8, "Symbol bullet"),
    p(7, "Zero-based letters"),
    p(5, "Document tab grid"),
    p(6, "Level tab stop"),
    p(
      0,
      "Paragraph tab stop",
      '<w:tabs><w:tab w:val="left" w:pos="900"/></w:tabs><w:ind w:left="1440" w:hanging="1080"/>',
    ),
    p(null, "First line", '<w:ind w:left="720" w:firstLine="360"/>'),
    p(null, "Hanging indent", '<w:ind w:left="720" w:hanging="360"/>'),
    p(
      null,
      "Start</w:t><w:tab/><w:t>End",
      '<w:tabs><w:tab w:val="left" w:pos="2160"/></w:tabs>',
    ),
    '<w:tbl><w:tblPr><w:tblW w:w="6000" w:type="dxa"/></w:tblPr><w:tblGrid><w:gridCol w:w="6000"/></w:tblGrid><w:tr><w:tc><w:tcPr><w:tcW w:w="6000" w:type="dxa"/></w:tcPr>' +
      p(0, "Cell list") +
      p(0, "Cell clipped", '<w:ind w:left="0" w:hanging="720"/>') +
      "</w:tc></w:tr></w:tbl>",
    p(5, "Style hanging", "", "Inset"),
    p(5, "Style first line", "", "Push"),
    p(5, "Direct zero", '<w:ind w:firstLine="0"/>', "Push"),
    p(null, "End of document"),
  ];
  put(
    "word/document.xml",
    `<w:document xmlns:w="${ns}"><w:body>${body.join("")}<w:sectPr/></w:body></w:document>`,
  );
  return z.generateAsync({ type: "nodebuffer" });
}

async function open({ data }) {
  const started = performance.now();
  const a = window.app;
  const parsed = await a.parseDocx(Uint8Array.from(data));
  document.head.appendChild(document.createElement("style")).textContent =
    a.docStyleCss(parsed);
  const editor = new a.Editor({
    element: document.getElementById("mount"),
    extensions: a.editorExtensions,
    editorProps: { attributes: { class: "doc-page" } },
  });
  const lists = editor.storage.listNumbering;
  Object.assign(lists, {
    defs: parsed.numbering,
    styles: parsed.styles,
    docDefaults: parsed.docDefaults,
    defaultTabTwips: parsed.defaultTabStopTwips ?? 720,
    indentNotTabStop: parsed.indentNotNumberingTabStop === true,
  });
  editor.storage.tabStops.defaultTabStopTwips =
    parsed.defaultTabStopTwips ?? null;
  editor.commands.setContent(
    a.blocksToPmDoc(parsed.blocks, parsed.sections, a.pmDocOptions(parsed)),
  );
  const pm = editor.view.dom;
  const parseAndMountMs = performance.now() - started;
  await document.fonts.ready;
  for (let i = 0; i < 6; i++)
    await new Promise((r) => requestAnimationFrame(r));
  const origin = pm.getBoundingClientRect();
  const point = (el, end = false) => {
    const t = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    const nodes = [];
    while (t.nextNode())
      if (t.currentNode.textContent.trim()) nodes.push(t.currentNode);
    const n = end ? nodes.at(-1) : nodes[0];
    if (!n) return null;
    const r = new Range();
    r.setStart(n, 0);
    r.setEnd(n, 1);
    const b = r.getBoundingClientRect();
    return [b.left - origin.left, b.top - origin.top, b.height];
  };
  const rows = [...pm.querySelectorAll("p,.doc-li")]
    .filter((el) => el.textContent.trim())
    .map((el) => ({
      text: el.textContent.trim(),
      marker: el.getAttribute("data-marker"),
      clipped: el.hasAttribute("data-marker-clip"),
      start: point(el),
      end: point(el, true),
      markerWidth: getComputedStyle(el, "::before").minWidth,
    }));
  return {
    parseAndMountMs,
    rows,
    settings: [lists.defaultTabTwips, lists.indentNotTabStop],
    html: pm.outerHTML,
  };
}

async function main() {
  fs.mkdirSync(dir, { recursive: true });
  const out = fs.mkdtempSync(dir + "/run-");
  console.log(out);
  const report = { browser: null, sides: [], layout: {}, differences: [] };
  const modes = ["normal", "zero", "compat"];
  for (const mode of modes)
    fs.writeFileSync(out + "/" + mode + ".docx", await fixture(mode));
  const browser = await chromium.launch({ channel: "chrome", headless: true });
  report.browser = browser.version();
  try {
    for (const local of [false, true]) {
      const label = local ? "local" : "up";
      const css = fs.readFileSync(
        (local ? source : reference) + "/styles.css",
        "utf8",
      );
      const code = await bundle(local, extra);
      const side = { label, css: sha(css), code: sha(code), runs: {} };
      report.sides.push(side);
      for (const mode of modes) {
        const page = await browser.newPage({
          viewport: { width: 1000, height: 1100 },
          offline: true,
          locale: "zh-CN",
        });
        const errors = [];
        page.on("pageerror", (e) => errors.push(String(e)));
        await page.route("**/*", (route) => route.abort());
        await page.route("https://fixture.invalid/", (route) =>
          route.fulfill({
            contentType: "text/html",
            body: '<!doctype html><body><div id="mount"></div></body>',
          }),
        );
        await page.goto("https://fixture.invalid/");
        await page.addStyleTag({ content: css });
        await page.addScriptTag({ content: code });
        const bytes = fs.readFileSync(out + "/" + mode + ".docx");
        const { html, ...result } = await page.evaluate(open, {
          data: [...bytes],
        });
        const stem = out + "/" + label + "-" + mode;
        fs.writeFileSync(stem + ".html", html);
        const image = await page
          .locator(".doc-page")
          .screenshot({ path: stem + ".png" });
        assert.deepEqual(errors, []);
        side.runs[mode] = { ...result, input: sha(bytes), png: sha(image) };
        await page.close();
      }
    }
  } finally {
    await browser.close();
  }
  for (const mode of modes) {
    const [a, b] = report.sides.map((side) => side.runs[mode]);
    assert.equal(a.input, b.input);
    for (const { settings, rows } of [a, b]) {
      assert.deepEqual(settings, [
        mode === "zero" ? 0 : 480,
        mode === "compat",
      ]);
      assert.equal(rows.length, 22);
      assert(rows.every((r) => [...r.start, ...r.end].every(Number.isFinite)));
      assert.deepEqual(
        rows.slice(0, 6).map((r) => r.marker),
        ["1.", "1.a)", "1.b)", "", "2.", "2.a)"],
      );
      assert.equal(rows[9].marker, "a)");
      if (mode !== "zero") assert.equal(rows[10].start[0], 128);
      assert.equal(rows[11].start[0], 152);
      assert.equal(rows[12].start[0], 156);
      assert.equal(rows[13].start[0] - rows[14].start[0], 48);
      assert.equal(rows[15].end[0] - rows[15].start[0], 144);
      assert.equal(rows[16].marker, "4.");
      assert.equal(rows[16].clipped, false);
      assert.equal(rows[17].clipped, true);
      assert.equal(rows[18].start[0], 112);
      assert(rows[19].start[0] > rows[20].start[0]);
    }
    const shift = b.rows[0].start[1] - a.rows[0].start[1];
    // Track the shared Latin page offset separately from intra-list geometry.
    report.layout[mode] = {
      commonBaselineDeltaPx: shift,
      identicalScreenshot: a.png === b.png,
    };
    console.log(mode, report.layout[mode]);
    assert(Math.abs(shift) <= 1.125);
    for (const [i, row] of a.rows.entries()) {
      const other = b.rows[i];
      const adjusted = structuredClone(other);
      adjusted.start[1] -= shift;
      adjusted.end[1] -= shift;
      if (JSON.stringify(row) !== JSON.stringify(adjusted))
        report.differences.push({
          mode,
          text: row.text,
          up: row,
          local: other,
        });
    }
  }
  fs.writeFileSync(out + "/report.json", JSON.stringify(report, null, 2));
  for (const d of report.differences)
    console.log(
      d.mode,
      d.text,
      d.up.marker,
      d.local?.marker,
      d.up.start,
      d.local?.start,
    );
  assert.equal(report.differences.length, 0);
}
main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
