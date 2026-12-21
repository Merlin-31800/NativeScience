// Input integrity only. The optional panel trace must come from the read-only calls in README.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const JSZip = require("jszip");
const { XMLParser } = require("fast-xml-parser");
const {
  conditions,
  data,
  files,
  format,
  review,
} = require("../aidata/materials.json");

const read = (file) => fs.readFileSync(path.join(__dirname, file));
const parser = new XMLParser({
  ignoreAttributes: false,
  removeNSPrefix: true,
  trimValues: false,
  parseTagValue: false,
});
const paragraphText = (p) =>
  [p.r]
    .flat()
    .map((r) => r.t)
    .join("");
const bullets = (lines) => lines.map((line) => "- " + line).join("\n");

async function main() {
  const draft = await JSZip.loadAsync(read("draft.docx"), { checkCRC32: true });
  const paragraphs = parser.parse(
    await draft.file("word/document.xml").async("string"),
  ).document.body.p;
  const notes = parser.parse(
    await draft.file("word/comments.xml").async("string"),
  ).comments.comment;
  const text = paragraphs.map(paragraphText);
  const blocks = [11, 14, 15];
  assert.equal(text.length, 20);
  assert.match(text[4], /待写/);
  assert.match(text[10], /待写/);
  assert.match(text[13], /待写/);
  assert.equal(text[14], "据此证实 A2 显著优于 A1。");
  assert.equal(notes.length, blocks.length);
  const comments = notes.map((note) => paragraphText(note.p));
  assert.deepEqual(comments, [review[2], review[0], review[1]]);
  for (const [index, block] of blocks.entries()) {
    const p = paragraphs[block];
    assert.equal(notes[index]["@_author"], "模拟导师");
    for (const ref of [
      notes[index],
      p.commentRangeStart,
      p.commentRangeEnd,
      p.r[1].commentReference,
    ]) {
      assert.equal(ref["@_id"], String(index));
    }
  }

  const workbook = await JSZip.loadAsync(read("../aidata/" + files.workbook), {
    checkCRC32: true,
  });
  const sheet = parser.parse(
    await workbook.file("xl/worksheets/sheet1.xml").async("string"),
  ).worksheet;
  const rows = sheet.sheetData.row
    .slice(1)
    .map((row) => row.c.slice(0, 3).map((cell) => Number(cell.v)));
  assert.equal(rows.length, 7);
  assert.deepEqual(
    rows,
    data.map((row) => [row.timeMin, row.A1_mgPerL, row.A2_mgPerL]),
  );
  const c = conditions;
  const record =
    c.target +
    "，初始浓度 " +
    c.initialMgPerL +
    " mg/L，体积 " +
    c.volumeL +
    " L，材料质量 " +
    c.massG +
    " g。" +
    c.description;
  const pictures = files.images.map(
    (image) =>
      image.file + "　" + image.description + "宽 " + image.widthCm + " cm。",
  );
  const sections = read("source.md")
    .toString("utf8")
    .replace(/\r\n/g, "\n")
    .trim()
    .split(/^## .+\n\n/m);
  assert.deepEqual(
    sections.map((s) => s.trim()),
    [
      "# 学生资料（模拟）",
      text.join("\n\n"),
      bullets(comments),
      [
        record,
        "",
        "|时间/min|A1 浓度/(mg/L)|A2 浓度/(mg/L)|",
        "|---:|---:|---:|",
        ...rows.map((row) => "|" + row.join("|") + "|"),
      ].join("\n"),
      bullets(pictures),
      bullets(format),
    ],
  );
  console.log(
    "Fixture OK: 20 paragraphs, 3 comments, 7 data rows, image list and formatting rules.",
  );

  if (!process.argv[2]) return;
  const results = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
  assert.deepEqual(
    results.map((r) => r.name),
    ["docx_read_comments", "docx_read_blocks"],
  );
  for (const r of results) {
    assert(!r.error);
    assert.equal(r.changed, false);
  }
  const anchors = blocks.map(
    (block, i) =>
      "- id " +
      i +
      " by 模拟导师 (block " +
      block +
      ', anchored text "' +
      text[block] +
      '"): ' +
      comments[i],
  );
  assert.deepEqual(results[0].output.split("\n").slice(1), anchors);
  assert.deepEqual(
    results[1].output.split("\n").map((line) => line.replace(/<[^>]*>/g, "")),
    text,
  );
  console.log("Panel OK: full text and 3 exact anchors, both calls read-only.");
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
