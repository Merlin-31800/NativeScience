// Synthetic DrawingML anchor lines in two full offline Docs renderers.
const fs = require("node:fs");
const assert = require("node:assert/strict");
const JSZip = require("jszip");
const { chromium } = require("playwright");
const { render, localFiles, out } = require("../vtable/run.cjs");
const { build, sha } = require("../updesk/build.cjs");

const cases = [
  ["right-short", "right", 5400, "7"],
  ["right-long", "right", 5400, "12345"],
  ["indented", "right", 5400, "15", 720],
  ["decimal", "decimal", 5400, "7.25"],
  ["left", "left", 5400, "6"],
  ["dots", "right", 5400, "7", 0, "dot"],
  ["dash", "right", 5400, "54", 0, "hyphen"],
  ["center", "center", 5400, "AB"],
  ["over-edge", "right", 10080, "99"],
  ["two-tabs", "right", 2520, "A\tB"],
  ["inherit", "inherit", 5400, "96"],
  ["multi-run", "right", 5400, "0123"],
  ["default", "default", 0, "100"],
  ["X", "right", 2700, "1"],
  ["BR", "right", 2700, "2"],
];
const uri = "http://schemas.microsoft.com/office/word/2010/wordprocessingShape";
function box(k) {
  return `<w:r><w:drawing><wp:anchor distT="0" distB="0" distL="0" distR="0" simplePos="0" relativeHeight="${k + 1}" behindDoc="0" locked="0" layoutInCell="1" allowOverlap="1">
  <wp:simplePos x="0" y="0"/><wp:positionH relativeFrom="page"><wp:posOffset>276225</wp:posOffset></wp:positionH>
  <wp:positionV relativeFrom="paragraph"><wp:posOffset>0</wp:posOffset></wp:positionV>
  <wp:extent cx="501650" cy="184150"/><wp:wrapNone/><wp:docPr id="${k + 1}" name="box${k}"/>
  <a:graphic><a:graphicData uri="${uri}"><wps:wsp><wps:cNvSpPr/><wps:spPr>
  <a:xfrm><a:off x="0" y="0"/><a:ext cx="501650" cy="184150"/></a:xfrm>
  <a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:solidFill><a:srgbClr val="3685C1"/></a:solidFill>
  </wps:spPr><wps:txbx><w:txbxContent><w:p><w:r><w:t>T</w:t></w:r></w:p></w:txbxContent></wps:txbx><wps:bodyPr lIns="0" rIns="0" bIns="0" tIns="0" anchor="ctr"><a:noAutofit/></wps:bodyPr></wps:wsp></a:graphicData></a:graphic></wp:anchor></w:drawing></w:r>`;
}
const stop = (val, pos, leader = "none") =>
  `<w:tabs><w:tab w:val="${val}" w:pos="${pos}" w:leader="${leader}"/></w:tabs>`;
function anchor([name, mode, pos, suffix, left = 0, leader], i) {
  const tab =
    mode === "inherit"
      ? '<w:pStyle w:val="FromStyle"/>'
      : mode === "default"
        ? ""
        : stop(mode, pos, leader);
  const text =
    name === "multi-run"
      ? "<w:r><w:rPr><w:b/></w:rPr><w:t>01</w:t></w:r><w:r><w:t>23</w:t></w:r>"
      : "<w:r><w:t>" +
        suffix.replaceAll("\t", "</w:t><w:tab/><w:t>") +
        "</w:t></w:r>";
  if (name === "X")
    return `<w:p><w:pPr>${tab}</w:pPr>${box(i)}<w:r><w:t>X</w:t><w:tab/><w:t>1</w:t></w:r></w:p>`;
  if (name === "BR")
    return `<w:p><w:pPr>${tab}</w:pPr>${box(i)}<w:r><w:t>B</w:t><w:br/><w:t>R</w:t><w:tab/><w:t>2</w:t></w:r></w:p>`;
  return `<w:p><w:pPr>${tab}<w:ind w:left="${left}"/></w:pPr>${box(i)}<w:r><w:t>${name}</w:t><w:tab/></w:r>${text}</w:p>`;
}
async function fixture() {
  const zip = await JSZip.loadAsync(
    fs.readFileSync("tests/dw001-qa/layout/inputs/wrap.docx"),
  );
  const doc = (await zip.file("word/document.xml").async("string")).replace(
    "<w:document ",
    `<w:document xmlns:wps="${uri}" `,
  );
  zip.file(
    "word/document.xml",
    doc.replace(
      /<w:body>[\s\S]*<w:sectPr/,
      "<w:body>" +
        cases.map(anchor).join("") +
        "<w:p><w:r><w:t>End</w:t></w:r></w:p><w:sectPr",
    ),
    { createFolders: false, date: new Date("2024-01-01T00:00:00Z") },
  );
  const styles = await zip.file("word/styles.xml").async("string");
  zip.file(
    "word/styles.xml",
    styles.replace(
      "</w:styles>",
      '<w:style w:type="paragraph" w:styleId="FromStyle"><w:name w:val="FromStyle"/><w:pPr>' +
        stop("right", 5400) +
        "</w:pPr></w:style></w:styles>",
    ),
    { createFolders: false, date: new Date("2024-01-01T00:00:00Z") },
  );
  return zip.generateAsync({ type: "nodebuffer" });
}
function measure() {
  const root = document.querySelector(".doc-page"),
    base = root.getBoundingClientRect();
  const lines = Array.from(
    root.querySelectorAll(".doc-textbox-stray"),
    (el) => {
      const w = document.createTreeWalker(el, NodeFilter.SHOW_TEXT),
        r = document.createRange(),
        chars = [];
      while (w.nextNode()) {
        const n = w.currentNode;
        for (let i = 0; i < n.length; i++) {
          const ch = n.nodeValue[i];
          if (!ch.trim()) continue;
          r.setStart(n, i);
          r.setEnd(n, i + 1);
          const b = r.getBoundingClientRect();
          chars.push([
            ch,
            b.left - base.left,
            b.right - base.left,
            (b.top + b.bottom) / 2 - base.top,
          ]);
        }
      }
      return {
        chars,
        tabSize: getComputedStyle(el).tabSize,
        rtab: !!el.querySelector(".doc-stray-rtab"),
        leaders: el.querySelectorAll('[class*="doc-tab-leader"]').length,
      };
    },
  );
  return {
    pages: document.querySelectorAll(".doc-page").length,
    lines,
    tail: root.querySelector(":scope > p:last-of-type").innerText,
    boxes: [...root.querySelectorAll(".doc-textbox")].map((el) => {
      const r = el.getBoundingClientRect();
      return [r.x - base.x, r.y - base.y, r.width, r.height];
    }),
  };
}
async function main() {
  console.log(out);
  const bytes = await fixture();
  fs.writeFileSync(out + "/input.docx", bytes);
  const { files } = await build(),
    own = await localFiles(files["index.html"]);
  const browser = await chromium.launch({ channel: "chrome", headless: true });
  const evidence = {};
  try {
    for (const reopen of [false, true]) {
      const current = reopen ? fs.readFileSync(out + "/tabs.docx") : bytes;
      const key = reopen ? "reopen" : "tabs";
      if (reopen) {
        const xml = async (buf) =>
          (await JSZip.loadAsync(buf))
            .file("word/document.xml")
            .async("string");
        const anchored = async (b) =>
          (await xml(b)).match(
            /<w:p><w:pPr>[\s\S]*?<\/w:drawing>[\s\S]*?<\/w:p>/g,
          );
        const before = await anchored(bytes);
        assert.equal(before.length, cases.length);
        assert.deepEqual(await anchored(current), before);
      }
      const data = (evidence[key] = { hash: sha(current) });
      for (const local of [false, true]) {
        const report = await render(
          browser,
          local ? own : files,
          local,
          current,
          key,
          {
            ready: ".doc-page > p",
            inspect: async (page, r) => {
              r.m = await page.evaluate(measure);
            },
            edit:
              local && !reopen
                ? async (page) => {
                    await page.locator(".doc-page > p").last().click();
                    await page.keyboard.press("Control+End");
                    await page.keyboard.insertText(" changed");
                  }
                : undefined,
          },
        );
        data[local ? "local" : "up"] = { ...report.m, ms: report.visibleMs };
        assert.equal(report.m.pages, 1);
        assert.equal(report.m.tail, reopen ? "End changed" : "End");
        assert.equal(report.m.lines.length, cases.length);
        assert.equal(report.m.boxes.length, cases.length);
      }
      data.deltas = cases.map(([name, , , suffix], i) => {
        const a = data.up.lines[i],
          b = data.local.lines[i];
        for (const line of [a, b])
          assert.equal(
            line.chars.map((c) => c[0]).join(""),
            name + suffix.replaceAll("\t", ""),
          );
        const right = [
          "right-short",
          "right-long",
          "indented",
          "decimal",
          "over-edge",
          "inherit",
          "multi-run",
          "X",
        ].includes(name);
        assert.equal(a.rtab, right, name);
        // In 0688a850 a static line uses the grid fallback for explicit leaders.
        // Dots and dashes are preserved in the DOCX, not painted by this path.
        if (name === "dots" || name === "dash") {
          assert.equal(a.leaders, 0);
          assert.equal(a.tabSize, "360px");
        }
        const delta = (k) =>
          Math.max(...a.chars.map((c, j) => Math.abs(c[k] - b.chars[j][k])));
        const box = Math.max(
          ...data.up.boxes[i].map((x, j) =>
            Math.abs(x - data.local.boxes[i][j]),
          ),
        );
        return {
          name,
          dx: Math.max(delta(1), delta(2)),
          dy: delta(3),
          box,
          up: a.chars.at(-1)[2],
          local: b.chars.at(-1)[2],
          layout:
            a.leaders === b.leaders &&
            a.rtab === b.rtab &&
            a.tabSize === b.tabSize,
        };
      });
      console.table(data.deltas);
      fs.writeFileSync(out + "/tabs.json", JSON.stringify(evidence, null, 2));
      if (
        data.deltas.some((d) => d.dx > 1 || d.dy > 1 || d.box > 1 || !d.layout)
      )
        process.exitCode = 1;
    }
    assert.deepEqual(evidence.tabs.local.lines, evidence.reopen.local.lines);
  } finally {
    await browser.close();
  }
}
main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
