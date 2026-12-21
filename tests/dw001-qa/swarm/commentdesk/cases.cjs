// Independent OOXML inputs for the chat drivers. No production tools create the threads.
const assert = require("node:assert/strict");
const JSZip = require("jszip");
const { DOMParser } = require("@xmldom/xmldom");

const parts = [
  [
    "comments",
    "http://schemas.openxmlformats.org/officeDocument/2006/relationships/comments",
    "application/vnd.openxmlformats-officedocument.wordprocessingml.comments+xml",
  ],
  [
    "commentsExtended",
    "http://schemas.microsoft.com/office/2011/relationships/commentsExtended",
    "application/vnd.openxmlformats-officedocument.wordprocessingml.commentsExtended+xml",
  ],
];
const fixed = new Date("2020-01-02T03:04:06Z");
const attr = (node, name) => node.getAttribute(name);
const all = (node, tag) => Array.from(node.getElementsByTagName(tag));
const xml = async (zip, name) => {
  const file = zip.file(name);
  assert(file, "missing " + name);
  return new DOMParser().parseFromString(
    await file.async("string"),
    "application/xml",
  );
};
const only = (nodes) => {
  assert.equal(nodes.length, 1);
  return nodes[0];
};
const paraId = (id) => "1000000" + id;
const expected = (resolved) => [
  {
    id: "1",
    author: "Paula",
    text: "Keep this thread",
    block: 0,
    anchor: "left",
    done: false,
  },
  {
    id: "2",
    author: "Robin",
    text: "Check this thread",
    block: 2,
    anchor: "right",
    done: resolved,
  },
  {
    id: "3",
    author: "Sam",
    text: "Earlier reply",
    block: 2,
    anchor: "right",
    done: resolved,
    parent: "2",
  },
];

async function seed(bytes, name) {
  const zip = await JSZip.loadAsync(bytes, { checkCRC32: true });
  const put = (key, s) =>
    zip.file(key, s, { date: fixed, createFolders: false });
  const rows = expected(name === "read_comments");
  const root = await xml(zip, "word/document.xml");
  const paras = all(root, "w:p");
  assert.deepEqual(
    paras.map((p) => p.textContent.trim()),
    ["left", "middle", "right"],
  );
  const mark = (tag, id) => {
    const el = root.createElement("w:" + tag);
    el.setAttribute("w:id", id);
    return el;
  };
  for (const r of rows) {
    const p = paras[r.block];
    p.insertBefore(mark("commentRangeStart", r.id), all(p, "w:r")[0]);
    p.appendChild(mark("commentRangeEnd", r.id));
    const ref = root.createElement("w:r");
    ref.appendChild(mark("commentReference", r.id));
    p.appendChild(ref);
  }
  if (name === "add_comment")
    only(all(paras[1], "w:t")).textContent = "middle left";
  put("word/document.xml", root.toString());
  put(
    "word/comments.xml",
    '<w:comments xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:w14="http://schemas.microsoft.com/office/word/2010/wordml">' +
      rows
        .map(
          (r) =>
            `<w:comment w:id="${r.id}" w:author="${r.author}" w:date="2020-01-02T03:04:06Z"><w:p w14:paraId="${paraId(r.id)}"><w:r><w:t>${r.text}</w:t></w:r></w:p></w:comment>`,
        )
        .join("") +
      "</w:comments>",
  );
  put(
    "word/commentsExtended.xml",
    '<w15:commentsEx xmlns:w15="http://schemas.microsoft.com/office/word/2012/wordml">' +
      rows
        .map(
          (r) =>
            `<w15:commentEx w15:paraId="${paraId(r.id)}"${r.parent ? ' w15:paraIdParent="' + paraId(r.parent) + '"' : ""} w15:done="${Number(r.done)}"/>`,
        )
        .join("") +
      "</w15:commentsEx>",
  );
  for (const [part, type, content] of parts) {
    const rel = "word/_rels/document.xml.rels";
    const ct = "[Content_Types].xml";
    put(
      rel,
      (await zip.file(rel).async("string")).replace(
        "</Relationships>",
        `<Relationship Id="r${part}" Type="${type}" Target="${part}.xml"/></Relationships>`,
      ),
    );
    put(
      ct,
      (await zip.file(ct).async("string")).replace(
        "</Types>",
        `<Override PartName="/word/${part}.xml" ContentType="${content}"/></Types>`,
      ),
    );
  }
  return zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
}

async function inspect(bytes, name) {
  const zip = await JSZip.loadAsync(bytes, { checkCRC32: true });
  const body = await xml(zip, "word/document.xml");
  const paras = all(body, "w:p");
  const text = (p) =>
    all(p, "w:t")
      .map((n) => n.textContent)
      .join("");
  assert.deepEqual(paras.map(text), [
    "left",
    name === "add_comment" ? "middle left" : "middle",
    "right",
  ]);
  for (const run of all(paras[1], "w:r")) {
    if (text(run))
      assert(
        all(run, "w:b").some((b) => !["0", "false"].includes(attr(b, "w:val"))),
      );
  }
  const rels = all(
    await xml(zip, "word/_rels/document.xml.rels"),
    "Relationship",
  );
  const types = all(await xml(zip, "[Content_Types].xml"), "Override");
  for (const [part, type, content] of parts) {
    assert.equal(
      attr(only(rels.filter((r) => attr(r, "Type") === type)), "Target"),
      part + ".xml",
    );
    assert.equal(
      attr(
        only(
          types.filter((r) => attr(r, "PartName") === "/word/" + part + ".xml"),
        ),
        "ContentType",
      ),
      content,
    );
  }
  const rows = all(await xml(zip, "word/comments.xml"), "w:comment");
  const ex = all(await xml(zip, "word/commentsExtended.xml"), "w15:commentEx");
  const byPara = new Map(
    rows.map((c) => [attr(only(all(c, "w:p")), "w14:paraId"), attr(c, "w:id")]),
  );
  assert.equal(byPara.size, rows.length);
  assert.equal(ex.length, rows.length);
  const ids = rows.map((r) => attr(r, "w:id")).sort();
  assert.equal(new Set(ids).size, rows.length);
  for (const tag of [
    "w:commentRangeStart",
    "w:commentRangeEnd",
    "w:commentReference",
  ])
    assert.deepEqual(
      all(body, tag)
        .map((m) => attr(m, "w:id"))
        .sort(),
      ids,
    );
  return rows
    .map((r) => {
      const id = attr(r, "w:id");
      const pid = attr(only(all(r, "w:p")), "w14:paraId");
      assert(pid);
      const state = only(ex.filter((x) => attr(x, "w15:paraId") === pid));
      const parent = attr(state, "w15:paraIdParent");
      const range = only(
        paras.flatMap((p, block) => {
          const children = all(p, "*");
          const at = (tag) =>
            children.findIndex(
              (n) => n.tagName === "w:" + tag && attr(n, "w:id") === id,
            );
          const start = at("commentRangeStart"),
            end = at("commentRangeEnd");
          if (start < 0) return [];
          assert(
            start < end && end < at("commentReference"),
            "range and reference must be ordered",
          );
          const anchor = children
            .slice(start + 1, end)
            .filter((n) => n.tagName === "w:t")
            .map((n) => n.textContent)
            .join("");
          return [{ block, anchor }];
        }),
      );
      return {
        id,
        author: attr(r, "w:author"),
        text: text(r),
        ...range,
        done: ["1", "true"].includes(attr(state, "w15:done")),
        ...(parent ? { parent: byPara.get(parent) } : {}),
        ...(attr(r, "w:initials") ? { initials: attr(r, "w:initials") } : {}),
      };
    })
    .sort((a, b) => Number(a.id) - Number(b.id));
}

const reads = [
  "All comment threads (including resolved):",
  '- id 1 by Paula (block 0, anchored text "left"): Keep this thread',
  '- id 2 by Robin (block 2, anchored text "right") [resolved]: Check this thread',
  "  - reply id 3 by Sam: Earlier reply",
].join("\n");
function scenario(name, prompt, args, receipt) {
  return {
    name,
    prompt,
    args,
    seed: (bytes) => seed(bytes, name),
    async verify({ before, after, output, side }) {
      assert(["local", "up"].includes(side));
      assert.equal(typeof output, "string");
      const rows = expected(name === "read_comments");
      assert.deepEqual(await inspect(before, name), rows);
      if (name === "read_comments") {
        assert.deepEqual(after, before);
        // Closed-file grants authorize the block count alone. Never accept this as thread detail.
        if (side === "local" && output.startsWith("{")) {
          assert.deepEqual(JSON.parse(output), { blocks: 3, status: "read" });
          console.log(
            "read_comments: closed-file counts only, thread details NOT verified",
          );
          return { scope: "counts-only" };
        }
        assert.equal(output.trim(), reads);
        return { scope: "thread-details" };
      }
      assert.notDeepEqual(after, before);
      assert.equal(
        output.trim(),
        side === "local" && output === "applied" ? "applied" : receipt,
      );
      const actual = await inspect(after, name);
      if (name === "add_comment") {
        rows.push({
          id: "4",
          author: "Ada",
          initials: "AD",
          text: args.comment,
          block: 1,
          anchor: "left",
          done: false,
        });
      } else if (name === "reply_comment") {
        assert(actual[3]?.author.trim());
        rows.push({
          id: "4",
          author: actual[3].author,
          text: args.text,
          block: 2,
          anchor: "right",
          done: false,
          parent: "2",
        });
      } else if (name === "resolve_comment") {
        rows[1].done = rows[2].done = true;
      } else if (name === "delete_comment") {
        rows.splice(1);
      }
      assert.deepEqual(actual, rows);
    },
  };
}
module.exports = [
  scenario(
    "read_comments",
    "列出所有批注线程，包括已解决的线程、作者、锚点和回复。",
    {},
    reads,
  ),
  scenario(
    "reply_comment",
    "在批注 3 所属的原线程中回复“Follow up”。",
    { parentId: "3", text: "Follow up" },
    "Replied to comment 2.",
  ),
  scenario(
    "resolve_comment",
    "只解决回复 3 所在的整个批注线程。",
    { id: "3" },
    "Comment 2 marked as resolved.",
  ),
  scenario(
    "add_comment",
    "用 Ada（AD）的署名在第二段的 left 上添加批注“Second only”。",
    {
      blockIndex: 1,
      text: "left",
      comment: "Second only",
      author: "Ada",
      initials: "AD",
    },
    'Added comment 4 on block 1, anchored to "left".',
  ),
  scenario(
    "delete_comment",
    "删除批注 2 及其全部回复，保留其他线程。",
    { id: "2", withReplies: true },
    "Deleted comments 2, 3.",
  ),
];
