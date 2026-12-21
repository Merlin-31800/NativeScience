// Run from an isolated DW-001 worktree with the private desktop guard and pinned sources.
const fs = require("node:fs"),
  path = require("node:path"),
  assert = require("node:assert/strict");
const { compileFunction } = require("node:vm");
const { createRequire } = require("node:module");
const { sha } = require("../updesk/build.cjs");
const root = path.resolve(__dirname, "../../../..");
const extra = new Map();
const hashes = {
  format: "45330dd2c660528254bdf29460172bdc8f6affa93eed41db37afa80f9cfccbdf",
  wrap: "5f8e3ef653350c63288152e488f17ffcd819940b7f845629be5057027d8dd013",
  adjacent: "b555eb63a377cbb334998c4f736ff529545f1194449833f88e5f490e118ba34e",
  gap: "bc7fdc33cb52b392519553f2be6a274e44c59efcdcf6ea7488f53ea9fc7faf46",
};
function helper(name, hash, transform) {
  const file = path.resolve(__dirname, "..", name, "run.cjs");
  const code = fs.readFileSync(file, "utf8");
  assert.equal(sha(code), hash);
  return compileFunction(transform(code), [
    "require",
    "__dirname",
    "__filename",
    "measure",
  ])(createRequire(file), path.dirname(file), file, measure);
}
async function measure() {
  const page = document.querySelector(".doc-page[contenteditable=true]");
  const scroll = page.closest(".editor-scroll");
  await document.fonts.ready;
  await Promise.all(
    [...page.querySelectorAll("img")].map((e) => e.decode().catch(() => {})),
  );
  await new Promise((done) =>
    requestAnimationFrame(() => requestAnimationFrame(() => done())),
  );
  const rect = page.getBoundingClientRect();
  const rel = (r) => [r.x - rect.x, r.y - rect.y, r.width, r.height];
  // A collapsed gap cursor at the start of an atom-only document is not a
  // paper block. Compare its presence separately from painted block geometry.
  const children = [...page.children];
  const cursors = children.filter(el => {
    const r = el.getBoundingClientRect();
    return el.matches(".ProseMirror-gapcursor.ProseMirror-widget") &&
      !el.textContent && !r.height && !r.width;
  });
  const layout = children.filter(el=>!cursors.includes(el)).map((el) => ({
    tag: el.tagName,
    rect: rel(el.getBoundingClientRect()),
    text: el.innerText,
    cls: el.className,
  }));
  // A separator after an inline atom is a source-less cursor sentinel.
  // Never filter a broken image, or a separator with painted area or a source.
  const images = [...page.querySelectorAll("img")];
  const separators = images.filter(el => {
    const r = el.getBoundingClientRect();
    return el.matches(".ProseMirror-separator:not([src]):not([srcset])") &&
      !el.currentSrc && r.width === 0 && r.height === 0;
  });
  const pics = images.filter(el => !separators.includes(el)).map((img) => ({
    rect: rel(img.getBoundingClientRect()),
    size: [img.naturalWidth, img.naturalHeight],
  }));
  const runs = [];
  const glyphs = [];
  const walker = document.createTreeWalker(page, NodeFilter.SHOW_TEXT);
  const range = document.createRange();
  while (walker.nextNode()) {
    const n = walker.currentNode;
    if (!n.nodeValue.trim()) continue;
    range.selectNodeContents(n);
    const rects = [...range.getClientRects()].map(rel);
    if (!rects.length) continue;
    const css = getComputedStyle(n.parentElement);
    runs.push({
      text: n.nodeValue,
      rects,
      style: [
        css.fontFamily,
        css.fontSize,
        css.fontWeight,
        css.fontStyle,
        css.color,
      ],
    });
    // Decoration boundaries differ between engines. Align by Unicode
    // code point so a split font run does not shift every later comparison.
    const control = n.parentElement.closest(".doc-move-handle,.doc-formula-edit");
    const hiddenControl = control && getComputedStyle(control).opacity === "0"
      ? control.className : null;
    let pos = 0;
    for (const ch of n.nodeValue) {
      range.setStart(n, pos);
      pos += ch.length;
      range.setEnd(n, pos);
      if (ch.trim()) glyphs.push({
        text: ch, hiddenControl, rects: [...range.getClientRects()].map(rel), style: runs.at(-1).style
      });
    }
  }
  const items = (selector) => [...document.querySelectorAll(selector)].map(el => ({
    text: el.textContent, rect: rel(el.getBoundingClientRect()),
  }));
  return {
    glyphs,
    gapCursors: cursors.length,
    separators: separators.length,
    tocPages: items(".doc-toc-page"),
    tocTitles: items(".doc-toc-title"),
    formulas: items(".doc-page math"),
    heads: items(".page-hf-header .page-hf-para"),
    feet: items(".page-hf-footer .page-hf-para"),
    marks: items(".page-hf-float-img"),
    objectViewBox: CSS.supports("object-view-box", "inset(50%)"),
    agent: navigator.userAgent,
    viewport: [innerWidth, innerHeight, devicePixelRatio],
    zoom: getComputedStyle(page.closest(".doc-zoom")).zoom,
    origin: [rect.x, rect.y],
    size: [rect.width, rect.height],
    area: scroll?.getBoundingClientRect().toJSON(),
    text: page.innerText,
    layout,
    runs,
    pics,
    scroll: [scroll?.scrollLeft, scroll?.scrollTop, scroll?.scrollHeight],
  };
}
async function reset() {
  const slider = document.querySelector("input.zoom-slider");
  const original = document.querySelector(".zoom-value").innerText;
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(
    slider,
    "100",
  );
  slider.dispatchEvent(new Event("input", { bubbles: true }));
  await new Promise((r) => setTimeout(r, 440));
  const scroll = document
    .querySelector(".doc-page[contenteditable=true]")
    .closest(".editor-scroll");
  scroll.scrollTo(0, 0);
  if (document.querySelector(".zoom-value").innerText.trim() !== "100%")
    throw Error("Zoom did not reach 100%");
  return original;
}
async function scrollPaper(top) {
  const el = document.querySelector(".doc-page[contenteditable=true]");
  const scroller = el.closest(".editor-scroll");
  scroller.scrollTo({top, behavior: "instant"});
  await new Promise(r => setTimeout(r, 300));
  const b = el.getBoundingClientRect();
  return { origin: [b.x,b.y], top: scroller.scrollTop, viewport: scroller.getBoundingClientRect().toJSON() };
}

async function local(name, followUp) {
  const input = fs.readFileSync(
    extra.get(name) ?? path.resolve(__dirname, "../../layout/inputs/" + name + ".docx"),
  );
  assert.equal(sha(input), hashes[name]);
  const { copyBundle, launch } = helper(
    "desktop",
    "cb806b07571fcad747f5f952ab7629d7220a248ee7e1b009e282af3900150376",
    (s) =>
      s.slice(0, s.indexOf("async function verifyDocx")) +
      "return {copyBundle,launch}",
  );
  const folder = fs.mkdtempSync(path.join(root, ".tmp/dw001-loopback-"));
  console.log(name, folder);
  for (const d of ["workspace", "home", "profile"])
    fs.mkdirSync(path.join(folder, d));
  const file = path.join(folder, "workspace", "size.docx");
  fs.writeFileSync(file, input, { flag: "wx" });
  copyBundle(folder, true);
  const ui = path.join(folder, "build", "p7ui.cjs");
  const code = fs.readFileSync(ui, "utf8");
  assert(
    code.includes("  const start=performance.now()") &&
      code.includes("  const cold=await record('reopened')"),
  );
  fs.writeFileSync(
    ui,
    code
      .replace(
        "  const start=performance.now()",
        `  await click(id('pane-zoom'));await wait(650)
  const start=performance.now()`,
      )
      .replace(
        "  const cold=await record('reopened')",
        `
  await wait(850)
  const originalZoom=await read(${JSON.stringify("(" + reset.toString() + ")()")})
  const geometry=await read(${JSON.stringify("(" + measure.toString() + ")()")})
  fs.writeFileSync(p.join(root,'local.json'),JSON.stringify({...geometry,originalZoom},null,2))
  await wait(180)
  ${name === "xvector" ? `const tail=await read(${JSON.stringify('('+scrollPaper.toString()+')(310)')})
  await shot('tail')
  fs.writeFileSync(p.join(root,'tail.json'),JSON.stringify(tail))
  await read(${JSON.stringify('('+scrollPaper.toString()+')(0)')})` : ""}
  const cold=await record('reopened');
  await ${followUp ? '(' + followUp.toString() + ')()' : 'Promise.resolve()'};`,
      ),
  );
  const pass = await launch(folder, true);
  assert.equal(pass.cold.hash, hashes[name]);
  assert(fs.readFileSync(file).equals(input));
  console.log(
    "local",
    JSON.parse(fs.readFileSync(path.join(folder, "local.json"))).zoom,
  );
  return folder;
}

async function upstream() {
  const driver = helper(
    "updesk",
    "1d84ea7bf5f1ffdb044a8e7d68cd1533e6dbe4ed3710dbaa181362a652ecb022",
    (s) => {
      const start = s.indexOf("      if(selection){");
      const end = s.indexOf("    } finally{", start);
      assert(start > 0 && end > start);
      return (
        s
          .slice(0, start)
          .replace("width:1440,height:960", "width:1440,height:900") +
        `      await page.waitForTimeout(850)
      const originalZoom = await page.evaluate(${reset.toString()})
      const geometry=await page.evaluate(measure)
      if(name === "xvector"){
        geometry.tail = await page.evaluate(${scrollPaper.toString()},310)
        await page.screenshot({path:path.join(out,"tail.png")})
        await page.evaluate(${scrollPaper.toString()},0)
      }
      await page.waitForTimeout(180)
      const ui=await page.evaluate(()=>window.fixture)
      assert.deepEqual(ui.saves,[])
      assert.deepEqual(ui.turns,[])
      assert.deepEqual(errors,[])
      assert.deepEqual(unhandled,[])
      return {...geometry,originalZoom,out}
    ` +
        s.slice(end, s.indexOf("module.exports={createDriver}")) +
        "return createDriver"
      );
    },
  );
  return await driver();
}
// Only compare pixels inside the paper, with no resampling. Report differences
// independently of the positional checks because Chromium builds rasterize differently.
async function compare(name, folder, ours, up) {
  const { createCanvas, loadImage } = require("@napi-rs/canvas");
  const rel = path.relative(root, folder);
  const problems = [];
  const check = (ok, msg) => {
    if (!ok) problems.push(msg);
  };
  const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  const sides = [up, ours];
  const pages = await Promise.all(
    ["up.png", "reopened.png"].map((f) => loadImage(path.join(folder, f))),
  );
  if (name === "pages" || name === "edited") {
    for (const side of sides) {
      const edit = name === "edited" ? "EDIT-" : "";
      assert.deepEqual(side.heads.map(h=>h.text), ["HEAD-A1",edit+"HEAD-EVEN2","HEAD-B7",edit+"HEAD-EVEN8"]);
      assert.deepEqual(side.feet.map(h=>h.text), ["PAGE-A1","PAGE-EVEN2","PAGE-B7",edit+"PAGE-EVEN8"]);
      assert.equal(side.marks.length, 4);
      assert(side.marks.every(h=>h.text==="DRAFT" && h.rect[2]>0));
    }
    // The 6 inch paper is narrower than the standard portrait fixtures.
    // Capture the full application frames and measure all four pages in the DOM.
    const deltas = {};
    for (const key of ["heads","feet","marks","layout"]) {
      assert.equal(ours[key].length,up[key].length);
      deltas[key] = ours[key].map((item,i)=>item.rect.map((x,k)=>x-up[key][i].rect[k]));
    }
    check(ours.text===up.text, "Page text differs");
    const report = {name,folder:rel,input:hashes[name],build:sha(fs.readFileSync(path.join(folder,"inputs.json"))),deltas,problems};
    fs.writeFileSync(path.join(folder,"comparison.json"),JSON.stringify(report,null,2));
    console.log(report);
    if(problems.length) process.exitCode=1;
    return;
  }
  if (name === "math") {
    for(const side of sides) {
      assert.equal(side.formulas.length,9);
      assert.match(side.formulas[2].text,/ℝ.*ℬ.*ℌ/);
      assert(side.formulas.every(f=>f.rect[2]>0 && f.rect[3]>0));
    }
    assert.deepEqual(ours.formulas.map(f=>f.text),up.formulas.map(f=>f.text));
    check(ours.formulas.every((f,i)=>f.rect.every((n,k)=>Math.abs(n-up.formulas[i].rect[k])<=1)),
      "Formula bounding box exceeds 1px");
  }
  if (name === "toc") {
    for (const key of ["tocTitles","tocPages"]) {
      assert.equal(up[key].length,9);
      assert.deepEqual(ours[key].map(r=>r.text),up[key].map(r=>r.text));
      check(ours[key].every((r,i)=>r.rect[2] > 0 && r.rect[3] > 0 &&
        r.rect.every((n,k)=>Math.abs(n-up[key][i].rect[k])<=1)), "TOC alignment exceeds 1px");
    }
  }
  if (name === "xmt" || name === "xeq") {
    check(ours.formulas.length > 0, "Missing legacy equations");
    check(eq(ours.formulas.map(f => f.text), up.formulas.map(f => f.text)), "Legacy equation content differs");
    check(ours.formulas.every((f, i) => f.rect[2] > 0 && f.rect[3] > 0 &&
      f.rect.every((n, k) => Math.abs(n - up.formulas[i]?.rect[k]) <= 1)), "Legacy equation geometry differs");
  }
  const width = Math.floor(Math.min(...sides.map((s) => s.size[0])));
  const firstHeight = Math.floor(
    Math.min(...sides.map((s) => s.area.bottom - s.origin[1] - 4)),
  );
  assert(width > 650 && firstHeight > 460, "visible paper area");
  const tails = [];
  let height = firstHeight;
  if (name === "xvector") {
    ours.tail = JSON.parse(fs.readFileSync(path.join(folder,"tail.json"), "utf8"));
    fs.copyFileSync(path.join(up.out,"tail.png"),path.join(folder,"up-tail.png"));
    for (const [i, side] of sides.entries()) {
      const t = side.tail;
      assert.equal(t.top,310);
      assert.equal(side.pics.length,4);
      assert(Math.abs(side.origin[1] - t.origin[1] - t.top) < 0.1);
      assert(t.origin[1]+firstHeight >= t.viewport.top && t.origin[0] === side.origin[0]);
      tails.push(await loadImage(path.join(folder,i ? "tail.png" : "up-tail.png")));
    }
    height = Math.floor(Math.min(...sides.map(s => s.tail.viewport.bottom-s.tail.origin[1]-4)));
    assert(height > firstHeight);
  }
  const gap = 12;
  const canvas = createCanvas(width * 2 + gap, height + 42);
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#e7ebf2";
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.fillStyle = "#162d4b";
  ctx.font = "bold 17px Arial";
  const crops = sides.map((s, i) => {
    const [x, y] = s.origin.map(Math.round);
    const dx = i * (width + gap);
    assert.deepEqual(s.viewport, [1440, 900, 1]);
    assert.equal(Number(s.zoom), 1);
    assert.equal(pages[i].width, 1440);
    assert.equal(pages[i].height, 900);
    assert(s.area.left <= x && s.area.right >= x + width && s.area.top <= y);
    check(
      s.layout.every((n) => n.rect[1] + n.rect[3] <= height),
      "Content outside screenshot",
    );
    check(
      s.pics.every((p) => p.size[0] > 0 && p.size[1] > 0),
      "Undecoded image",
    );
    ctx.fillText(
      (i ? "Native Science / Electron" : "GenOffice / Docs") +
        "     " +
        name +
        ".docx     100%",
      dx + 12,
      27,
    );
    ctx.drawImage(pages[i], x, y, width, firstHeight, dx, 42, width, firstHeight);
    if (tails.length) {
      const h = height - firstHeight;
      ctx.drawImage(tails[i], x, Math.round(s.tail.origin[1])+firstHeight, width, h,
        dx, 42+firstHeight, width, h);
    }
    return ctx.getImageData(dx, 42, width, height).data;
  });
  const pixels = [0, 0];
  let changed = 0;
  for (let i = 0; i < crops[0].length; i += 4) {
    let different = false;
    for (let j = 0; j < 2; j++)
      if (Math.min(crops[j][i], crops[j][i + 1], crops[j][i + 2]) < 192)
        pixels[j]++;
    for (let k = i; k < i + 3; k++)
      if (crops[0][k] !== crops[1][k]) different = true;
    if (different) changed++;
  }
  check(
    pixels.every((n) => n > 400),
    "No visible content",
  );
  const diff = (a, b) => a.map((v, i) => v - b[i]);
  const max = (rows, k) => Math.max(0, ...rows.map((r) => Math.abs(r[k])));
  check(ours.gapCursors === up.gapCursors, "Gap cursor count differs");
  check(ours.separators === up.separators, "Cursor separator count differs");
  check(eq(ours.size, up.size), "Page sizes differ");
  check(ours.text === up.text && ours.text.trim(), "Visible text differs");
  check(
    eq(
      ours.layout.map((b) => b.tag),
      up.layout.map((b) => b.tag),
    ),
    "Block order differs",
  );
  check(
    eq(
      ours.pics.map((p) => p.size),
      up.pics.map((p) => p.size),
    ),
    "Natural image sizes differ",
  );
  check(name !== "wrap" || ours.pics.length === 2, "Expected two images");
  check(
    eq(
      ours.glyphs.map((r) => [r.text, r.hiddenControl, r.rects.length, r.style.slice(1)]),
      up.glyphs.map((r) => [r.text, r.hiddenControl, r.rects.length, r.style.slice(1)]),
    ),
    "Glyphs, line count, size, weight, style or color differ",
  );
  const shifts = (a, b) =>
    a.flatMap((row, i) => (b[i] ? [diff(row.rect, b[i].rect)] : []));
  const blocks = shifts(ours.layout, up.layout);
  const images = shifts(ours.pics, up.pics);
  const measured = ours.glyphs.flatMap((r, i) =>
    r.rects.flatMap((a, j) => {
      const b = up.glyphs[i]?.rects[j];
      if (!b) return [];
      const [x, y, w, h] = diff(a, b);
      return [{ delta: [x, y + h / 2, w, h], hidden: r.hiddenControl }];
    }),
  );
  // A transparent hover control has no ink on paper. Report its own
  // geometry and require both sides to agree that it is hidden.
  const controls = measured.filter(m => m.hidden);
  const lines = measured.filter(m => !m.hidden).map(m => m.delta);
  const offsets = lines[0]?.map((_, k) => max(lines, k));
  check(lines.length > 0, "No glyphs measured");
  // The 1 CSS px positional probe is deliberately distinct from exact parity.
  check(
    images.every(
      (d) =>
        Math.abs(d[0]) < 1 && Math.abs(d[1]) < 1 && d[2] === 0 && d[3] === 0,
    ),
    "Picture movement or resizing",
  );
  check(
    blocks.every((d) => d.every((x) => Math.abs(x) <= 1)),
    "Block geometry exceeds 1px",
  );
  check(
    lines.every((d) => d.slice(0, 3).every((x) => Math.abs(x) <= 1)),
    "Text position or width exceeds 1px",
  );
  // In format.docx, both Chinese headings are bold. Measure darkness inside
  // the actual first two title run boxes to catch a weight fallback even if
  // CSS font-weight and the measured width both match.
  const titleInk = [];
  if (name === "format") {
    for (const i of [0, 2]) {
      const black = sides.map((s, j) => {
        assert.equal(s.runs[i].text, "方法");
        const [x, y, w, h] = s.runs[i].rects[0];
        const source = createCanvas(...s.viewport.slice(0, 2)).getContext("2d");
        source.drawImage(pages[j], 0, 0);
        const data = source.getImageData(
          Math.round(x + s.origin[0]),
          Math.round(y + s.origin[1]),
          Math.round(w),
          Math.round(h),
        ).data;
        let ink = 0;
        for (let p = 0; p < data.length; p += 4)
          ink += 1 - (data[p] + data[p + 1] + data[p + 2]) / 765;
        return Math.round(ink);
      });
      titleInk.push(black);
      // Diagnostic, not a product tolerance. A large difference requires review.
      check(
        black[0] > 0 && Math.abs(black[1] / black[0] - 1) <= 0.25,
        "Large title ink difference at run " + i,
      );
    }
  }
  const report = {
    name,
    titleInk,
    tocCounts: sides.map(s=>s.tocPages.length),
    cursorCounts: sides.map(s=>s.gapCursors),
    separatorCounts: sides.map(s => s.separators),
    firstHeight,
    formulaCounts: sides.map(s => s.formulas.length),
    folder: rel,
    input: hashes[name],
    build: sha(fs.readFileSync(path.join(folder, "inputs.json"))),
    versions: sides.map((s) => s.agent),
    originalZoom: sides.map((s) => s.originalZoom),
    zoom: 100,
    upstreamSource: up.out,
    blocks,
    images,
    hiddenControlDeltas: controls,
    measuredGlyphBoxes: lines.length,
    maxTextDeltaXCenterYWidthHeight: offsets,
    fontStackDifferences: ours.glyphs.filter(
      (r, i) => r.style[0] !== up.glyphs[i]?.style[0],
    ).length,
    width,
    height,
    pixels,
    changed,
    problems,
  };
  fs.writeFileSync(
    path.join(folder, "paper.png"),
    canvas.toBuffer("image/png"),
  );
  fs.writeFileSync(
    path.join(folder, "comparison.json"),
    JSON.stringify(report, null, 2),
  );
  console.log(report);
  if (problems.length) process.exitCode = 1;
}
async function main(names) {
  assert(names.length, "Pass one or more of format, wrap, adjacent, gap");
  const folders = [];
  let manifest;
  for (const arg of names) {
    const [name, file] = arg.split("=");
    if (file) {
      if (/^x[a-z0-9]+$/.test(name)) {
        // Synthetic DOCX from the paired renderer, never the user's library.
        assert(/^vtable\/run-[a-zA-Z0-9]+\/[a-zA-Z0-9_-]+\.docx$/.test(file));
        const base = fs.realpathSync(path.resolve(root, ".tmp", "vtable"));
        const src = fs.realpathSync(path.resolve(root, ".tmp", file));
        assert(src.startsWith(base + path.sep));
        assert(fs.statSync(src).size <= 16 * 1024 * 1024);
        extra.set(name, src);
      } else {
        assert(["math","mixed","pages","edited","toc"].includes(name));
        assert(/^(vmath|vpage|vpics|vtoc)\/run-[a-zA-Z0-9]+\/(input|working|mixed)\.docx$/.test(file));
        extra.set(name, path.resolve(root,".tmp",file));
      }
      hashes[name] = sha(fs.readFileSync(extra.get(name)));
    }
    assert(Object.hasOwn(hashes, name));
    const folder = await local(name);
    const digest = sha(fs.readFileSync(path.join(folder, "inputs.json")));
    if (manifest)
      assert.equal(
        digest,
        manifest,
        "integration/out changed during comparison",
      );
    manifest = digest;
    folders.push([name, folder]);
  }
  const driver = await upstream();
  try {
    for (const [name, folder] of folders) {
      const before = fs.readFileSync(path.join(folder, "workspace/size.docx"));
      assert.equal(sha(before), hashes[name]);
      const up = await driver.run({ name, before });
      fs.writeFileSync(
        path.join(folder, "up.json"),
        JSON.stringify(up, null, 2),
      );
      fs.copyFileSync(
        path.join(up.out, "screen.png"),
        path.join(folder, "up.png"),
      );
      const ours = JSON.parse(fs.readFileSync(path.join(folder, "local.json")));
      await compare(name, folder, ours, up);
    }
  } finally {
    await driver.close();
  }
}
// An offline test extension can exercise the same desktop guard after open.
async function checkCachedToc(dir, followUp) {
  assert(/^run-[a-zA-Z0-9]+$/.test(dir));
  const base = fs.realpathSync(path.resolve(root,".tmp","xtocjump"));
  const src = fs.realpathSync(path.resolve(base,dir,"cached.docx"));
  assert(src.startsWith(base + path.sep));
  const expected = JSON.parse(fs.readFileSync(path.join(base,dir,"report.json"),"utf8"));
  assert.equal(sha(fs.readFileSync(src)),expected.sha256);
  hashes.tocjump = expected.sha256;
  extra.set("tocjump",src);
  return local("tocjump",followUp);
}
module.exports = { checkCachedToc };
if (require.main === module) main(process.argv.slice(2)).catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
