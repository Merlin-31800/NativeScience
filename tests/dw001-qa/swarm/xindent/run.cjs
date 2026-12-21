// DW-001 candidates 3/4. Real selection, length fields, storage and both renderers.
const fs = require("node:fs");
const assert = require("node:assert/strict");
const JSZip = require("jszip");
const { chromium } = require("playwright");
const { render, localFiles, out } = require("../vtable/run.cjs");
const { build, sha } = require("../updesk/build.cjs");
const original = [
  [90, 180, 0],
  [360, 540, 120],
  [360, 540, 240],
  [120, 240, 0],
];
async function fixture() {
  const zip = await JSZip.loadAsync(
    fs.readFileSync("tests/dw001-qa/layout/inputs/wrap.docx"),
  );
  const f = "word/document.xml";
  const body = original
    .map(
      ([l, r, h], k) =>
        '<w:p><w:pPr><w:ind w:left="' +
        l +
        '" w:right="' +
        r +
        '"' +
        (h ? ' w:hanging="' + h + '"' : "") +
        "/></w:pPr><w:r><w:t>" +
        ["Before", "Target A", "Target B", "After"][k] +
        "</w:t></w:r></w:p>",
    )
    .join("");
  zip.file(
    f,
    (await zip.file(f).async("string")).replace(
      /<w:body>[\s\S]*<w:sectPr/,
      "<w:body>" + body + "<w:sectPr",
    ),
    { createFolders: false, date: new Date("2024-01-01T00:00:00Z") },
  );
  return zip.generateAsync({ type: "nodebuffer" });
}
async function attributes(buf) {
  const xml = await (await JSZip.loadAsync(buf))
    .file("word/document.xml")
    .async("string");
  return Array.from(
    xml.matchAll(/<w:p(?:\s[^>]*)?>[\s\S]*?<\/w:p>/g),
    ([para]) => {
      const tag = para.match(/<w:ind\s[^>]+>/)?.[0] ?? "";
      return ["left", "right", "hanging"].map((k) => {
        const value = tag.match(new RegExp("w:" + k + '="(-?\\d+)"'));
        return value ? Number(value[1]) : null;
      });
    },
  );
}
function measure() {
  const doc = document.querySelector(".doc-page");
  const base = doc.getBoundingClientRect();
  const rows = Array.from(doc.querySelectorAll(":scope > p"), (p) => {
    const rect = p.getBoundingClientRect(),
      range = document.createRange();
    range.selectNodeContents(p);
    const text = range.getBoundingClientRect();
    return [
      rect.left - base.left,
      rect.right - base.left,
      text.x - base.x,
      text.y - base.y,
      rect.height,
    ];
  });
  const fields = Array.from(document.querySelectorAll(".layout-para input"))
    .slice(0, 2)
    .map((el) => [
      el.value,
      el.getAttribute("aria-label"),
      el.dataset.unit ?? null,
      el.offsetWidth,
      el.offsetHeight,
    ]);
  return { rows, fields };
}
async function select(page) {
  // Drag across the measured text, independent of caret x and hanging margins.
  const [a, b] = await page.locator(".doc-page > p").evaluateAll((ps) =>
    ps.slice(1, 3).map((p, i) => {
      const range = document.createRange();
      range.selectNodeContents(p);
      const box = range.getBoundingClientRect();
      return { x: i ? box.right + 2 : box.left + 1, y: box.top + box.height / 2 };
    }),
  );
  await page.mouse.move(a.x, a.y);
  await page.mouse.down();
  await page.mouse.move(b.x, b.y, { steps: 8 });
  await page.mouse.up();
  await page.waitForFunction(
    () =>
      document.getSelection().toString().replace(/\s/g, "") ===
      "TargetATargetB",
  );
}
const report = {};
async function run(browser, files, own, bytes, key, steps) {
  const data = (report[key] = {
    hash: sha(bytes),
    xml: await attributes(bytes),
  });
  for (const local of [false, true]) {
    const side = local ? "local" : "up",
      name = side + "-" + key;
    const states = (data[side] = {});
    const r = await render(browser, local ? own : files, local, bytes, key, {
      ready: ".doc-page > p",
      height: 940,
      inspect: async (page) => {
        await select(page);
        await page.getByText("布局", { exact: true }).first().click();
        const inputs = page.locator(".layout-para input");
        await inputs.first().waitFor();
        states.open = await page.evaluate(measure);
        for (const [label, field, input, finish] of steps) {
          const el = inputs.nth(field);
          await el.click();
          await el.press("Control+a");
          await el.pressSequentially(input);
          const start = performance.now();
          if (finish === "blur") await inputs.nth(1 - field).click();
          else await el.press(finish || "Enter");
          await page.evaluate(
            () =>
              new Promise((r) =>
                requestAnimationFrame(() => requestAnimationFrame(r)),
              ),
          );
          const ms = performance.now() - start;
          states[label] = { ...(await page.evaluate(measure)), ms };
          console.log(
            name,
            label,
            states[label].fields,
            states[label].rows.slice(1, 3),
          );
        }
        await page.screenshot({ path: out + "/" + name + "-result.png" });
      },
      edit:
        local && steps.length
          ? async (page) => {
              await page.getByText("After", { exact: true }).first().click();
            }
          : undefined,
    });
    states.visibleMs = r.visibleMs;
  }
  return steps.length ? fs.readFileSync(out + "/" + key + ".docx") : null;
}
function verify() {
  const saved = (l, r) => [
    [90, 180, null],
    [l, r, 120],
    [l, r, 240],
    [120, 240, null],
  ];
  assert.deepEqual(report.edited.xml, saved(360, 540));
  assert.deepEqual(report.reset.xml, saved(-360, -360));
  assert.deepEqual(report.reopen.xml, saved(null, null));
  const exp = {
    edited: {
      open: [360, 540],
      bound: [-11906, 540],
      left: [-360, 540],
      pos: [-360, 720],
      neg: [-360, -360],
    },
    reset: {
      open: [-360, -360],
      invalid: [-360, -360],
      step: [-360, 114],
      zeroRight: [-360, 0],
      zeroLeft: [0, 0],
    },
    reopen: { open: [0, 0] },
  };
  let maxX = 0,
    maxY = 0,
    states = 0;
  for (const [phase, steps] of Object.entries(exp)) {
    const { local, up } = report[phase];
    for (const [step, [l, r]] of Object.entries(steps)) {
      states++;
      const a = up[step],
        b = local[step];
      assert.equal(b.rows.length, 4);
      assert.deepEqual(b.fields, a.fields);
      for (let i = 0; i < 4; i++) {
        const p = a.rows[i],
          q = b.rows[i];
        for (const k of [0, 1, 2]) maxX = Math.max(maxX, Math.abs(p[k] - q[k]));
        for (const k of [3, 4]) maxY = Math.max(maxY, Math.abs(p[k] - q[k]));
        if (i === 0 || i === 3) {
          assert.deepEqual(q, report.edited.local.open.rows[i]);
          continue;
        }
        const rightMarginEdge = local.open.rows[0][1] + 180 / 15;
        assert.ok(Math.abs(q[0] - (96 + l / 15)) < 0.08, step + " left");
        assert.ok(
          Math.abs(q[1] - (rightMarginEdge - r / 15)) < 0.08,
          step + " right",
        );
        assert.ok(
          Math.abs(q[2] - (q[0] - original[i][2] / 15)) < 0.08,
          step + " hanging",
        );
      }
    }
  }
  assert.ok(maxX <= 0.08 && maxY <= 1, JSON.stringify({ maxX, maxY }));
  return { states, maxX, maxY };
}
async function main() {
  console.log(out);
  const bytes = await fixture();
  fs.writeFileSync(out + "/input.docx", bytes);
  const { files } = await build(),
    own = await localFiles(files["index.html"]);
  const browser = await chromium.launch({ channel: "chrome", headless: true });
  try {
    const edited = await run(browser, files, own, bytes, "edited", [
      ["bound", 0, "-80 in"],
      ["left", 0, "-0.25 in", "blur"],
      ["pos", 1, "12.7 mm"],
      ["neg", 1, "-18 pt"],
    ]);
    const reset = await run(browser, files, own, edited, "reset", [
      ["invalid", 1, "bad"],
      ["step", 1, "0.1", "ArrowUp"],
      ["zeroRight", 1, "0", "blur"],
      ["zeroLeft", 0, "0"],
    ]);
    await run(browser, files, own, reset, "reopen", []);
    report.checks = verify();
  } finally {
    fs.writeFileSync(out + "/indent.json", JSON.stringify(report, null, 2));
    await browser.close();
  }
  console.log(report.checks);
}
main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
