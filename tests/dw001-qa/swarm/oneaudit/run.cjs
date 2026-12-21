// Standalone forensic checks for the synthetic DW-001 exercise. No app code or model calls.
"use strict";
const fs = require("node:fs");
const path = require("node:path");
const { createHash } = require("node:crypto");
const JSZip = require("jszip");
const { DOMParser } = require("@xmldom/xmldom");
const source = require("../aidata/materials.json");
const sha = (b) => createHash("sha256").update(b).digest("hex");
const norm = (s) =>
  String(s ?? "")
    .normalize("NFKC")
    .replace(/[\s\u00ad\u200b-\u200f\ufeff]/g, "")
    .replace(/[–—]/g, "-");
const names = {
  w: "http://schemas.openxmlformats.org/wordprocessingml/2006/main",
  wp: "http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing",
  a: "http://schemas.openxmlformats.org/drawingml/2006/main",
  c: "http://schemas.openxmlformats.org/drawingml/2006/chart",
  m: "http://schemas.openxmlformats.org/officeDocument/2006/math",
  r: "http://schemas.openxmlformats.org/officeDocument/2006/relationships",
  w14: "http://schemas.microsoft.com/office/word/2010/wordml",
  w15: "http://schemas.microsoft.com/office/word/2012/wordml",
};
const all = (el, k, ns = "w") =>
  Array.from(el?.getElementsByTagNameNS(names[ns] || "*", k) || []);
const first = (el, k, ns) => all(el, k, ns)[0];
const attr = (el, k, ns = "w") => el?.getAttributeNS(names[ns], k) || "";
const val = (el, k) => attr(first(el, k), "val");
const enabled = (el, k) =>
  !!first(el, k) && !/^(0|false|off)$/.test(val(el, k));
const text = (el) =>
  all(el, "t")
    .map((t) => t.textContent)
    .join("");
const inst = (el) =>
  [
    ...all(el, "instrText").map((x) => x.textContent),
    ...all(el, "fldSimple").map((x) => attr(x, "instr")),
  ]
    .join(" ")
    .trim();
const nonEmptyEvery = (list, pred) => list.length > 0 && list.every(pred);
function parseXml(s) {
  if (/<!DOCTYPE/i.test(s)) throw Error("禁止外部 XML 声明");
  const errors = [];
  const collect = (e) => errors.push(String(e).slice(0, 160));
  const d = new DOMParser({
    errorHandler: { warning: collect, error: collect, fatalError: collect },
  }).parseFromString(s, "text/xml");
  if (errors.length || !d?.documentElement)
    throw Error("XML 无效 " + errors[0]);
  return d;
}
const near = (n, x, delta = 1) => n !== "" && Math.abs(Number(n) - x) <= delta;
function audit() {
  const checks = [];
  const mark = (group, item, passed, detail) =>
    checks.push({
      group,
      item,
      status: passed == null ? "复核" : passed ? "通过" : "未通过",
      detail,
    });
  async function examine(bytes) {
    const z = await JSZip.loadAsync(bytes, { checkCRC32: true });
    const xml = async (file) =>
      z.file(file) ? parseXml(await z.file(file).async("string")) : null;
    const part = (n) => xml("word/" + n + ".xml");
    const rels = async (file) => {
      const r = await xml(
        path.posix.join(
          path.posix.dirname(file),
          "_rels",
          path.posix.basename(file) + ".rels",
        ),
      );
      const paths = new Map();
      for (const e of all(r, "Relationship", "*")) {
        if (e.getAttribute("TargetMode") === "External") continue;
        const t = e.getAttribute("Target");
        const key = path.posix.normalize(
          t.startsWith("/")
            ? t.slice(1)
            : path.posix.join(path.posix.dirname(file), t),
        );
        if (z.file(key)) paths.set(e.getAttribute("Id"), key);
      }
      return paths;
    };
    const doc = await part("document"),
      links = await rels("word/document.xml");
    if (!first(doc, "body")) throw Error("缺少 Word 正文");
    const paras = all(doc, "p").map((p, index) => ({
      p,
      index,
      style: val(p, "pStyle"),
      raw: text(p),
      t: norm(text(p)),
      field: inst(p),
    }));
    const isToc = (p) =>
      /^(TOC[1-9]|TableofFigures|目录[1-9]|图表目录)$/i.test(p.style) ||
      /^TOC\b/i.test(p.field);
    const body = paras.filter((p) => !isToc(p)),
      joined = body.map((b) => b.t).join("\n");
    const h = body.filter((p) => /^(Heading|标题)[123]$/i.test(p.style));
    const chapters = ["一", "二", "三", "四"].map((n, i) =>
      body.find((p) =>
        new RegExp("^第(" + n + "|" + (i + 1) + ")章").test(p.t),
      ),
    );
    mark(
      "正文",
      "四章完整且依次出现",
      chapters.every(
        (c, i) => c && (i === 0 || c.index > chapters[i - 1]?.index),
      ),
      chapters.map((p) => p?.raw),
    );
    mark(
      "正文",
      "第三章方法与第四章讨论均有实质段落",
      chapters[2] && chapters[3]
        ? [/模拟|材料|实验/, /结果|讨论|分析/].every((re, k) => {
            const start = chapters[k + 2].index,
              end = k
                ? (body.find(
                    (p) => p.index > start && /^参考文献|^附录/.test(p.t),
                  )?.index ?? Infinity)
                : chapters[3].index;
            const s = body
              .filter(
                (x) => x.index > start && x.index < end && x.t.length >= 30,
              )
              .map((p) => p.t)
              .join("");
            return re.test(s) && s.length >= 120;
          })
        : false,
      "每章至少 120 个长段落字符并含相关用词，语义待校对",
    );
    for (const [lang, head, keys, features] of [
      [
        "中文",
        /^(中文)?摘要[:：]?$/,
        /^关[键健]词[:：]?/,
        [/模拟/, /60(?:min|分钟)/i, /60%/, /80%/, /20个百分点/, /A1/, /A2/],
      ],
      [
        "英文",
        /^abstract:?$/i,
        /^keywords?:?/i,
        [
          /simulat|synthetic/i,
          /60min/i,
          /60%/,
          /80%/,
          /20percentagepoints/i,
          /A1/,
          /A2/,
        ],
      ],
    ]) {
      const start = body.findIndex((p) => head.test(p.t));
      const end = body.findIndex((p, i) => i > start && keys.test(p.t));
      const s =
        start >= 0 && end > start
          ? body
              .slice(start + 1, end)
              .map((p) => p.t)
              .join("")
          : "";
      const keywords = (body[end]?.raw || "")
        .replace(/^(?:关\s*键\s*词|key\s*words?)\s*[:：]?\s*/i, "")
        .split(/[;；,，、]/)
        .map((x) => x.trim())
        .filter(Boolean);
      const ordered =
        /A1.{0,16}A2.{0,100}60%.{0,16}80%|A1.{0,40}60%.{0,50}A2.{0,40}80%|A2.{0,40}80%.{0,50}A1.{0,40}60%/.test(
          s,
        );
      mark(
        "摘要",
        lang + " A1 对应 60% 且 A2 对应 80% 的顺序",
        ordered ? true : s ? null : false,
        "检验组别和百分比出现顺序，须另行确认实际语义",
      );
      const missing = features.filter((r) => !r.test(s)).map(String);
      mark(
        "摘要",
        lang + "摘要与结论关键字面事实",
        s.length > 0 && !missing.length,
        { characters: s.length, missing },
      );
      mark(
        "摘要",
        lang + "关键词五个",
        start >= 0 &&
          keywords.length === 5 &&
          new Set(keywords.map(norm)).size === 5,
        keywords,
      );
      if (lang === "中文")
        mark(
          "摘要",
          "约 500 字",
          s.length >= 400 && s.length <= 600 ? true : s.length ? null : false,
          "去空白字符 " + s.length + "，400 至 600 以外请人工核对",
        );
    }
    const facts = [
      /10mg[·/]L/,
      /0\.2(?:0+)?L/,
      /0\.1(?:0+)?g/,
      /10min/,
      /60min/,
      /模拟污染物X/,
      /波长/,
      /照度/,
      /温度/,
      /pH/i,
      /重复/,
      /统计检验/,
    ];
    const absentFacts = facts.filter((re) => !re.test(joined)).map(String);
    mark("正文", "模拟条件和缺项关键词", !absentFacts.length, {
      missing: absentFacts,
    });
    mark(
      "正文",
      "剔除原显著性断言",
      joined.length > 0 && !/证实A2显著优于A1/.test(joined),
      "排除原句，其他因果推断须人工核读",
    );
    mark(
      "正文",
      "缺失文献出处标记及风险",
      /参考文献/.test(joined) &&
        /待核|未提供|待确认/.test(joined) &&
        !/(10\.\d{4,9}\/|https?:\/\/)/i.test(joined),
      "核验是否列出待核与有无 DOI 或 URL，材料未给文献",
    );
    mark(
      "正文",
      "摘要语义、模拟条件、缺失项、结论与数据配对",
      null,
      "逐句对照材料，检查引文真实性、语义及统计推断",
    );
    const tableRows = all(doc, "tbl").map((t) =>
      all(t, "tr").map((r) => all(r, "tc").map((c) => norm(text(c)))),
    );
    const ix = tableRows.findIndex((rows) =>
      rows.some(
        (r) =>
          r.some((c) => c.includes("A1")) && r.some((c) => c.includes("A2")),
      ),
    );
    const tbl = all(doc, "tbl")[ix],
      rows = tableRows[ix] || [];
    const numeric = (s) => (s !== undefined && s !== "" ? Number(s) : NaN);
    const missed = source.data.filter(
      (d) =>
        !rows.some(
          (r) =>
            numeric(r[0]) === d.timeMin &&
            numeric(r[1]) === d.A1_mgPerL &&
            numeric(r[2]) === d.A2_mgPerL,
        ),
    );
    const header = rows[0] || [];
    const sameOrder =
      /A1/.test(header[1]) && /A2/.test(header[2]) && /浓度|mg/.test(header[1]);
    mark(
      "数据",
      "七个时点、两组浓度",
      !tbl ? false : sameOrder ? !missed.length : null,
      { header, missingMinutes: missed.map((d) => d.timeMin) },
    );
    const derived = source.data.map((d) => {
      const a = d.A1_mgPerL / source.conditions.initialMgPerL,
        b = d.A2_mgPerL / source.conditions.initialMgPerL;
      const cells = rows.filter((r) => numeric(r[0]) === d.timeMin);
      return {
        time: d.timeMin,
        ok:
          cells.length === 1 &&
          [a, b, 100 * (1 - a), 100 * (1 - b)].every((v, i) =>
            near(cells[0][i + 3], v, 1e-5),
          ),
      };
    });
    mark(
      "数据",
      "归一化浓度和降解百分数逐点复算",
      !tbl
        ? false
        : header.length === 7 &&
            header[3].includes("A1") &&
            header[4].includes("A2")
          ? rows.length === 8 && derived.every((d) => d.ok)
          : null,
      derived,
    );
    const tr = all(tbl, "tr");
    const borders = first(tbl, "tblBorders");
    const checkLine = (r, side, w) =>
      nonEmptyEvery(all(r, "tc"), (c) => {
        const b = first(first(c, "tcBorders"), side) || first(borders, side);
        return attr(b, "sz") === String(w) && attr(b, "val") === "single";
      });
    const vertical = all(tbl, "tcBorders")
      .concat(all(tbl, "tblBorders"))
      .some((b) =>
        ["left", "right", "insideV", "start", "end"].some(
          (k) => first(b, k) && !["none", "nil"].includes(val(b, k)),
        ),
      );
    const lines = [
      checkLine(tr[0], "top", 12),
      checkLine(tr[0], "bottom", 6),
      checkLine(tr.at(-1), "bottom", 12),
      !vertical,
    ];
    mark("数据", "顶、中、底三线和无显式竖线", lines.every(Boolean), {
      lines,
      pt: [1.5, 0.75, 1.5],
    });
    mark(
      "数据",
      "跨页重复表头",
      enabled(tr[0], "tblHeader"),
      tr.length + " 行",
    );
    const charts = [];
    for (const ref of all(doc, "chart", "c")) {
      const target = links.get(attr(ref, "id", "r"));
      if (!target) continue;
      const d = await xml(target),
        rel = await rels(target);
      const embedded = rel.get(attr(first(d, "externalData", "c"), "id", "r"));
      const pts = (el) =>
        all(el, "pt", "c")
          .sort(
            (a, b) =>
              Number(a.getAttribute("idx")) - Number(b.getAttribute("idx")),
          )
          .map((p) => first(p, "v", "c")?.textContent);
      const series = all(d, "ser", "c").map((s) => ({
        name: first(first(s, "tx", "c"), "v", "c")?.textContent,
        times: pts(first(s, "cat", "c") || first(s, "xVal", "c")),
        values: pts(first(s, "val", "c") || first(s, "yVal", "c")),
      }));
      let wb = false;
      if (embedded) {
        const book = await JSZip.loadAsync(
          await z.file(embedded).async("nodebuffer"),
          { checkCRC32: true },
        );
        wb =
          !!book.file("xl/workbook.xml") &&
          !!book.file("xl/worksheets/sheet1.xml");
      }
      charts.push({
        series,
        wb,
        line: !!(first(d, "lineChart", "c") || first(d, "scatterChart", "c")),
      });
    }
    mark(
      "数据",
      "可编辑曲线及嵌入工作簿",
      charts.some((c) => c.wb && c.line && c.series.length === 2),
      charts,
    );
    mark(
      "数据",
      "Ct/C0 曲线缓存共 14 点",
      charts.some((c) =>
        ["A1", "A2"].every((group) =>
          c.series.some(
            (s) =>
              s.name === group &&
              s.times.length === 7 &&
              s.values.length === 7 &&
              source.data.every(
                (d, i) =>
                  numeric(s.times[i]) === d.timeMin &&
                  near(
                    s.values[i],
                    d[group + "_mgPerL"] / source.conditions.initialMgPerL,
                    0.0001,
                  ),
              ),
          ),
        ),
      ),
      "逐点比对横坐标与纵坐标，另需核对工作簿编辑回写",
    );
    const eq = all(doc, "oMath", "m");
    const values = eq.map((e) => norm(e.textContent));
    mark(
      "公式",
      "原生 OMML 三式与分式",
      eq.length >= 3 &&
        eq.filter((e) => first(e, "f", "m")).length >= 3 &&
        [/η/, /ln/, /qt/].every((r) => values.some((x) => r.test(x))),
      values,
    );
    const terms = eq.map((e) => {
      const f = first(e, "f", "m");
      const normMath = (el) =>
        norm(el?.textContent).replace(/−/g, "-").replace(/[()]/g, "");
      return [
        normMath(first(f, "num", "m")),
        normMath(first(f, "den", "m")),
        normMath(e),
      ];
    });
    const expected = [
      ["C0-Ct", "C0", "η=C0-CtC0×100%"],
      ["C0-CtV", "m", "qt=C0-CtVm"],
      ["C0", "Ct", "lnC0Ct=kappt"],
    ];
    mark(
      "公式",
      "三式分子分母与原文数值结构",
      expected.every((row) =>
        terms.some((got) => row.every((v, i) => v === got[i])),
      )
        ? true
        : eq.length < 3
          ? false
          : null,
      terms,
    );
    const codes = body.map((b) => b.field).filter(Boolean);
    const seq = codes.filter((t) => /\bSEQ\s+(?:Equation|式|公式)/i.test(t));
    mark("公式", "公式自动编号", seq.length >= 3, seq);
    mark(
      "公式",
      "公式居中、编号靠右、引用跳转",
      null,
      "检查对齐、长式换行、编号更新与跳转",
    );
    const chars = [];
    for (const p of body) {
      const runs = all(p.p, "r").map((r) => ({
        text: text(r),
        align: val(r, "vertAlign"),
      }));
      const allText = runs.map((r) => r.text).join("");
      const attrs = runs.flatMap((r) => Array(r.text.length).fill(r.align));
      for (const [literal, offset, len, align] of [
        ["TiO2", 3, 1, "subscript"],
        ["SO42−", 2, 1, "subscript"],
        ["SO42−", 3, 2, "superscript"],
        ["Fe3+", 2, 2, "superscript"],
        ["m2·g−1", 1, 1, "superscript"],
        ["mg·L−1", 4, 2, "superscript"],
        ["m2·g−1", 4, 2, "superscript"],
        ["C0", 1, 1, "subscript"],
        ["Ct", 1, 1, "subscript"],
        ["qt", 1, 1, "subscript"],
        ["kapp", 1, 3, "subscript"],
        ["2025", 0, 4, ""],
        ["A2", 1, 1, ""],
      ]) {
        for (
          let i = allText.indexOf(literal);
          i >= 0;
          i = allText.indexOf(literal, i + 1)
        ) {
          const got = attrs.slice(i + offset, i + offset + len);
          chars.push({
            i: p.index,
            literal,
            offset,
            align,
            ok:
              got.length === len &&
              got.every((a) => a === align || (!align && a === "baseline")),
          });
        }
      }
    }
    for (const [desc, re] of [
      ["化学式及离子", /^(Ti|SO|Fe)/],
      ["单位指数", /^(m2|mg)/],
      ["变量", /^(C0|Ct|qt|kapp)/],
      ["普通数字", /^(2025|A2)/],
    ]) {
      const found = chars.filter((c) => re.test(c.literal));
      const terms = new Set(found.map((c) => c.literal));
      mark(
        "字符",
        desc + "原生格式",
        terms.size ===
          (desc === "化学式及离子" ? 3 : desc === "变量" ? 4 : 2) &&
          found.every((c) => c.ok),
        {
          terms: [...terms],
          occurrences: found.length,
          bad: found.filter((c) => !c.ok).slice(0, 16),
        },
      );
    }

    const appendix = body.find(
      (b) => /^附录/.test(b.t) && b.index > (chapters[3]?.index ?? -1),
    );
    const images = [];
    const modes = [
      "嵌入",
      "四周",
      "紧密",
      "穿越",
      "上下",
      "衬于文字下方",
      "浮于文字上方",
    ];
    for (const b of body)
      for (const d of all(b.p, "drawing")) {
        const blip = first(d, "blip", "a");
        if (!blip) continue;
        const target = links.get(attr(blip, "embed", "r"));
        const e = first(d, "extent", "wp"),
          a = first(d, "anchor", "wp");
        let mode = first(d, "inline", "wp") ? 0 : -1;
        for (const [i, k] of [
          "wrapSquare",
          "wrapTight",
          "wrapThrough",
          "wrapTopAndBottom",
          "wrapNone",
        ].entries()) {
          if (first(a, k, "wp"))
            mode =
              i === 4 && /^(false|0)$/.test(a.getAttribute("behindDoc"))
                ? 6
                : i + 1;
        }
        images.push({
          index: b.index,
          target,
          hash: target ? sha(await z.file(target).async("nodebuffer")) : null,
          width: Number(e?.getAttribute("cx")) / 360000,
          height: Number(e?.getAttribute("cy")) / 360000,
          mode: modes[mode] || "未知",
        });
      }
    const figures = source.files.images.map(({ file, widthCm }, i) => {
      const hash = sha(
        fs.readFileSync(path.join(__dirname, "../aidata", file)),
      );
      const found = images.filter(
        (b) =>
          b.index > (chapters[i ? 3 : 2]?.index ?? Infinity) &&
          b.index < (i ? appendix : chapters[3])?.index &&
          b.hash === hash,
      );
      mark(
        "插图",
        file + " 在指定章节且宽度正确",
        found.some((b) => near(b.width, widthCm, 0.02)),
        { widthCm, found },
      );
      return { hash, found };
    });
    mark(
      "插图",
      "双图并排、标签及中英共用图题",
      null,
      "核查 (a)(b) 与各自图片的对应关系、长宽比和同页性",
    );
    const demo = images.filter(
      (b) => b.index > appendix?.index && b.hash === figures[0].hash,
    );
    for (const mode of modes) {
      const hits = demo.filter((d) => d.mode === mode);
      mark("附录", mode + " 使用原装置图", hits.length === 1, hits);
    }
    mark(
      "附录",
      "七图尺寸相同且分别有锚定段落",
      demo.length === 7 &&
        new Set(demo.map((d) => d.index)).size === 7 &&
        demo.every(
          (d) =>
            d.width > 0 &&
            d.height > 0 &&
            near(d.width, demo[0].width, 0.01) &&
            near(d.height, demo[0].height, 0.01),
        ),
      demo.length,
    );
    mark(
      "附录",
      "同页七图、可读性、轮廓、文字穿越、前后层",
      null,
      "原生属性无法证明实际渲染差异，检查是否遮挡或越界",
    );
    const captions = body.filter(
      (p) =>
        /^[图表][34A]-\d+/.test(p.t) &&
        (/SEQ\s+"?[图表]/i.test(p.field) || /Caption|题注/i.test(p.style)),
    );
    const englishCaptions = body.filter((p) =>
      /^(?:Figure|Table)[34A]-\d+/i.test(p.t),
    );
    mark(
      "编号",
      "中英文题注逐一对应，均居中 10.5 磅",
      nonEmptyEvery(captions, (c) =>
        englishCaptions.some(
          (e) =>
            e.index === c.index + 1 &&
            e.t.startsWith(
              (c.t[0] === "图" ? "Figure" : "Table") + c.t.slice(1, 4),
            ),
        ),
      ) &&
        [...englishCaptions, ...captions].every(
          (c) =>
            val(c.p, "jc") === "center" &&
            nonEmptyEvery(
              all(c.p, "r").filter((r) => text(r).trim()),
              (r) => val(r, "sz") === "21",
            ),
        ),
      {
        captions: captions.map((p) => p.raw),
        english: englishCaptions.map((p) => p.raw),
      },
    );
    for (const prefix of ["图3-1", "图4-1", "图4-2", "表4-1", "图A-1"]) {
      const found = captions.filter(
        (p) =>
          p.t.startsWith(prefix) &&
          new RegExp('SEQ\\s+"?' + prefix[0], "i").test(p.field),
      );
      mark(
        "编号",
        prefix + " 题注及 SEQ 域",
        found.length === 1,
        found.map((p) => p.raw),
      );
    }
    const bookmarks = all(doc, "bookmarkStart").map((b) => attr(b, "name"));
    const refs = codes.flatMap((c) =>
      Array.from(
        c.matchAll(/\b(?:REF|PAGEREF)\s+"?([^\s"\\]+)/gi),
        (m) => m[1],
      ),
    );
    mark(
      "编号",
      "正文引用有书签目标",
      nonEmptyEvery(refs, (r) => bookmarks.includes(r)),
      refs,
    );
    mark(
      "编号",
      "图题置下、表题置上、题注与对象同页、编号随章联动",
      null,
      "核对中英文居中 10.5 磅，插入新题注后更新全部域",
    );
    const styles = await part("styles"),
      styleMap = new Map(
        all(styles, "style").map((s) => [attr(s, "styleId"), s]),
      );
    function prop(b, k, r) {
      const chain = [r, first(b.p, "pPr")];
      const seen = new Set();
      for (
        let id = b.style;
        id && !seen.has(id);
        id = val(styleMap.get(id), "basedOn")
      ) {
        seen.add(id);
        chain.push(styleMap.get(id));
      }
      return chain.map((el) => first(el, k)).find(Boolean);
    }
    const normal = body.filter(
      (b) =>
        b.t.length >= 50 &&
        b.index > chapters[0]?.index &&
        b.index < appendix?.index &&
        !h.includes(b) &&
        !captions.includes(b) &&
        !englishCaptions.includes(b),
    );
    const badParagraph = normal.filter((b) => {
      const s = prop(b, "spacing"),
        i = prop(b, "ind");
      return (
        attr(s, "line") !== "440" ||
        attr(s, "lineRule") !== "exact" ||
        attr(prop(b, "jc"), "val") !== "both" ||
        !(attr(i, "firstLineChars") === "200" || attr(i, "firstLine") === "480")
      );
    });
    const badFont = normal.filter((b) =>
      all(b.p, "r").some((r) => {
        const f = prop(b, "rFonts", r),
          t = text(r);
        return (
          t.trim() &&
          (attr(prop(b, "sz", r), "val") !== "24" ||
            (/[\u4e00-\u9fff]/.test(t) && attr(f, "eastAsia") !== "宋体") ||
            (/[A-Za-z0-9]/.test(t) && attr(f, "ascii") !== "Times New Roman"))
        );
      }),
    );
    for (const [label, bad] of [
      ["22 磅固定、两端对齐、两字符缩进", badParagraph],
      ["12 磅宋体和 Times New Roman", badFont],
    ]) {
      mark("排版", "正文长段落 " + label, normal.length > 0 && !bad.length, {
        sample: normal.length,
        exceptions: bad.map((p) => p.index),
      });
    }
    for (const level of [1, 2, 3]) {
      const entries = h.filter(
        (b) =>
          b.style.endsWith(String(level)) &&
          b.index >= chapters[0]?.index &&
          b.index < appendix?.index,
      );
      const bad = entries.filter(
        (b) =>
          !nonEmptyEvery(
            all(b.p, "r").filter((r) => text(r).trim()),
            (r) =>
              attr(prop(b, "sz", r), "val") === String(36 - 4 * level) &&
              attr(prop(b, "rFonts", r), "eastAsia") === "黑体",
          ),
      );
      mark(
        "排版",
        level + " 级标题黑体及字号",
        entries.length > 0 && !bad.length,
        { count: entries.length, exceptions: bad.map((p) => p.index) },
      );
    }
    const numbered = h.filter(
      (b) => b.index >= chapters[0]?.index && b.index < appendix?.index,
    );
    mark(
      "排版",
      "标题关联自动编号",
      nonEmptyEvery(
        numbered,
        (b) =>
          Number(attr(prop(b, "numId"), "val")) > 0 ||
          /\bLISTNUM\b/i.test(b.field),
      ),
      numbered.map((b) => [b.raw, attr(prop(b, "numId"), "val")]),
    );
    mark(
      "排版",
      "标题间距、与下段同页、变量斜体、单位正体、参考文献悬挂",
      null,
      "察看分页和样式继承效果。程序只抽查超过或等于 50 字符的正文段落",
    );
    const sections = all(doc, "sectPr"),
      settings = await part("settings");
    const pages = sections.map((s) => {
      const sz = first(s, "pgSz"),
        m = first(s, "pgMar");
      const args = [
        attr(sz, "w"),
        attr(sz, "h"),
        ...["top", "right", "bottom", "left", "gutter"].map((k) => attr(m, k)),
      ];
      return {
        args,
        ok: [11906, 16838, 1417, 1417, 1417, 1701, 283].every((x, i) =>
          near(args[i], x, 2),
        ),
      };
    });
    mark(
      "分节",
      "逐节 A4 纵向、上下右 2.5 cm、左 3 cm、装订线 0.5 cm",
      nonEmptyEvery(pages, (p) => p.ok),
      pages,
    );
    const state = {},
      sectionsData = [];
    for (const [i, s] of sections.entries()) {
      for (const kind of ["header", "footer"])
        for (const e of all(s, kind + "Reference")) {
          const name = kind + attr(e, "type"),
            target = links.get(attr(e, "id", "r"));
          const partDoc = target ? await xml(target) : null;
          state[name] = {
            target,
            text: norm(text(partDoc)),
            field: inst(partDoc),
            missing: !partDoc,
            images: all(partDoc, "drawing").length,
          };
        }
      const cnt = first(s, "pgNumType");
      sectionsData.push({
        i,
        format: attr(cnt, "fmt"),
        start: attr(cnt, "start"),
        first: enabled(s, "titlePg"),
        ...state,
      });
    }
    const [cover, front, ...main] = sectionsData;
    const fieldPage = (f) => !!f && /\bPAGE\b/i.test(f.field);
    const blank = (f) => !f || (!f.missing && !f.text && !f.field && !f.images);
    const ends = paras.filter((b) => first(b.p, "sectPr")).map((b) => b.index);
    const firstAbstract = body.find((b) => /^(中文)?摘要:?$/.test(b.t));
    mark(
      "分节",
      "摘要与各章位于相应分节起点",
      [firstAbstract, ...chapters].every(
        (b, i) =>
          b &&
          ends[i] !== undefined &&
          b.index > ends[i] &&
          !paras.some((x) => x.index > ends[i] && x.index < b.index && x.t),
      ),
      { ends, starts: [firstAbstract, ...chapters].map((b) => b?.index) },
    );
    mark(
      "分节",
      "封面与声明无页脚页码",
      !!cover &&
        ["default", "even", "first"].every((t) => blank(cover["footer" + t])),
      cover,
    );
    mark(
      "分节",
      "摘要大写罗马页码从 I 起",
      front?.format === "upperRoman" &&
        front.start === "1" &&
        fieldPage(front.footerdefault) &&
        fieldPage(front.footereven),
      front,
    );
    mark(
      "分节",
      "正文十进制页码从 1 起",
      !!main.length &&
        ["", "decimal"].includes(main[0].format) &&
        main[0].start === "1" &&
        main
          .slice(1)
          .every((s) => !s.start && ["", "decimal"].includes(s.format)),
      main.map((s) => [s.format, s.start]),
    );
    mark(
      "分节",
      "开启奇偶页且四章各有独立节",
      enabled(settings, "evenAndOddHeaders") && main.length >= 4,
      main.length,
    );
    for (const [i, s] of main.entries()) {
      const odd = s.headerdefault,
        even = s.headereven;
      mark(
        "分节",
        "第 " + (i + 3) + " 节章首页仅有页脚、奇章名偶题名及 PAGE 域",
        s.first &&
          blank(s.headerfirst) &&
          !!odd &&
          (/\bSTYLEREF\s+"?(?:Heading\s*1|标题\s*1|1)\b/i.test(odd.field) ||
            odd.text === chapters[i]?.t) &&
          even?.text === norm(source.title) &&
          [s.footerfirst, s.footerdefault, s.footereven].every(fieldPage),
        s,
      );
    }
    const comments = all(await part("comments"), "comment");
    const ext = all(await part("commentsExtended"), "commentEx", "w15");
    for (const [i, s] of source.review.entries()) {
      const matched = comments.filter((c) => norm(text(c)) === norm(s));
      const id = attr(matched[0], "id"),
        pid = attr(all(matched[0], "p").at(-1), "paraId", "w14");
      const anchors = [
        "commentRangeStart",
        "commentRangeEnd",
        "commentReference",
      ].map((k) => all(doc, k).filter((el) => attr(el, "id") === id).length);
      const replies = ext
        .filter((e) => pid && attr(e, "paraIdParent", "w15") === pid)
        .map((e) =>
          comments.find(
            (c) =>
              attr(all(c, "p").at(-1), "paraId", "w14") ===
              attr(e, "paraId", "w15"),
          ),
        )
        .map(text)
        .filter(Boolean);
      mark(
        "审阅",
        "导师批注 " + (i + 1) + " 原文、范围和引用",
        matched.length === 1 && !!id && anchors.every((n) => n === 1),
        { id, anchors, replies },
      );
    }
    mark(
      "审阅",
      "原批注范围的上下文、回复内容、修订、脚注尾注和锁定域",
      null,
      "与初稿逐项对照，检查批注是否仍指向正确句子",
    );

    const tocs = [[], [], []],
      labels = ["三级目录", "插图目录", "表格目录"];
    let current = -1;
    for (const b of paras) {
      if (!isToc(b)) {
        current = -1;
        continue;
      }
      if (/^TOC\b/i.test(b.field)) {
        const kind = /\\c\s+"?图/i.test(b.field)
          ? 1
          : /\\c\s+"?表/i.test(b.field)
            ? 2
            : 0;
        current = kind;
      }
      if (current < 0 || !b.t) continue;
      const parts = b.t.match(/^(.+?)(\d+|[IVXLCDM]+)$/);
      tocs[current].push({
        title: parts?.[1] || b.t,
        page: parts?.[2] || "",
        style: b.style,
      });
    }
    for (const [i, entries] of tocs.entries()) {
      const wanted = [
        h,
        captions.filter((p) => p.t.startsWith("图")),
        captions.filter((p) => p.t.startsWith("表")),
      ][i];
      const titles = wanted
        .map((b) => b.t)
        .filter(
          (t) =>
            t &&
            !/^(?:(?:插图|表格)?目录|声明)$/.test(t) &&
            !t.startsWith(norm(source.title)),
        );
      const missing = titles.filter((t) => !entries.some((e) => e.title === t));
      const extra = entries.filter((e) => !titles.includes(e.title) || !e.page);
      const duplicate =
        entries.length !== new Set(entries.map((e) => e.title)).size;
      const native = paras.some((p) =>
        i === 0
          ? /^TOC\s+.*\\o\s+"?1-3/i.test(p.field)
          : new RegExp(
              '^TOC\\s+.*\\\\c\\s+"?' + (i === 1 ? "图" : "表"),
              "i",
            ).test(p.field),
      );
      mark(
        "目录",
        labels[i] + " 域、标题与页码缓存",
        native &&
          entries.length > 0 &&
          !missing.length &&
          !extra.length &&
          !duplicate &&
          (i > 0 ||
            [1, 2, 3].every((l) =>
              entries.some((e) => e.style.endsWith(String(l))),
            )),
        { native, count: entries.length, missing, extra, duplicate },
      );
    }
    mark(
      "目录",
      "页码、标题、更新和跳转",
      null,
      "另核实每条目录跳转位置和刷新后的实时页码",
    );
    return {
      tocs,
      images,
      sectionsData,
      chapter1: chapters[0]?.t,
      chapters: chapters.map((c) => c?.t),
    };
  }
  async function pdf(file, doc) {
    const bytes = fs.readFileSync(file),
      label = path.basename(file);
    const { getDocument } = await import("pdfjs-dist/legacy/build/pdf.mjs");
    const pdf = await getDocument({
      data: Uint8Array.from(bytes),
      isEvalSupported: false,
      useSystemFonts: true,
      verbosity: 0,
    }).promise;
    const pages = [];
    try {
      for (let i = 1; i <= pdf.numPages; i++) {
        const p = await pdf.getPage(i),
          { width, height } = p.getViewport({ scale: 1 });
        const items = (await p.getTextContent()).items;
        const strings = items.map((x) => x.str || "");
        const t = norm(strings.join(""));
        const band = (filter) =>
          norm(
            items
              .filter((el) => el.transform && filter(el.transform[5]))
              .map((el) => el.str)
              .join(""),
          );
        const footer = band((y) => y < 65),
          header = band((y) => y > height - 65);
        pages.push({
          i,
          width,
          height,
          t: band((y) => y >= 65 && y <= height - 65),
          footer,
          header,
          total: t.length,
        });
      }
    } finally {
      await pdf.destroy();
    }
    mark(
      label,
      "A4 纵向各页",
      nonEmptyEvery(
        pages,
        (p) => near(p.width, 595.28, 2) && near(p.height, 841.89, 2),
      ),
      pages.length,
    );
    mark(label, "逐页检查空白、文字溢出及遮挡", null, {
      pages: pages.length,
      shortPages: pages.filter((p) => p.t.length < 25).map((p) => p.i),
    });
    const first = pages.find(
      (p) => /^(中文)?摘要/.test(p.t) && p.t.includes("关键词"),
    )?.i;
    const chapter = pages.find(
      (p) =>
        doc.chapter1 &&
        p.t.startsWith(doc.chapter1) &&
        !p.t.includes("目录") &&
        !p.t.includes("第二章"),
    )?.i;
    const folios = pages.map((p) => ({
      i: p.i,
      footer: p.footer,
      ok:
        p.i < first
          ? !p.footer
          : p.i < chapter
            ? /^[IVXLCDM]+$/.test(p.footer) &&
              roman(p.footer) === p.i - first + 1
            : p.footer === String(p.i - chapter + 1),
    }));
    const textLayer = first && chapter && pages.some((p) => p.footer);
    mark(
      label,
      "页脚实印封面声明空白、摘要罗马、正文阿拉伯",
      textLayer ? nonEmptyEvery(folios, (p) => p.ok) : null,
      folios,
    );
    const opening = doc.chapters.map((c) =>
      pages.find((p) => c && p.i >= chapter && p.t.startsWith(c)),
    );
    mark(
      label,
      "四章首页页眉留空、页脚有页码",
      textLayer && opening.every(Boolean)
        ? opening.every((p) => !p.header && p.footer)
        : null,
      opening.map((p) => p && [p.i, p.header, p.footer]),
    );
    const regular = pages.filter((p) => p.i >= chapter && !opening.includes(p));
    mark(
      label,
      "正文非章首页奇数页为章名、偶数页为题名",
      textLayer && regular.length
        ? regular.every((p) =>
            Number(p.footer) % 2 === 0
              ? p.header === norm(source.title)
              : doc.chapters.includes(p.header) ||
                /^附录|^参考文献/.test(p.header),
          )
        : null,
      regular.map((p) => [p.i, p.header, p.footer]),
    );
    for (const [i, entries] of doc.tocs.entries()) {
      const mapping = entries.map((e) => {
        const n = /^\d+$/.test(e.page)
          ? chapter + Number(e.page) - 1
          : first + roman(e.page) - 1;
        const hits = pages
          .filter(
            (p) =>
              p.t.includes(e.title) &&
              (!p.t.includes("目录") || /^(插图|表格)?目录$/.test(e.title)),
          )
          .map((p) => p.i);
        const visible = pages.find((p) => p.i === n)?.footer;
        const state = [norm(source.title), "声明"].includes(e.title)
          ? "不应有页码"
          : !e.page || !Number.isFinite(n) || !hits.length || !visible
            ? "复核"
            : hits.includes(n) && visible === e.page
              ? "匹配"
              : "错页候选";
        return { ...e, expectedPhysical: n, visible, hits, state };
      });
      mark(
        label,
        ["三级目录", "插图目录", "表格目录"][i] + " 缓存页有对应标题文字",
        !mapping.length ||
          mapping.some((e) => ["不应有页码", "错页候选"].includes(e.state))
          ? false
          : mapping.some((e) => e.state === "复核")
            ? null
            : true,
        { first, chapter, mapping },
      );
    }
    return {
      file,
      sha256: sha(bytes),
      pages: pages.map(({ t, ...rest }) => ({
        ...rest,
        characters: t.length,
        textHash: sha(t),
      })),
    };
  }
  return { checks, examine, pdf, mark };
}
function roman(s) {
  const weights = { I: 1, V: 5, X: 10, L: 50, C: 100, D: 500, M: 1000 };
  return s
    ? [...s].reduce(
        (v, c, i) => v + (weights[c] < weights[s[i + 1]] ? -1 : 1) * weights[c],
        0,
      )
    : NaN;
}
async function main(argv) {
  const args = argv.slice();
  const idx = args.indexOf("--out");
  let dest;
  if (idx >= 0) {
    dest = args[idx + 1];
    args.splice(idx, 2);
  }
  if (!args[0] || args.length > 2 || (idx >= 0 && !dest))
    throw Error("node run.cjs <综合终稿.docx> [PDF文件或目录] [--out 新目录]");
  const [file, folder] = args.map((f) => path.resolve(f));
  const a = audit();
  const bytes = fs.readFileSync(file);
  const doc = await a.examine(bytes);
  const files = folder
    ? fs.statSync(folder).isDirectory()
      ? fs
          .readdirSync(folder, { withFileTypes: true })
          .filter((d) => d.isFile() && /\.pdf$/i.test(d.name))
          .map((d) => path.join(folder, d.name))
      : [folder]
    : [];
  if (folder && !files.length) throw Error("所给目录没有 PDF");
  const pdfs = [];
  for (const f of files) pdfs.push(await a.pdf(f, doc));
  if (!files.length)
    a.mark("打印", "三种目录页码与真实页面对照", null, "未提供 PDF");
  if (pdfs.length > 1)
    a.mark(
      "打印",
      "所给 PDF 页数一致",
      pdfs.every((p) => p.pages.length === pdfs[0].pages.length),
      pdfs.map((p) => [p.file, p.pages.length]),
    );
  const dir = dest ? path.resolve(dest) : path.resolve(".tmp/oneaudit");
  fs.mkdirSync(dest ? path.dirname(dir) : dir, { recursive: true });
  if (dest) fs.mkdirSync(dir);
  const out = dest ? dir : fs.mkdtempSync(path.join(dir, "run-"));
  const summary = {};
  const lines = [
    "# DW-001 模拟论文只读检查",
    "",
    "DOCX " + file,
    "",
    "SHA-256 " + sha(bytes),
    "",
    "仅核对本合成材料的静态结构和文字证据。模型自主操作、重开、工具速度和图文显示仍须独立验证。PDF 页码来自正文起点与标题文字匹配，页眉重复、分栏或提取顺序可能影响匹配。",
  ];
  for (const status of ["未通过", "复核", "通过"]) {
    const rows = a.checks.filter((c) => c.status === status);
    summary[status] = rows.length;
    lines.push(
      "",
      "## " +
        (status === "复核" ? "需视觉或人工确认" : status) +
        "（" +
        rows.length +
        "）",
      "",
    );
    for (const c of rows)
      lines.push(
        "- " +
          c.group +
          " / " +
          c.item +
          "　" +
          (JSON.stringify(c.detail ?? "") || "").slice(0, 200),
      );
  }
  fs.writeFileSync(
    path.join(out, "report.json"),
    JSON.stringify(
      { file, sha256: sha(bytes), summary, checks: a.checks, ...doc, pdfs },
      null,
      2,
    ),
    { flag: "wx" },
  );
  fs.writeFileSync(path.join(out, "report.md"), lines.join("\n") + "\n", {
    flag: "wx",
  });
  console.log(JSON.stringify({ out, summary }));
  return summary.未通过 > 0 ? 2 : 0;
}
module.exports = { audit, main };
if (require.main === module)
  main(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code;
    })
    .catch((err) => {
      console.error(err.message);
      process.exitCode = 1;
    });
