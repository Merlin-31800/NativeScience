// Same fixed model tree as the Electron test. The single selection is in paragraph zero.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const { createHash } = require("node:crypto");
const { resolve } = require("node:path");
module.exports = [
  {
    name: "generate_mindmap",
    prompt:
      "根据乙组“反应时间为 24 ms。”生成可折叠的思维导图，分开数值与单位，不要修改正文。",
    args: {
      root: {
        label: "反应时间",
        block: 0,
        children: [
          {
            label: "数值",
            children: [{ label: "24", children: [{ label: "时间量" }] }],
          },
          { label: "单位 ms" },
        ],
      },
    },
    async seed() {
      const file = resolve(
        __dirname,
        "../../../../../snapshot/.tmp/dw001-qa-size-input-12c507e0/size.docx",
      );
      const bytes = fs.readFileSync(file);
      assert.equal(
        createHash("sha256").update(bytes).digest("hex"),
        "f8cdad8a7fc8104d6427c4053fda5680f26cd647a45a0ca5819c6f1c33a45317",
      );
      return bytes;
    },
    async verify({ before, after, output }) {
      assert(
        Buffer.isBuffer(before) && before.equals(after),
        "map changed document",
      );
      assert.match(
        output,
        /^Mind map rendered as an interactive card in the chat: 5 nodes, depth 3\./,
      );
      assert.match(
        output,
        /expand branches.+jump to the cited block.+export the map/,
      );
    },
  },
];
