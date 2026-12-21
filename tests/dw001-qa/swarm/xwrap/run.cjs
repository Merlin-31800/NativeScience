// Two real Docs renderers, same bytes. No user files or remote services.
const fs = require("node:fs");
const assert = require("node:assert/strict");
const JSZip = require("jszip");
const { chromium } = require("playwright");
const { build, sha } = require("../updesk/build.cjs");
const { localFiles, render, out } = require("../vtable/run.cjs");
const emu = (n) => Math.round(n * 9525);
const xmlPath = "word/document.xml";
const cases = {
  left: [
    [0, 0, 152, 65],
    [0, 85, 96, 72],
  ],
  right: [
    [465, 0, 136, 65],
    [505, 85, 96, 72],
  ],
  pair: [
    [0, 0, 195, 94],
    [416, 0, 185, 67],
  ],
  equal: [
    [0, 0, 283, 94],
    [315, 0, 286, 94],
  ],
  narrow: [
    [0, 0, 283, 94],
    [315, 0, 286, 67],
  ],
  across: [
    [0, 0, 283, 94],
    [315, 0, 286, 67],
  ],
  control: [[0, 0, 152, 65]],
};
async function fixture(key) {
  const zip = await JSZip.loadAsync(
    fs.readFileSync("tests/dw001-qa/layout/inputs/wrap.docx"),
  );
  const src = await zip.file(xmlPath).async("string");
  const draw = src.match(/<w:r><w:drawing>[\s\S]*?<\/w:drawing><\/w:r>/)[0];
  const pics = cases[key].map(([x, y, w, h], i) =>
    draw
      .replaceAll("609600", String(emu(w)))
      .replaceAll("304800", String(emu(h)))
      .replace(
        "<wp:inline>",
        `<wp:anchor distT="0" distB="0" distL="95250" distR="95250" simplePos="0" relativeHeight="${i + 1}" behindDoc="0" locked="0" layoutInCell="1" allowOverlap="1"><wp:simplePos x="0" y="0"/><wp:positionH relativeFrom="column"><wp:posOffset>${emu(x)}</wp:posOffset></wp:positionH><wp:positionV relativeFrom="paragraph"><wp:posOffset>${emu(y)}</wp:posOffset></wp:positionV>`,
      )
      .replace("</wp:inline>", "</wp:anchor>")
      .replace(
        '<wp:docPr id="1"',
        `<wp:wrapSquare wrapText="bothSides"/><wp:docPr id="${i + 1}"`,
      ),
  );
  const p = (t, draw = "") =>
    '<w:p><w:pPr><w:pStyle w:val="Normal"/></w:pPr>' +
    draw +
    "<w:r><w:t>" +
    t +
    "</w:t></w:r></w:p>";
  const text =
    "近邻图片和正文不能相交。文字应当绕过每张图片，恢复整行宽度。".repeat(16);
  const body =
    p("环绕排版测试") +
    (key === "across"
      ? p("首段", pics[0]) + p(text, pics[1])
      : p(text, pics.join(""))) +
    p("末段");
  zip.file(
    xmlPath,
    src.replace(/<w:body>[\s\S]*?<w:sectPr>/, "<w:body>" + body + "<w:sectPr>"),
  );
  return await zip.generateAsync({ type: "nodebuffer" });
}
async function inspect(page, result) {
  await page.evaluate(async () => {
    const zoom = document.querySelector("input.zoom-slider");
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      "value",
    ).set.call(zoom, "100");
    zoom.dispatchEvent(new Event("input", { bubbles: true }));
    await Promise.all(
      [...document.querySelectorAll(".doc-page img")].map((i) => i.decode()),
    );
    await document.fonts.ready;
  });
  await page.waitForTimeout(550);
  result.wrap = await page.evaluate(() => {
    const page = document.querySelector(".doc-page"),
      base = page.getBoundingClientRect();
    const pics = [
      ...page.querySelectorAll(
        'img,.doc-protected-floating > .doc-textbox[style*="background-image"]',
      ),
    ].map((im) => {
      const r = im.getBoundingClientRect(),
        cs = getComputedStyle(im),
        num = (k) => parseFloat(cs[k]) || 0;
      const x = num("paddingLeft"),
        y = num("paddingTop");
      return [
        r.left + x - base.left,
        r.top + y - base.top,
        r.width - x - num("paddingRight"),
        r.height - y - num("paddingBottom"),
      ];
    });
    const range = document.createRange(),
      rows = [],
      collisions = [];
    for (const p of page.querySelectorAll(":scope > p, .doc-textbox-stray")) {
      const walk = document.createTreeWalker(p, NodeFilter.SHOW_TEXT);
      while (walk.nextNode()) {
        const n = walk.currentNode;
        for (let i = 0; i < n.length; i++) {
          range.setStart(n, i);
          range.setEnd(n, i + 1);
          const r = range.getBoundingClientRect(),
            x = r.x - base.x,
            y = r.y - base.y;
          if (!r.width || !r.height) continue;
          if (
            pics.some(
              ([a, b, w, h]) =>
                Math.min(x + r.width, a + w) > Math.max(x, a) + 1 &&
                Math.min(y + r.height, b + h) > Math.max(y, b) + 1,
            )
          )
            collisions.push([n.nodeValue[i], x, y]);
          if (!rows.length || Math.abs(rows.at(-1).y - y) > 3)
            rows.push({ x, y, text: "" });
          rows.at(-1).text += n.nodeValue[i];
        }
      }
    }
    return {
      pics,
      rows,
      collisions,
      zoom: document.querySelector(".zoom-value").innerText,
    };
  });
}
async function edit(page) {
  await page.locator(".doc-page > p").last().click();
  await page.keyboard.press("End");
  await page.keyboard.type("!");
}
async function drawings(bytes) {
  const zip = await JSZip.loadAsync(bytes);
  return (await zip.file(xmlPath).async("string")).match(
    /<w:drawing>[\s\S]*?<\/w:drawing>/g,
  );
}
async function main() {
  console.log(out);
  const { files } = await build(),
    own = await localFiles(files["index.html"]);
  const browser = await chromium.launch({ channel: "chrome", headless: true }),
    report = {};
  try {
    for (const key of process.argv.length > 2
      ? process.argv.slice(2)
      : Object.keys(cases)) {
      const input = await fixture(key);
      const item = (report[key] = {});
      fs.writeFileSync(out + "/" + key + "-source.docx", input);
      async function compare(bytes, reopen) {
        const name = key + (reopen ? "-reopen" : "");
        const run = (item[reopen ? "reopen" : "open"] = { sha: sha(bytes) });
        for (const side of ["up", "local"]) {
          const local = side === "local";
          const r = await render(
            browser,
            local ? own : files,
            local,
            bytes,
            name,
            {
              ready: ".doc-page p",
              edit: local && !reopen ? edit : undefined,
              inspect: async (p, r) => {
                await inspect(p, r);
                await p
                  .locator(".doc-page")
                  .first()
                  .screenshot({
                    path: out + "/" + side + "-" + name + "-100.png",
                  });
              },
            },
          );
          run[side] = { ...r.wrap, ms: r.visibleMs };
          console.log(
            name,
            side,
            r.wrap.pics,
            r.wrap.rows.length,
            r.wrap.collisions.length,
          );
        }
        const { up, local } = run;
        run.rowMatch =
          up.rows.map((r) => r.text).join("|") ===
          local.rows.map((r) => r.text).join("|");
        run.picDelta = Math.max(
          ...local.pics.flat().map((v, i) => Math.abs(v - up.pics.flat()[i])),
        );
        run.textDelta = Math.max(
          ...local.rows.map((r, i) =>
            Math.max(
              Math.abs(r.x - up.rows[i]?.x),
              Math.abs(r.y - up.rows[i]?.y),
            ),
          ),
        );
        run.parity =
          run.rowMatch &&
          run.picDelta <= 1 &&
          run.textDelta <= 1 &&
          local.collisions.length === 0 &&
          up.collisions.length === 0;
        fs.writeFileSync(out + "/wrap.json", JSON.stringify(report, null, 2));
        console.log(name, run.parity, run.picDelta, run.textDelta);
      }
      await compare(input, false);
      const saved = fs.readFileSync(out + "/" + key + ".docx");
      assert.deepEqual(await drawings(saved), await drawings(input));
      await compare(saved, true);
    }
    for (const [key, item] of Object.entries(report)) {
      assert.deepEqual(item.open.local.pics, item.reopen.local.pics, key);
      for (const [phase, r] of Object.entries(item)) {
        for (const side of [r.up, r.local]) {
          assert.equal(side.pics.length, cases[key].length, key);
          assert.equal(
            side.rows.at(-1).text,
            phase === "open" ? "末段" : "末段!",
            key,
          );
          assert(side.rows.length > 10, key);
        }
        assert.equal(r.local.collisions.length, 0, key);
        assert(r.rowMatch && r.picDelta <= 1, key);
        // Upstream clears only the shorter picture in this unequal pair.
        // Preserve the observed difference in the report, never count it as parity.
        if (key === "narrow" && r.up.collisions.length) {
          assert(r.textDelta >= 26 && r.textDelta < 28, key);
          console.warn(
            key,
            phase,
            "diverges from upstream to avoid text overlap",
          );
        } else assert(r.parity, key);
      }
    }
  } finally {
    await browser.close();
  }
}
main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
