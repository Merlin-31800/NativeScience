// R8-19 / R8-20. Build an independent edit seed. Both checks traverse the
// real DOCX relationships and read the embedded workbook without the editor.
const assert = require("node:assert/strict");
const path = require("node:path").posix;
const JSZip = require("jszip");
const { DOMParser } = require("@xmldom/xmldom");
const rel =
  "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const ch = "http://schemas.openxmlformats.org/drawingml/2006/chart";
const doc = "word/document.xml";
const title = "Rate";
const categories = ["Alpha", "Beta"];
const rate = { name: "RATE", values: [1.8, 2.4] };
const series = [rate, { name: "Control", values: [4, 7] }];
const formula = '<c r="C2"><f>SUM(2,3)</f><v>5</v></c>';
const workbook = "word/embeddings/rate.xlsx";
const chart = "word/charts/chart1.xml";
const date = new Date("2026-01-01T00:00:00Z");
const pack = (zip) =>
  zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
const unzip = (bytes) => JSZip.loadAsync(bytes, { checkCRC32: true });
const xml = (s) => new DOMParser().parseFromString(s, "application/xml");
const all = (node, tag) => Array.from(node.getElementsByTagName(tag));
function unique(items, label) {
  assert.equal(items.length, 1, label);
  return items[0];
}
const one = (node, tag) => unique(all(node, tag), tag);
const contents = (zip, file) => {
  assert(zip.file(file), file);
  return zip.file(file).async("string");
};
const put = (zip, file, data) =>
  zip.file(file, data, { date, createFolders: false });
const relFile = (file) =>
  path.join(path.dirname(file), "_rels", path.basename(file) + ".rels");

async function seed(bytes) {
  // The fixture builder only supplies chart markup. Assertions below use
  // explicit expected data and do not depend on the builder or its parser.
  const load = require("jiti")(__filename, { fsCache: false });
  const { buildChartPartXml, buildChartWorkbookXlsxBase64 } = load(
    "../../../../src/packages/docx-engine/chart.ts",
  );
  const zip = await unzip(bytes);
  const xlsx = await unzip(
    Buffer.from(
      await buildChartWorkbookXlsxBase64(categories, [rate]),
      "base64",
    ),
  );
  const sheet = "xl/worksheets/sheet1.xml";
  const original = await contents(xlsx, sheet);
  const revised = original.replace(
    /(<row r="2">[\s\S]*?)<\/row>/,
    "$1" + formula + "</row>",
  );
  assert(revised.includes(formula));
  put(xlsx, sheet, revised);
  for (const item of Object.values(xlsx.files)) item.date = date;
  put(zip, workbook, await pack(xlsx));
  put(
    zip,
    chart,
    buildChartPartXml(
      { kind: "bar", title, categories, series: [rate] },
      "rId1",
    ),
  );
  const types = "[Content_Types].xml";
  put(
    zip,
    types,
    (await contents(zip, types)).replace(
      "</Types>",
      '<Override PartName="/' +
        chart +
        '" ContentType="application/vnd.openxmlformats-officedocument.drawingml.chart+xml"/>' +
        '<Override PartName="/' +
        workbook +
        '" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"/></Types>',
    ),
  );
  const links = await contents(zip, relFile(doc));
  put(
    zip,
    relFile(doc),
    links.replace(
      "</Relationships>",
      '<Relationship Id="rRate" Type="' +
        rel +
        '/chart" Target="charts/chart1.xml"/></Relationships>',
    ),
  );
  put(
    zip,
    relFile(chart),
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      '<Relationship Id="rId1" Type="' +
      rel +
      '/package" Target="../embeddings/rate.xlsx"/></Relationships>',
  );
  const drawing =
    '<w:p><w:r><w:drawing><wp:inline xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing">' +
    '<wp:extent cx="3657600" cy="1828800"/><wp:docPr id="2" name="Rate"/>' +
    '<a:graphic xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><a:graphicData uri="' +
    ch +
    '">' +
    '<c:chart xmlns:c="' +
    ch +
    '" xmlns:r="' +
    rel +
    '" r:id="rRate"/></a:graphicData></a:graphic>' +
    "</wp:inline></w:drawing></w:r></w:p>" +
    '<w:p><m:oMath xmlns:m="http://schemas.openxmlformats.org/officeDocument/2006/math">' +
    "<m:r><m:t>x+y=5</m:t></m:r></m:oMath></w:p>";
  const body = await contents(zip, doc);
  assert.equal(all(xml(body), "w:p").length, 3);
  put(zip, doc, body.replace(/<w:sectPr\b|<\/w:body>/, drawing + "$&"));
  return pack(zip);
}

async function target(zip, file, type, id) {
  if (type !== "officeDocument" && type !== "sharedStrings")
    assert(id, type + " needs a relationship ID");
  const links = xml(await contents(zip, relFile(file)));
  const link = unique(
    all(links, "Relationship").filter((r) =>
      id
        ? r.getAttribute("Id") === id
        : r.getAttribute("Type") === rel + "/" + type,
    ),
    type,
  );
  assert.equal(link.getAttribute("Type"), rel + "/" + type);
  assert.notEqual(link.getAttribute("TargetMode"), "External");
  const name = path
    .resolve("/", path.dirname(file), link.getAttribute("Target"))
    .slice(1);
  assert(zip.file(name), name);
  return name;
}

function verifyBody(body) {
  const paras = all(body, "w:p");
  assert.deepEqual(
    all(body, "w:t").map((t) => t.textContent),
    ["left", "middle", "right"],
  );
  assert(
    !["0", "false", "off"].includes(one(paras[1], "w:b").getAttribute("w:val")),
  );
  return paras;
}

function checkRef(ser, tag, expected, values) {
  const ref = one(ser, tag);
  assert.equal(one(ref, "c:f").textContent, "Sheet1!" + expected);
  const cache = one(ref, tag === "c:val" ? "c:numCache" : "c:strCache");
  assert.equal(
    one(cache, "c:ptCount").getAttribute("val"),
    String(values.length),
  );
  assert.deepEqual(
    all(cache, "c:pt").map((pt) => [
      pt.getAttribute("idx"),
      one(pt, "c:v").textContent,
    ]),
    values.map((v, i) => [String(i), String(v)]),
  );
}

async function inspect(bytes, expected) {
  const zip = await unzip(bytes);
  const body = xml(await contents(zip, doc));
  const paras = verifyBody(body);
  assert.equal(paras.length, expected.length === 1 ? 5 : 4);
  const drawing = one(body, "c:chart");
  assert.equal(one(paras[3], "c:chart"), drawing);
  const chartFile = await target(
    zip,
    doc,
    "chart",
    drawing.getAttribute("r:id"),
  );
  const chartXml = await contents(zip, chartFile);
  const plot = xml(chartXml);
  assert.equal(one(one(plot, "c:title"), "a:t").textContent, title);
  assert.equal(one(plot, "c:barDir").getAttribute("val"), "col");
  const rows = all(one(plot, "c:barChart"), "c:ser");
  assert.equal(rows.length, expected.length);
  const bookFile = await target(
    zip,
    chartFile,
    "package",
    one(plot, "c:externalData").getAttribute("r:id"),
  );
  const book = await unzip(await zip.file(bookFile).async("nodebuffer"));
  const root = await target(book, "", "officeDocument");
  const sheet = one(xml(await contents(book, root)), "sheet");
  assert.equal(sheet.getAttribute("name"), "Sheet1");
  const sheetFile = await target(
    book,
    root,
    "worksheet",
    sheet.getAttribute("r:id"),
  );
  const shared = xml(
    await contents(book, await target(book, root, "sharedStrings")),
  );
  const strings = all(shared, "si").map((t) => t.textContent);
  const raw = await contents(book, sheetFile);
  const cells = all(xml(raw), "c");
  function cell(ref) {
    const c = unique(
      cells.filter((n) => n.getAttribute("r") === ref),
      ref,
    );
    assert.equal(all(c, "f").length, 0);
    if (c.getAttribute("t") === "inlineStr") return one(c, "t").textContent;
    const v = one(c, "v").textContent;
    return c.getAttribute("t") === "s" ? strings[Number(v)] : Number(v);
  }
  assert.deepEqual([cell("A2"), cell("A3")], categories);
  rows.forEach((s, i) => {
    const column = ["B", "C"][i];
    const { name, values } = expected[i];
    assert.equal(one(s, "c:idx").getAttribute("val"), String(i));
    checkRef(s, "c:tx", "$" + column + "$1", [name]);
    checkRef(s, "c:cat", "$A$2:$A$3", categories);
    checkRef(s, "c:val", "$" + column + "$2:$" + column + "$3", values);
    assert.deepEqual(
      [cell(column + "1"), cell(column + "2"), cell(column + "3")],
      [name, ...values],
    );
  });
  if (expected.length === 1)
    assert.equal(one(paras[4], "m:oMath").textContent, "x+y=5");
  return { body, chartFile, chartXml, bookFile, raw, cells };
}

function checkReceipt(side, output, response) {
  assert(["up", "local"].includes(side));
  if (side === "local" && output === "applied") return;
  assert.equal(output, response);
}

module.exports = [
  {
    name: "insert_chart",
    prompt:
      "在末段 right 后插入名为 Rate 的柱状图，类别 Alpha、Beta，RATE 为 1.8、2.4，Control 为 4、7。",
    args: { kind: "bar", title, categories, series, afterBlockIndex: 2 },
    async verify({ before, after, side, output }) {
      checkReceipt(
        side,
        output,
        'Inserted a bar chart "Rate" (2 categories × 2 series).',
      );
      const body = xml(await contents(await unzip(before), doc));
      assert.equal(verifyBody(body).length, 3);
      assert.equal(all(body, "c:chart").length, 0);
      await inspect(after, series);
    },
  },
  {
    name: "edit_chart",
    prompt:
      "仅把 Rate 图表的 RATE 系列 Alpha 值从 1.8 改为 1.9。保留其余数据、邻格公式和正文公式。",
    args: { blockIndex: 3, series: [{ index: 0, values: [1.9, null] }] },
    seed,
    async verify({ before, after, side, output }) {
      checkReceipt(
        side,
        output,
        'Updated the data of chart "Rate" (changes are written back to the chart on save).',
      );
      const prev = await inspect(before, [rate]);
      const next = await inspect(after, [{ name: "RATE", values: [1.9, 2.4] }]);
      assert.equal(prev.body.toString(), next.body.toString());
      assert.equal(prev.chartFile, next.chartFile);
      assert.equal(prev.bookFile, next.bookFile);
      assert.equal(
        next.chartXml,
        prev.chartXml.replace("<c:v>1.8</c:v>", "<c:v>1.9</c:v>"),
      );
      assert(prev.raw.includes(formula));
      const preserved = next.raw.includes(formula);
      if (side === "local") {
        assert.equal(next.raw, prev.raw.replace("<v>1.8</v>", "<v>1.9</v>"));
        assert(preserved, "Lost C2 formula");
      } else if (!preserved) {
        assert(!next.cells.some((c) => c.getAttribute("r") === "C2"));
        console.warn(
          "Upstream edit_chart dropped C2 SUM(2,3). Data changed, formula parity NOT accepted.",
        );
      }
      return { neighbourFormulaPreserved: preserved };
    },
  },
];
