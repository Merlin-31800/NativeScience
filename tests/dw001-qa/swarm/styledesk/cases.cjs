// Independent document cases for the two style tools. Verify the saved OOXML,
// not the in-memory catalog. Closed-file reads are deliberately count-only.
const assert = require("node:assert/strict");
const JSZip = require("jszip");
const { DOMParser, XMLSerializer } = require("@xmldom/xmldom");
const stylePath = "word/styles.xml";
const bodyPath = "word/document.xml";
const ns = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";
const parse = (xml) => new DOMParser().parseFromString(xml, "application/xml");
const elements = (node, tag) =>
  Array.from(node.getElementsByTagNameNS(ns, tag));
function one(node, tag) {
  const list = elements(node, tag);
  assert.equal(list.length, 1, tag);
  return list[0];
}
const attr = (node, key = "val") => node.getAttributeNS(ns, key);
const encode = (node) => new XMLSerializer().serializeToString(node);
const label = '<w:name w:val="Normal"/>';
const parent =
  '<w:style w:type="paragraph" w:customStyle="1" w:styleId="QAParent">' +
  label +
  '<w:basedOn w:val="Normal"/><w:rPr><w:color w:val="683FA0"/></w:rPr></w:style>';
const child =
  '<w:style w:type="paragraph" w:customStyle="1" w:styleId="QA">' +
  '<w:name w:val="结果段"/><w:basedOn w:val="QAParent"/><w:next w:val="Normal"/>' +
  '<w:pPr><w:tabs><w:tab w:val="left" w:pos="720"/></w:tabs><w:spacing w:before="80"/></w:pPr>' +
  '<w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial" w:eastAsia="宋体"/><w:sz w:val="20"/></w:rPr></w:style>';
const character =
  '<w:style w:type="character" w:customStyle="1" w:styleId="QASpan">' +
  label +
  "<w:rPr><w:i/></w:rPr></w:style>";
async function seed(bytes) {
  const zip = await JSZip.loadAsync(bytes, { checkCRC32: true });
  const body = parse(await zip.file(bodyPath).async("string"));
  const paras = elements(body, "p");
  assert.deepEqual(
    paras.map((p) => p.textContent),
    ["left", "middle", "right"],
  );
  const middle = paras[1];
  const props =
    elements(middle, "pPr")[0] ??
    middle.insertBefore(body.createElementNS(ns, "w:pPr"), middle.firstChild);
  const style =
    elements(props, "pStyle")[0] ??
    props.insertBefore(body.createElementNS(ns, "w:pStyle"), props.firstChild);
  style.setAttributeNS(ns, "w:val", "QA");
  one(middle, "t").textContent = "中间 middle";
  const catalog = await zip.file(stylePath).async("string");
  assert.match(catalog, /w:styleId="Normal"/);
  assert.doesNotMatch(catalog, /w:styleId="QA/);
  const options = {
    date: new Date("2020-01-01T00:00:00Z"),
    createFolders: false,
  };
  zip.file(bodyPath, encode(body), options);
  zip.file(
    stylePath,
    catalog.replace("</w:styles>", parent + child + character + "</w:styles>"),
    options,
  );
  return zip.generateAsync({ type: "nodebuffer" });
}

async function verifyDefinition({ before, after, output, side }) {
  // A closed-file receipt does not contain the renderer's summary.
  if (side !== "local" || output !== "applied") {
    assert.match(output, /^Updated style QA;/);
  }
  const original = await JSZip.loadAsync(before, { checkCRC32: true });
  const saved = await JSZip.loadAsync(after, { checkCRC32: true });
  const files = (z) =>
    Object.keys(z.files)
      .filter((path) => !z.files[path].dir)
      .sort();
  assert.deepEqual(files(saved), files(original));
  for (const path of files(original)) {
    if (path !== stylePath) {
      assert.deepEqual(
        await saved.file(path).async("nodebuffer"),
        await original.file(path).async("nodebuffer"),
        path,
      );
    }
  }
  const body = parse(await saved.file(bodyPath).async("string"));
  const paras = elements(body, "p");
  assert.deepEqual(
    paras.map((p) => p.textContent),
    ["left", "中间 middle", "right"],
  );
  assert.equal(attr(one(paras[1], "pStyle")), "QA");
  one(paras[1], "b");
  const catalog = async (z) => parse(await z.file(stylePath).async("string"));
  const styles = (d) => elements(d, "style");
  const id = (s) => attr(s, "styleId");
  const others = (d) =>
    styles(d)
      .filter((s) => id(s) !== "QA")
      .map(encode);
  const old = await catalog(original);
  const current = await catalog(saved);
  assert.deepEqual(others(current), others(old));
  const matches = styles(current).filter((s) => id(s) === "QA");
  assert.equal(matches.length, 1);
  const target = matches[0];
  assert.equal(attr(target, "type"), "paragraph");
  for (const [tag, val] of Object.entries({
    name: "结果段",
    basedOn: "QAParent",
    next: "Normal",
    sz: "28",
    szCs: "28",
  }))
    assert.equal(attr(one(target, tag)), val, tag);
  assert.equal(
    elements(target, "color").length,
    0,
    "must inherit parent color",
  );
  const fonts = one(target, "rFonts");
  assert.equal(attr(fonts, "eastAsia"), "黑体");
  assert.equal(attr(fonts, "ascii"), "Arial");
  assert.equal(attr(fonts, "hAnsi"), "Arial");
  const tab = one(target, "tab");
  assert.equal(attr(tab, "pos"), "1440");
  assert.equal(attr(tab), "right");
  assert.equal(attr(tab, "leader"), "dot");
  const spacing = one(target, "spacing");
  assert.equal(attr(spacing, "before"), "80");
  assert.equal(attr(spacing, "lineRule"), "exact");
  assert.equal(attr(spacing, "line"), "600");
  return { styleId: "QA", parent: "QAParent", pt: 14, eastAsia: "黑体" };
}

async function verifyList({ before, after, output, side }) {
  assert.deepEqual(after, before, "listing styles must not write the file");
  assert.equal(typeof output, "string");
  if (side === "local" && output.trim().startsWith("{")) {
    // No style IDs, author data or document text may escape this route.
    assert.deepEqual(JSON.parse(output), { blocks: 3, status: "read" });
    return { countOnly: true, catalogVerified: false };
  }
  const lines = output.trim().split(/\r?\n/);
  for (const line of [
    "Normal: paragraph",
    "QAParent (Normal): paragraph, based on Normal",
    "QA (结果段): paragraph, based on QAParent",
    "QASpan (Normal): character",
  ])
    assert.equal(lines.filter((s) => s === line).length, 1, line);
  assert.doesNotMatch(output, /中间 middle|unsaved/);
  return { countOnly: false, catalogVerified: true };
}

module.exports = [
  {
    name: "define_style",
    prompt:
      "更新第二段引用的 QA 样式。保留其父样式、段前间距和西文字体，中文字体设为黑体，字号 14 磅，固定行距 30 磅，仅留 1 英寸带点引导符的右对齐制表位。保存文档。",
    args: {
      styleId: "QA",
      paragraph: {
        lineSpacing: "30pt",
        tabs: [{ pos: "1in", align: "right", leader: "dot" }],
      },
      run: { eastAsiaFontFamily: "黑体", fontSize: 14 },
    },
    seed,
    verify: verifyDefinition,
  },
  {
    name: "list_styles",
    prompt:
      "只读取样式清单。列出名为 Normal 的各项样式和结果段的 ID、类型及父样式，不修改文档。",
    args: {},
    seed,
    verify: verifyList,
  },
];
