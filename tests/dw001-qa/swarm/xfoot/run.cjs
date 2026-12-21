// Whole Docs renderer. Fixed-size paper with five calls close to page boundaries.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const JSZip = require("jszip");
const { chromium } = require("playwright");
const { build, sha } = require("../updesk/build.cjs");
const { localFiles, render, out } = require("../vtable/run.cjs");
const w = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";
async function fixture(mode) {
  const z = await JSZip.loadAsync(
    fs.readFileSync("tests/dw001-qa/layout/inputs/format.docx"),
  );
  const file = (name, data) =>
    z.file(name, data, { date: new Date("2020-01-01Z"), createFolders: false });
  let rel = await z.file("word/_rels/document.xml.rels").async("string");
  let types = await z.file("[Content_Types].xml").async("string");
  function add(n, s) {
    file(
      "word/" + n + ".xml",
      "<w:" + n + ' xmlns:w="' + w + '">' + s + "</w:" + n + ">",
    );
    rel = rel.replace(
      "</Relationships>",
      '<Relationship Id="r' +
        n +
        '" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/' +
        n +
        '" Target="' +
        n +
        '.xml"/></Relationships>',
    );
    types = types.replace(
      "</Types>",
      '<Override PartName="/word/' +
        n +
        '.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.' +
        n +
        '+xml"/></Types>',
    );
  }
  const para = (t) =>
    '<w:p><w:pPr><w:spacing w:before="0" w:after="0" w:line="360" w:lineRule="exact"/></w:pPr>' +
    t +
    "</w:p>";
  const text = (t) => "<w:r><w:t>" + t + "</w:t></w:r>";
  let body = para(text("开头")),
    notes =
      '<w:footnote w:type="separator" w:id="-1"><w:p><w:r><w:separator/></w:r></w:p></w:footnote>';
  for (let i = 1; i <= 5; i++) {
    const n = i === 2 ? (mode === "long" ? 18 : 5) : 1;
    notes +=
      '<w:footnote w:id="' +
      i +
      '"><w:p><w:r><w:footnoteRef/></w:r>' +
      text(
        "注释" +
          i +
          "。" +
          "这是脚注正文示例，检验长文本换行与正文的位置。".repeat(n),
      ) +
      "</w:p></w:footnote>";
    const before = text(
      "前文段落用于测试。".repeat(i === 1 ? 2 : i === 2 ? 22 : 30),
    );
    const ref =
      text("引用" + i) +
      '<w:r><w:footnoteReference w:id="' +
      i +
      '"/></w:r>' +
      text("。");
    body += mode === "flow" ? para(before + ref) : para(before) + para(ref);
  }
  body += para(text("末段正文"));
  add("footnotes", notes);
  add(
    "settings",
    '<w:footnotePr><w:numFmt w:val="decimal"/><w:numStart w:val="9"/><w:numRestart w:val="eachPage"/></w:footnotePr>',
  );
  file(
    "word/document.xml",
    '<w:document xmlns:w="' +
      w +
      '"><w:body>' +
      body +
      '<w:sectPr><w:pgSz w:w="8640" w:h="9600"/><w:pgMar w:top="1080" w:right="1080" w:bottom="1080" w:left="1080" w:header="540" w:footer="540" w:gutter="0"/></w:sectPr></w:body></w:document>',
  );
  file("word/_rels/document.xml.rels", rel);
  file("[Content_Types].xml", types);
  return z.generateAsync({ type: "nodebuffer" });
}
function view() {
  const doc = document.querySelector(".page-wrap"),
    rect = doc.getBoundingClientRect();
  const item = (e, t) => {
    const r = e.getBoundingClientRect(),
      y = r.y - rect.y;
    return {
      t,
      y,
      b: y + r.height,
      page: 1 + cuts.filter((c) => y >= c).length,
    };
  };
  const els = (s) => [...doc.querySelectorAll(s)];
  // Assign by the real gap widgets. Overflow can grow a page past the requested 640px.
  const cuts = els(".page-gap:not(.page-gap-carry)").map(
    (el) =>
      el.getBoundingClientRect().y -
      rect.y +
      parseFloat(el.style.getPropertyValue("--gap-mb")),
  );
  const refs = els(".doc-note-ref").map((e) => ({
    ...item(e, e.textContent),
    id: e.dataset.noteRef,
  }));
  const foot = els(
    ".page-gap-note,.page-notes:not(.page-endnotes) .page-note",
  ).map((e) => item(e, e.textContent.replace(/[✎×]/g, "")));
  const bars = els(".page-gap-notes,.page-notes:not(.page-endnotes)").map((e) =>
    item(e, ""),
  );
  const body = els(".doc-page > p").flatMap((el) => {
    const walk = document.createTreeWalker(el, NodeFilter.SHOW_TEXT),
      out = [];
    while (walk.nextNode()) {
      const n = walk.currentNode;
      if (
        n.parentElement.closest(
          ".page-gap-notes,.page-gap-note,.page-gap,.page-hf",
        )
      )
        continue;
      const range = new Range();
      range.selectNodeContents(n);
      for (const r of range.getClientRects())
        out.push(
          item({ getBoundingClientRect: () => r }, n.textContent.slice(0, 2)),
        );
    }
    return out;
  });
  const style = els(".doc-note-ref")
    .slice(0, 1)
    .flatMap((e) => [e, e.parentElement, e.parentElement.parentElement])
    .map((el) => {
      const s = getComputedStyle(el);
      return [
        el.tagName,
        ...[
          "fontSize",
          "fontFamily",
          "lineHeight",
          "verticalAlign",
          "position",
          "top",
          "bottom",
        ].map((k) => s[k]),
        el.getBoundingClientRect().height,
      ];
    });
  return {
    refs,
    foot,
    bars,
    body,
    cuts,
    style,
    first: els(".doc-page > p")[0].textContent,
  };
}

function check(s, mode, step) {
  assert.equal(
    s.first,
    (step === "open" ? "" : "新增测试文字。".repeat(36)) + "开头",
  );
  assert.deepEqual(
    s.refs.map((r) => r.id),
    ["1", "2", "3", "4", "5"],
  );
  assert.equal(s.foot.length, 5);
  assert.equal(
    s.style[0][3],
    "0px",
    "note reference must not increase line height",
  );
  assert.equal(s.style[1].at(-1), 24, "first call fits exactly one 18pt line");
  assert(s.body.length > 30);
  const misplaced = [];
  for (const [i, r] of s.refs.entries()) {
    const n = i === 1 ? (mode === "long" ? 18 : 5) : 1;
    const hint =
      r.t +
      "注释" +
      r.id +
      "。" +
      "这是脚注正文示例，检验长文本换行与正文的位置。".repeat(n);
    const foot = s.foot.find((f) => f.t === hint);
    assert(foot, "displayed note number and complete text for " + r.id);
    assert(foot.b > foot.y);
    if (i === 1) assert(foot.b - foot.y > 80, "multi-line note");
    if (foot.page !== r.page)
      misplaced.push({ id: r.id, call: r.page, note: foot.page });
  }
  for (const bar of s.bars) {
    assert(
      !s.body.some((v) => v.b > bar.y && v.y < bar.b),
      "body text overlaps notes",
    );
  }
  for (let i = 1; i < s.foot.length; i++)
    assert(s.foot[i - 1].b <= s.foot[i].y, "overlapping notes");
  if (mode === "move") {
    assert.deepEqual(misplaced, []);
    assert.deepEqual(
      s.refs.map((r) => r.page),
      step === "open" ? [1, 1, 2, 3, 3] : [1, 2, 3, 3, 4],
    );
    assert.equal(s.refs[1].t, step === "open" ? "10" : "9");
    for (const [i, r] of s.refs.entries())
      assert.equal(
        +r.t,
        9 + s.refs.slice(0, i).filter((v) => v.page === r.page).length,
      );
  }
  return misplaced;
}
const layout = (s) => [
  s.cuts.length,
  s.refs.map((r) => [r.id, r.t, r.page]),
  s.foot.map((f) => [f.t, f.page]),
];
function compare(row, mode) {
  const report = {};
  for (const stage of ["open", "edit", "reopen"]) {
    const local = row.local[stage],
      up = row.up[stage];
    const misplaced = check(local, mode, stage);
    assert.deepEqual(misplaced, check(up, mode, stage));
    assert.deepEqual(layout(local), layout(up));
    const delta = (k) =>
      Math.max(...local[k].map((v, i) => Math.abs(v.y - up[k][i].y)));
    report[stage] = {
      maxCallDeltaPx: delta("refs"),
      maxNoteDeltaPx: delta("foot"),
      sharedMisplacement: misplaced,
    };
    if (misplaced.length)
      console.warn("Unresolved on both sides", mode, stage, misplaced);
  }
  for (const side of [row.local, row.up])
    assert.deepEqual(layout(side.edit), layout(side.reopen));
  return report;
}

async function main() {
  console.log(out);
  const { files, meta } = await build(),
    own = await localFiles(files["index.html"]);
  const browser = await chromium.launch({ channel: "chrome", headless: true });
  const data = { rev: meta.rev };
  try {
    for (const name of process.argv.slice(2).length
      ? process.argv.slice(2)
      : ["move", "long", "flow"]) {
      const bytes = await fixture(name);
      assert(["move", "long", "flow"].includes(name));
      const row = (data[name] = { input: sha(bytes) });
      fs.writeFileSync(out + "/" + name + "-source.docx", bytes);
      for (const reopen of [false, true]) {
        const input = reopen
          ? fs.readFileSync(out + "/" + name + ".docx")
          : bytes;
        if (reopen) row.saved = sha(input);
        const key = name + (reopen ? "-reopen" : "");
        for (const local of [false, true]) {
          const side = local ? "local" : "up";
          const val = (row[side] ??= {});
          await render(browser, local ? own : files, local, input, key, {
            ready: ".doc-note-ref",
            height: 2900,
            inspect: async (p, r) => {
              val[reopen ? "reopenMs" : "ms"] = r.visibleMs;
              async function snap(k) {
                await p.waitForTimeout(500);
                val[k] = await p.evaluate(view);
                const s = val[k];
                console.log(
                  name,
                  side,
                  k,
                  s.refs.map((o) => o.t + "@" + Math.round(o.y)).join(),
                  s.foot
                    .map(
                      (o) =>
                        o.t.slice(0, 5) +
                        "@" +
                        Math.round(o.y) +
                        "-" +
                        Math.round(o.b),
                    )
                    .join(),
                  s.bars.map((o) => Math.round(o.y)),
                );
                await p
                  .locator(".page-wrap")
                  .first()
                  .screenshot({
                    path: out + "/" + side + "-" + name + "-" + k + ".png",
                  });
              }
              if (reopen) return snap("reopen");
              await snap("open");
              await p.locator(".doc-page > p").first().click();
              await p.keyboard.press("Control+Home");
              // Single input-to-paint sample. 'long' already starts at 9.
              const editStart = performance.now();
              await p.keyboard.insertText("新增测试文字。".repeat(36));
              await p.waitForFunction(
                () =>
                  document
                    .querySelector(".doc-page > p")
                    ?.textContent.startsWith("新增") &&
                  document.querySelector('[data-note-ref="2"]')?.textContent ===
                    "9",
              );
              await p.evaluate(
                () =>
                  new Promise((resolve) =>
                    requestAnimationFrame(() =>
                      requestAnimationFrame(() => resolve(true)),
                    ),
                  ),
              );
              val.editToPaintMs = performance.now() - editStart;
              await snap("edit");
            },
            // render() triggers Ctrl+S through DocxStorage immediately after the edit callback.
            edit: local && !reopen ? async () => {} : undefined,
          });
          fs.writeFileSync(out + "/checks.json", JSON.stringify(data, null, 2));
        }
      }
      row.report = compare(row, name);
      fs.writeFileSync(out + "/checks.json", JSON.stringify(data, null, 2));
      console.log(name, row.report);
    }
  } finally {
    await browser.close();
  }
}
main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
