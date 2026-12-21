const fs = require("node:fs"),
  path = require("node:path"),
  crypto = require("node:crypto");
const root = path.resolve(__dirname, "../.."),
  dir = path.join(root, ".tmp/parity");
const { entries, trace } = require(path.join(dir, "results.json"));
const packet = process.argv[2] || "panel";
if (!/^panel\d*$/.test(packet)) throw Error("specify a panel number");
const out = path.join(dir, packet);
fs.mkdirSync(out, { recursive: true });
if (fs.existsSync(path.join(out, "review.md")))
  throw Error("Keep the reviewed sample unchanged; use another panel number");
fs.copyFileSync(path.join(__dirname, "instructions.txt"), path.join(out, "instructions.txt"));
const map = {},
  pairs = {};
function pair(key, paths, info) {
  const swap = crypto.randomInt(2);
  map[key] = swap ? "B" : "A";
  pairs[key] = {};
  for (let s = 0; s < 2; s++) {
    const i = swap ^ s,
      letter = "AB"[s];
    if (paths)
      fs.copyFileSync(paths[i], path.join(out, key + "-" + letter + ".png"));
    if (info) pairs[key][letter] = info[i];
  }
}
entries.forEach((item, i) =>
  pair(
    "C" + (i + 101),
    [0, 1].map((s) => path.join(dir, "pairs", item.name + "-" + s + ".png")),
    item.metrics,
  ),
);
trace.forEach((t, i) =>
  pair(
    "T" + (1 + i),
    null,
    [1, 2].map((s) => t.map((row) => [row[0], row[s]])),
  ),
);
const storePath=path.join(dir,"store-tests");
const storeEntries=JSON.parse(fs.readFileSync(path.join(storePath,"results.json"),"utf8"));
storeEntries.forEach((e,i)=>pair("V"+(i+1),[0,1].map(s=>path.join(storePath,e.name+"-"+s+".png")),e.events));
const pages = [
  ["chat", "review13-stream/referenceTurn-chat"],
  ["chat", "review13-stream/revealAndTool-settled-dark"],
  ["sidebar", "review13-ui/mobile-drawer-dark"],
  ["files", "review13-flow/nested-tree-390"],
  ["diff", "review13-flow/continuous-opened-390"],
  ["chat", "verified-stream/referenceTurn-chat-440"],
  ["chat", "verified-stream/revealAndTool-tools-440"],
  ["sidebar", "verified-stream/referenceTurn-drawer-440"],
  ["files", "verified-flow/nested-tree-440"],
  ["diff", "verified-flow/nested-changes-440"],
];
pages.forEach(([file, target], i) =>
  pair("S" + (i + 1), [
    path.resolve(
      root,
      "../../reference/paseo/assets/store-screenshots/raw/iphone",
      file + ".png",
    ),
    path.resolve(root, ".tmp/phone-local", target + ".png"),
  ]),
);
entries
  .filter((e) => e.metrics[0].scroll?.[1] > 0)
  .forEach((e, i) =>
    pair(
      "H" + (i + 1),
      [0, 1].map((s) => path.join(dir, "pairs", e.name + "-end-" + s + ".png")),
    ),
  );
fs.copyFileSync(
  path.join(root, ".tmp/phone-local/review13-stream/revealAndTool-detail.png"),
  path.join(out, "single.png"),
);
fs.copyFileSync(path.join(root,".tmp/phone-local/verified-flow/nested-scrolled-440.png"),path.join(out,"scrolled.png"));
fs.writeFileSync(path.join(out, "pairs.json"), JSON.stringify(pairs));
fs.writeFileSync(path.join(dir, packet + "-key.json"), JSON.stringify(map));
