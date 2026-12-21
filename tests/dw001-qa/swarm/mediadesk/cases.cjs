// Render the actual second picture in a two-picture paragraph, never a caller-supplied URL.
const assert = require("node:assert/strict");
const JSZip = require("jszip");
const { crc32, deflateSync } = require("node:zlib");
function png(rgb) {
  const int = (n) => {
    const b = Buffer.alloc(4);
    b.writeUInt32BE(n);
    return b;
  };
  function chunk(type, payload) {
    const data = Buffer.concat([Buffer.from(type), payload]);
    return Buffer.concat([int(payload.length), data, int(crc32(data))]);
  }
  const line = Buffer.concat([
    Buffer.of(0),
    ...Array(16).fill(Buffer.from(rgb)),
  ]);
  return Buffer.concat([
    Buffer.from("89504e470d0a1a0a", "hex"),
    chunk("IHDR", Buffer.concat([int(16), int(16), Buffer.of(8, 2, 0, 0, 0)])),
    chunk("IDAT", deflateSync(Buffer.concat(Array(16).fill(line)))),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}
const office =
  "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const drawing = "http://schemas.openxmlformats.org/drawingml/2006";
function inline(id) {
  return `<w:r><w:drawing xmlns:wp="${drawing}/wordprocessingDrawing" xmlns:a="${drawing}/main" xmlns:pic="${drawing}/picture" xmlns:r="${office}">
    <wp:inline><wp:extent cx="152400" cy="152400"/><wp:docPr id="${id}" name="Picture ${id}"/>
    <a:graphic><a:graphicData uri="${drawing}/picture"><pic:pic>
    <pic:nvPicPr><pic:cNvPr id="${id}" name="picture-${id}.png"/><pic:cNvPicPr/></pic:nvPicPr>
    <pic:blipFill><a:blip r:embed="rMedia${id}"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill>
    <pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="152400" cy="152400"/></a:xfrm>
    <a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr>
    </pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r>`;
}
async function seed(bytes) {
  const zip = await JSZip.loadAsync(bytes, { checkCRC32: true });
  const doc = "word/document.xml",
    rels = "word/_rels/document.xml.rels",
    ct = "[Content_Types].xml";
  const docXml = await zip.file(doc).async("string");
  const paragraphs = docXml.match(/<w:p\b[^>]*>[\s\S]*?<\/w:p>/g);
  assert.match(paragraphs[1], /middle/);
  const pos = docXml.indexOf("</w:p>", docXml.indexOf(paragraphs[1]));
  zip.file(
    doc,
    docXml.slice(0, pos) + inline(1) + inline(2) + docXml.slice(pos),
  );
  let r = await zip.file(rels).async("string");
  assert(!r.includes("rMedia") && r.includes("</Relationships>"));
  for (const id of [1, 2]) {
    zip.file(
      "word/media/picture-" + id + ".png",
      png(id === 1 ? [255, 0, 0] : [0, 0, 255]),
    );
    r = r.replace(
      "</Relationships>",
      `<Relationship Id="rMedia${id}" Type="${office}/image" Target="media/picture-${id}.png"/></Relationships>`,
    );
  }
  zip.file(rels, r);
  const types = await zip.file(ct).async("string");
  if (!/Extension="png"/i.test(types))
    zip.file(
      ct,
      types.replace(
        "</Types>",
        '<Default Extension="png" ContentType="image/png"/></Types>',
      ),
    );
  return zip.generateAsync({ type: "nodebuffer" });
}
module.exports = [
  {
    name: "analyze_media",
    prompt:
      "请仅查看第二段里的第二张图，返回一个大写英文单词表示它的颜色，不改文档。",
    args: {
      blockIndex: 1,
      pictureIndex: 1,
      requirements:
        "Return the color of this picture as one uppercase English word.",
    },
    seed,
    async verify({ before, after, output }) {
      assert(
        before.equals(after),
        "read-only analysis must leave the DOCX byte-identical",
      );
      assert.equal(output.trim(), "BLUE", "Missing analysis or wrong picture");
    },
  },
];
