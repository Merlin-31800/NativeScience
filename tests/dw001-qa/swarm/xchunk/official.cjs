// Upstream only. Supply the verified GenOffice source via DW001_HTML2DOCX_SRC
// and install docx@9.7.1 (--ignore-scripts) in .tmp/xofficial for this test.
const path = require("node:path");
const fs = require("node:fs");
const assert = require("node:assert/strict");
const esbuild = require("esbuild");
async function converter(browser, snippet, out) {
  const src =
    process.env.DW001_HTML2DOCX_SRC ||
    "../integration/.tmp/xofficial/packages/html2docx/src";
  const deps = path.resolve(".tmp/xofficial/node_modules");
  assert.equal(
    JSON.parse(fs.readFileSync(path.join(deps, "docx/package.json"))).version,
    "9.7.1",
  );
  const outfile = path.join(out, "upstream-html.cjs");
  await esbuild.build({
    entryPoints: [path.resolve(src, "convert.ts")],
    bundle: true,
    platform: "node",
    format: "cjs",
    outfile,
    alias: { docx: require.resolve("docx", { paths: [deps] }) },
    plugins: [
      {
        name: "raw",
        setup(b) {
          b.onResolve({ filter: /\?raw$/ }, (x) => ({
            path: path.resolve(x.resolveDir, x.path.slice(0, -4)),
            namespace: "raw",
          }));
          b.onLoad({ filter: /.*/, namespace: "raw" }, ({ path }) => ({
            contents: fs.readFileSync(path),
            loader: "text",
          }));
        },
      },
    ],
  });
  const { convertHtmlToDocx } = require(outfile);
  let n = 0;
  assert.match(snippet, /^(?:[^<]|<\/?(?:html|body|p|b|table|tr|td)>)+$/);
  return async (html) => {
    assert.equal(html.trim(), snippet);
    const start = performance.now();
    const page = await browser.newPage({
      offline: true,
      serviceWorkers: "block",
      deviceScaleFactor: 2,
    });
    await page.route("**/*", (r) => r.abort());
    const driver = {
      setViewport: ({ width, height }) =>
        page.setViewportSize({ width, height }),
      goto: () => page.setContent(snippet),
      evaluate: (fn, arg) => page.evaluate(fn, arg),
      addScript: (content) => page.addScriptTag({ content }),
      elementExists: async (s) => !!(await page.$(s)),
      screenshot: (o) => page.screenshot(o),
      screenshotElement: (s, o) => page.locator(s).screenshot(o),
    };
    try {
      const { docx, ir, stats } = await convertHtmlToDocx(
        { url: "about:blank" },
        driver,
        { naturalTableWidth: true },
      );
      const id = path.join(out, "reference-" + ++n);
      fs.writeFileSync(id + ".docx", docx);
      fs.writeFileSync(
        id + ".json",
        JSON.stringify({ ms: performance.now() - start, ir, stats }, null, 2),
      );
      return Buffer.from(docx).toString("base64");
    } finally {
      await page.close();
    }
  };
}
module.exports = { converter };
