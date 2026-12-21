import JSZip from 'jszip'
import { afterAll, describe, expect, it } from 'vitest'
import {
  parseDocx,
  saveDocx,
  DATE_MARK,
  PAGE_MARK,
  TIME_MARK,
  type ParsedDocFull,
  type SaveBlock,
} from '../../src/packages/docx-engine/index'
import { buildDocx } from './helpers/build-docx'
import {
  DATE_TOKEN,
  applyHfText,
  formatHfDate,
  formatHfTime,
  hfEditText,
} from '../../src/renderer/src/components/word/editor/hf-text'

const XML_DECL = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\r\n'
const W_NS = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"'
const W_R_NS =
  W_NS +
  ' ' +
  'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"'

/** header paragraph: "Issued " + a DATE field with a custom format and stale cache */
const HDR_DATE_SPAN =
  XML_DECL +
  `<w:hdr ${W_R_NS}>` +
  '<w:p><w:pPr><w:jc w:val="right"/></w:pPr>' +
  '<w:r><w:t>Issued </w:t></w:r>' +
  '<w:r><w:fldChar w:fldCharType="begin"/></w:r>' +
  '<w:r><w:instrText xml:space="preserve"> DATE \\@ "yyyy-MM-dd" </w:instrText></w:r>' +
  '<w:r><w:fldChar w:fldCharType="separate"/></w:r>' +
  '<w:r><w:t>1999-01-01</w:t></w:r>' +
  '<w:r><w:fldChar w:fldCharType="end"/></w:r>' +
  '</w:p></w:hdr>'

/** fldSimple TIME form */
const HDR_TIME_SIMPLE =
  XML_DECL +
  `<w:hdr ${W_NS}>` +
  '<w:p>' +
  '<w:fldSimple w:instr=" TIME ">' +
  '<w:r><w:t>00:00</w:t></w:r>' +
  '</w:fldSimple>' +
  '</w:p></w:hdr>'

function docxFixture(headerXml: string) {
  return buildDocx({
    bodyXml: '<w:p><w:r><w:t>body</w:t></w:r></w:p>',
    sectPrExtra: '<w:headerReference w:type="default" r:id="rIdH1"/>',
    extraRels:
      '<Relationship Id="rIdH1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/header" Target="header1.xml"/>',
    extraParts: [
      {
        path: 'word/header1.xml',
        xml: headerXml,
        contentType:
          'application/vnd.openxmlformats-officedocument.wordprocessingml.header+xml',
      },
    ],
  })
}

const originalOrder = (doc: ParsedDocFull): SaveBlock[] =>
  doc.blocks
    .filter((b) => !b.hidden && b.docxIndex !== null)
    .map((b) => ({ kind: 'original' as const, docxIndex: b.docxIndex! }))

async function headerXmlOf(bytes: Uint8Array): Promise<string> {
  const zip = await JSZip.loadAsync(bytes)
  const name = Object.keys(zip.files).find((n) => /^word\/header\d*\.xml$/.test(n))!
  return zip.file(name)!.async('string')
}

const prevWindow = (globalThis as Record<string, unknown>).window
const prevDocument = (globalThis as Record<string, unknown>).document
afterAll(() => {
  ;(globalThis as Record<string, unknown>).window = prevWindow
  ;(globalThis as Record<string, unknown>).document = prevDocument
})

describe('HF DATE/TIME fields (Word HF-03: header Date & Time)', () => {
  it('parses a DATE field span into the marker, keeps the format instruction, drops the stale cache', async () => {
    const doc = await parseDocx(await docxFixture(HDR_DATE_SPAN))
    const part = Object.values(doc.hfParts)[0]!
    expect(part.text).toContain(DATE_MARK)
    expect(part.text).toContain('Issued')
    expect(part.dateInstrs).toEqual(['DATE \\@ "yyyy-MM-dd"'])
    expect(part.text).not.toContain('1999-01-01')
  })

  it('parses the fldSimple TIME form into the TIME marker', async () => {
    const doc = await parseDocx(await docxFixture(HDR_TIME_SIMPLE))
    const part = Object.values(doc.hfParts)[0]!
    expect(part.text).toContain(TIME_MARK)
    expect(part.text).not.toContain('00:00')
  })

  it('saves the field back with dirty=true and the preserved instruction; markers never leak', async () => {
    const doc = await parseDocx(await docxFixture(HDR_DATE_SPAN))
    const text = `Issued ${DATE_MARK}`
    const saved = await saveDocx(doc, originalOrder(doc), {
      header: {
        text,
        dateInstrs: ['DATE \\@ "yyyy-MM-dd"'],
        paras: [{ align: 'right', runs: [{ text }] }],
      },
    })
    const xml = await headerXmlOf(saved)
    expect(xml).toContain('w:dirty="true"')
    expect(xml).toContain('DATE \\@ "yyyy-MM-dd"')
    expect(xml).toContain('<w:fldChar w:fldCharType="begin"')
    expect(xml).not.toContain(DATE_MARK)
    expect(xml).not.toContain(TIME_MARK)
  })

  it('expands several markers packed into one edited run (PAGE + DATE) and falls back per marker', async () => {
    const doc = await parseDocx(await docxFixture(HDR_DATE_SPAN))
    const text = `${PAGE_MARK} of ${DATE_MARK} and ${TIME_MARK}`
    const saved = await saveDocx(doc, originalOrder(doc), {
      header: {
        text,
        // only one instruction kept: TIME falls back to the bare field
        dateInstrs: ['DATE \\@ "yyyy-MM-dd"'],
        paras: [{ align: 'center', runs: [{ text }] }],
      },
    })
    const xml = await headerXmlOf(saved)
    expect(xml).toContain(' PAGE ')
    expect(xml).toContain('DATE \\@ "yyyy-MM-dd"')
    expect(xml).toContain(' TIME ')
    expect(xml).not.toContain(PAGE_MARK)
    expect(xml).not.toContain(DATE_MARK)
    expect(xml).not.toContain(TIME_MARK)
  })

  it('round-trips the {DATE}/{TIME} tokens through the plain-text editing surface', () => {
    const value = {
      text: `Issued ${DATE_MARK} at ${TIME_MARK}`,
      dateInstrs: ['DATE \\@ "yyyy-MM-dd"', 'TIME'],
      paras: [
        {
          align: 'right' as const,
          runs: [{ text: `Issued ${DATE_MARK} at ${TIME_MARK}` }],
        },
      ],
    }
    const edited = hfEditText(value)
    expect(edited).toBe(`Issued ${DATE_TOKEN} at {TIME}`)
    // an edit that keeps the tokens intact restores the markers
    const back = applyHfText(value, `Reissued ${DATE_TOKEN} at {TIME}`)
    expect(back.text).toContain(DATE_MARK)
    expect(back.text).toContain(TIME_MARK)
    expect(back.text).not.toContain(DATE_TOKEN)
    // the instruction list survives untouched for the save path
    expect(back.dateInstrs).toEqual(value.dateInstrs)
  })

  it('live display values are substituted (never the marker itself)', () => {
    expect(formatHfDate()).not.toContain(DATE_MARK)
    expect(formatHfTime()).not.toContain(TIME_MARK)
    // formatted values are non-empty strings in a normal locale
    expect(formatHfDate().length).toBeGreaterThan(0)
  })
})
