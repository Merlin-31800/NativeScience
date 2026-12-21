// Full offline Docs rendering + real local save. Upstream converts the exact
// static snippet with the official library via a Playwright binding.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const JSZip = require("jszip");
const { chromium } = require("playwright");
const { build, sha } = require("../updesk/build.cjs");
const { localFiles, render, out } = require("../vtable/run.cjs");
const doc = "word/document.xml",
  rels = "word/_rels/document.xml.rels";
const seed = fs.readFileSync("tests/dw001-qa/layout/inputs/format.docx");
const p = (x) => "<w:p><w:r><w:t>" + x + "</w:t></w:r></w:p>";
const snippet =
  "<html><body><p>甲 &amp; <b>乙</b></p><table><tr><td>A</td><td>B</td></tr><tr><td>C</td><td>D</td></tr></table><p>末段</p></body></html>";
const mht =
  "MIME-Version: 1.0\r\nContent-Type: multipart/related; boundary=chunk\r\n\r\n--chunk\r\nContent-Type: text/html; charset=utf-8\r\n\r\n" +
  snippet +
  "\r\n--chunk--\r\n";
const subBody =
  '<w:p><w:r><w:t xml:space="preserve">甲 &amp; </w:t></w:r><w:r><w:rPr><w:b/></w:rPr><w:t>乙</w:t></w:r></w:p>' +
  '<w:tbl><w:tblPr><w:tblW w:type="dxa" w:w="3600"/></w:tblPr><w:tblGrid><w:gridCol w:w="1800"/><w:gridCol w:w="1800"/></w:tblGrid>' +
  [
    ["A", "B"],
    ["C", "D"],
  ]
    .map(
      (row) =>
        "<w:tr>" +
        row.map((t) => "<w:tc>" + p(t) + "</w:tc>").join("") +
        "</w:tr>",
    )
    .join("") +
  "</w:tbl>" +
  p("末段");
async function fixture(body, part) {
  const z = await JSZip.loadAsync(seed);
  const write = (n, s) =>
    z.file(n, s, {
      date: new Date("2021-01-01T00:00:00Z"),
      createFolders: false,
    });
  const read = (n) => z.file(n).async("string");
  write(
    doc,
    (await read(doc)).replace(
      /<w:body>[\s\S]*?<w:sectPr/,
      "<w:body>" + body + "<w:sectPr",
    ),
  );
  if (part) {
    write(
      rels,
      (await read(rels)).replace(
        "</Relationships>",
        '<Relationship Id="rSrc" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/aFChunk" Target="' +
          part.target +
          '"' +
          (part.external ? ' TargetMode="External"' : "") +
          "/></Relationships>",
      ),
    );
    if (!part.external) {
      write("word/source." + part.ext, part.data);
      write(
        "[Content_Types].xml",
        (await read("[Content_Types].xml")).replace(
          "</Types>",
          '<Override PartName="/word/source.' +
            part.ext +
            '" ContentType="' +
            part.mime +
            '"/></Types>',
        ),
      );
    }
  }
  return z.generateAsync({ type: "nodebuffer" });
}
async function edit(page) {
  await page.locator(".doc-page > p").last().click();
  await page.keyboard.press("End");
  await page.keyboard.type("!");
}
async function inspect(page, report) {
  report.nodes = await page
    .locator(".doc-page")
    .first()
    .evaluate((el) =>
      [...el.children].map((e) => ({
        tag: e.tagName,
        text: e.innerText.replace(/\s+/g, ""),
        line: e.innerText.trim(),
        strong: [...e.querySelectorAll("strong,b")].map((b) => [
          b.innerText,
          getComputedStyle(b).fontSize,
        ]),
        cells: [...e.querySelectorAll("td,th")].map((c) => c.innerText.trim()),
        box: [e.offsetLeft, e.offsetTop, e.offsetWidth, e.offsetHeight],
      })),
    );
  report.hostCalls = await page.evaluate(() => window.__hostCalls || 0);
}
async function main() {
  console.log(out);
  const { files, meta } = await build(),
    local = await localFiles(files["index.html"]);
  const nested = await fixture(subBody);
  const htmlRef = {
    ...files,
    "main.js": Buffer.concat([
      Buffer.from(`window.desktop.convertAltChunkHtml=async html=>{
      if(html.trim()!==${JSON.stringify(snippet)})throw Error('unexpected conversion');
      window.__hostCalls=(window.__hostCalls||0)+1;
      return Uint8Array.from(atob(await window.convertStatic(html)),c=>c.charCodeAt(0));
    };\n`),
      files["main.js"],
    ]),
  };
  const browser = await chromium.launch({ channel: "chrome", headless: true });
  const result = { upstream: meta.rev, browser: browser.version(), cases: {} };
  const docx = {
    mime: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    data: nested,
    ext: "docx",
    target: "source.docx",
  };
  try {
    let convert;
    const upstreamBrowser = {
      async newPage(opts) {
        convert ??= await require("./official.cjs").converter(
          browser,
          snippet,
          out,
        );
        const page = await browser.newPage(opts);
        await page.exposeFunction("convertStatic", convert);
        return page;
      },
    };
    for (const [key, part] of Object.entries({
      nested: docx,
      relative: { ...docx, target: "./source.docx" },
      html: {
        ext: "html",
        mime: "text/html",
        data: snippet,
        target: "source.html",
        host: true,
      },
      mht: {
        ext: "mht",
        mime: "message/rfc822",
        data: mht,
        target: "source.mht",
        host: true,
      },
      text: {
        ext: "txt",
        mime: "text/plain",
        data: "Unsupported plain text",
        target: "source.txt",
        pass: true,
      },
      external: {
        target: "https://remote.invalid/source.html",
        external: true,
        pass: true,
      },
    })) {
      if (process.argv[2] && !process.argv.slice(2).includes(key)) continue;
      const input = await fixture(
        p("Before") + '<w:altChunk r:id="rSrc"/>' + p("After"),
        part,
      );
      fs.writeFileSync(out + "/" + key + "-input.docx", input, { flag: "wx" });
      const record = (result.cases[key] = {
        input: sha(input),
        upstreamHtmlConverter: part.host ? "GenOffice via Playwright" : null,
      });
      const upFiles = part.host ? htmlRef : files;
      const check = async (bytes, again) => {
        const opts = { ready: ".doc-page p", inspect };
        const id = key + (again ? "-reopen" : "");
        const up = await render(
          part.host ? upstreamBrowser : browser,
          upFiles,
          false,
          bytes,
          id,
          opts,
        );
        const ours = await render(browser, local, true, bytes, id, {
          ...opts,
          edit: again ? null : edit,
        });
        const data = [up, ours].map((r) => ({
          nodes: r.nodes,
          hostCalls: r.hostCalls,
          visibleMs: r.visibleMs,
        }));
        record[again ? "reopen" : "open"] = data;
        fs.writeFileSync(out + "/chunks.json", JSON.stringify(result, null, 2));
        const seq = (r) =>
          r.nodes.map(({ tag, text, cells }) => [tag, text, ...cells]);
        console.log(id, seq(up), seq(ours));
        if (part.host) assert.equal(up.hostCalls, 1);
        if (!part.pass)
          assert.deepEqual(
            up.nodes.map((r) => r.text),
            [
              "Before",
              "甲&乙",
              "ABCD",
              ...(part.host ? [""] : []),
              "末段",
              again ? "After!" : "After",
            ],
          );
        if (part.pass)
          assert.deepEqual(
            up.nodes.map((n) => n.text),
            ["Before", "w:altChunk", again ? "After!" : "After"],
          );
        assert.deepEqual(seq(ours), seq(up));
        for (const [i, r] of up.nodes.entries()) {
          const actual = ours.nodes[i];
          assert.equal(actual.line, r.line);
          assert.deepEqual(actual.strong, r.strong);
          for (const [j, v] of r.box.entries())
            assert(
              Math.abs(actual.box[j] - v) <= 1,
              JSON.stringify([key, actual.box, r.box]),
            );
        }
        if (!part.pass) assert.equal(ours.nodes[1].strong[0][0], "乙");
      };
      await check(input, false);
      const saved = fs.readFileSync(out + "/" + key + ".docx");
      const [a, b] = await Promise.all([
        JSZip.loadAsync(input),
        JSZip.loadAsync(saved),
      ]);
      for (const path of [
        rels,
        ...(part.external ? [] : ["word/source." + part.ext]),
      ]) {
        assert.deepEqual(
          await a.file(path).async("nodebuffer"),
          await b.file(path).async("nodebuffer"),
        );
      }
      const xml = await b.file(doc).async("string");
      assert.equal((xml.match(/<w:altChunk\b/g) || []).length, 1);
      assert(!xml.includes("末段"));
      assert(xml.includes("After!"));
      record.saved = sha(saved);
      await check(saved, true);
      record.passed = true;
      fs.writeFileSync(out + "/chunks.json", JSON.stringify(result, null, 2));
    }
  } finally {
    await browser.close();
  }
}
main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
