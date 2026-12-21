// Run from the provisioned DW-001 worktree with node tests/dw001-qa/swarm/xtiff/run.cjs
const fs = require("node:fs");
const assert = require("node:assert/strict");
const { chromium } = require("playwright");
const { PNG } = require("playwright-core/lib/utilsBundle");
const JSZip = require("jszip");
const UTIF = require("utif2");
const { build, sha } = require("../updesk/build.cjs");
const { render, localFiles, out } = require("../vtable/run.cjs");
const colors = [
  [255, 0, 0, 255],
  [0, 255, 0, 128],
  [0, 0, 0, 0],
  [0, 0, 255, 255],
];
const expectedOnWhite = [
  [255, 0, 0],
  [127, 255, 127],
  [255, 255, 255],
  [0, 0, 255],
];

// An ordinary image and a three-IFD TIFF. The last IFD exceeds the supported
// side length by one pixel but has a valid, small single-row payload.
function encode(multi) {
  let offset = 2048;
  const parts = [];
  const ifds = [];
  const sizes = multi
    ? [
        [8, 4],
        [80, 40],
        [16385, 1],
      ]
    : [[80, 40]];
  for (const [w, h] of sizes) {
    const data = Buffer.alloc(w * h * 4);
    for (let i = 0; i < w * h; i++)
      data.set(
        w === 80 ? colors[Math.floor((i % w) / 20)] : [255, 255, 0, 255],
        4 * i,
      );
    parts.push(data);
    ifds.push({
      t256: [w],
      t257: [h],
      t258: [8, 8, 8, 8],
      t259: [1],
      t262: [2],
      t273: [offset],
      t277: [4],
      t278: [h],
      t279: [data.length],
      t284: [1],
      t338: [2],
    });
    offset += data.length;
  }
  const head = Buffer.alloc(2048);
  head.set(new Uint8Array(UTIF.encode(ifds)));
  return Buffer.concat([head, ...parts]);
}
const originals = {
  "word/media/alpha.tif": encode(false),
  "word/media/pages.tiff": encode(true),
};
const word = "word/document.xml";
async function fixture() {
  const zip = await JSZip.loadAsync(
    fs.readFileSync("tests/dw001-qa/layout/inputs/wrap.docx"),
  );
  const rels = "word/_rels/document.xml.rels";
  const types = "[Content_Types].xml";
  const put = (k, v) =>
    zip.file(k, v, {
      date: new Date("2026-01-01T00:00:00Z"),
      createFolders: false,
    });
  const xml = await zip.file(word).async("string");
  let i = 0;
  put(
    word,
    xml
      .replaceAll("609600", "1524000")
      .replaceAll("304800", "762000")
      .replaceAll("marker.png", () => (i++ === 0 ? "alpha.tif" : "pages.tiff"))
      .replace('r:embed="rImage"', 'r:embed="rAlpha"')
      .replace("仅改第一张图，保留对照图。", "TIFF 颜色及透明度")
      .replace(/<w:t>图旁观察文字.*?<\/w:t>/, "<w:t>四条色带</w:t>")
      .replace("此处是独立对照图。", "多页 TIFF"),
  );
  put(
    rels,
    (await zip.file(rels).async("string"))
      .replace("marker.png", "pages.tiff")
      .replace(
        "</Relationships>",
        '<Relationship Id="rAlpha" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/alpha.tif"/></Relationships>',
      ),
  );
  put(
    types,
    (await zip.file(types).async("string")).replace(
      "</Types>",
      '<Default Extension="tif" ContentType="image/tiff"/><Default Extension="tiff" ContentType="image/tiff"/></Types>',
    ),
  );
  zip.remove("word/media/marker.png");
  for (const [f, b] of Object.entries(originals)) put(f, b);
  return zip.generateAsync({ type: "nodebuffer" });
}
async function inspect(page, report) {
  report.images = await page.evaluate(async () => {
    const paper = document.querySelector(".doc-page");
    const origin = paper.getBoundingClientRect();
    const zoom = Number(getComputedStyle(paper.closest(".doc-zoom")).zoom);
    const images = [...paper.querySelectorAll("img")];
    await Promise.all(images.map((img) => img.decode()));
    return images.map((img) => {
      const rect = img.getBoundingClientRect();
      const canvas = document.createElement("canvas");
      canvas.width = img.naturalWidth;
      canvas.height = img.naturalHeight;
      const ctx = canvas.getContext("2d");
      ctx.drawImage(img, 0, 0);
      const samples = [1, 3, 5, 7].map((k) => [
        ...ctx.getImageData(
          Math.floor((k * canvas.width) / 8),
          Math.floor(canvas.height / 2),
          1,
          1,
        ).data,
      ]);
      return {
        size: [canvas.width, canvas.height],
        zoom,
        display: [rect.width / zoom, rect.height / zoom],
        box: [rect.x - origin.x, rect.y - origin.y, rect.width, rect.height],
        samples,
      };
    });
  });
  const png = PNG.sync.read(
    fs.readFileSync(out + "/" + report.name + "-paper.png"),
  );
  for (const im of report.images) {
    const [left, top, w, h] = im.box;
    im.visible = [1, 3, 5, 7].map((k) => {
      const off =
        4 *
        (Math.round(top + h / 2) * png.width + Math.round(left + (w * k) / 8));
      return [...png.data.subarray(off, off + 3)];
    });
  }
}
async function edit(page) {
  await page.locator(".doc-page > p").first().click();
  await page.keyboard.press("End");
  await page.keyboard.type("!");
}
// The desktop editor currently runs some parses on the main thread. Also
// exercise the worker path explicitly, without adding any mock canvas APIs.
async function checkWorker(browser) {
  const { outputFiles } = await require("esbuild").build({
    stdin: {
      contents: `import {tiffToDataUrlAsync, tiffDimsOk} from './src/packages/docx-engine/tiff'
      onmessage=async e=>postMessage({
        png:await tiffToDataUrlAsync(e.data),
        invalid:await tiffToDataUrlAsync(new Uint8Array(0)),
        limits:[[16384,1],[16385,1],[15000,10000],[15000,10001],[1,0],[1,1.5]].map(([w,h])=>tiffDimsOk(w,h)),
      })`,
      resolveDir: process.cwd(),
    },
    bundle: true,
    write: false,
    platform: "browser",
  });
  const page = await browser.newPage({ offline: true });
  try {
    const result = await page.evaluate(
      async ({ src, input }) => {
        const url = URL.createObjectURL(
          new Blob([src], { type: "text/javascript" }),
        );
        const worker = new Worker(url);
        try {
          return await new Promise((resolve, reject) => {
            const timeout = setTimeout(
              () => reject(Error("TIFF worker timed out")),
              5000,
            );
            worker.onmessage = (e) => {
              clearTimeout(timeout);
              resolve(e.data);
            };
            worker.onerror = (e) => {
              clearTimeout(timeout);
              reject(Error(e.message));
            };
            worker.postMessage(Uint8Array.from(input));
          });
        } finally {
          worker.terminate();
          URL.revokeObjectURL(url);
        }
      },
      {
        src: outputFiles[0].text,
        input: [...originals["word/media/pages.tiff"]],
      },
    );
    assert.deepEqual(result.limits, [true, false, true, false, false, false]);
    assert.equal(result.invalid, null);
    assert.match(result.png, /^data:image\/png;base64,/);
    const { width, height, data } = PNG.sync.read(
      Buffer.from(result.png.split(",")[1], "base64"),
    );
    assert.deepEqual([width, height], [80, 40]);
    for (let i = 0; i < 4; i++) {
      const pos = 4 * (10 + 20 * i);
      assert.deepEqual([...data.subarray(pos, pos + 4)], colors[i]);
    }
    return { width, height, limits: result.limits, pixels: sha(data) };
  } finally {
    await page.close();
  }
}
async function main() {
  console.log(out);
  const { files, meta } = await build();
  const local = await localFiles(files["index.html"]);
  const browser = await chromium.launch({ channel: "chrome", headless: true });
  const results = { rev: meta.rev, browser: browser.version(), cases: [] };
  const save = () =>
    fs.writeFileSync(out + "/tiff.json", JSON.stringify(results, null, 2));
  try {
    const bytes = await fixture();
    for (const key of ["first", "reopen"]) {
      const before =
        key === "first" ? bytes : fs.readFileSync(out + "/first.docx");
      const zip = await JSZip.loadAsync(before);
      const media = {};
      for (const [k, v] of Object.entries(originals)) {
        const raw = await zip.file(k).async("nodebuffer");
        assert(raw.equals(v));
        media[k] = sha(raw);
      }
      if (key === "reopen") {
        assert.notEqual(sha(before), sha(bytes));
        assert.match(await zip.file(word).async("string"), /透明度!/);
      }
      const entry = { key, input: sha(before), media };
      results.cases.push(entry);
      for (const side of ["up", "local"]) {
        const ours = side === "local";
        const r = await render(
          browser,
          ours ? local : files,
          ours,
          before,
          key,
          {
            ready: ".doc-page p",
            inspect: async (page, report) => {
              report.name = side + "-" + key;
              await inspect(page, report);
            },
            edit: ours && key === "first" ? edit : undefined,
          },
        );
        entry[side] = { images: r.images, ms: r.visibleMs };
        console.log(side, key, JSON.stringify(entry[side]));
        save();
      }
      for (const { images } of [entry.up, entry.local]) {
        assert.equal(images.length, 2);
        for (const im of images) {
          assert.deepEqual(im.size, [80, 40]);
          assert.deepEqual(im.samples, colors);
          assert.deepEqual(im.visible, expectedOnWhite);
          assert(
            Math.abs(im.display[0] - 160) < 0.1 &&
              Math.abs(im.display[1] - 80) < 0.1,
          );
        }
      }
      for (const [i, img] of entry.local.images.entries()) {
        const other = entry.up.images[i];
        assert.equal(img.zoom, other.zoom);
        assert(img.box.every((d, k) => Math.abs(d - other.box[k]) < 1));
      }
    }
    results.worker = await checkWorker(browser);
    save();
  } finally {
    await browser.close();
  }
}
main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
