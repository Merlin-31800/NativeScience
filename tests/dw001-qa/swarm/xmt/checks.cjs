// Focused checks for protected fallback and anchored conversion, separate from run.cjs.
const fs = require("node:fs");
const assert = require("node:assert/strict");
const path = require("node:path");
const es = require("esbuild");
const out = path.resolve(".tmp/xmt");
fs.mkdirSync(out, { recursive: true });
const moduleFile = path.join(
  fs.mkdtempSync(path.join(out, "checks-")),
  "engine.cjs",
);
es.buildSync({
  stdin: {
    contents: [
      'export * from "./mtef"',
      'export * from "./equation-number-fields"',
      'export * from "./math-type-anchor"',
    ].join("\n"),
    resolveDir: path.resolve("src/packages/docx-engine"),
  },
  bundle: true,
  platform: "node",
  outfile: moduleFile,
});
const {
  oleBytesToOmml,
  isMathTypeProgId,
  readEquationNumberField,
  patchMathTypeRuns,
} = require(moduleFile);
const fld = (code, n) =>
  '<w:fldSimple w:instr="' +
  code +
  '"><w:r><w:t>' +
  n +
  "</w:t></w:r></w:fldSimple>";
const obj =
  '<w:r><w:object><o:OLEObject ProgID="Equation.3" r:id="eq1"/></w:object></w:r>';
const math = "<m:oMath><m:r><m:t>4</m:t></m:r></m:oMath>";
const replacement = new Map([[obj, math]]);
const wrap = (body) =>
  '<w:p w:rsidR="11"> ' + body + " " + fld("SEQ MTEqn", "8") + "</w:p>";
assert.equal(patchMathTypeRuns(wrap(obj), replacement), wrap(math));
assert.equal(patchMathTypeRuns(wrap(obj + obj), replacement), null);
assert.equal(
  patchMathTypeRuns(wrap(obj.replace("eq1", "eq2")), replacement),
  null,
);
assert.equal(
  patchMathTypeRuns(
    wrap("<w:txbxContent>" + obj + "</w:txbxContent>"),
    replacement,
  ),
  null,
);
assert.equal(readEquationNumberField(fld("SEQ MTEqn", "8")).text, "8");
assert.equal(readEquationNumberField(fld("SEQ MTChap \\h", "3")).text, "");
assert.equal(readEquationNumberField(fld("SEQ Figure", "8")), undefined);
assert.equal(readEquationNumberField(fld("MACROBUTTON Other", "9")), undefined);
assert.equal(readEquationNumberField(fld("SEQ MTEqn", "8") + obj), undefined);
assert.equal(
  readEquationNumberField(
    '<w:bookmarkStart w:id="7"/>' + fld("SEQ MTEqn", "8"),
  ),
  undefined,
);
const prompt =
  '<w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText> MACROBUTTON MTPlaceRef (</w:instrText></w:r>' +
  fld("SEQ MTChap", "3") +
  "<w:r><w:instrText>.</w:instrText></w:r>" +
  fld("SEQ MTEqn", "7") +
  '<w:r><w:instrText>)</w:instrText></w:r><w:r><w:fldChar w:fldCharType="end"/></w:r>';
assert.equal(readEquationNumberField(prompt).text, "(3.7)");
assert.equal(isMathTypeProgId("Equation.3"), true);
assert.equal(isMathTypeProgId("Excel.Sheet.8"), false);
assert.equal(oleBytesToOmml(new Uint8Array(512)), null);
console.log(
  "MathType protected fallback, nested numbering and anchored conversion passed.",
);
