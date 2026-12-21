const fs = require("node:fs"),
  path = require("node:path"),
  assert = require("node:assert/strict");
const root = path.resolve(__dirname, "../.."),
  dir = path.join(root, ".tmp/parity"),
  phone = path.join(root, ".tmp/phone-local");
const read = (file) => fs.readFileSync(file, "utf8");
const json = (file) => JSON.parse(read(file));
const data = json(path.join(dir, "results.json")),
  ui = json(path.join(phone, "review13-ui/browser.json")),
  stream = json(path.join(phone, "review13-stream/browser.json"));
assert(ui.passed && stream.passed && data.entries.length === 66);
const review = read(path.join(dir, "panel11/review.md"));
const mapping = json(path.join(dir, "panel11-key.json"));
// Refuse to attach a review to different images.
const verified = (key, i, file) => {
  const side = i ? (mapping[key] === "A" ? "B" : "A") : mapping[key];
  assert(
    fs
      .readFileSync(path.join(dir, "panel11", key + "-" + side + ".png"))
      .equals(fs.readFileSync(file)),
    key + " evidence changed",
  );
};
const png = (file) =>
  "data:image/png;base64," + fs.readFileSync(file).toString("base64");
const assets = {};
const photo = (f) => path.join(phone, f + ".png");
for(const group of ["verified-stream","verified-flow"])assert(json(path.join(phone,group,"browser.json")).passed);
const largeShots=["verified-stream/referenceTurn-chat-440","verified-stream/revealAndTool-tools-440",
  "verified-stream/referenceTurn-drawer-440","verified-flow/nested-tree-440","verified-flow/nested-changes-440"];
const cases = [
  [
    "chat",
    "review13-stream/referenceTurn-chat",
    "会话",
    "同一份 Paseo 示例正文与五次工具调用。新版使用平铺顶栏和 78 px 的两行输入区。加号、文件面板、变更入口取决于电脑授权。右侧显示消息时间。输入框上方为上次完整审阅的 Git 增删行数，来自隔离仓库的实际修改，与示例对话无关。",
  ],
  [
    "chat",
    "review13-stream/revealAndTool-settled-dark",
    "工具调用",
    "本组沿用会话参考图，缺同内容工具详情对照。工具按竖线排列。右侧是中文深色读文件、编辑、命令场景。工具行的同输入按压对照见「文件与工具」。完成后点按可看底部详情，实时日志可在对话里展开。",
  ],
  [
    "sidebar",
    "review13-ui/mobile-drawer-dark",
    "侧栏",
    "手机侧栏已全宽展示。顶部有搜索和历史入口，按已知状态和草稿分组，未取得运行状态的会话归到历史会话。",
  ],
  [
    "files",
    "review13-flow/nested-tree-390",
    "文件树",
    "两侧均显示连续差异的文件跳转面板。新版按目录分层，显示文件类型图标、增删汇总和状态方框。右侧贴底占屏高 65%，点标题可搜索目录或文件，显示文件增删和状态。右侧使用 Paseo 示例改动和真实临时 Git 仓库，更新日志仅取开头 40 行作为改动前的文件。",
  ],
  [
    "diff",
    "review13-flow/continuous-opened-390",
    "Git Diff",
    "两侧均使用连续差异、单列行号及浮动文件树。新版用行底色区分增删，保留行号和分段菜单。右上角可看分支信息，长代码默认可横向滚动，更多菜单包含文件序号与换行开关。右侧底栏打开提交与操作面板，单文件视图仍保留双列行号。",
  ],
].map(([a, b, title, note], i) => {
  const file = path.resolve(
    root,
    "../../reference/paseo/assets/store-screenshots/raw/iphone",
    a + ".png",
  );
  verified("S" + (i + 1), 0, file);
  verified("S" + (i + 1), 1, photo(b));
  assets[a] ??= png(file);
  assets[b] = png(photo(b));
  const large=largeShots[i];
  verified("S"+(6+i),0,file);
  verified("S"+(6+i),1,photo(large));
  for(const f of [file,photo(large)]){
    const bytes=fs.readFileSync(f);
    assert.equal(bytes.readUInt32BE(16),1320);
    assert.equal(bytes.readUInt32BE(20),2868);
  }
  assets[large]=png(photo(large));
  return { a, b, large, title, note };
});
const workflow = json(path.join(phone, "review13-flow/browser.json"));
assert(
  workflow.passed &&
    workflow.cases.continuous.passed &&
    workflow.cases.review.passed,
);
const extra = [
  [
    "diff",
    "review13-flow/continuous-folded-390",
    "连续差异",
    "补充对照，未计入盲审。两侧均有多文件连续模式和增删统计。右侧支持折叠单文件、固定文件头、单列行号、分段导航和跳转。",
  ],
  [
    "files",
    "review13-flow/continuous-file-tree-320",
    "连续跳转",
    "补充对照，未计入盲审。右侧在 320 px 宽的连续差异视图中打开文件树，保留分区和查找。",
  ],
];
for (const [a, b, title, note] of extra) {
  assets[b] = png(photo(b));
  cases.push({ a, b, title, note });
}
const prior = [
  "parity-ui/mobile-dark",
  "parity-stream/revealAndTool-activity",
  "parity-ui/mobile-drawer-dark",
  "parity-flow/continuous-file-tree-320",
  "parity-flow/continuous-opened-390",
];
prior.forEach((id, index) => {
  assets[id] = png(photo(id));
  cases[index].prior = id;
  cases[index].baselines = [id];
  for (const round of [3, 4, 5, 6, 8, 10, 11, 12]) {
    const previous = cases[index].b.replace(/^review13-/, "review" + round + "-")
      .replace("settled-dark",round>=10?"settled-dark":"settled")
      .replace("nested-tree",round>=10?"nested-tree":"continuous-tree");
    cases[index].baselines.push(previous);
    assets[previous] = png(photo(previous));
  }
});
const gallery = [
  ["review13-ui/mobile-dark", "会话 · 深色"],
  ["review13-stream/revealAndTool-activity", "参数展开"],
  ["review13-ui/git-tree-390", "单文件跳转"],
  ["review13-ui/git-diff-wrap-390", "单文件差异"],
  ["review13-ui/mobile-thread", "会话 · 浅色"],
  ["review13-ui/mobile-small", "320 窄屏"],
  ["review13-ui/mobile-multiline", "多行草稿"],
  ["review13-stream/revealAndTool-running", "执行过程"],
  ["review13-stream/revealAndTool-detail", "工具详情"],
  ["review13-ui/files-390", "工作区文件"],
  ["review13-ui/file-markdown-390", "文档预览"],
  ["review13-ui/file-source-390", "源码预览"],
  ["review13-ui/git-changes-390", "变更列表"],
  ["review13-ui/git-review-comment-390", "行内批注"],
  ["review13-flow/continuous-opened-390", "连续差异"],
  ["review13-flow/continuous-sticky-390", "吸顶文件头"],
  ["review13-flow/review-reopened-320", "恢复批注"],
  ["review13-flow/editor-compare-320", "编辑对比"],
  ["review13-flow/uploads-image-only-390", "附件待发"],
  ["review13-flow/uploads-sent-390", "发送后"],
  ["review13-flow/steer-delivered-320", "补充指令"],
  ["review13-flow/continuous-summary-390", "工作区增删统计"],
  ["review13-stream/referenceTurn-before-review", "查阅变更前"],
  ["review13-stream/referenceTurn-chat", "查阅变更后"],
  ["review13-ui/mobile-usage","上下文用量"],
  ["review13-ui/mobile-session-menu","会话操作"],
  ["review13-flow/continuous-branch-390","分支信息"],
  ["review13-flow/continuous-options-390","换行选项"],
  ["review13-flow/nested-folded-390","嵌套目录收起"],
  ["review13-flow/nested-selected-390","跳转到源文件"],
  ["review13-stream/revealAndTool-settled","工具调用 · 浅色"],
  ["verified-flow/nested-scrolled-440","长行横向滚动"],
];
for (const [f] of gallery) assets[f] = png(photo(f));
let horizontalIndex = 0;
const entries = data.entries.map((e, i) => {
  const src = (end) =>
    [0, 1].map((s) => {
      const file = path.join(
        dir,
        "pairs",
        e.name + (end ? "-end-" : "-") + s + ".png",
      );
      if (!end) verified("C" + (101 + i), s, file);
      else {
        if (s === 0) horizontalIndex++;
        verified("H" + horizontalIndex, s, file);
      }
      return png(file);
    });
  return {
    ...e,
    images: src(false),
    end: e.metrics[0].scroll?.[1] ? src(true) : null,
  };
});
assert.equal(horizontalIndex, 10);
const sample = json(path.join(dir, "panel11/pairs.json"));
for (const [i, item] of entries.entries()) {
  const key = "C" + (101 + i);
  for (let s = 0; s < 2; s++) {
    const side = s ? (mapping[key] === "A" ? "B" : "A") : mapping[key];
    assert.deepEqual(sample[key][side], item.metrics[s]);
  }
}
data.trace.forEach((records, i) => {
  const id = "T" + (i + 1);
  for (const side of ["A", "B"])
    assert.deepEqual(
      sample[id][side],
      records.map((f) => [f[0], f[side === mapping[id] ? 1 : 2]]),
    );
});
assert(
  data.entries.every(
    (e) =>
      !e.pixels &&
      JSON.stringify(e.metrics[0]) === JSON.stringify(e.metrics[1]),
  ),
);
assert(data.trace.every((t) => t.every((row) => row[1] === row[2])));
assert(
  data.entries
    .filter((e) => e.id === "release")
    .every((e) => e.metrics.every((m) => m.edgeClicks === 0 && m.innerClicks === 1)),
);
for (const [id, count] of [["pressed", 1], ["disabled", 0]]) {
  const items = data.entries.filter((e) => e.id === id);
  assert(items.length === 6 && items.every(e => e.metrics.every(m => m.centerClicks === count)));
}
const store=json(path.join(dir,"store-tests/results.json")).map((e,i)=>{
  const key="V"+(i+1);
  const images=[0,1].map(s=>{
    const side=s?(mapping[key]==="A"?"B":"A"):mapping[key];
    const f=path.join(dir,"store-tests",e.name+"-"+s+".png");
    verified(key,s,f);
    assert.deepEqual(sample[key][side],e.events[s]);
    return png(f);
  });
  assert.equal(e.pixels,0);
  assert.deepEqual(e.events[0],e.events[1]);
  return {...e,images};
});
assert.equal(store.length,42);
assert(fs.readFileSync(path.join(dir,"panel11","single.png")).equals(fs.readFileSync(photo("review13-stream/revealAndTool-detail"))));
assert(fs.readFileSync(path.join(dir,"panel11","scrolled.png")).equals(fs.readFileSync(photo("verified-flow/nested-scrolled-440"))));
const report = {
  store,
  work: Object.keys(workflow.cases).filter((k) => workflow.cases[k].passed),
  ...data,
  entries,
  cases,
  assets,
  gallery,
  review,
  mapping,
  ui: Object.keys(ui.checks),
  flow: Object.keys(stream.cases),
  frames: stream.cases.revealAndTool.burstFrames,
};
const doc = read(path.join(__dirname, "review.html")).replace(
  "/*PAYLOAD*/",
  () => JSON.stringify(report).replaceAll("<", "\\u003c"),
);
fs.writeFileSync(
  path.resolve(root, "../Native-Science-Mobile-Review.html"),
  doc,
);
const dest = path.join(root, "docs/mobile/parity-2026-12-17");
fs.mkdirSync(dest, { recursive: true });
for (const [file, src] of Object.entries({
  "blind.md": "panel11/review.md",
  "round1.md": "panel/review.md",
  "round2.md": "panel2/review.md",
  "round3.md": "panel3/review.md",
  "round4.md": "panel4/review.md",
  "round10.md":"panel10/review.md",
  "round9.md":"panel9/review.md",
  "round8.md":"panel8/review.md",
  "round7.md":"panel7/review.md",
  "round6.md":"panel6/review.md",
  "store-metrics.json":"store-tests/results.json",
  "round5.md": "panel5/review.md",
  "metrics.json": "results.json",
  "key.json": "panel11-key.json",
}))
  fs.copyFileSync(path.join(dir, src), path.join(dest, file));
const archive = new (require("jszip"))();
const panel = path.join(dir, "panel11");
for (const file of fs.readdirSync(panel).sort()) {
  if (file === "pairs.json" || /^(?:[CSHV]\d+-[AB]|single|scrolled)\.png$/.test(file))
    archive.file(file, fs.readFileSync(path.join(panel, file)));
}
archive.file("README.txt", read(path.join(__dirname, "instructions.txt")));
archive
  .generateAsync({ type: "nodebuffer", compression: "DEFLATE" })
  .then((bytes) => fs.writeFileSync(path.join(dest, "samples.zip"), bytes));
console.log("Wrote report", doc.length);
