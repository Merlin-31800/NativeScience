// GenOffice © 2026 Mainfunc, Inc. Apache-2.0 (0688a850 doc-properties.ts).
// Native Science DW-001 supports a single, lossless core title edit and read-only author.
import type JSZip from 'jszip'
import { loadDocxZip } from './zip-load'
import { checkPackage, internalTarget, unsafeRoundtrip } from './package-integrity'
import { parseRels } from './parse-package'
import { decodeEntities } from './parse-xml-text'
import { escapeXmlText } from './xml-utils'

const path = 'docProps/core.xml'
const coreNs = 'http://schemas.openxmlformats.org/package/2006/metadata/core-properties'
const dcNs = 'http://purl.org/dc/elements/1.1/'
const type = 'application/vnd.openxmlformats-package.core-properties+xml'
const relType =
  'http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties'

export interface DocumentProperties {
  core: { title?: string; creator?: string }
}
export interface PropertyChanges {
  core: { title: string | null }
}

function element(key: 'title' | 'creator'): RegExp {
  return new RegExp('<dc:' + key + '(?=[\\s/>])([^>]*?)(?:/>|>([^<]*)</dc:' + key + '\\s*>)', 'g')
}

export async function readDocumentProperties(zip: JSZip): Promise<DocumentProperties> {
  const xml = await zip.file(path)?.async('string')
  const core: DocumentProperties['core'] = {}
  if (xml) {
    const plain = xml.replace(/<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>/g, '')
    for (const key of ['title', 'creator'] as const) {
      const match = element(key).exec(plain)
      if (match) core[key] = decodeEntities(match[2] ?? '')
    }
  }
  return { core }
}

export async function readDocxProperties(bytes: Uint8Array): Promise<DocumentProperties> {
  return readDocumentProperties(await loadDocxZip(bytes))
}

async function declareCore(zip: JSZip, id: string) {
  for (const [name, end, addition] of [
    [
      '_rels/.rels',
      '</Relationships>',
      '<Relationship Id="' + id + '" Type="' + relType + '" Target="' + path + '"/>',
    ],
    [
      '[Content_Types].xml',
      '</Types>',
      '<Override PartName="/' + path + '" ContentType="' + type + '"/>',
    ],
  ]) {
    const entry = zip.file(name)
    const xml = await entry?.async('string')
    if (!entry || !xml || !xml.includes(end)) unsafeRoundtrip('属性声明无法安全更新')
    zip.file(name, xml.replace(end, addition + end), { date: entry.date, createFolders: false })
  }
}

export async function applyPropertyChanges(zip: JSZip, changes: PropertyChanges): Promise<boolean> {
  const title = changes?.core?.title
  if (
    (title !== null && typeof title !== 'string') ||
    Object.keys(changes).length !== 1 ||
    !Object.hasOwn(changes, 'core') ||
    Object.keys(changes.core).length !== 1 ||
    !Object.hasOwn(changes.core, 'title') ||
    (title !== null && /[\x00-\x08\x0b\x0c\x0e-\x1f\ud800-\udfff\ufffe\uffff]/u.test(title))
  ) {
    unsafeRoundtrip('仅支持修改标准文档标题')
  }
  const entry = zip.file(path)
  const rels = await parseRels(zip, '_rels/.rels')
  const linked = [...rels.values()].filter((r) => r.type === relType)
  if (
    linked.length !== (entry ? 1 : 0) ||
    linked.some((r) => r.targetMode === 'External' || internalTarget('', r.target) !== path)
  ) {
    unsafeRoundtrip('无法唯一定位文档属性')
  }
  if (!entry && title === null) return false
  let xml = entry
    ? await entry.async('string')
    : '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<cp:coreProperties xmlns:cp="' +
      coreNs +
      '" xmlns:dc="' +
      dcNs +
      '"></cp:coreProperties>'
  const root = /<cp:coreProperties\b[^>]*>/.exec(xml)?.[0]
  const found = [...xml.matchAll(element('title'))]
  if (
    !root ||
    !root.includes('xmlns:cp="' + coreNs + '"') ||
    /xmlns:dc\s*=/.test(xml.slice(xml.indexOf(root) + root.length)) ||
    xml.includes('<!') ||
    found.length > 1 ||
    (xml.match(/<(?:[\w.-]+:)?title(?=[\s/>])/g)?.length ?? 0) !== found.length ||
    (/xmlns:dc\s*=/.test(root) && !root.includes('xmlns:dc="' + dcNs + '"'))
  ) {
    unsafeRoundtrip('标题命名空间或结构无法安全更新')
  }
  if (!found.length && title === null) return false
  if (found.length && decodeEntities(found[0][2] ?? '') === title) return false
  if (!root.includes('xmlns:dc='))
    xml = xml.replace(root, () =>
      root.replace('<cp:coreProperties', '<cp:coreProperties xmlns:dc="' + dcNs + '"'),
    )
  const node = title === null ? '' : '<dc:title>' + escapeXmlText(title) + '</dc:title>'
  if (found.length) {
    xml = xml.replace(element('title'), (_, attrs) =>
      title === null ? '' : '<dc:title' + attrs + '>' + escapeXmlText(title) + '</dc:title>',
    )
  } else {
    xml = xml.replace(/(<cp:coreProperties\b[^>]*?)\/>/, '$1></cp:coreProperties>')
    if (!xml.includes('</cp:coreProperties>')) unsafeRoundtrip('属性根元素缺失')
    xml = xml.replace('</cp:coreProperties>', () => node + '</cp:coreProperties>')
  }
  if (!entry) {
    let n = 1
    while (rels.has('rId' + n)) n++
    await declareCore(zip, 'rId' + n)
  }
  zip.file(path, xml, { date: entry?.date, createFolders: false })
  return true
}

export async function setDocxProperties(
  bytes: Uint8Array,
  changes: PropertyChanges,
): Promise<Uint8Array> {
  const zip = await loadDocxZip(bytes, true)
  if (!(await applyPropertyChanges(zip, changes))) return bytes
  await checkPackage(zip, true)
  return zip.generateAsync({
    type: 'uint8array',
    compression: 'DEFLATE',
    compressionOptions: { level: 6 },
  })
}
