// Offline, synthetic Office pictures. No COM, embedded objects or system file handlers.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const { gzipSync } = require("node:zlib");
const JSZip = require("jszip");
const { chromium } = require("playwright");
const { localFiles, render, out } = require("../vtable/run.cjs");
const { build, sha } = require("../updesk/build.cjs");
const cat = (...parts) => Buffer.concat(parts);
const words = (...args) => {
  const b = Buffer.alloc(args.length * 2);
  args.forEach((v, i) => b.writeUInt16LE(v & 65535, i * 2));
  return b;
};
const ints = (...args) => {
  const b = Buffer.alloc(args.length * 4);
  args.forEach((v, i) => b.writeUInt32LE(v >>> 0, i * 4));
  return b;
};
const blue = 0xd56b11,
  red = 0x2c2bd8;
function makeWmf() {
  const rec = (type, ...buffers) => {
    const body = cat(...buffers);
    return cat(ints(3 + body.length / 2), words(type), body);
  };
  const records = [
    rec(0x103, words(8)),
    rec(0x20b, words(0, 0)),
    rec(0x20c, words(900, 1800)),
    rec(0x2fa, words(0, 25, 0), ints(red)),
    rec(0x12d, words(0)),
    rec(0x2fc, words(0), ints(blue), words(0)),
    rec(0x12d, words(1)),
    rec(0x41b, words(740, 770, 160, 135)),
    rec(0x214, words(60, 180)),
    rec(0x213, words(770, 1670)),
    rec(
      0x2fb,
      words(-160, 0, 0, 0, 400),
      Buffer.alloc(8),
      Buffer.from("Arial"),
      Buffer.alloc(27),
    ),
    rec(0x12d, words(2)),
    rec(0x102, words(1)),
    rec(0x209, ints(0x101010)),
    rec(0x521, words(4), Buffer.from("WMF1"), words(100, 950)),
    rec(0),
  ];
  const p = cat(ints(0x9ac6cdd7), words(0, 0, 0, 1800, 900, 900), ints(0));
  let check = 0;
  for (let i = 0; i < p.length; i += 2) check ^= p.readUInt16LE(i);
  return cat(
    p,
    words(check),
    words(1, 9, 0x300),
    ints(9 + cat(...records).length / 2),
    words(3),
    ints(Math.max(...records.map((r) => r.length / 2))),
    words(0),
    ...records,
  );
}
function makeEmf() {
  const rec = (type, ...buffers) => {
    const body = cat(...buffers);
    return cat(ints(type, 8 + body.length), body);
  };
  const records = [
    rec(38, ints(1, 0, 18, 0, red)),
    rec(37, ints(1)),
    rec(39, ints(2, 0, blue, 0)),
    rec(37, ints(2)),
    rec(43, ints(110, 120, 610, 580)),
    rec(27, ints(144, 48)),
    rec(54, ints(1336, 616)),
    rec(
      82,
      ints(3, -100, 0, 0, 0, 400),
      Buffer.alloc(8),
      Buffer.from("Arial", "utf16le"),
      Buffer.alloc(54 + 228),
    ),
    rec(37, ints(3)),
    rec(18, ints(1)),
    rec(24, ints(0x101010)),
    rec(
      84,
      ints(
        740,
        35,
        1340,
        250,
        1,
        0x3f800000,
        0x3f800000,
        750,
        70,
        4,
        76,
        0,
        0,
        0,
        -1,
        -1,
        84,
      ),
      Buffer.from("EMF2", "utf16le"),
      ints(90, 90, 90, 90),
    ),
    rec(14, ints(0, 0, 20)),
  ];
  const size = 88 + cat(...records).length;
  return cat(
    rec(
      1,
      ints(
        0,
        0,
        1440,
        720,
        0,
        0,
        38100,
        19050,
        0x464d4520,
        0x10000,
        size,
        records.length + 1,
      ),
      words(4, 0),
      ints(0, 0, 0, 1920, 1080, 508, 286),
    ),
    ...records,
  );
}
const wmf = makeWmf(),
  emf = makeEmf();
const groups = [
  ["a.wmf", wmf],
  ["b.emf", emf],
  ["c.wmf", emf],
  ["d.wmf", gzipSync(wmf)],
];
const opt = { date: new Date("2025-01-01T00:00:00Z"), createFolders: false };
async function input() {
  const zip = await JSZip.loadAsync(
    fs.readFileSync("tests/dw001-qa/layout/inputs/wrap.docx"),
  );
  const xml = await zip.file("word/document.xml").async("string");
  const draw = xml.match(/<w:drawing>[\s\S]*?<\/w:drawing>/)[0];
  const body = groups
    .map(([name, data], i) => {
      zip.file("word/media/" + name, data, opt);
      return (
        "<w:p><w:r>" +
        draw
          .replace('id="1"', 'id="' + (i + 1) + '"')
          .replace("marker.png", name)
          .replace("rImage", "rPic" + i)
          .replaceAll("609600", String(280 * 9525))
          .replaceAll("304800", String(140 * 9525)) +
        "</w:r></w:p>"
      );
    })
    .join("");
  zip.file(
    "word/document.xml",
    xml.slice(0, xml.indexOf("<w:body>")) +
      "<w:body><w:p><w:r><w:t>Metafile test</w:t></w:r></w:p>" +
      body +
      "<w:p><w:r><w:t>End</w:t></w:r></w:p>" +
      xml.slice(xml.indexOf("<w:sectPr")),
    opt,
  );
  const rel = "word/_rels/document.xml.rels";
  zip.file(
    rel,
    (await zip.file(rel).async("string")).replace(
      "</Relationships>",
      groups
        .map(
          ([name], i) =>
            '<Relationship Id="rPic' +
            i +
            '" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/' +
            name +
            '"/>',
        )
        .join("") + "</Relationships>",
    ),
    opt,
  );
  zip.file(
    "[Content_Types].xml",
    (await zip.file("[Content_Types].xml").async("string")).replace(
      "</Types>",
      '<Default Extension="emf" ContentType="image/x-emf"/><Default Extension="wmf" ContentType="image/x-wmf"/></Types>',
    ),
    opt,
  );
  return zip.generateAsync({ type: "nodebuffer" });
}
async function inspect(page, report, side, key) {
  report.pics = await page.evaluate(async () => {
    const imgs = [...document.querySelectorAll(".doc-page img")];
    await Promise.all(imgs.map((i) => i.decode()));
    return imgs.map((im) => {
      const c = document.createElement("canvas");
      c.width = 280;
      c.height = 140;
      const ctx = c.getContext("2d");
      ctx.drawImage(im, 0, 0, 280, 140);
      const px = ctx.getImageData(0, 0, 280, 140).data;
      let blue = 0,
        red = 0,
        black = 0;
      for (let i = 0; i < px.length; i += 4) {
        if (px[i + 3] < 180) continue;
        if (px[i + 2] > 160 && px[i] < 80) blue++;
        if (px[i] > 140 && px[i + 2] < 100) red++;
        if (px[i] < 80 && px[i + 1] < 80 && px[i + 2] < 80) black++;
      }
      return {
        natural: [im.naturalWidth, im.naturalHeight],
        data: im.src,
        blue,
        red,
        black,
      };
    });
  });
  report.zoom = {};
  for (const pct of [100, 150]) {
    await page.evaluate((v) => {
      const s = document.querySelector("input.zoom-slider");
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        "value",
      ).set.call(s, String(v));
      s.dispatchEvent(new Event("input", { bubbles: true }));
    }, pct);
    await page.waitForTimeout(330);
    report.zoom[pct] = await page.evaluate(() => {
      const paper = document.querySelector(".doc-page").getBoundingClientRect();
      return [...document.querySelectorAll(".doc-page img")].map((im) => {
        const r = im.getBoundingClientRect();
        return [r.x - paper.x, r.y - paper.y, r.width, r.height];
      });
    });
    await page
      .locator(".doc-page")
      .first()
      .screenshot({ path: out + "/" + side + "-" + key + "-" + pct + ".png" });
  }
  report.pics.forEach(({ data }, i) => {
    assert(data.startsWith("data:image/png;base64,"));
    const bytes = Buffer.from(data.split(",")[1], "base64");
    fs.writeFileSync(out + "/" + side + "-" + key + "-" + i + ".png", bytes);
    report.pics[i].data = sha(bytes);
  });
}
async function main() {
  console.log(out);
  const { meta, files } = await build(),
    own = await localFiles(files["index.html"]),
    bytes = await input();
  const results = {
    rev: meta.rev,
    source: sha(bytes),
    original: groups.map(([name, b]) => [name, sha(b)]),
  };
  fs.writeFileSync(out + "/input.docx", bytes);
  const browser = await chromium.launch({
    channel: "chrome",
    headless: true,
    args: ["--disable-gpu"],
  });
  try {
    for (const key of ["open", "reopened"]) {
      const b = key === "open" ? bytes : fs.readFileSync(out + "/open.docx");
      if (key === "reopened") {
        const zip = await JSZip.loadAsync(b);
        for (const [name, data] of groups)
          assert.deepEqual(
            await zip.file("word/media/" + name).async("nodebuffer"),
            data,
          );
        assert.match(
          await zip.file("word/document.xml").async("string"),
          /test-edited/,
        );
        results.saved = sha(b);
      }
      for (const side of ["up", "local"]) {
        const local = side === "local";
        const edit =
          local && key === "open"
            ? async (page) => {
                await page.locator(".doc-page > p").first().click();
                await page.keyboard.press("End");
                await page.keyboard.type("-edited");
              }
            : undefined;
        const r = await render(browser, local ? own : files, local, b, key, {
          ready: ".doc-page > p",
          edit,
          inspect: (page, report) => inspect(page, report, side, key),
        });
        results[side + key] = { pics: r.pics, zoom: r.zoom, ms: r.visibleMs };
        console.log(
          side,
          key,
          r.pics.map((p) => [p.natural, p.blue, p.red, p.black]),
          r.zoom,
        );
      }
    }
    for (const key of ["open", "reopened"]) {
      const ref = results["up" + key],
        actual = results["local" + key];
      assert.equal(ref.pics.length, groups.length);
      assert.deepEqual(actual.pics, ref.pics);
      assert.deepEqual(actual.pics[0], actual.pics[3]);
      assert.deepEqual(actual.pics[1], actual.pics[2]);
      for (const pic of actual.pics)
        assert(
          pic.blue > 1000 &&
            pic.red > 100 &&
            pic.black > 10 &&
            Math.max(...pic.natural) <= 2048,
        );
      for (const pct of [100, 150])
        for (const [i, box] of actual.zoom[pct].entries()) {
          assert.deepEqual(box.slice(2), [
            (280 * pct) / 100,
            (140 * pct) / 100,
          ]);
          assert(box.every((x, j) => Math.abs(x - ref.zoom[pct][i][j]) < 2));
        }
    }
    assert.deepEqual(results.localopen.pics, results.localreopened.pics);
  } finally {
    fs.writeFileSync(out + "/vector.json", JSON.stringify(results, null, 2));
    await browser.close();
  }
}
main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
