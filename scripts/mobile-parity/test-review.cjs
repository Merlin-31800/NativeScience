const { chromium } = require("playwright-core"),
  path = require("node:path"),
  { pathToFileURL } = require("node:url"),
  assert = require("node:assert/strict");
(async () => {
  const browser = await chromium.launch({ channel: "msedge", headless: true });
  try {
    const page = await browser.newPage({
        viewport: { width: 720, height: 1080 },
      }),
      errors = [];
    page.on("pageerror", (err) => errors.push(err.message));
    await page.route(/^https?:/, (r) => r.abort());
    page.setDefaultTimeout(3500);
    await page.goto(
      pathToFileURL(
        path.resolve(__dirname, "../../../Native-Science-Mobile-Review.html"),
      ).href,
    );
    const validate = async () => {
      await page.evaluate(async () => {
        await Promise.all([...document.images].map((e) => e.decode()));
        if (document.documentElement.scrollWidth > innerWidth + 1)
          throw Error("overflow");
      });
    };
    const shot = async (name) =>
      page.screenshot({
        path: path.resolve(__dirname, "../../.tmp/parity/" + name + ".png"),
      });
    await validate();
    await shot("screen");
    const choose = async (name) =>
      page.getByRole("button", { name, exact: true }).click();
    const widths=()=>page.locator("#show img").evaluateAll(imgs=>imgs.map(i=>i.naturalWidth).sort((a,b)=>a-b));
    assert.deepEqual(await widths(),[1320,1320]);
    for(let i=0;i<5;i++){
      await page.locator("#scene button").nth(i).click();
      await validate();
      assert.deepEqual(await widths(),[1320,1320]);
      await choose("改看 390 px");
      await validate();
      assert.deepEqual(await widths(),[390,1320]);
      await choose("改看 440 px ×3");
    }
    await page.locator("#scene button").first().click();
    await choose("改看 390 px");
    await choose("改前 / 改后");
    assert.equal(await page.locator("#left").innerText(), "改前");
    await validate();
    const before = await page.locator("#show img").evaluateAll(imgs => imgs.map(img => img.src));
    const baseline = page.getByLabel("改前版本");
    await baseline.selectOption("1");
    await validate();
    const after = await page.locator("#show img").evaluateAll(imgs => imgs.map(img => img.src));
    assert.equal(after.filter((src, i) => src !== before[i]).length, 1);
    await baseline.selectOption("2");
    await validate();
    const fourth = await page.locator("#show img").evaluateAll(imgs => imgs.map(img => img.src));
    assert.equal(fourth.filter((src, i) => src !== after[i]).length, 1);
    assert.match(await page.locator("#desc").innerText(), /28 px/);
    await baseline.selectOption("3");
    await validate();
    assert.match(await page.locator("#desc").innerText(), /Git 增删统计/);
    await baseline.selectOption("4");
    await validate();
    assert.match(await page.locator("#desc").innerText(), /用量圆环/);
    await baseline.selectOption("5");
    await validate();
    assert.match(await page.locator("#desc").innerText(), /工具名称/);
    await baseline.selectOption("6");
    await validate();
    assert.match(await page.locator("#desc").innerText(), /复测会话/);
    await baseline.selectOption("7");
    await validate();
    assert.match(await page.locator("#desc").innerText(), /复测同一组/);
    await baseline.selectOption("8");
    await validate();
    assert.match(await page.locator("#desc").innerText(), /复查对话/);
    await choose("对照 Paseo");
    assert.equal(await page.locator("#left").innerText(), "Paseo");
    await choose("左右并排");
    await validate();
    await choose("滑动对比");
    const b = await page.locator(".screen").boundingBox();
    await page.mouse.move(b.x + b.width / 2, b.y + 100);
    await page.mouse.down();
    await page.mouse.move(b.x + 30, b.y + 100);
    await page.mouse.up();
    assert.equal(await page.locator("#range").inputValue(), "8");
    await choose("文字与表格");
    await choose("四列表格");
    await validate();
    await shot("table");
    await page.getByLabel("样本宽度").selectOption("320");
    await choose("深色");
    await choose("长路径表格");
    await choose("查看行尾");
    await validate();
    await choose("发送动效");
    const hold = await page.getByText("按住试试").boundingBox();
    await page.mouse.move(hold.x + 30, hold.y + 10);
    await page.mouse.down();
    assert.equal(await page.locator("#heading").textContent(), "按下");
    await page.mouse.up();
    await page.waitForFunction(
      () => document.querySelector("#heading").textContent === "松开",
    );
    await choose("回复逐帧");
    await choose("播放");
    await page.waitForFunction(
      () => document.querySelector("#a").textContent.length > 3,
    );
    await choose("暂停");
    for (const width of [390, 320, 880]) {
      await page.setViewportSize({ width, height: 844 });
      const mode = page.locator("#mode button");
      for (let i = 0; i < 6; i++) {
        await mode.nth(i).click();
        const scene = page.locator("#scene button");
        for (let j = 0; j < (await scene.count()); j++) {
          await scene.nth(j).click();
          await validate();
        }
      }
    }
    for (const [label, expected] of [["差异长行","长行横向滚动"],["工具松开","松开工具"],["嵌套文件树","展开目录"],["输入与焦点", "会话 · 深色"], ["工具详情", "工具详情"], ["文件预览", "文档预览"], ["增删统计", "工作区增删统计"]]) {
      await page.locator("#matrix").getByRole("link", { name: label, exact: true }).click();
      assert.equal(await page.locator("#heading").innerText(), expected);
      await validate();
    }
    await page.locator("#reviewLink").click();
    assert(await page.locator("#audit").isVisible());
    assert.deepEqual(errors, []);
    console.log("Report OK");
  } finally {
    await browser.close();
  }
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
