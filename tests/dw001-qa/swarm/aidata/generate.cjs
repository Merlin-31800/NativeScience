// Offline synthetic Word QA fixtures. No reference files or real measurements.
const { chromium } = require('playwright')
const fs = require('node:fs')
const path = require('node:path')
const assert = require('node:assert/strict')
const m = require('./materials.json')
const file = (name) => path.join(__dirname, name)
const esc = (s) =>
  String(s).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
function plate(w, h, content) {
  return (
    '<!doctype html><meta charset="utf-8"><style>body{margin:0}svg{display:block;font:26px "Microsoft YaHei",sans-serif}</style><svg xmlns="http://www.w3.org/2000/svg" width="' +
    w +
    '" height="' +
    h +
    '">' +
    content +
    '</svg>'
  )
}
function apparatus() {
  return plate(
    1200,
    510,
    `
   <rect width="1200" height="510" fill="#f1f6f8"/>
   <text x="55" y="65" fill="#123752" font-size="34" font-weight="bold">模拟装置</text>
   <text x="1140" y="63" fill="#316677" text-anchor="end" font-size="22">示意图　/　非实测</text>
   <g stroke="#17445a" stroke-width="7" stroke-linejoin="round" fill="none">
    <path d="M145 390V150H386" />
    <rect x="94" y="386" width="110" height="23" rx="6" fill="#628a9a"/>
    <path d="M355 125H415L465 197H305Z" fill="#81aec2"/>
    <path d="M330 209H440" stroke="#ecab35" stroke-width="13"/>
    <path d="M325 230L303 270 M385 230V270 M445 230L467 270" stroke="#e1a023"/>
    <path d="M243 273L260 389Q263 409 286 409H494Q514 409 518 387L535 273" fill="white"/>
    <path d="M259 316L269 386Q269 400 288 400H494Q507 400 509 385L519 316Z" fill="#58b7bf" stroke="none"/>
    <path d="M635 271H772M753 251L773 271L753 291" stroke-width="5"/>
    <rect x="843" y="171" width="225" height="202" rx="15" fill="#739aac"/>
    <rect x="863" y="194" width="185" height="109" rx="4" fill="white"/>
    <path d="M880 212V283H1030" stroke-width="3"/>
    <path d="M889 219L925 246L972 260L1025 269" stroke-width="5" stroke="#13848c"/>
    <circle cx="1022" cy="338" r="10" fill="white" stroke-width="3"/>
    <path d="M457 149H564" stroke-width="2"/>
   </g>
   <g fill="#123752" text-anchor="middle"><text x="621" y="158">光源</text><text x="385" y="466">样品容器</text><text x="702" y="234">记录</text><text x="956" y="429">浓度读数</text></g>
 `,
  )
}
function texture(index) {
  const tiles = []
  for (let r = 0; r < 6; r++)
    for (let c = 0; c < 9; c++) {
      const x = 56 + c * 74 + (r % 2) * 25,
        y = 105 + r * 49
      const light = 41 + ((r * 71 + c * 43) % 41)
      const fill = 'hsl(' + (index === 1 ? 198 : 170) + ' 35% ' + light + '%)'
      tiles.push(
        index === 1
          ? `<circle cx="${x}" cy="${y}" r="${14 + ((r + c * 3) % 8)}" fill="${fill}"/>`
          : `<rect x="${x - 17}" y="${y - 17}" width="34" height="34" fill="${fill}" transform="rotate(30 ${x} ${y})"/>`,
      )
    }
  return plate(
    720,
    410,
    `<rect width="720" height="410" fill="#102536"/>${tiles.join('')}<text x="33" y="50" fill="white" font-size="27">合成纹理 ${index === 1 ? 'A' : 'B'}　/　非 SEM 图像</text>`,
  )
}
async function render() {
  const browser = await chromium.launch({ channel: 'chrome', headless: true })
  try {
    const page = await browser.newPage({ offline: true })
    for (const [i, img] of m.files.images.entries()) {
      await page.setContent(i ? texture(i) : apparatus())
      await page.evaluate(() => document.fonts.ready)
      const png = await page.locator('svg').screenshot({ path: file(img.file) })
      assert.equal(png.readUInt32BE(16), i ? 720 : 1200)
      assert.equal(png.readUInt32BE(20), i ? 410 : 510)
    }
    await page.setContent(`<!doctype html><html lang=zh-CN><meta charset="utf-8"><title>学位论文格式规范（合成测试）</title><style>
 @page{size:A4;margin:22mm 20mm}
 body{font:11.5pt/1.8 "Microsoft YaHei",sans-serif;color:#183247;margin:0}
 h1{font-size:23pt;margin:14px 0 3px}div{color:#25767d;font-weight:bold}
 h2{font-size:13pt;margin:17px 0 0;color:#236477}p{margin:3px 0}
 header{border-bottom:2px solid #26757c;padding-bottom:14px}
 footer{margin-top:27px;border-top:1px solid #91aab4;padding-top:10px;color:#476273;font-size:10pt}
 </style><header><div>DW-001　/　综合交稿测试</div><h1>学位论文格式规范</h1>本规范仅供软件测试使用，不代表任何真实学校的要求。</header>
 ${m.format.map((p, i) => '<h2>0' + (i + 1) + '　' + ['纸张与版心', '标题层级', '正文与字符', '页眉、页码与目录', '图表与公式', '摘要与引文'][i] + '</h2><p>' + esc(p) + '</p>').join('')}
 <footer>测试资料　·　模拟要求　·　1 / 1</footer></html>`)
    await page.pdf({ path: file(m.files.rules), printBackground: true, preferCSSPageSize: true })
  } finally {
    await browser.close()
  }
}
const JSZip = require('jszip')
const { DOMParser } = require('@xmldom/xmldom')
async function workbook() {
  const z = new JSZip()
  const ns = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main'
  const rel = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
  const type = 'application/vnd.openxmlformats-officedocument.spreadsheetml.'
  const add = (p, x) =>
    z.file(p, '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' + x, {
      date: new Date(2025, 0, 1),
    })
  const parts = [
    ['xl/workbook.xml', 'sheet.main'],
    ['xl/styles.xml', 'styles'],
    ['xl/worksheets/sheet1.xml', 'worksheet'],
    ['xl/worksheets/sheet2.xml', 'worksheet'],
  ]
  add(
    '[Content_Types].xml',
    `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>${parts.map(([p, t]) => '<Override PartName="/' + p + '" ContentType="' + type + t + '+xml"/>').join('')}</Types>`,
  )
  function rels(p, items) {
    add(
      p,
      `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${items.map(([x, t], i) => '<Relationship Id="rId' + (i + 1) + '" Type="' + rel + '/' + t + '" Target="' + x + '"/>').join('')}</Relationships>`,
    )
  }
  rels('_rels/.rels', [['xl/workbook.xml', 'officeDocument']])
  rels('xl/_rels/workbook.xml.rels', [
    ['worksheets/sheet1.xml', 'worksheet'],
    ['worksheets/sheet2.xml', 'worksheet'],
    ['styles.xml', 'styles'],
  ])
  add(
    'xl/workbook.xml',
    `<workbook xmlns="${ns}" xmlns:r="${rel}"><sheets><sheet name="模拟数据" sheetId="1" r:id="rId1"/><sheet name="模拟条件" sheetId="2" r:id="rId2"/></sheets><calcPr calcId="191029" fullCalcOnLoad="1"/></workbook>`,
  )
  add(
    'xl/styles.xml',
    `<styleSheet xmlns="${ns}">
 <fonts count="2"><font><sz val="11"/><name val="Microsoft YaHei"/></font><font><b/><color rgb="FFFFFFFF"/><sz val="11"/><name val="Microsoft YaHei"/></font></fonts>
 <fills count="4"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill><fill><patternFill patternType="solid"><fgColor rgb="FF1A455C"/><bgColor indexed="64"/></patternFill></fill><fill><patternFill patternType="solid"><fgColor rgb="FFE6F6F5"/><bgColor indexed="64"/></patternFill></fill></fills>
 <borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>
 <cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>
 <cellXfs count="5">${[
   [0, 0, 0],
   [0, 1, 2],
   [2, 0, 0],
   [2, 0, 3],
   [10, 0, 3],
 ]
   .map(
     ([num, font, fill], i) =>
       '<xf xfId="0" numFmtId="' +
       num +
       '" fontId="' +
       font +
       '" fillId="' +
       fill +
       '" borderId="0" applyFont="1" applyFill="1" applyNumberFormat="1" applyAlignment="1"><alignment vertical="center" horizontal="' +
       (i === 0 ? 'left' : 'center') +
       '" wrapText="1"/></xf>',
   )
   .join('')}</cellXfs>
 <cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>`,
  )
  function sheet(n, widths, rows) {
    const cols = widths
      .map(
        (w, i) =>
          '<col min="' + (i + 1) + '" max="' + (i + 1) + '" width="' + w + '" customWidth="1"/>',
      )
      .join('')
    const body = rows
      .map((values, i) => {
        const cells = values
          .map((v, j) => {
            const ref = String.fromCharCode(65 + j) + (i + 1)
            if (typeof v === 'string')
              return (
                '<c r="' +
                ref +
                '" s="' +
                (i ? 0 : 1) +
                '" t="inlineStr"><is><t>' +
                esc(v) +
                '</t></is></c>'
              )
            const [value, s, f] = v
            return (
              '<c r="' +
              ref +
              '" s="' +
              s +
              '">' +
              (f ? '<f>' + esc(f) + '</f>' : '') +
              '<v>' +
              value +
              '</v></c>'
            )
          })
          .join('')
        return (
          '<row r="' +
          (i + 1) +
          '" ht="' +
          (n === 2 && i ? 38 : 27) +
          '" customHeight="1">' +
          cells +
          '</row>'
        )
      })
      .join('')
    add(
      'xl/worksheets/sheet' + n + '.xml',
      `<worksheet xmlns="${ns}"><dimension ref="A1:${String.fromCharCode(64 + widths.length)}${rows.length}"/><sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews><cols>${cols}</cols><sheetData>${body}</sheetData></worksheet>`,
    )
  }
  const c = m.conditions
  const data = m.data.map((d, i) => {
    const k = i + 2
    const a = d.A1_mgPerL / c.initialMgPerL,
      b = d.A2_mgPerL / c.initialMgPerL
    return [
      [d.timeMin, 2],
      [d.A1_mgPerL, 2],
      [d.A2_mgPerL, 2],
      [a.toFixed(4), 3, 'B' + k + '/B$2'],
      [b.toFixed(4), 3, 'C' + k + '/C$2'],
      [(1 - a).toFixed(4), 4, '1-D' + k],
      [(1 - b).toFixed(4), 4, '1-E' + k],
    ]
  })
  sheet(
    1,
    [18, 19, 19, 16, 16, 18, 18],
    [
      [
        '时间 / min',
        'A1 / mg·L⁻¹',
        'A2 / mg·L⁻¹',
        'A1 Ct/C0',
        'A2 Ct/C0',
        'A1 降解率',
        'A2 降解率',
      ],
      ...data,
    ],
  )
  sheet(
    2,
    [26, 86],
    [
      ['项目', '合成数据说明'],
      ['用途', m.notice],
      ['模拟对象', c.material + ' / ' + c.target],
      ['初始浓度 / mg·L⁻¹', [c.initialMgPerL, 2]],
      ['模拟体积 / L', [c.volumeL, 2]],
      ['材料质量 / g', [c.massG, 2]],
      ['采样间隔 / min', [c.intervalMin, 2]],
      ['模拟时长 / min', [c.durationMin, 2]],
      ['降解率', 'η = (C0 − Ct) / C0 × 100%'],
      ['限制', '每个条件只有一个模拟记录。不得据此推断机理、因果或统计显著性。'],
    ],
  )
  const bytes = await z.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' })
  const check = await JSZip.loadAsync(bytes, { checkCRC32: true })
  for (const entry of check.file(/\.(?:xml|rels)$/)) {
    const xml = new DOMParser().parseFromString(await entry.async('string'), 'application/xml')
    if (entry.name === 'xl/worksheets/sheet1.xml') {
      assert.equal(xml.getElementsByTagName('f').length, 28)
      const values = Object.fromEntries(
        Array.from(xml.getElementsByTagName('c'), (node) => [
          node.getAttribute('r'),
          node.getElementsByTagName('v')[0]?.textContent,
        ]),
      )
      assert.equal(Number(values.F8), 0.6)
      assert.equal(Number(values.G8), 0.8)
    }
  }
  fs.writeFileSync(file(m.files.workbook), bytes)
}
async function main() {
  await workbook()
  await render()
  const { PDFDocument } = require('pdf-lib')
  const pdf = await PDFDocument.load(fs.readFileSync(file(m.files.rules)))
  assert.equal(pdf.getPageCount(), 1)
  console.log('PASS • 7 time points • 28 formulas • 3 images • 1 PDF page')
}
main().catch((e) => {
  console.error(e)
  process.exitCode = 1
})
