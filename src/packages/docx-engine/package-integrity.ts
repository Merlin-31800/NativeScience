// Native Science DW-001. Validate decrypted DOCX in memory. Never dereference external targets.
import type JSZip from 'jszip'
import { XMLValidator } from 'fast-xml-parser'
import { attrsOf, childrenOf, nameOf, xmlParser, type XNode } from './xml-utils'

export function unsafeRoundtrip(reason: string): never {
  throw Object.assign(new Error('UNSAFE_ROUNDTRIP: ' + reason), {
    code: 'UNSAFE_ROUNDTRIP', stage: 'save', retryable: false,
  })
}
function check(valid: unknown): asserts valid {
  if (!valid) throw Error('invalid package')
}

export function internalTarget(source: string, target: string): string {
  const path = target.split('#')[0]
  if (!path) return source
  const parts = path.startsWith('/') ? [] : source.split('/').slice(0,-1)
  for (const part of path.replace(/^\//,'').split('/')) {
    if (part === '..') check(parts.pop())
    else if (part !== '.') {
      check(part && !/[:\\]/.test(part))
      parts.push(part)
    }
  }
  return parts.join('/')
}

const relNs = 'http://schemas.openxmlformats.org/package/2006/relationships'
const typeNs = 'http://schemas.openxmlformats.org/package/2006/content-types'
const mainMime = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml'

async function checkedXml(file: JSZip.JSZipObject) {
  const xml = new TextDecoder('utf-8', {fatal:true}).decode(await file.async('uint8array'))
  check(!/<!DOCTYPE|[\x00-\x08\x0b\x0c\x0e-\x1f]/i.test(xml) && XMLValidator.validate(xml) === true)
  return xml
}

async function metadata(file: JSZip.JSZipObject, rootName: string, namespace: string) {
  const nodes = xmlParser.parse(await checkedXml(file)) as XNode[]
  const root = nodes.find(n => nameOf(n) === rootName)
  check(root && attrsOf(root).xmlns === namespace)
  return childrenOf(root).filter(n => nameOf(n))
}

export async function checkPackage(zip: JSZip, saving = false): Promise<void> {
  const ct = zip.file('[Content_Types].xml')
  check(ct)
  const defaults = new Map<string,string>()
  const overrides = new Map<string,string>()
  for (const item of await metadata(ct, 'Types', typeNs)) {
    const a = attrsOf(item)
    check(a.ContentType)
    if (nameOf(item) === 'Override') {
      check(a.PartName?.startsWith('/') && !overrides.has(a.PartName))
      overrides.set(a.PartName, a.ContentType)
    } else {
      const ext = a.Extension?.toLowerCase()
      check(nameOf(item) === 'Default' && ext && !defaults.has(ext))
      defaults.set(ext, a.ContentType)
    }
  }
  const files = Object.values(zip.files).filter(f => !f.dir && f !== ct)
  const ids = new Map<string, Set<string>>()
  const types = new Map<string, string>()
  let main = ''
  for (const file of files) {
    const name = file.name
    const type = overrides.get('/'+name) ?? defaults.get(name.split('.').pop()!.toLowerCase())
    check(type)
    types.set(name, type)
    if (saving && (name.toLowerCase().startsWith('_xmlsignatures/') || type.includes('digital-signature')))
      unsafeRoundtrip('数字签名无法保留')
    if (!name.endsWith('.rels')) continue
    check(type === 'application/vnd.openxmlformats-package.relationships+xml')
    const match = /^(.*\/)?_rels\/([^/]*)\.rels$/.exec(name)
    check(match)
    const source = (match[1] ?? '') + match[2]
    check(!source || zip.file(source))
    const rels = new Set<string>()
    ids.set(source, rels)
    for (const rel of await metadata(file, 'Relationships', relNs)) {
      const {Id, Type, Target, TargetMode} = attrsOf(rel)
      check(nameOf(rel) === 'Relationship' && Id && Target && Type && !rels.has(Id))
      rels.add(Id)
      if (TargetMode === 'External') continue
      check(!TargetMode || TargetMode === 'Internal')
      const path = internalTarget(source,Target)
      const entry = zip.file(path) ?? zip.file(decodeURIComponent(path))
      check(entry)
      if (!source && Type.endsWith('/officeDocument')) {
        check(!main)
        main = entry.name
      }
    }
  }
  check(main && types.get(main) === mainMime && (!zip.file('word/document.xml') || main === 'word/document.xml'))
  for (const file of files) {
    const name = file.name
    if (name.endsWith('.rels') || (!/\.xml$/i.test(name) && !/[+/]xml$/.test(types.get(name)!))) continue
    const xml = await checkedXml(file)
    if (name === main) check(/<w:document[\s>]/.test(xml) && /<w:body[\s>]/.test(xml))
    const prefixes = new Set<string>()
    for (const m of xml.matchAll(/\bxmlns:([\w.-]+)\s*=\s*["']http:\/\/(?:schemas\.openxmlformats\.org\/officeDocument\/2006|purl\.oclc\.org\/ooxml\/officeDocument)\/relationships["']/g))
      prefixes.add(m[1])
    // Only relationship namespace attributes in tags, never literal text.
    for (const m of xml.matchAll(/<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>|<[A-Za-z_](?:[^<>"']|"[^"]*"|'[^']*')*>/g)) {
      if (m[0].startsWith('<!')) continue
      for (const a of m[0].matchAll(/\s([\w.:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) {
        const [prefix, local] = a[1].split(':')
        if (local && (prefix === 'r' || prefixes.has(prefix)) && /^(id|embed|link|dm|lo|qs|cs)$/.test(local))
          check(prefixes.has(prefix) && ids.get(name)?.has(a[2] ?? a[3]))
      }
    }
  }
}