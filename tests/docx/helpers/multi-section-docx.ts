import { buildDocx, IMAGE_PARAGRAPH_XML, TINY_PNG_BASE64 } from './build-docx'

const W_NS = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
const REL_NS = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
const MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml'
export const SECTION_HEADER = '多节文档测试页眉'
export const FIRST_CHAPTER = '第一章 文档布局'

function paragraph(text: string, properties = '') {
  return `<w:p>${properties ? `<w:pPr>${properties}</w:pPr>` : ''}<w:r><w:t>${text}</w:t></w:r></w:p>`
}

function heading(level: number, text: string) {
  return paragraph(text, `<w:outlineLvl w:val="${level - 1}"/>`)
}

const header = '<w:headerReference w:type="default" r:id="rId11"/>'
const footer = '<w:footerReference w:type="default" r:id="rId12"/>'

export function buildMultiSectionDocx() {
  return buildDocx({
    bodyXml: [
      paragraph('封面', '<w:sectPr><w:type w:val="nextPage"/></w:sectPr>'),
      heading(1, FIRST_CHAPTER),
      heading(2, '1.1 页面设置'),
      paragraph('页面设置正文'),
      heading(3, '1.1.1 页边距'),
      ...Array.from({ length: 12 }, (_, index) => paragraph(`正文第 ${index + 1} 段`)),
      paragraph('章节结束', `<w:sectPr>${header}${footer}<w:type w:val="nextPage"/></w:sectPr>`),
      heading(1, '第二章 输出'),
      paragraph('输出正文'),
    ].join(''),
    sectPrExtra: header + footer,
    stylesXml: `<w:styles xmlns:w="${W_NS}"><w:docDefaults><w:rPrDefault><w:rPr>` +
      '<w:rFonts w:ascii="Times New Roman" w:eastAsia="宋体"/>' +
      '</w:rPr></w:rPrDefault></w:docDefaults></w:styles>',
    extraRels: [
      `<Relationship Id="rId11" Type="${REL_NS}/header" Target="header1.xml"/>`,
      `<Relationship Id="rId12" Type="${REL_NS}/footer" Target="footer1.xml"/>`,
      `<Relationship Id="rId13" Type="${REL_NS}/settings" Target="settings.xml"/>`,
    ].join(''),
    extraParts: [
      {
        path: 'word/header1.xml',
        contentType: `${MIME}.header+xml`,
        xml: `<w:hdr xmlns:w="${W_NS}" xmlns:r="${REL_NS}" ` +
          'xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing" ' +
          'xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture">' +
          paragraph(SECTION_HEADER) + paragraph('布局回归夹具') + IMAGE_PARAGRAPH_XML + '</w:hdr>',
      },
      {
        path: 'word/_rels/header1.xml.rels',
        contentType: 'application/vnd.openxmlformats-package.relationships+xml',
        xml: '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
          `<Relationship Id="rId10" Type="${REL_NS}/image" Target="media/header.png"/></Relationships>`,
      },
      {
        path: 'word/footer1.xml',
        contentType: `${MIME}.footer+xml`,
        xml: `<w:ftr xmlns:w="${W_NS}"><w:p><w:fldSimple w:instr=" PAGE "><w:r><w:t>1</w:t></w:r></w:fldSimple></w:p></w:ftr>`,
      },
      {
        path: 'word/settings.xml',
        contentType: `${MIME}.settings+xml`,
        xml: `<w:settings xmlns:w="${W_NS}"><w:compat><w:compatSetting w:name="compatibilityMode" ` +
          'w:uri="http://schemas.microsoft.com/office/word" w:val="14"/></w:compat></w:settings>',
      },
    ],
    binaryParts: [{
      path: 'word/media/header.png',
      base64: TINY_PNG_BASE64,
      extension: 'png',
      contentType: 'image/png',
    }],
  })
}
