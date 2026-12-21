// DW-001. Run from a provisioned worktree with node tests/dw001-qa/swarm/vpics/run.cjs
const fs = require("node:fs");
const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const { chromium } = require("playwright");
const { PNG } = require("playwright-core/lib/utilsBundle");
const JSZip = require("jszip");
const { bundle } = require("../../paired-tools.cjs");
const root = ".tmp/vpics";
fs.mkdirSync(root, { recursive: true });
const out = fs.mkdtempSync(root + "/run-");
const save = (f, b) => fs.writeFileSync(out + "/" + f, b);
const hash = (b) => createHash("sha256").update(b).digest("hex");
console.log(out);
const word = "word/document.xml";
const extra = (r) =>
  "export {docStyleCss} from './" +
  r +
  "/doc-style-css';" +
  "export {parseDocx,saveDocx} from '@genoffice/docx-engine';" +
  "export {blocksToPmDoc,pmDocToSavePlan} from './" +
  r +
  "/editor/convert'";
const cases = {
  actual: { live: true },
  mixed: { mixed: true, crop: 'l="50000"' },
  percent: { mixed: true, crop: 'r="50%"' },
  inset: { mixed: true, fill: 'l="50000"' },
  empty: { mixed: true, crop: 'l="50000" r="50000"' },
  zoom: { mixed: true, crop: 'l="50000"', zoom: 1.25 },
  inline: { mixed: true },
  cropped: { crop: 'l="50000"' },
  square: { anchor: '<wp:wrapSquare wrapText="bothSides"/>', align: "right" },
  band: { anchor: "<wp:wrapTopAndBottom/>" },
  rotate: { rot: 90, crop: 'l="50000"' },
};
const marker = new PNG({ width: 160, height: 80 });
for (let i = 0; i < 160 * 80; i++)
  marker.data.set(
    i % 160 < 80 ? [230, 30, 65, 255] : [25, 90, 210, 255],
    i * 4,
  );
async function fixture(c) {
  const zip = await JSZip.loadAsync(
    fs.readFileSync("tests/dw001-qa/layout/inputs/wrap.docx"),
  );
  if (c.live) return fs.readFileSync("tests/dw001-qa/layout/inputs/wrap.docx");
  const source = await zip.file(word).async("string");
  const xml = source.replace(
    /<w:r><w:drawing>[\s\S]*?<\/w:drawing><\/w:r>/,
    (draw) => {
      let image = draw
        .replaceAll("609600", "1524000")
        .replaceAll("304800", "762000");
      if (c.rot)
        image = image.replace(
          "<a:xfrm>",
          '<a:xfrm rot="' + c.rot * 60000 + '">',
        );
      if (c.crop)
        image = image.replace(
          "<a:stretch>",
          "<a:srcRect " + c.crop + "/><a:stretch>",
        );
      if (c.fill)
        image = image.replace("<a:fillRect/>", "<a:fillRect " + c.fill + "/>");
      if (c.anchor)
        image = image
          .replace(
            "<wp:inline>",
            '<wp:anchor distT="0" distB="0" distL="114300" distR="0" simplePos="0" relativeHeight="1" behindDoc="0" locked="0" layoutInCell="1" allowOverlap="1">' +
              '<wp:simplePos x="0" y="0"/><wp:positionH relativeFrom="column"><wp:align>' +
              (c.align || "left") +
              "</wp:align></wp:positionH>" +
              '<wp:positionV relativeFrom="paragraph"><wp:posOffset>0</wp:posOffset></wp:positionV>',
          )
          .replace("</wp:inline>", "</wp:anchor>")
          .replace("<wp:docPr", c.anchor + "<wp:docPr");
      return c.mixed
        ? "<w:r><w:t>Before</w:t></w:r>" + image + "<w:r><w:t>After</w:t></w:r>"
        : image;
    },
  );
  assert.notEqual(source, xml);
  zip.file(word, xml);
  zip.file("word/media/marker.png", PNG.sync.write(marker));
  return zip.generateAsync({ type: "nodebuffer" });
}
async function mount({ bytes, zoom }) {
  const start = performance.now();
  const a = window.app;
  const parsed = await a.parseDocx(new Uint8Array(bytes));
  const style = document.createElement("style");
  style.textContent = a.docStyleCss(parsed);
  document.head.appendChild(style);
  const host = document.body.appendChild(document.createElement("div"));
  host.className = "doc-zoom";
  host.style.zoom = zoom;
  const ed = new a.Editor({
    element: host,
    extensions: a.editorExtensions,
    content: a.blocksToPmDoc(parsed.blocks, parsed.sections),
    editorProps: { attributes: { class: "doc-page" } },
  });
  window.saveDocument = async () => {
    // Force a real unrelated edit so the storage path cannot return the untouched input.
    ed.view.dispatch(ed.state.tr.insertText("!", 1));
    const plan = a.pmDocToSavePlan(ed.getJSON(), parsed.blocks);
    return [...(await a.saveDocx(parsed, plan.saveBlocks))];
  };
  const root = ed.view.dom;
  const imgs = [...root.querySelectorAll("img")];
  await Promise.all(imgs.map((i) => i.decode()));
  await document.fonts.ready;
  await new Promise((r) =>
    requestAnimationFrame(() => requestAnimationFrame(r)),
  );
  const rect = ({ x, y, width, height }) => ({ x, y, width, height });
  const coords = (e) => rect(e.getBoundingClientRect());
  const image = imgs[0],
    box = image.closest(".doc-img-crop") || image;
  const text = [...root.querySelectorAll("p")].find((p) =>
    p.textContent.startsWith("图旁"),
  );
  const range = document.createRange();
  range.selectNodeContents(text);
  const lines = [...range.getClientRects()].map(rect);
  const block = coords(box);
  const overlap = lines.filter(
    (r) =>
      Math.min(r.x + r.width, block.x + block.width) - Math.max(r.x, block.x) >
        1 &&
      Math.min(r.y + r.height, block.y + block.height) -
        Math.max(r.y, block.y) >
        1,
  );
  const rel = (img) => {
    const block = img.closest(".doc-protected-image") || img.closest("p");
    const prev = block.previousElementSibling;
    return {
      offset:
        coords(img.closest(".doc-img-crop") || img).y -
        coords(prev).y -
        coords(prev).height,
      height: coords(block).height,
    };
  };
  return {
    ms: performance.now() - start,
    rel: imgs.map(rel),
    display: getComputedStyle(image).display,
    align: getComputedStyle(image).verticalAlign,
    text: image.closest("p")?.innerText,
    box: block,
    lines: [...new Map(lines.map((l) => [l.y, l])).values()],
    overlap,
    control: coords(imgs[1]),
    count: imgs.length,
    style: image.style.cssText,
    view: getComputedStyle(image).getPropertyValue("object-view-box"),
    body: coords(root),
    alt: image.parentElement.className,
  };
}
async function frame(browser, side, c, bytes, key, reopen) {
  const page = await browser.newPage({
    offline: true,
    locale: "zh-CN",
    viewport: { width: 1160, height: 970 },
    deviceScaleFactor: 1,
  });
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.route("**/*", (r) => r.abort());
  await page.route(
    "https://fixture.invalid/",
    (r) =>
      r.fulfill({
        contentType: "text/html",
        body: "<!doctype html><html><body></body></html>",
      }),
    { times: 1 },
  );
  await page.goto("https://fixture.invalid/");
  await page.addStyleTag({ content: side.css });
  await page.addStyleTag({
    content:
      "body{margin:0;padding:40px;background:white}.doc-page{position:relative;width:700px;min-height:670px;padding:48px;box-sizing:border-box}",
  });
  await page.addScriptTag({ content: side.code });
  const data = await page.evaluate(mount, {
    bytes: [...bytes],
    zoom: c.zoom || 1,
  });
  const name = key + "-" + side.name + (reopen ? "-reopen" : "");
  const clip = {
    x: Math.floor(data.body.x) + 2,
    y: Math.floor(data.body.y) + 2,
    width: Math.floor(data.body.width) - 4,
    height: Math.min(Math.floor(data.body.height) - 4, 840),
  };
  const raw = await page.screenshot({
    clip,
    animations: "disabled",
    caret: "hide",
  });
  save(name + ".png", raw);
  data.hash = hash(raw);
  const png = PNG.sync.read(raw);
  function pixel(x, y) {
    const i =
      (Math.floor(data.box.y + y * data.box.height - clip.y) * png.width +
        Math.floor(data.box.x + x * data.box.width - clip.x)) *
      4;
    return [...png.data.slice(i, i + 3)];
  }
  data.pixels = [pixel(0.2, 0.5), pixel(0.8, 0.5)];
  const pixels = [];
  for (let y = 2; y < data.box.height - 2; y++)
    for (let x = 2; x < data.box.width - 2; x++)
      pixels.push(...pixel(x / data.box.width, y / data.box.height));
  data.picture = hash(Buffer.from(pixels));
  if (!reopen) {
    const saved = Buffer.from(await page.evaluate(() => window.saveDocument()));
    save(name + ".docx", saved);
    const zip = await JSZip.loadAsync(saved, { checkCRC32: true });
    const xml = await zip.file(word).async("string");
    assert(xml.includes("!"));
    assert.equal((xml.match(/<w:drawing>/g) || []).length, 2);
    if (c.crop) assert(xml.includes(c.crop));
    if (c.fill) assert(xml.includes(c.fill));
    data.xmlHash = hash(xml);
  }
  await page.close();
  assert.deepEqual(errors, []);
  return data;
}
// Pixel hashes cover picture interiors only, avoiding anti-aliased half-pixel edges.
// Record whole-page and absolute drift separately. Paragraph metrics can shift
// a downstream image even when its own spacing and painted pixels are identical.
function compare(key, c, row) {
  const red = [230, 30, 65],
    blue = [25, 90, 210],
    white = [255, 255, 255];
  const reference = {
    mixed: [blue, blue],
    percent: [red, red],
    inset: [white, blue],
    empty: [white, white],
    zoom: [blue, blue],
    inline: [red, blue],
    cropped: [blue, blue],
    rotate: [blue, blue],
    square: [red, blue],
    band: [red, blue],
  };
  const size = c.live
    ? [64, 32]
    : c.rot
      ? [80, 160]
      : c.zoom
        ? [200, 100]
        : [160, 80];
  const details = {};
  for (const phase of ["open", "reopened"]) {
    const u = row.up[phase],
      l = row.local[phase];
    for (const v of [u, l]) {
      assert.equal(v.count, 2);
      assert.deepEqual(v.overlap, []);
      assert.deepEqual([v.box.width, v.box.height], size);
      assert.deepEqual(
        [v.control.width, v.control.height],
        [64 * (c.zoom || 1), 32 * (c.zoom || 1)],
      );
      if (c.mixed) {
        assert.equal(v.display, "inline");
        assert.equal(v.align, "baseline");
        assert.equal(v.text, "BeforeAfter");
      }
      if (reference[key]) assert.deepEqual(v.pixels, reference[key]);
      if (key === "square") {
        assert(v.lines[0].y < v.box.y + v.box.height);
        assert(
          Math.max(...v.lines.map((r) => r.width)) > v.lines[0].width + 140,
        );
      }
      if (key === "band") assert(v.lines[0].y >= v.box.y + v.box.height - 1);
    }
    assert.equal(l.picture, u.picture);
    assert.equal(l.lines.length, u.lines.length);
    assert.equal(l.box.x, u.box.x);
    assert.equal(l.control.x, u.control.x);
    for (let i = 0; i < 2; i++) {
      assert(Math.abs(l.rel[i].offset - u.rel[i].offset) <= 0.5);
      assert(Math.abs(l.rel[i].height - u.rel[i].height) <= 0.5);
    }
    details[phase] = {
      firstDY: l.box.y - u.box.y,
      secondDY: l.control.y - u.control.y,
      samePage: l.hash === u.hash,
    };
  }
  for (const { open, reopened } of [row.up, row.local]) {
    assert.equal(open.picture, reopened.picture);
    assert.equal(open.box.x, reopened.box.x);
    assert(Math.abs(open.box.y - reopened.box.y) <= 1);
    assert(Math.abs(open.control.y - reopened.control.y) <= 1);
  }
  return details;
}
async function main() {
  const browser = await chromium.launch({ channel: "chrome", headless: true });
  try {
    const sides = [];
    // Preflight changes img display and alignment in the full desktop app.
    const base = await require("postcss")([
      require("tailwindcss")({ content: [{ raw: "<img>" }] }),
    ]).process("@tailwind base;", { from: undefined });
    const report = { browser: browser.version(), cases: {}, source: {} };
    for (const name of ["up", "local"]) {
      const r =
        name === "up"
          ? ".tmp/dw001-upstream-0688a850/source/apps/docs/src/renderer"
          : "src/renderer/src/components/word";
      const css =
          (name === "local" ? base.css : "") +
          fs.readFileSync(r + "/styles.css", "utf8"),
        code = await bundle(name === "local", extra);
      report.source[name] = { css: hash(css), code: hash(code) };
      sides.push({ name, css, code });
    }
    for (const [key, c] of Object.entries(cases)) {
      if (process.argv.includes("--mixed") && key !== "mixed") continue;
      const bytes = await fixture(c);
      save(key + ".docx", bytes);
      const row = (report.cases[key] = { input: hash(bytes) });
      for (const side of sides) {
        const open = await frame(browser, side, c, bytes, key, false);
        const reopened = await frame(
          browser,
          side,
          c,
          fs.readFileSync(out + "/" + key + "-" + side.name + ".docx"),
          key,
          true,
        );
        row[side.name] = { open, reopened };
        console.log(
          key,
          side.name,
          open.hash.slice(0, 8),
          JSON.stringify(open.box),
          JSON.stringify(open.pixels),
          open.overlap.length,
          reopened.hash.slice(0, 8),
        );
        save("report.json", JSON.stringify(report, null, 2));
      }
      row.layout = compare(key, c, row);
      save("report.json", JSON.stringify(report, null, 2));
    }
    console.log(
      "Picture checks passed. Absolute layout deltas are recorded separately in report.json",
    );
  } finally {
    await browser.close();
  }
}
main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
