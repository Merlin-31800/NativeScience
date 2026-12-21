// The OLE data is a synthetic MTEF stream, read only as bytes. No external app.
const { localFiles, render, out } = require("../vtable/run.cjs");
const { build, sha } = require("../updesk/build.cjs");
const { chromium } = require("playwright");
const fs = require("node:fs"),
  assert = require("node:assert/strict"),
  JSZip = require("jszip");
const { buildMathTypeOle, V5, line, ch, template } = require("./fixture.cjs");
const p = (s) => "<w:p>" + s + "</w:p>";
const t = (s) => '<w:r><w:t xml:space="preserve">' + s + "</w:t></w:r>";
const field = (code, answer) =>
  '<w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText xml:space="preserve"> ' +
  code +
  ' </w:instrText></w:r><w:r><w:fldChar w:fldCharType="separate"/></w:r>' +
  t(answer) +
  '<w:r><w:fldChar w:fldCharType="end"/></w:r>';
const object = (n) =>
  '<w:r><w:rPr><w:sz w:val="24"/><w:position w:val="-6"/></w:rPr><w:object w:dxaOrig="1440" w:dyaOrig="720"><o:OLEObject Type="Embed" ProgID="Equation.DSMT4" ShapeID="object' +
  n +
  '" DrawAspect="Content" r:id="eq' +
  n +
  '"/></w:object></w:r>';
async function fixture() {
  const zip = await JSZip.loadAsync(
    fs.readFileSync("tests/dw001-qa/layout/inputs/format.docx"),
  );
  const ln = "word/_rels/document.xml.rels",
    d = "word/document.xml",
    ct = "[Content_Types].xml";
  const eqs = [
    line(ch("a"), ch("=", 6), template(11, 0, line(ch("b")), line(ch("c")))),
    line(template(10, 0, line(ch("x")), [1, 1])),
    line(ch("α", 4), ch("+", 6), ch("β", 4)),
  ];
  let rels = "";
  for (let i = 0; i < eqs.length; i++) {
    const m = Uint8Array.from([...V5, ...eqs[i], 0]);
    zip.file(
      "word/embeddings/eq" + i + ".bin",
      Buffer.from(buildMathTypeOle(m), "base64"),
    );
    rels +=
      '<Relationship Id="eq' +
      i +
      '" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/oleObject" Target="embeddings/eq' +
      i +
      '.bin"/>';
  }
  zip.file(
    ln,
    (await zip.file(ln).async("string")).replace(
      "</Relationships>",
      rels + "</Relationships>",
    ),
  );
  zip.file(
    ct,
    (await zip.file(ct).async("string")).replace(
      "<Default",
      '<Default Extension="bin" ContentType="application/vnd.openxmlformats-officedocument.oleObject"/><Default',
    ),
  );
  const body = [
    p(t("MathType")),
    p(t("Inline ") + object(0) + t(" = 1")),
    p(
      t("Radical ") +
        object(1) +
        t("   (") +
        field("SEQ MTChap", "3") +
        t(".") +
        field("SEQ MTEqn", "7") +
        t(")"),
    ),
    p(
      t("Greek ") +
        object(2) +
        t(" ") +
        '<w:bookmarkStart w:id="7" w:name="MT_7"/>' +
        field("MACROBUTTON MTPlaceRef", "(3.7)") +
        '<w:bookmarkEnd w:id="7"/>',
    ),
    p(
      t("Label ") +
        '<w:fldSimple w:instr="SEQ MTEqn">' +
        t("8") +
        "</w:fldSimple>",
    ),
    p('<w:pPr><w:jc w:val="center"/></w:pPr>' + object(0)),
    p(t("End")),
  ].join("");
  const xml = (await zip.file(d).async("string")).replace(
    /<w:body>[\s\S]*?<w:sectPr>/,
    "<w:body>" + body + "<w:sectPr>",
  );
  zip.file(
    d,
    xml.includes("xmlns:o=")
      ? xml
      : xml.replace(
          "<w:document ",
          '<w:document xmlns:o="urn:schemas-microsoft-com:office:office" ',
        ),
  );
  zip.forEach((_, entry) => {
    entry.date = new Date("2020-01-01T00:00:00Z");
  });
  return zip.generateAsync({ type: "nodebuffer" });
}
async function inspect(page, r) {
  await page.waitForTimeout(260);
  r.measure = await page.evaluate(() => {
    const el = document.querySelector(".doc-page[contenteditable=true]"),
      box = el.getBoundingClientRect();
    const get = (s) =>
      [...el.querySelectorAll(s)].map((m) => {
        const b = m.getBoundingClientRect();
        return {
          text: m.textContent,
          x: b.x - box.x,
          y: b.y - box.y,
          w: b.width,
          h: b.height,
        };
      });
    return {
      math: get("math"),
      fields: get("[data-doc-mathtype-field]"),
      body: el.innerText,
      frac: get("mfrac").length,
      radical: get("msqrt").length,
      end: get("p").at(-1),
    };
  });
  console.log(r.measure);
}
async function openMath(page, block = false) {
  const target = page
    .locator(
      block ? ".doc-protected-formula .doc-formula-wrap" : ".doc-inline-math",
    )
    .first();
  await target.dblclick({ timeout: 3000 });
  const modal = page.locator(".equation-modal");
  await modal.waitFor({ timeout: 3000 });
  assert.match(
    await modal.locator(".equation-mathtype-note").innerText(),
    /MathType/,
  );
  assert.match(await modal.locator("input").first().inputValue(), /frac/);
  return modal;
}
async function compare() {
  console.log(out);
  const bytes = await fixture();
  fs.writeFileSync(out + "/input.docx", bytes);
  const { files, meta } = await build(),
    own = await localFiles(files["index.html"]);
  const summary = {
    hash: sha(bytes),
    rev: meta.rev,
    upHash: sha(files["main.js"]),
    localHash: sha(own["main.js"]),
  };
  const browser = await chromium.launch({ channel: "chrome", headless: true });
  try {
    for (const side of ["up", "local", "upAgain", "localAgain"]) {
      const local = side.startsWith("local"),
        again = side.endsWith("Again");
      const report = await render(
        browser,
        local ? own : files,
        local,
        again ? fs.readFileSync(out + "/paper.docx") : bytes,
        again ? "reopen" : "paper",
        {
          ready: ".doc-page > p",
          inspect,
          edit:
            side === "local" && !process.env.XMT_BEFORE
              ? async (page) => {
                  for (const block of [false, true]) {
                    const modal = await openMath(page, block);
                    await modal.locator("input").first().fill("0");
                    await modal.locator(".btn-ghost").click();
                    await modal.waitFor({ state: "detached" });
                  }
                  for (const prefix of [
                    "Inline",
                    "Radical",
                    "Greek",
                    "Label",
                  ]) {
                    const para = page
                      .locator(".doc-page > p")
                      .filter({ hasText: prefix });
                    await para.click({ position: { x: 2, y: 3 } });
                    await page.keyboard.press("Home");
                    await page.keyboard.insertText("OK ");
                  }
                }
              : undefined,
        },
      );
      summary[side] = { ...report.measure, ms: report.visibleMs };
      if (process.env.XMT_BEFORE && local) return;
    }
    for (const [a, b] of [
      ["up", "local"],
      ["upAgain", "localAgain"],
    ]) {
      const first = summary[a],
        other = summary[b];
      assert.equal(first.frac, 2);
      assert.equal(first.radical, 1);
      assert.equal(first.math.length, 4);
      assert.deepEqual(
        first.fields.map((m) => m.text),
        ["3", "7", "(3.7)", "8"],
      );
      assert.equal(other.frac, first.frac);
      assert.equal(other.radical, first.radical);
      assert.deepEqual(first.body, other.body);
      const delta = [];
      for (const kind of ["math", "fields", "end"]) {
        const left = [first[kind]].flat(),
          right = [other[kind]].flat();
        for (const [i, box] of left.entries())
          for (const prop of ["x", "y", "w", "h"])
            delta.push(Math.abs(box[prop] - right[i][prop]));
      }
      other.maxBoxDelta = Math.max(...delta);
      assert.ok(other.maxBoxDelta <= 1, JSON.stringify({ a, b, delta }));
      for (const k of ["fields", "math"])
        assert.deepEqual(
          first[k].map((m) => m.text),
          other[k].map((m) => m.text),
        );
    }
    assert.equal(summary.upAgain.body.match(/OK /g)?.length, 4);
    const saved = fs.readFileSync(out + "/paper.docx"),
      z = await JSZip.loadAsync(saved),
      orig = await JSZip.loadAsync(bytes);
    const after = await z.file("word/document.xml").async("string");
    for (let i = 0; i < 3; i++) {
      const f = "word/embeddings/eq" + i + ".bin";
      assert.deepEqual(
        await z.file(f).async("nodebuffer"),
        await orig.file(f).async("nodebuffer"),
      );
    }
    assert.equal((after.match(/<w:object\b/g) || []).length, 4);
    assert.equal((after.match(/<w:bookmarkStart/g) || []).length, 1);
    assert.equal((after.match(/<w:instrText/g) || []).length, 3);
    assert.equal((after.match(/<w:fldSimple/g) || []).length, 1);
    assert.equal((after.match(/w:position w:val="-6"/g) || []).length, 4);
    assert.match(after, /w:name="MT_7"/);
    assert.match(after, /MACROBUTTON MTPlaceRef/);
    summary.saved = sha(saved);
    await render(browser, own, true, bytes, "convert", {
      ready: ".doc-page > p",
      edit: async (page) => {
        const modal = await openMath(page);
        await modal.locator("input").first().fill("s=9");
        await modal.locator(".btn-primary").click();
        await modal.waitFor({ state: "detached" });
        await page
          .locator(".doc-page > p")
          .last()
          .click({ position: { x: 6, y: 8 } });
        await page.waitForTimeout(500);
        assert.equal(
          await page.locator(".doc-inline-math math").first().textContent(),
          "s=9",
        );
        console.log(
          "before save",
          await page.evaluate(() => [
            document.activeElement?.className,
            document.querySelector(".status-msg")?.textContent,
          ]),
        );
      },
    });
    const converted = fs.readFileSync(out + "/convert.docx");
    const convertedXml = await (await JSZip.loadAsync(converted))
      .file("word/document.xml")
      .async("string");
    assert.equal((convertedXml.match(/<w:object\b/g) || []).length, 3);
    assert.equal((convertedXml.match(/<m:oMath\b/g) || []).length, 1);
    summary.converted = sha(converted);
    for (const local of [false, true]) {
      const report = await render(
        browser,
        local ? own : files,
        local,
        converted,
        "converted",
        { ready: ".doc-page > p", inspect },
      );
      assert.equal(report.measure.math[0].text, "s=9");
      assert.equal(report.measure.math.length, 4);
      assert.equal(report.measure.fields.length, 4);
      summary[local ? "localConverted" : "upConverted"] = {
        ...report.measure,
        ms: report.visibleMs,
      };
    }
    assert.equal(summary.upConverted.body, summary.localConverted.body);
    console.log(out);
  } finally {
    fs.writeFileSync(out + "/report.json", JSON.stringify(summary, null, 2));
    await browser.close();
  }
}
compare().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
