// Compare full application renderers through their respective open-file hooks.
// The isolated browser supplies the synthetic file. No real desktop grants or network.
const assert = require("node:assert/strict"),
  fs = require("node:fs"),
  path = require("node:path");
const { chromium } = require("playwright"),
  esbuild = require("esbuild"),
  JSZip = require("jszip");
const { compileFunction } = require("node:vm");
const { build: upstream, sha } = require("../updesk/build.cjs");
const root = ".tmp/vreview",
  renderer = "src/renderer/src/components/word";
fs.mkdirSync(root, { recursive: true });
const out = fs.mkdtempSync(root + "/run-");
console.log(out);
const put = (name, data) =>
  fs.writeFileSync(path.join(out, name), JSON.stringify(data, null, 2));
const code = fs.readFileSync(require.resolve("../updesk/run.cjs"), "utf8");
const setup = compileFunction(
  code.slice(
    code.indexOf("function setup("),
    code.indexOf("async function createDriver"),
  ) + ";return setup",
)();

async function fixture() {
  const baseline = fs.readFileSync(
    process.env.DW001_SEED ||
      "../integration/.tmp/blackbox/run-f7KG3g/seed.docx",
  );
  assert.equal(
    sha(baseline),
    "8cc8772abde294a348ebf99a92158bdac763d6f015de46d375da3f86e2f01e58",
  );
  const comment = await require("../commentdesk/cases.cjs")
    .find((c) => c.name === "add_comment")
    .seed(baseline);
  const zip = await JSZip.loadAsync(comment);
  const file = (name, xml) =>
    zip.file(name, xml, {
      date: new Date("2020-01-02T03:04:06Z"),
      createFolders: false,
    });
  const read = (n) => zip.file(n).async("string");
  file(
    "word/comments.xml",
    (await read("word/comments.xml"))
      .replace("Paula", "Reviewer_Long_Author_Name_研究小组")
      .replace("Keep this thread", "核对样本数与录入日期。")
      .replace("Check this thread", "请检查第二项。")
      .replace("Earlier reply", "此处引用了第一段。"),
  );
  const changes =
    '<w:del w:id="24" w:author="Mary" w:date="2020-02-02T03:04:06Z"><w:r><w:delText>12 ms</w:delText></w:r></w:del><w:ins w:id="25" w:author="Mary" w:date="2020-02-02T03:04:06Z"><w:r><w:t>24 ms</w:t></w:r></w:ins>';
  file(
    "word/document.xml",
    (await read("word/document.xml"))
      .replace(">left<", ">研究样本数 42<")
      .replace(">right<", ">分析结果（复测）<")
      .replace(
        ">middle left</w:t></w:r>",
        ">中位响应时间：</w:t></w:r>" +
          changes +
          '<w:r><w:footnoteReference w:id="1"/></w:r>',
      ),
  );
  file(
    "word/footnotes.xml",
    '<w:footnotes xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:footnote w:type="separator" w:id="-1"><w:p><w:r><w:separator/></w:r></w:p></w:footnote><w:footnote w:type="continuationSeparator" w:id="0"><w:p><w:r><w:continuationSeparator/></w:r></w:p></w:footnote><w:footnote w:id="1"><w:p><w:r><w:footnoteRef/></w:r><w:r><w:t>脚注：单位为毫秒。</w:t></w:r></w:p></w:footnote></w:footnotes>',
  );
  file(
    "word/_rels/document.xml.rels",
    (await read("word/_rels/document.xml.rels")).replace(
      "</Relationships>",
      '<Relationship Id="rFoot" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/footnotes" Target="footnotes.xml"/></Relationships>',
    ),
  );
  file(
    "[Content_Types].xml",
    (await read("[Content_Types].xml")).replace(
      "</Types>",
      '<Override PartName="/word/footnotes.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.footnotes+xml"/></Types>',
    ),
  );
  const bytes = await zip.generateAsync({ type: "nodebuffer" });
  fs.writeFileSync(path.join(out, "fixture.docx"), bytes);
  return bytes;
}
async function local() {
  const result = await esbuild.build({
    entryPoints: { main: renderer + "/main.tsx" },
    tsconfig: "tsconfig.web.json",
    platform: "browser",
    format: "esm",
    jsx: "automatic",
    define: {
      "process.env.NODE_ENV": '"production"',
      "import.meta.env.DEV": "false",
      "import.meta.env.PROD": "true",
    },
    bundle: true,
    metafile: true,
    write: false,
    outdir: out,
    assetNames: "media/[hash]-[name]",
    external: ["pinyin-pro", "fs/promises", "path"],
    loader: Object.fromEntries(
      ["png", "webp", "svg", "ttf", "woff", "woff2", "otf", "jpg"].map((k) => [
        "." + k,
        "file",
      ]),
    ),
    plugins: [
      {
        name: "url",
        setup(b) {
          b.onResolve({ filter: /\?url$/ }, (a) => ({
            path: require.resolve(a.path.slice(0, -4)),
            namespace: "url",
          }));
          b.onLoad({ filter: /.*/, namespace: "url" }, (a) => ({
            contents: fs.readFileSync(a.path),
            loader: "file",
          }));
        },
      },
    ],
    logLevel: "silent",
  });
  const files = Object.fromEntries(
    result.outputFiles.map((f) => [
      path.relative(out, f.path).replaceAll("\\", "/"),
      f.contents,
    ]),
  );
  files["index.html"] = Buffer.from(
    fs
      .readFileSync(renderer + "/index.html", "utf8")
      .replace("</head>", '<link rel="stylesheet" href="./main.css"></head>'),
  );
  return {
    files,
    meta: {
      outputs: Object.fromEntries(
        Object.entries(files).map(([k, v]) => [k, sha(v)]),
      ),
    },
  };
}
function snapshot() {
  const q = (s) => document.querySelector(s);
  const all = (s) => [...document.querySelectorAll(s)];
  const rect = (el) => {
    if (!el) return null;
    const { x, y, width, height } = el.getBoundingClientRect();
    return { x, y, width, height };
  };
  const details = (el) => ({
    text: el.innerText,
    box: rect(el),
    color: getComputedStyle(el).color,
    client: el.clientWidth,
    scroll: el.scrollWidth,
  });
  const pm = q(".doc-page"),
    paper = rect(pm);
  const note = all("*")
    .filter((e) => e.textContent === "脚注：单位为毫秒。")
    .at(-1);
  const selection = pm.editor.state.selection;
  return {
    paper,
    zoom: document.body.innerText.trim().split("\n").at(-1),
    anchor: selection.anchor,
    head: selection.head,
    anchors: all(".doc-page .doc-comment").map(details),
    revisions: all(".doc-page .doc-del,.doc-page .doc-ins").map(details),
    noteRef: details(q(".doc-page .doc-note-ref")),
    note: note ? details(note) : null,
    noteClass: note?.parentElement?.className,
    panes: all(".comments-pane").map(details),
    authors: all(".comments-pane .comment-author").map(details),
    bubbles: all(".page-margin-annotations .comment-bubble").map(details),
    focused: all(".comment-bubble")
      .filter((x) => x.classList.contains("active"))
      .map((e) => e.dataset.commentId),
  };
}
async function verifyBalloons(page, side, readOnly = false) {
  const labels = {
    comments: "仅在批注框中显示批注和格式",
    revisions: "在批注框中显示修订",
    inline: "以嵌入方式显示所有修订",
  };
  const results = {};
  const meta = async () =>
    page.evaluate(() => {
      const q = (s) => document.querySelector(s),
        all = (s) => [...document.querySelectorAll(s)];
      const pm = q(".doc-page"),
        doc = pm.editor.state.doc;
      return {
        doc: JSON.stringify(doc.toJSON()),
        editable: pm.isContentEditable,
        pref: localStorage.getItem("aidocs.balloonMode"),
        active: q(".app").dataset.balloons,
        del: q(".doc-page .doc-del").getBoundingClientRect().width,
        ins: q(".doc-page .doc-ins").getBoundingClientRect().width,
        tags: all(".doc-comment-marker").map((el) => [
          el.textContent,
          el.title,
        ]),
        cards: all(".comment-bubble[data-comment-id]").length,
        rev: all(".rev-bubble").map((el) => el.innerText),
        preWidth:
          q(".doc-page .doc-del").previousElementSibling.getBoundingClientRect()
            .width,
      };
    });
  const before = await meta();
  assert.equal(before.editable, !readOnly);
  assert.equal(before.active, "comments");
  const tab = page.getByText("审阅", { exact: true }).first();
  const menu = page.getByText("显示标记", { exact: true }).first();
  await tab.click();
  async function capture(mode) {
    const state = await meta();
    assert.equal(
      state.doc,
      before.doc,
      "display change mutated ProseMirror content",
    );
    assert.equal(state.editable, before.editable);
    state.doc = sha(state.doc);
    results[mode] = state;
    if (!readOnly)
      await page.screenshot({
        path: path.join(out, side + "-" + mode + ".png"),
      });
    return state;
  }
  for (const mode of ["revisions", "inline", "comments"]) {
    await menu.click();
    const options = page.locator(".layout-menu button[role=menuitemradio]");
    assert.equal(await options.count(), 3);
    await options.filter({ hasText: labels[mode] }).click();
    await page.waitForTimeout(220);
    const state = await capture(mode);
    assert.equal(state.pref, mode);
    assert.equal(state.active, mode);
    assert.equal(state.del > 0, mode !== "revisions");
    assert(state.ins > 0);
    assert.equal(state.cards, mode === "inline" ? 0 : 2);
    assert.equal(
      state.rev.some((t) => t.includes("12 ms")),
      mode === "revisions",
    );
    if (mode === "inline") {
      assert.deepEqual(
        state.tags.map((t) => t[0]),
        ["[R1]", "[R2]"],
      );
      assert(state.tags[1][1].includes("此处引用了第一段。"));
      if (!readOnly) {
        await page.reload();
        await page.locator(".doc-comment-marker").first().waitFor();
        await page.waitForTimeout(350);
        const reopened = await meta();
        assert.equal(reopened.active, "inline");
        assert.deepEqual(reopened.tags, state.tags);
        await page.locator(".doc-comment-marker").first().click();
        await page.locator(".comments-pane").first().waitFor();
        await page.locator(".comments-pane-close").click();
        await tab.click();
      }
    } else assert.equal(state.tags.length, 0);
  }
  for (const [mode, label] of Object.entries({
    simple: "简单标记",
    none: "无标记",
    original: "原始版本",
    all: "所有标记",
  })) {
    await (
      side === "up"
        ? page.locator('button[data-tip="选择修订在文档中的显示方式"]')
        : menu
    ).click();
    await page
      .locator(".layout-menu button")
      .filter({ hasText: label })
      .first()
      .click();
    await page.waitForTimeout(220);
    const state = await capture(mode);
    assert.equal(state.del > 0, mode === "all" || mode === "original");
    assert.equal(state.ins > 0, mode !== "original");
    assert.equal(state.pref, "comments");
  }
  put(side + (readOnly ? "-readonly" : "") + "-balloons.json", results);
}
async function measure(browser, side, before) {
  const { meta, files } = await (side === "up" ? upstream : local)();
  put(side + "-build.json", meta);
  const page = await browser.newPage({
    viewport: { width: 1440, height: 960 },
    locale: "zh-CN",
    timezoneId: "Asia/Shanghai",
    offline: true,
    serviceWorkers: "block",
  });
  page.setDefaultTimeout(5000);
  const errors = [],
    requests = [];
  page.on("pageerror", (e) => {
    errors.push(e.message);
    console.log(e.stack?.slice(0, 360));
  });
  page.on("console", (m) => {
    if (m.type() === "error") console.log(m.text().slice(0, 180));
  });
  const base = "https://docs.invalid/";
  await page.route("**/*", (route) => {
    const url = route.request().url(),
      key = url.startsWith(base) && url.slice(base.length);
    const file =
      key === "input.docx"
        ? before
        : {
            "main.tsx": files["main.js"],
            "parse-worker.ts": files["parse-worker.js"],
          }[key] || files[key];
    if (!file) {
      requests.push(url);
      return route.abort();
    }
    const type =
      {
        html: "text/html",
        css: "text/css",
        tsx: "text/javascript",
        ts: "text/javascript",
        ttf: "font/ttf",
        png: "image/png",
      }[key.split(".").pop()] || "application/octet-stream";
    return route.fulfill({ contentType: type, body: Buffer.from(file) });
  });
  await page.addInitScript(setup, { hash: sha(before) });
  await page.addInitScript(
    ({ side, bytes }) => {
      localStorage.setItem("aidocs.showAi", "0");
      if (side === "local") {
        const pending = window.desktop.consumePendingOpenDocx;
        window.desktop.consumePendingOpenDocx = async () => {
          const file = await pending();
          return {
            ...file,
            data: Uint8Array.fromBase64(bytes).buffer,
            ref: {
              diskHash: sessionStorage.getItem("readonly")
                ? "stale"
                : file.hash,
              docId: "review",
              workspaceId: "fixture",
              sessionId: null,
              generation: 1,
              revision: 0,
            },
            grantId: "fixture",
          };
        };
        window.desktop.docxWriting = {
          activate: async ({ grantId }) => ({
            ok: grantId === "fixture",
            expiresAt: Date.now() + 60000,
          }),
          recovery: async () => ({ ok: true, available: false }),
        };
      }
    },
    { side, bytes: before.toString("base64") },
  );
  try {
    await page.goto(base + "index.html");
    await page.waitForFunction(() =>
      document.body.innerText.includes("研究样本数"),
    );
    await page.evaluate(() => document.fonts.ready);
    await page.waitForTimeout(500);
    await page.screenshot({ path: path.join(out, side + "-open.png") });
    const snap = () => page.evaluate(snapshot);
    const opening = await snap();
    await verifyBalloons(page, side);
    await page.reload();
    await page.locator(".doc-comment").first().waitFor();
    await page.waitForTimeout(420);
    const note = page.getByText("脚注：单位为毫秒。", { exact: true }).first();
    await note.scrollIntoViewIfNeeded();
    await page.waitForTimeout(300);
    await page.screenshot({ path: path.join(out, side + "-footnote.png") });
    assert(await note.isVisible());
    assert.equal((await snap()).zoom, "100%");
    const anchor = page.locator(".doc-page .doc-comment").first();
    await anchor.scrollIntoViewIfNeeded();
    await page.waitForTimeout(300);
    const initial = await snap();
    await page.evaluate(() =>
      document.addEventListener(
        "click",
        () => {
          window.clickedAt = performance.now();
          const s = window.getSelection();
          window.onHit = { anchor: s.anchorOffset, head: s.focusOffset };
        },
        { once: true, capture: true },
      ),
    );
    await anchor.click();
    const clickToPaintMs = await page.evaluate(
      () =>
        new Promise((resolve) =>
          requestAnimationFrame(() =>
            requestAnimationFrame(() =>
              resolve(performance.now() - window.clickedAt),
            ),
          ),
        ),
    );
    await page.waitForTimeout(280);
    const contextual = await snap();
    contextual.clickToPaintMs = clickToPaintMs;
    contextual.onHit = await page.evaluate(() => window.onHit);
    contextual.onCheck = await page.evaluate(() => ({
      anchor: window.getSelection().anchorOffset,
      head: window.getSelection().focusOffset,
    }));
    await page.screenshot({ path: path.join(out, side + "-context.png") });
    put(side + "-summary.json", { initial, contextual });
    const replySelector = ".comment-bubble.active .comment-reply-input";
    const input = page.locator(replySelector);
    const reply = "页边已核查。";
    await input.fill(reply);
    await input.press("Shift+Enter");
    assert.equal(await input.inputValue(), reply);
    await input.dispatchEvent("keydown", { key: "Enter", isComposing: true });
    assert.equal(await input.inputValue(), reply);
    await input.press("Escape");
    assert.equal(
      await page.evaluate(
        (selector) => document.activeElement.matches(selector),
        replySelector,
      ),
      false,
    );
    await input.focus();
    if (side === "local") {
      await page.evaluate(
        (selector) => document.querySelector(selector).setSelectionRange(1, 4),
        replySelector,
      );
      // Reflow rebuilds the margin DOM. Locator.evaluate may receive an
      // already detached input, so read the live node and focus atomically.
      const draftState = () =>
        page.evaluate((selector) => {
          const fields = document.querySelectorAll(selector);
          const el = fields[0];
          return [
            fields.length,
            el.isConnected,
            el.value,
            el.selectionStart,
            el.selectionEnd,
            document.activeElement === el,
          ];
        }, replySelector);
      const expected = [1, true, reply, 1, 4, true];
      assert.deepEqual(await draftState(), expected);
      for (const button of [
        page.locator(".zoom-btn").first(),
        page.locator(".zoom-btn").last(),
      ]) {
        await page.evaluate((selector) => {
          window.oldInput = document.querySelector(selector);
        }, replySelector);
        await button.evaluate((el) => el.click());
        await page.waitForTimeout(280);
        assert(
          await page.evaluate(() => !window.oldInput.isConnected),
          "zoom did not trigger a reflow",
        );
        assert.deepEqual(await draftState(), expected);
      }
    }
    // Listen on the document because a live reflow can replace the input
    // between installing this probe and typing the key.
    await page.evaluate(
      (selector) =>
        document.addEventListener(
          "keydown",
          (event) => {
            if (event.key === "Enter" && event.target.matches(selector))
              window.postTime = performance.now();
          },
          { once: true, capture: true },
        ),
      replySelector,
    );
    await page.keyboard.press("Enter");
    const firstThread = page.locator('.comment-bubble[data-comment-id="1"]');
    await firstThread.getByText(reply, { exact: true }).waitFor();
    contextual.replyMs = await page.evaluate(
      () => performance.now() - window.postTime,
    );
    assert(Number.isFinite(contextual.replyMs) && contextual.replyMs >= 0);
    assert.equal(
      await firstThread.getByText(reply, { exact: true }).count(),
      1,
    );
    assert(
      !(
        await page.locator('.comment-bubble[data-comment-id="2"]').innerText()
      ).includes(reply),
    );
    assert.equal(
      await page.locator(".doc-page").getByText(reply, { exact: true }).count(),
      0,
    );
    await page.waitForTimeout(240);
    await page.screenshot({ path: path.join(out, side + "-reply.png") });
    if (side === "local") {
      await anchor.dblclick();
      await page.waitForTimeout(200);
      const sel = await snap();
      contextual.selected = [sel.anchor, sel.head];
      assert.notEqual(sel.anchor, sel.head);
      assert.equal(sel.panes.length, 0);
    }
    await page.locator(".ribbon-mode-btn[aria-haspopup=menu]").first().click();
    await page.locator("button[role=menuitemradio]").last().click();
    await page.locator(".comments-pane .comment-author").first().waitFor();
    await page.waitForTimeout(400);
    await page.screenshot({ path: path.join(out, side + "-list.png") });
    const list = await snap();
    assert(
      list.panes[0].text.indexOf(reply) > 0 &&
        list.panes[0].text.indexOf(reply) <
          list.panes[0].text.indexOf("请检查第二项。"),
    );
    put(side + "-summary.json", { initial, contextual, list });
    const states = { opening, initial, contextual, list };
    if (side === "local") {
      const card = page.locator(".comments-pane .comment-card").first();
      await card.locator(".comment-card-edit").click();
      const text = card.locator("textarea");
      assert.equal(await text.inputValue(), "核对样本数与录入日期。");
      await text.fill("核查修订及脚注。");
      await text.press("Control+Enter");
      await card.getByText("核查修订及脚注。").waitFor();
      await page.locator(".comments-pane-close").click();
      await page.locator(".comments-pane").waitFor({ state: "hidden" });
      await anchor.click();
      await page.locator(".comments-pane").first().waitFor();
      assert(await card.getByText("核查修订及脚注。").isVisible());
      await page
        .locator(".ribbon-mode-btn[aria-haspopup=menu]")
        .first()
        .click();
      await page.locator("button[role=menuitemradio]").first().click();
      await page.locator(".comments-pane").waitFor({ state: "hidden" });
      await page.setViewportSize({ width: 760, height: 860 });
      await page.waitForTimeout(450);
      const fitted = await snap();
      await anchor.click();
      await page.waitForTimeout(270);
      states.fittedClick = await snap();
      await page.screenshot({ path: path.join(out, "local-narrow-fit.png") });
      // End now selects 500%. Keep the original 200% off-screen case.
      const slider = page.locator(".zoom-slider");
      const steps = await slider.evaluate(
        (el) => (200 - Number(el.min)) / Number(el.step),
      );
      assert(Number.isInteger(steps) && steps > 0);
      await slider.press("Home");
      for (let i = 0; i < steps; i++) await slider.press("ArrowRight");
      await page.waitForTimeout(450);
      const narrow = await snap();
      states.fitted = fitted;
      states.narrow = narrow;
      await anchor.click();
      await page.waitForTimeout(330);
      states.fallback = await snap();
      await page.screenshot({ path: path.join(out, "local-narrow.png") });
    }
    if (side === "local") {
      await page.evaluate(() => sessionStorage.setItem("readonly", "true"));
      await page.setViewportSize({ width: 1440, height: 960 });
      await page.reload();
      await anchor.waitFor();
      await page.waitForTimeout(420);
      assert.equal(
        await page.locator(".doc-page").getAttribute("contenteditable"),
        "false",
      );
      await anchor.click();
      await page.waitForTimeout(230);
      assert.equal(await input.count(), 0);
      states.readonly = await snap();
      assert.deepEqual(states.readonly.focused, ["1"]);
      assert.equal(states.readonly.panes.length, 0);
      await page.screenshot({ path: path.join(out, "local-readonly.png") });
      await verifyBalloons(page, side, true);
    }
    put(side + "-summary.json", states);
    assert.deepEqual(errors, []);
    assert.deepEqual(requests, []);
    return states;
  } finally {
    const state = await page.evaluate(() => ({
      text: document.body.innerText.slice(-1300),
      html: document.querySelector(".doc-page")?.outerHTML.slice(0, 8000),
      buttons: [...document.querySelectorAll("button")]
        .filter((e) => (e.dataset.tip || e.textContent).includes("批注"))
        .map((e) => e.outerHTML.slice(0, 220)),
    }));
    put(side + ".json", { state, errors, requests });
    if (errors.length)
      await page.screenshot({ path: path.join(out, side + "-error.png") });
    await page.close();
  }
}
function compare(results) {
  const relative = (snap, box) => ({
    ...box,
    x: box.x - snap.paper.x,
    y: box.y - snap.paper.y,
  });
  const report = {};
  for (const [side, { initial, contextual: c, list }] of Object.entries(
    results,
  )) {
    assert.equal(c.zoom, "100%");
    assert.deepEqual(c.paper, initial.paper);
    assert.deepEqual(c.onHit, c.onCheck);
    assert.equal(c.panes.length, 0);
    assert.deepEqual(
      c.anchors.map((a) => a.text),
      ["研究样本数 42", "分析结果（复测）"],
    );
    assert(c.anchors.every((a) => a.box.width > 0 && a.box.height > 0));
    assert.deepEqual(
      c.revisions.map((r) => r.text),
      ["12 ms", "24 ms"],
    );
    const [deleted, inserted] = c.revisions;
    assert(inserted.box.width > 0);
    assert(
      deleted.box.width > 0 ||
        c.bubbles.some((b) => b.text.includes("删除: 12 ms")),
    );
    assert.equal(c.noteRef.text, "1");
    assert(c.noteRef.box.width > 0);
    assert(Math.abs(c.noteRef.box.x - inserted.box.x - inserted.box.width) < 1);
    assert(c.noteRef.box.y < inserted.box.y);
    assert.equal(c.note.text, "脚注：单位为毫秒。");
    assert(
      c.note.box.y > c.anchors[1].box.y &&
        c.note.box.y + c.note.box.height <= c.paper.y + c.paper.height,
    );
    assert(c.bubbles.some((b) => b.text.includes("核对样本数与录入日期。")));
    assert(c.bubbles.some((b) => b.text.includes("此处引用了第一段。")));
    let bottom = 0;
    for (const { box } of c.bubbles) {
      assert(box.x >= c.paper.x + c.paper.width && box.x + box.width <= 1440);
      assert(box.y >= bottom);
      bottom = box.y + box.height;
    }
    assert.equal(list.panes.length, 1);
    const pane = list.panes[0];
    assert.equal(pane.box.width, 264);
    assert(pane.box.x >= list.paper.x + list.paper.width);
    assert(pane.text.includes("“研究样本数 42”"));
    assert(pane.text.includes("“分析结果（复测）”"));
    const author = list.authors[0];
    assert.equal(author.text, "Reviewer_Long_Author_Name_研究小组");
    assert(author.client >= author.scroll && author.box.height >= 30);
    report[side] = {
      clickToPaintMs: c.clickToPaintMs,
      replyMs: c.replyMs,
      anchors: c.anchors.map((a) => relative(c, a.box)),
      note: relative(c, c.note.box),
      ref: relative(c, c.noteRef.box),
      inlineDeletion: deleted.box.width > 0,
      bubbleWidth: c.bubbles[0].box.width,
    };
  }
  assert.equal(report.local.inlineDeletion, true);
  assert.equal(report.up.inlineDeletion, true);
  const prefix = (side) =>
    JSON.parse(fs.readFileSync(path.join(out, side + "-balloons.json"), "utf8"))
      .comments.preWidth;
  assert.equal(
    report.local.ref.x - prefix("local"),
    report.up.ref.x - prefix("up"),
  );
  assert.equal(report.local.bubbleWidth, report.up.bubbleWidth);
  const l = results.local;
  assert.deepEqual(l.contextual.focused, ["1"]);
  assert.deepEqual(l.fittedClick.paper, l.fitted.paper);
  assert.deepEqual(l.fittedClick.focused, ["1"]);
  assert.equal(l.fittedClick.panes.length, 0);
  assert.equal(l.narrow.zoom, "200%");
  assert(l.narrow.bubbles[0].box.x > 760);
  assert.equal(l.fallback.panes.length, 1);
  assert(l.fallback.panes[0].text.includes("核查修订及脚注。"));
  assert.deepEqual(report.local.note, report.up.note);
  for (let i = 0; i < 2; i++) {
    assert.equal(report.local.anchors[i].x, report.up.anchors[i].x);
    assert(Math.abs(report.local.anchors[i].y - report.up.anchors[i].y) <= 1);
  }
  return report;
}
(async () => {
  const before = await fixture(),
    browser = await chromium.launch({ channel: "chrome", headless: true });
  try {
    const results = {};
    for (const side of ["local", "up"])
      results[side] = await measure(browser, side, before);
    const report = {
      sha256: sha(before),
      chrome: browser.version(),
      ...compare(results),
    };
    put("comparison.json", report);
    console.log(JSON.stringify(report));
  } finally {
    await browser.close();
  }
})().catch((e) => {
  console.log(e.errors?.slice(0, 3) || e);
  process.exitCode = 1;
});
