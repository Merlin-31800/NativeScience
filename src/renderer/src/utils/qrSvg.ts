/**
 * Minimal dependency-free QR encoder (byte mode, ECC level L, versions 1..20,
 * mask pattern 0) used only to render the official Feishu/Lark registration URI
 * locally as an inline SVG. No network, no external package.
 *
 * Supports payloads up to 858 UTF-8 bytes (version 20-L), which comfortably
 * covers the app-registration deep link (typically 450–600 bytes).
 */

const MIN_VERSION = 1
const MAX_VERSION = 20

// [group1Blocks, group1DataCodewords, group2Blocks, group2DataCodewords, eccPerBlock]
const ECC_L_BLOCKS: Record<number, [number, number, number, number, number]> = {
  1: [1, 19, 0, 0, 7],
  2: [1, 34, 0, 0, 10],
  3: [1, 55, 0, 0, 15],
  4: [1, 80, 0, 0, 20],
  5: [1, 108, 0, 0, 26],
  6: [2, 68, 0, 0, 18],
  7: [2, 78, 0, 0, 20],
  8: [2, 97, 0, 0, 24],
  9: [2, 116, 0, 0, 30],
  10: [2, 68, 2, 69, 18],
  11: [4, 81, 0, 0, 20],
  12: [2, 92, 2, 93, 24],
  13: [4, 107, 0, 0, 26],
  14: [3, 115, 1, 116, 30],
  15: [5, 87, 1, 88, 22],
  16: [5, 98, 1, 99, 24],
  17: [1, 107, 5, 108, 28],
  18: [5, 120, 1, 121, 30],
  19: [3, 113, 4, 114, 28],
  20: [3, 107, 5, 108, 28],
}

const ALIGNMENT_CENTERS: Record<number, number[]> = {
  1: [],
  2: [6, 18],
  3: [6, 22],
  4: [6, 26],
  5: [6, 30],
  6: [6, 34],
  7: [6, 22, 38],
  8: [6, 24, 42],
  9: [6, 26, 46],
  10: [6, 28, 50],
  11: [6, 30, 54],
  12: [6, 32, 58],
  13: [6, 34, 62],
  14: [6, 26, 46, 66],
  15: [6, 26, 48, 70],
  16: [6, 26, 50, 74],
  17: [6, 30, 54, 78],
  18: [6, 30, 56, 82],
  19: [6, 30, 58, 86],
  20: [6, 34, 62, 90],
}

// GF(256) tables with primitive polynomial 0x11D.
const GF_EXP = new Array<number>(512).fill(0)
const GF_LOG = new Array<number>(256).fill(0)
{
  let x = 1
  for (let i = 0; i < 255; i++) {
    GF_EXP[i] = x
    GF_LOG[x] = i
    x <<= 1
    if (x & 0x100) x ^= 0x11d
  }
  for (let i = 255; i < 512; i++) GF_EXP[i] = GF_EXP[i - 255]
}

function gfMul(a: number, b: number): number {
  if (a === 0 || b === 0) return 0
  return GF_EXP[GF_LOG[a] + GF_LOG[b]]
}

function rsGenerator(degree: number): number[] {
  let poly = [1]
  for (let i = 0; i < degree; i++) {
    const next = new Array<number>(poly.length + 1).fill(0)
    for (let j = 0; j < poly.length; j++) {
      next[j] ^= poly[j]
      next[j + 1] ^= gfMul(poly[j], GF_EXP[i])
    }
    poly = next
  }
  return poly
}

function rsRemainder(data: number[], generator: number[]): number[] {
  const degree = generator.length - 1
  const rem = new Array<number>(degree).fill(0)
  for (const byte of data) {
    const factor = byte ^ rem[0]
    rem.shift()
    rem.push(0)
    for (let j = 0; j < degree; j++) {
      rem[j] ^= gfMul(generator[j + 1], factor)
    }
  }
  return rem
}

function dataCodewordCount(version: number): number {
  const [g1, d1, g2, d2] = ECC_L_BLOCKS[version]
  return g1 * d1 + g2 * d2
}

function totalCapacityBits(version: number): number {
  const countBits = version <= 9 ? 8 : 16
  return dataCodewordCount(version) * 8 - 4 - countBits
}

function utf8Bytes(text: string): number[] {
  if (typeof TextEncoder !== 'undefined') {
    return Array.from(new TextEncoder().encode(text))
  }
  const encoded = unescape(encodeURIComponent(text))
  return Array.from(encoded, (ch) => ch.charCodeAt(0))
}

function pickVersion(byteLength: number): number {
  for (let version = MIN_VERSION; version <= MAX_VERSION; version++) {
    if (byteLength * 8 <= totalCapacityBits(version)) return version
  }
  throw new Error(`QR payload too long (${byteLength} bytes) for local renderer`)
}

class BitBuffer {
  bits: number[] = []
  append(value: number, length: number): void {
    for (let i = length - 1; i >= 0; i--) this.bits.push((value >>> i) & 1)
  }
}

function buildCodewords(bytes: number[], version: number): number[] {
  const [g1, d1, g2, d2, eccLen] = ECC_L_BLOCKS[version]
  const totalData = dataCodewordCount(version)
  const countBits = version <= 9 ? 8 : 16
  const buffer = new BitBuffer()
  buffer.append(0b0100, 4) // byte mode
  buffer.append(bytes.length, countBits)
  for (const byte of bytes) buffer.append(byte, 8)
  const maxBits = totalData * 8
  // Terminator (up to 4 zero bits), then byte alignment.
  const terminator = Math.min(4, maxBits - buffer.bits.length)
  buffer.append(0, terminator)
  while (buffer.bits.length % 8 !== 0) buffer.bits.push(0)
  const data: number[] = []
  for (let i = 0; i < buffer.bits.length; i += 8) {
    let value = 0
    for (let j = 0; j < 8; j++) value = (value << 1) | buffer.bits[i + j]
    data.push(value)
  }
  let padIndex = 0
  while (data.length < totalData) {
    data.push(padIndex % 2 === 0 ? 0xec : 0x11)
    padIndex++
  }
  const dataBlocks: number[][] = []
  const eccBlocks: number[][] = []
  const generator = rsGenerator(eccLen)
  let offset = 0
  for (let i = 0; i < g1; i++) {
    const block = data.slice(offset, offset + d1)
    offset += d1
    dataBlocks.push(block)
    eccBlocks.push(rsRemainder(block, generator))
  }
  for (let i = 0; i < g2; i++) {
    const block = data.slice(offset, offset + d2)
    offset += d2
    dataBlocks.push(block)
    eccBlocks.push(rsRemainder(block, generator))
  }
  const result: number[] = []
  const maxDataLen = Math.max(d1, d2)
  for (let i = 0; i < maxDataLen; i++) {
    for (const block of dataBlocks) {
      if (i < block.length) result.push(block[i])
    }
  }
  for (let i = 0; i < eccLen; i++) {
    for (const block of eccBlocks) result.push(block[i])
  }
  return result
}

function formatBits(mask: number): number {
  // ECC level L = 01.
  const data = (0b01 << 3) | (mask & 0b111)
  let rem = data
  for (let i = 0; i < 10; i++) {
    rem = (rem << 1) ^ ((rem >>> 9) * 0x537)
  }
  return ((data << 10) | rem) ^ 0x5412
}

function versionBits(version: number): number {
  let rem = version
  for (let i = 0; i < 12; i++) {
    rem = (rem << 1) ^ ((rem >>> 11) * 0x1f25)
  }
  return (version << 12) | rem
}

export type QrMatrix = {
  size: number
  modules: boolean[][]
}

export function encodeQr(text: string): QrMatrix {
  const bytes = utf8Bytes(text)
  const version = pickVersion(bytes.length)
  const codewords = buildCodewords(bytes, version)
  const size = 17 + version * 4
  const modules: boolean[][] = Array.from({ length: size }, () =>
    new Array<boolean>(size).fill(false)
  )
  const isFunction: boolean[][] = Array.from({ length: size }, () =>
    new Array<boolean>(size).fill(false)
  )

  const setFunction = (x: number, y: number, dark: boolean): void => {
    if (x < 0 || y < 0 || x >= size || y >= size) return
    modules[y][x] = dark
    isFunction[y][x] = true
  }

  const drawFinder = (cx: number, cy: number): void => {
    for (let dy = -4; dy <= 4; dy++) {
      for (let dx = -4; dx <= 4; dx++) {
        const dist = Math.max(Math.abs(dx), Math.abs(dy))
        setFunction(cx + dx, cy + dy, dist !== 2 && dist !== 4)
      }
    }
  }

  const drawAlignment = (cx: number, cy: number): void => {
    for (let dy = -2; dy <= 2; dy++) {
      for (let dx = -2; dx <= 2; dx++) {
        const dist = Math.max(Math.abs(dx), Math.abs(dy))
        setFunction(cx + dx, cy + dy, dist !== 1)
      }
    }
  }

  // Timing patterns first; finder/alignment patterns overwrite overlapping cells.
  for (let i = 0; i < size; i++) {
    setFunction(6, i, i % 2 === 0)
    setFunction(i, 6, i % 2 === 0)
  }
  drawFinder(3, 3)
  drawFinder(size - 4, 3)
  drawFinder(3, size - 4)

  const centers = ALIGNMENT_CENTERS[version] || []
  for (let i = 0; i < centers.length; i++) {
    for (let j = 0; j < centers.length; j++) {
      const last = centers.length - 1
      if (
        (i === 0 && j === 0) ||
        (i === 0 && j === last) ||
        (i === last && j === 0)
      ) {
        continue
      }
      drawAlignment(centers[i], centers[j])
    }
  }

  // Reserve and draw format bits (mask 0, ECC L).
  const fmt = formatBits(0)
  const getBit = (value: number, index: number): boolean => ((value >>> index) & 1) !== 0
  for (let i = 0; i <= 5; i++) setFunction(8, i, getBit(fmt, i))
  setFunction(8, 7, getBit(fmt, 6))
  setFunction(8, 8, getBit(fmt, 7))
  setFunction(7, 8, getBit(fmt, 8))
  for (let i = 9; i < 15; i++) setFunction(14 - i, 8, getBit(fmt, i))
  for (let i = 0; i < 8; i++) setFunction(size - 1 - i, 8, getBit(fmt, i))
  for (let i = 8; i < 15; i++) setFunction(8, size - 15 + i, getBit(fmt, i))
  setFunction(8, size - 8, true) // fixed dark module

  // Version information (versions >= 7).
  if (version >= 7) {
    const vbits = versionBits(version)
    for (let i = 0; i < 18; i++) {
      const bit = getBit(vbits, i)
      const a = size - 11 + (i % 3)
      const b = Math.floor(i / 3)
      setFunction(a, b, bit)
      setFunction(b, a, bit)
    }
  }

  // Zigzag data placement.
  let bitIndex = 0
  const totalBits = codewords.length * 8
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5
    for (let vert = 0; vert < size; vert++) {
      for (let j = 0; j < 2; j++) {
        const x = right - j
        const upward = ((right + 1) & 2) === 0
        const y = upward ? size - 1 - vert : vert
        if (!isFunction[y][x]) {
          let dark = false
          if (bitIndex < totalBits) {
            const byte = codewords[bitIndex >>> 3]
            dark = ((byte >>> (7 - (bitIndex & 7))) & 1) !== 0
          }
          // Mask pattern 0: (row + column) % 2 == 0.
          if ((x + y) % 2 === 0) dark = !dark
          modules[y][x] = dark
          bitIndex++
        }
      }
    }
  }

  return { size, modules }
}

export function qrSvgPath(matrix: QrMatrix, border = 4): string {
  const parts: string[] = []
  for (let y = 0; y < matrix.size; y++) {
    for (let x = 0; x < matrix.size; x++) {
      if (matrix.modules[y][x]) {
        parts.push(`M${x + border} ${y + border}h1v1h-1z`)
      }
    }
  }
  return parts.join('')
}