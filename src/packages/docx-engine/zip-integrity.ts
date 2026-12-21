// GenOffice © 2026 Mainfunc, Inc. Apache-2.0. Native Science DW-001 modifications below.
/**
 * Metered-inflation zip bomb gate, shared by the docx engine, the pptx engine
 * and the attachment parsers (file-parse).
 *
 * A part may declare any uncompressed size it likes, so a gate that reads the
 * central directory's declared sizes is advisory at best: 600 MB of payload
 * declaring 300 bytes passes it, and the first genuine inflate then pays for
 * the whole payload in one allocation (measured in #759: 794 MB and 3.12 GB of
 * RSS from sub-megabyte inputs; a later re-measurement agreed).
 *
 * `assertZipInflatesWithinLimits` inflates each part through a stream that is
 * cancelled one byte past what the part claims: an honest part completes at its
 * own size and a liar is caught at `declared + 1` bytes, so the cost of the
 * attack tracks the claim rather than the payload the claim hides. Stored parts
 * (every image in a real docx/pptx) are verified by length without inflating at
 * all, and summing verified lengths makes the total cap honest.
 *
 * Deliberately free of Node builtins and of jszip: every caller reaches either
 * a renderer bundle (where `node:*` imports fail Vite's externalized stubs) or
 * an engine that owns its own zip reader. Run `tsc --noEmit` in this package
 * with only the DOM lib to keep that honest.
 */

/**
 * A `ReadableStream` over bytes already in memory, fed one slice at a time.
 *
 * `new Blob([bytes]).stream()` is one line shorter, and both decompression sites
 * in this package used it, but `Blob.prototype.stream` is not everywhere: jsdom
 * — the environment the Docs, Slides, PDF, Markdown and HTML app tests run in —
 * ships a `Blob` without it (its `ReadableStream` is Node's, so streams
 * themselves are fine). #798 is the metafile side of that, #781 the zip-gate
 * side, where it failed 389 `apps/docs` tests.
 *
 * Deliberately free of Node builtins: both callers reach the renderer bundle,
 * where `node:*` imports fail the build on Vite's browser-external stubs.
 */
export function streamBytes(bytes: Uint8Array): ReadableStream<Uint8Array> {
  const SLICE = 64 * 1024
  let offset = 0
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (offset >= bytes.length) {
        controller.close()
        return
      }
      const end = Math.min(offset + SLICE, bytes.length)
      // slice() copies, so each chunk is a standalone Uint8Array whatever the
      // caller's view is backed by, and the decompression stays metered: input
      // arrives in bounded pieces and can be cancelled before it runs away.
      controller.enqueue(bytes.slice(offset, end))
      offset = end
    },
  })
}

/**
 * `DecompressionStream` as a `Uint8Array` → `Uint8Array` transform.
 *
 * The cast is for builds that add the DOM lib (the cli does): there
 * `DecompressionStream.writable` is `WritableStream<BufferSource>`, which is not
 * assignable to the `WritableStream<Uint8Array>` `pipeThrough` asks for. Same
 * object, same runtime contract; only the two libs' generics disagree.
 */
export function decompressionStream(
  format: 'deflate' | 'deflate-raw' | 'gzip',
): TransformStream<Uint8Array, Uint8Array> {
  return new DecompressionStream(format) as unknown as TransformStream<Uint8Array, Uint8Array>
}


/** What the gates enforce; `DEFAULT_ZIP_LIMITS` is the default policy. */
export interface ZipLimits {
  maxParts: number
  maxPartBytes: number
  maxTotalBytes: number
}

/** Part-count / per-part / total caps shared by the docx and pptx engines. */
export const DEFAULT_ZIP_LIMITS = {
  maxParts: 10000,
  maxPartBytes: 512 * 1024 * 1024,
  maxTotalBytes: 1.5 * 1024 * 1024 * 1024,
} as const

/** Everything the metered gate needs to know about one part. */
interface ScannedPart {
  name: string
  method: number
  csize: number
  usize: number
  crc: number
  /** first byte of the (compressed) data inside the archive */
  dataStart: number
}

const EOCD_SIG = 0x06054b50
const CENTRAL_SIG = 0x02014b50
const LOCAL_SIG = 0x04034b50
const ZIP64_LOCATOR_SIG = 0x07064b50
const FLAG_ENCRYPTED = 0x1

/**
 * The gate that actually holds against a forged central directory.
 *
 * Inflating one byte past what a part *claims* closes the advisory gap: an
 * honest part completes at its declared length and a liar is caught at
 * `declared + 1` bytes. An oversized *declaration* is still rejected before
 * anything is inflated, which is what keeps honest bombs at ~0 ms.
 */
export async function assertZipInflatesWithinLimits(
  bytes: Uint8Array,
  limits: ZipLimits = DEFAULT_ZIP_LIMITS,
): Promise<void> {
  const parts = scanParts(bytes)
  if (parts.length > limits.maxParts) {
    throw new Error(`zip rejected: ${parts.length} parts exceeds the ${limits.maxParts} limit`)
  }
  let total = 0
  for (const part of parts) {
    if (part.usize > limits.maxPartBytes) {
      throw new Error(
        `zip rejected: part ${part.name} declares ${part.usize} uncompressed bytes ` +
          `(limit ${limits.maxPartBytes})`,
      )
    }
    if (part.usize > limits.maxTotalBytes - total) throw Error('total exceeds limit')
    total += await verifiedSize(bytes, part)
    if (total > limits.maxTotalBytes) {
      throw new Error(
        `zip rejected: total uncompressed size ${total} exceeds the ` +
          `${limits.maxTotalBytes} limit`,
      )
    }
  }
}

/**
 * Reads the central directory of an archive already in memory.
 *
 * Deliberately local to this module and free of Node builtins: the engines'
 * renderer bundles reach this file, and richer readers — built on `node:fs`,
 * `node:zlib` and `Buffer` — cannot be tree-shaken out of those bundles once
 * something actually calls into them, which fails the browser build on Vite's
 * externalized stubs. Only the five fields the gate uses are read, and every
 * offset is bounds-checked against the file before it is touched.
 */
function scanParts(bytes: Uint8Array): ScannedPart[] {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const at = (i: number, width: number): number =>
    width === 4 ? view.getUint32(i, true) : view.getUint16(i, true)
  const end = bytes.byteLength - 22
  if (end < 0) throw new Error('zip: end of central directory not found')
  let eocd = -1
  for (let i = end; i >= Math.max(0, end - 0xffff); i--) {
    // The last signature is the record the readers behind this gate use, so
    // it is the one to check: skipping it for an earlier, tidier record lets a
    // comment hide the directory that actually gets read.
    if (at(i, 4) === EOCD_SIG) {
      eocd = i
      break
    }
  }
  if (eocd < 0) throw new Error('zip: end of central directory not found')
  if (eocd >= 20 && at(eocd - 20, 4) === ZIP64_LOCATOR_SIG) {
    throw new Error('zip: zip64 archives are not supported')
  }
  const count = at(eocd + 10, 2)
  const cdSize = at(eocd + 12, 4)
  const cdOffset = at(eocd + 16, 4)
  if (count === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    throw new Error('zip: zip64 archives are not supported')
  }
  if (cdOffset > bytes.byteLength || cdSize > bytes.byteLength - cdOffset) {
    throw new Error('zip: corrupt central directory')
  }
  // No reader opens a package without parts; an empty record is how a
  // signature planted in the archive comment would skip every real entry.
  if (count === 0) throw new Error('zip: archive has no entries')
  // DW-001: require one directory and an unambiguous, safe OPC part name.
  if (at(eocd + 4, 4) || at(eocd + 8, 2) !== count || cdOffset + cdSize !== eocd ||
      eocd + 22 + at(eocd + 20, 2) !== bytes.length) throw Error('invalid directory')
  const names = new Set<string>()
  const decoder = new TextDecoder('utf-8', { fatal: true })
  const parts: ScannedPart[] = []
  let pos = cdOffset
  for (let i = 0; i < count; i++) {
    if (pos + 46 > cdOffset + cdSize || at(pos, 4) !== CENTRAL_SIG) {
      throw new Error('zip: corrupt central directory')
    }
    const flags = at(pos + 8, 2)
    if (flags & FLAG_ENCRYPTED) throw new Error('zip: encrypted entries are not supported')
    const nameLen = at(pos + 28, 2)
    const extraLen = at(pos + 30, 2)
    const commentLen = at(pos + 32, 2)
    const nameStart = pos + 46
    if (nameStart + nameLen > cdOffset + cdSize) {
      throw new Error('zip: corrupt central directory')
    }
    const localOffset = at(pos + 42, 4)
    const rawName = bytes.subarray(nameStart, nameStart + nameLen)
    const name = decoder.decode(rawName)
    const key = decodeURIComponent(name).replace(/\/$/, '').toLowerCase()
    if (!key || names.has(key) || /[\\:\0]|%2f/i.test(name) || /[\\:\0]/.test(key) ||
        key.split('/').some(x => !x || x === '..' || x === '.')) throw Error('invalid part name')
    names.add(key)
    if (at(localOffset + 26, 2) !== nameLen || at(localOffset + 8, 2) !== at(pos + 10, 2) ||
        at(localOffset + 6, 2) !== flags ||
        rawName.some((b,i) => b !== bytes[localOffset + 30 + i])) throw Error('local name or method')
    if (!(flags & 8) && [0,4,8].some(i => at(localOffset+14+i,4) !== at(pos+16+i,4)))
      throw Error('local CRC/size')
    parts.push({
      name,
      crc: at(pos + 16, 4),
      method: at(pos + 10, 2),
      csize: at(pos + 20, 4),
      usize: at(pos + 24, 4),
      dataStart: localOffset,
    })
    pos = nameStart + nameLen + extraLen + commentLen
  }
  if (pos !== eocd) throw Error('directory length')
  let lastEnd = 0
  parts.sort((a,b) => a.dataStart - b.dataStart)
  // The local header's own lengths win: they may differ from the central copy.
  for (const part of parts) {
    if (part.dataStart + 30 > bytes.byteLength || at(part.dataStart, 4) !== LOCAL_SIG) {
      throw new Error(`zip: corrupt local header for ${part.name}`)
    }
    const start = part.dataStart + 30 + at(part.dataStart + 26, 2) + at(part.dataStart + 28, 2)
    if (start > bytes.byteLength || part.csize > bytes.byteLength - start) {
      throw new Error(
        `zip: entry ${part.name} declares ${part.csize} bytes at ${start}, ` +
          `outside the ${bytes.byteLength}-byte archive`,
      )
    }
    lastEnd = checkOffset(part, lastEnd, start, cdOffset)
    part.dataStart = start
  }
  return parts
}

function checkOffset(part: ScannedPart, last: number, start: number, end: number) {
  if (last > part.dataStart || start + part.csize > end || (part.name.endsWith('/') && part.usize))
    throw Error('overlap or invalid directory entry')
  return start + part.csize
}

// DW-001: validate the CRC during the metered pass, including stored media.
const crcTable = Uint32Array.from({ length: 256 }, (_, n) => {
  for (let i = 0; i < 8; i++) n = (n >>> 1) ^ ((n & 1) ? 0xedb88320 : 0)
  return n
})
function update(crc: number, bytes: Uint8Array): number {
  for (let i = 0; i < bytes.length; i++) crc = (crc >>> 8) ^ crcTable[(crc ^ bytes[i]) & 255]
  return crc
}
function verify(part: ScannedPart, length: number, crc: number) {
  if (length !== part.usize || (~crc >>> 0) !== part.crc) throw Error('CRC or length')
}

/** The part's real length, refusing to inflate past what it declared. */
async function verifiedSize(bytes: Uint8Array, part: ScannedPart): Promise<number> {
  const raw = bytes.subarray(part.dataStart, part.dataStart + part.csize)
  if (part.method === 0) {
    if (raw.length > part.usize) throw underDeclared(part)
    verify(part, raw.length, update(-1, raw))
    return raw.length
  }
  if (part.method !== 8) {
    throw new Error(`zip: unsupported compression method ${part.method} for ${part.name}`)
  }
  return inflateRawBounded(raw, part)
}

/**
 * Inflates through a stream and stops reading at the claim, so neither the
 * payload nor a single large allocation is ever materialised. Same shape as
 * the gzip cap in the docx engine's metafile module, which is there for the
 * same renderer reason.
 */
async function inflateRawBounded(raw: Uint8Array, part: ScannedPart): Promise<number> {
  let seen = 0
  let crc = -1
  try {
    const reader = streamBytes(raw).pipeThrough(decompressionStream('deflate-raw')).getReader()
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      seen += value.byteLength
      crc = update(crc, value)
      if (seen > part.usize) {
        await reader.cancel()
        throw underDeclared(part)
      }
    }
  } catch (err) {
    if (err instanceof Error && err.message.startsWith('zip rejected:')) throw err
    // DecompressionStream rejects with an empty-message TypeError on bad data.
    const message = err instanceof Error ? err.message || err.name : String(err)
    throw new Error(`zip rejected: part ${part.name} cannot be inflated: ${message}`, {
      cause: err,
    })
  }
  verify(part, seen, crc)
  return seen
}

/** Claims less than the bytes deliver: that gap is exactly where bombs live. */
function underDeclared(part: ScannedPart, cause?: unknown): Error {
  const error = new Error(
    `zip rejected: part ${part.name} declares ${part.usize} uncompressed bytes ` +
      'but inflates past that',
  )
  return cause === undefined ? error : Object.assign(error, { cause })
}

