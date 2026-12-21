// GenOffice Docs 0688a850, Apache-2.0. Copyright 2026 Mainfunc, Inc.
// Adapted from packages/docx-engine/tests/mathtype-roundtrip.test.ts. Synthetic data only.
const V5 = [5, 1, 0, 7, 0, 68, 83, 77, 84, 55, 0, 1];
const EOC = 0xfffffffe;
const FREE = 0xffffffff;
const word = (value) => [value & 255, value >> 8];
const ch = (glyph, face = 3) => [
  2,
  0,
  128 + face,
  ...word(glyph.charCodeAt(0)),
];
const line = (...records) => [1, 0, ...records.flat(), 0];
const template = (selector, variation, ...records) => [
  3,
  0,
  selector,
  variation,
  0,
  ...records.flat(),
  0,
];
/** Build a minimal valid OLE2 container carrying an Equation Native MTEF v5 stream */
function buildMathTypeOle(mtef) {
  const sectorSize = 512;
  const headerSize = 28;
  const nativeSize = headerSize + mtef.length;
  const miniStreamSize = Math.ceil(nativeSize / 64) * 64;
  const dataSectors = Math.ceil(miniStreamSize / sectorSize);
  const dataId = 2;
  const fatId = dataId + dataSectors;
  const bytes = new Uint8Array((fatId + 2) * sectorSize);
  const data = new DataView(bytes.buffer);
  const u16 = (offset, value) => data.setUint16(offset, value, true);
  const u32 = (offset, value) => data.setUint32(offset, value, true);
  const sector = (id) => (id + 1) * sectorSize;
  const directory = sector(0);
  const miniFat = sector(1);
  const fat = sector(fatId);
  bytes.set([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);
  u16(24, 0x3e);
  u16(26, 3);
  u16(28, 0xfffe);
  u16(30, 9);
  u16(32, 6);
  u32(44, 1);
  u32(48, 0);
  u32(56, 4096);
  u32(60, 1);
  u32(64, 1);
  u32(68, EOC);
  u32(72, 0);
  for (let i = 0; i < 109; i++) u32(76 + 4 * i, i === 0 ? fatId : FREE);
  bytes.fill(255, fat, fat + sectorSize);
  u32(fat, EOC);
  u32(fat + 4, EOC);
  u32(fat + fatId * 4, 0xfffffffd);
  for (let i = 0; i < dataSectors; i++) {
    u32(fat + (dataId + i) * 4, i + 1 === dataSectors ? EOC : dataId + i + 1);
  }
  const writeDir = (offset, name, type, child, start, size) => {
    for (let i = 0; i < name.length; i++)
      u16(offset + i * 2, name.charCodeAt(i));
    u16(offset + 64, (name.length + 1) * 2);
    bytes.set([type, 1], offset + 66);
    u32(offset + 68, FREE);
    u32(offset + 72, FREE);
    u32(offset + 76, child);
    u32(offset + 116, start);
    u32(offset + 120, size);
  };
  const miniCount = miniStreamSize / 64;
  writeDir(directory, "Root Entry", 5, 1, dataId, miniStreamSize);
  writeDir(directory + 128, "Equation Native", 2, FREE, 0, nativeSize);
  bytes.fill(255, miniFat, miniFat + sectorSize);
  for (let i = 0; i < miniCount; i++) {
    u32(miniFat + i * 4, i + 1 === miniCount ? EOC : i + 1);
  }
  const nativeOffset = sector(dataId);
  u16(nativeOffset, headerSize);
  u32(nativeOffset + 2, 0x20000);
  u32(nativeOffset + 8, mtef.length);
  bytes.set(mtef, nativeOffset + headerSize);
  return Buffer.from(bytes).toString("base64");
}
module.exports = { buildMathTypeOle, V5, line, ch, template };
