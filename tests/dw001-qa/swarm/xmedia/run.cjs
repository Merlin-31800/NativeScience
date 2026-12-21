// Candidate 11. Both renderers open the very same synthetic DOCX. The only
// test hook exposes their existing tool entry, never an app/provider credential.
const fs = require("node:fs");
const assert = require("node:assert/strict");
const JSZip = require("jszip");
const { chromium } = require("playwright");
const { build, sha } = require("../updesk/build.cjs");
const { localFiles, render, out } = require("../vtable/run.cjs");
const [test] = require("../mediadesk/cases.cjs");
const { analyzeMedia } = require("../mediadesk/provider.cjs");

async function fixture() {
  const z = new JSZip();
  const rel = "http://schemas.openxmlformats.org/package/2006/relationships";
  const types = "http://schemas.openxmlformats.org/package/2006/content-types";
  const office =
    "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
  z.file(
    "[Content_Types].xml",
    '<Types xmlns="' +
      types +
      '"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>',
  );
  z.file(
    "_rels/.rels",
    '<Relationships xmlns="' +
      rel +
      '"><Relationship Id="rId1" Type="' +
      office +
      '/officeDocument" Target="word/document.xml"/></Relationships>',
  );
  z.file(
    "word/_rels/document.xml.rels",
    '<Relationships xmlns="' + rel + '"></Relationships>',
  );
  z.file(
    "word/document.xml",
    '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>' +
      ["left", "middle", "right"]
        .map((s) => "<w:p><w:r><w:t>" + s + "</w:t></w:r></w:p>")
        .join("") +
      '<w:sectPr><w:pgSz w:w="11906" w:h="16838"/></w:sectPr></w:body></w:document>',
  );
  const pair = await JSZip.loadAsync(
    await test.seed(await z.generateAsync({ type: "nodebuffer" })),
  );
  pair.forEach((_, e) => {
    e.date = new Date("2020-01-01T00:00:00Z");
  });
  return pair.generateAsync({ type: "nodebuffer" });
}

async function exercise({ local, args, expected }) {
  const el = document.querySelector(".doc-page[contenteditable=true]");
  const editor = el.editor;
  const before = editor.state.doc;
  const hash = async (data) =>
    Array.from(
      new Uint8Array(await crypto.subtle.digest("SHA-256", data)),
      (b) => b.toString(16).padStart(2, "0"),
    ).join("");
  const pictureHash = async (src) => {
    if (!/^data:image\/png;base64,[A-Za-z0-9+/]+=*$/.test(src))
      throw Error("not an inline PNG");
    return hash(
      Uint8Array.from(atob(src.split(",")[1]), (c) => c.charCodeAt(0)),
    );
  };
  const images = [...el.querySelectorAll("img.doc-inline-img")];
  const displayed = await Promise.all(
    images.map(async (img) => {
      await img.decode();
      const { x, y, width, height } = img.getBoundingClientRect();
      return { hash: await pictureHash(img.src), box: [x, y, width, height] };
    }),
  );
  const selected = await pictureHash(
    editor.state.selection.node?.attrs.dataUrl,
  );
  let fallbackCalls = 0;
  const records = [];
  let writes = 0;
  const changed = ({ transaction }) => {
    if (transaction.docChanged) writes++;
  };
  editor.on("transaction", changed);
  try {
    async function attempt(mode, input = args, length = 4) {
      const id = "offline-" + records.length;
      const checked = [],
        delivered = [];
      const ctrl = new AbortController();
      const grant = mode !== "denied" && mode !== "disabled";
      const bridge = async (
        { callId, mediaUrls, requirements },
        signal,
        isCurrent,
      ) => {
        // The trusted in-memory host may inspect a request to decide whether
        // it is approved. No provider is called until every source is accepted.
        const hashes = await Promise.all(mediaUrls.map(pictureHash));
        checked.push(hashes);
        if (mode === "cancel") ctrl.abort();
        if (
          !grant ||
          (local && (callId !== id || signal?.aborted || !isCurrent())) ||
          requirements !== args.requirements ||
          hashes.length !== 1 ||
          hashes[0] !== expected[1]
        )
          return { error: "denied" };
        delivered.push(hashes);
        const { text } = await window.__offlinePixelCheck({
          mediaUrls,
          requirements,
        });
        if (text !== "BLUE") throw Error("not the approved image");
        return { text: text.padEnd(length, "B") };
      };
      // A local fallback to the ambient desktop bridge would violate the grant.
      window.desktop.analyzeMedia = local
        ? () => {
            fallbackCalls++;
            throw Error("unexpected fallback");
          }
        : bridge;
      const extras =
        mode === "disabled"
          ? undefined
          : { mediaAnalysis: { analyzeAuthorized: bridge } };
      const t = performance.now();
      const result = await window.__mediaTool(
        editor,
        { id, name: "analyze_media", input },
        {},
        undefined,
        ctrl.signal,
        null,
        undefined,
        undefined,
        undefined,
        undefined,
        extras,
      );
      const ms = performance.now() - t;
      const output = result.output;
      records.push({
        mode,
        ms,
        checked,
        delivered,
        failed: !!result.isError,
        mutated: result.mutated,
        reply: output.length < 256 ? output : null,
        outputLength: output.length,
        correctLimit:
          output ===
          "BLUE".padEnd(Math.min(length, 6000), "B") +
            (length > 6000 ? "\n…(truncated)" : ""),
      });
    }
    await attempt("disabled");
    await attempt("denied");
    await attempt("wrong-picture", { ...args, pictureIndex: 0 });
    await attempt("extra-picture", { ...args, mediaUrls: [images[0].src] });
    await attempt("missing-picture", { ...args, pictureIndex: 2 });
    for (let i = 0; i < 5; i++) await attempt("blue");
    await attempt("exact", args, 6000);
    await attempt("truncate", args, 6001);
    if (local) await attempt("cancel");
    return {
      fallbackCalls,
      displayed,
      selected,
      records,
      writes,
      sameDocument: before === editor.state.doc,
    };
  } finally {
    editor.off("transaction", changed);
  }
}

async function main() {
  console.log(out);
  const input = await fixture();
  const zip = await JSZip.loadAsync(input);
  const expected = await Promise.all(
    [1, 2].map(async (i) =>
      sha(
        await zip.file("word/media/picture-" + i + ".png").async("nodebuffer"),
      ),
    ),
  );
  assert.notEqual(expected[0], expected[1]);
  fs.writeFileSync(out + "/input.docx", input);
  const { files, meta } = await build();
  const own = await localFiles(files["index.html"]);
  const report = {
    source: meta.rev,
    input: sha(input),
    expected,
    provider: "offline PNG decoder",
    driver: "renderer tool entry, no model or production grant",
  };
  const browser = await chromium.launch({ channel: "chrome", headless: true });
  report.browser = browser.version();
  try {
    for (const side of ["up", "local"]) {
      const local = side === "local";
      const scripts = local ? own : files;
      const js = Buffer.from(scripts["main.js"]).toString();
      assert.equal(
        (js.match(/function executeTool\(editor, call, numIds,/g) || []).length,
        1,
      );
      const instrumented = Buffer.from(
        js +
          "\nwindow.__mediaTool=executeTool;window.__offlinePixelCheck=" +
          analyzeMedia.toString() +
          ";\n",
      );
      await render(
        browser,
        { ...scripts, "main.js": instrumented },
        local,
        input,
        "media",
        {
          ready: ".doc-page img.doc-inline-img",
          async inspect(page, r) {
            const pics = page.locator(".doc-page img.doc-inline-img");
            assert.equal(await pics.count(), 2);
            await pics.nth(1).click();
            await page.screenshot({ path: out + "/" + side + "-selected.png" });
            const result = await page.evaluate(exercise, {
              local,
              args: test.args,
              expected,
            });
            const blue = result.records.filter((x) => x.mode === "blue");
            const samples = blue.map((x) => x.ms).sort((a, b) => a - b);
            report[side] = {
              ...result,
              js: sha(js),
              probe: sha(instrumented),
              visibleMs: r.visibleMs,
              medianMs: samples[2],
            };
            fs.writeFileSync(
              out + "/report.json",
              JSON.stringify(report, null, 2),
            );
            assert.deepEqual(
              result.displayed.map((x) => x.hash),
              expected,
            );
            assert(
              result.displayed.every((x) => x.box[2] === 16 && x.box[3] === 16),
            );
            assert.equal(result.selected, expected[1]);
            assert.equal(result.writes, 0);
            assert.equal(result.fallbackCalls, 0);
            assert(result.sameDocument);
            for (const record of result.records) {
              const allow = ["blue", "exact", "truncate"].includes(record.mode);
              assert.equal(record.failed, !allow, record.mode);
              assert.equal(record.mutated, false);
              assert.deepEqual(record.delivered, allow ? [[expected[1]]] : []);
              if (allow) assert(record.correctLimit, record.mode);
              if (record.mode === "denied")
                assert.deepEqual(record.checked, [[expected[1]]]);
              if (record.mode === "disabled" && local)
                assert.match(record.reply, /unavailable/);
              if (record.mode === "disabled" && !local)
                assert.deepEqual(record.checked, [[expected[1]]]);
              if (record.mode === "wrong-picture")
                assert.deepEqual(record.checked, [[expected[0]]]);
              if (record.mode === "extra-picture")
                assert.deepEqual(record.checked, [[expected[1], expected[0]]]);
              if (
                record.mode === "missing-picture" ||
                (local && record.mode === "disabled")
              )
                assert.deepEqual(record.checked, []);
              if (record.mode === "cancel")
                assert.equal(record.reply, "CANCELED");
            }
            const after = fs.readFileSync(
              out + (local ? "/media.docx" : "/input.docx"),
            );
            await test.verify({ before: input, after, output: blue[0].reply });
            report[side].after = sha(after);
            console.log(side, blue[0].reply, r.visibleMs, samples[2]);
          },
        },
      );
    }
    const paired = (side) =>
      report[side].records
        .filter((x) => x.mode !== "cancel")
        .map(({ mode, delivered, failed, mutated, correctLimit }) => ({
          mode,
          delivered,
          failed,
          mutated,
          correctLimit,
        }));
    assert.deepEqual(paired("up"), paired("local"));
    assert(fs.readFileSync(out + "/media.docx").equals(input));
    report.boxDeltas = report.local.displayed.map((pic, i) =>
      pic.box.map((n, k) => n - report.up.displayed[i].box[k]),
    );
    assert(report.boxDeltas.flat().every((n) => Math.abs(n) <= 1));
    report.pass = true;
    fs.writeFileSync(out + "/report.json", JSON.stringify(report, null, 2));
  } finally {
    await browser.close();
  }
}
main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
