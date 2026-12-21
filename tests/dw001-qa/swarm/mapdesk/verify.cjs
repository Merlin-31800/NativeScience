const fs = require("node:fs");
const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const { DOMParser } = require("@xmldom/xmldom");
const { chromium } = require("playwright");
const hash = (b) => createHash("sha256").update(b).digest("hex");
exports.validate = async function (prefix, dims, browser) {
  const svg = fs.readFileSync(prefix + ".svg"),
    png = fs.readFileSync(prefix + ".png");
  const doc = new DOMParser({
    onError: (level, msg) => {
      throw Error(msg);
    },
  }).parseFromString(svg.toString(), "image/svg+xml");
  const top = doc.documentElement;
  assert.equal(top.localName, "svg");
  assert.deepEqual(
    [+top.getAttribute("width"), +top.getAttribute("height")],
    dims,
  );
  const nodes = Array.from(doc.getElementsByTagName("*"));
  const exports = (k) =>
    nodes.filter((n) => n.getAttribute("data-export") === k);
  assert(
    !nodes.some((n) =>
      ["script", "image", "foreignObject"].includes(n.localName),
    ),
  );
  assert.equal(exports("edge").length, 4);
  assert.equal(exports("toggle").length, 3);
  assert.deepEqual(
    exports("badge-text").map((n) => n.textContent),
    ["0"],
  );
  assert.deepEqual(
    exports("root-text").map((n) => n.textContent),
    ["反应时间"],
  );
  assert.deepEqual(
    exports("node-text")
      .map((n) => n.textContent)
      .sort(),
    ["24", "单位 ms", "数值", "时间量"].sort(),
  );
  assert.equal(exports("root-box")[0].getAttribute("fill"), "#e8663f");
  assert.equal(exports("badge")[0].getAttribute("fill"), "#0f7fff");
  const b =
    browser || (await chromium.launch({ channel: "chrome", headless: true }));
  try {
    const page = await b.newPage({ offline: true });
    const image = await page.evaluate(async (base64) => {
      const img = new Image();
      img.src = "data:image/png;base64," + base64;
      await img.decode();
      const c = document.createElement("canvas");
      c.width = img.width;
      c.height = img.height;
      const ctx = c.getContext("2d");
      ctx.drawImage(img, 0, 0);
      const bytes = ctx.getImageData(0, 0, c.width, c.height).data;
      let root = 0,
        badge = 0,
        ink = 0;
      for (let i = 0; i < bytes.length; i += 4) {
        const rgb = bytes[i] * 65536 + bytes[i + 1] * 256 + bytes[i + 2];
        if (rgb === 0xe8663f) root++;
        if (rgb === 0x0f7fff) badge++;
        if (rgb === 0x242424) ink++;
        if (bytes[i + 3] !== 255) throw Error("transparent background");
      }
      return { dims: [c.width, c.height], root, badge, ink };
    }, png.toString("base64"));
    await page.close();
    assert.deepEqual(
      image.dims,
      dims.map((x) => x * 2),
    );
    assert(
      image.root > 9000 && image.badge > 500 && image.ink > 10,
      JSON.stringify(image),
    );
    return { svg: hash(svg), png: hash(png), image, dims };
  } finally {
    if (!browser) await b.close();
  }
};
