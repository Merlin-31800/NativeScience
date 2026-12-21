const { app, BrowserWindow } = require('electron')
const fs = require('node:fs')
const path = require('node:path')
const JSZip = require('jszip')
const assert = require('node:assert/strict')
const { buildBlankDocx } = require('../../../../src/packages/docx-engine')
const { DocxStorage } = require('../../../../src/main/docx/storage')
const { installDocsBridge } = require('../../../../src/main/docx/docsBridge')
const { exportWordPdf } = require('../../../../src/main/docx/wordPdfExport')
const { wordPdfTool } = require('../../../../src/main/agent/tools/wordPdfTool')
const { setDesktopCapabilities } = require('../../../../src/main/agent/runtime/desktopCapabilities')
const root = process.argv[2]
app.on('window-all-closed', () => {})
app
  .whenReady()
  .then(async () => {
    const host = new BrowserWindow({ show: false, focusable: false })
    app.on('browser-window-created', (_, win) => {
      assert(!win.isVisible() && !win.isFocusable())
      win.webContents.on('console-message', (_e, level, msg) => {
        if (typeof level !== 'number' || level >= 2) console.error(msg ?? level)
      })
    })
    const store = new DocxStorage({
      scope: () => ({ root, workspaceId: 'fixture' }),
      library: root,
      recovery: root,
      owns: (id) => id === host.webContents.id,
      pick: async () => null,
      saved: () => {},
    })
    installDocsBridge(() => host, store)
    setDesktopCapabilities({
      runDocsCommandForPath(command, file, payload) {
        assert.equal(command, 'storage.exportPdf')
        return exportWordPdf(file, payload, () => true)
      },
    })
    const zip = await JSZip.loadAsync(await buildBlankDocx())
    const xml = await zip.file('word/document.xml').async('string')
    const section =
      '<w:sectPr><w:type w:val="nextPage"/><w:pgSz w:w="16838" w:h="11906" w:orient="landscape"/></w:sectPr>'
    zip.file(
      'word/document.xml',
      xml.replace(
        '<w:p/>',
        '<w:p><w:pPr>' +
          section +
          '</w:pPr><w:r><w:t>PaperMarker1</w:t></w:r></w:p><w:p><w:r><w:t>PaperMarker2</w:t></w:r></w:p>',
      ),
    )
    const source = await zip.generateAsync({ type: 'nodebuffer' })
    const input = path.join(root, 'paper.docx')
    fs.writeFileSync(input, source, { flag: 'wx' })
    const args = { filePath: 'paper.docx', outputPath: 'print.pdf' }
    const ctx = { workspaceRoot: root, sessionId: 's', toolCallId: 't' }
    const invoke = (args, toolCallId) => wordPdfTool.execute(args, { ...ctx, toolCallId })
    const start = Date.now()
    const result = await invoke(args, 'first')
    console.log(Date.now() - start, result)
    const pdf = fs.readFileSync(path.join(root, args.outputPath))
    assert.equal(pdf.length, JSON.parse(result).bytes)
    assert.equal(await invoke(args, 'first'), result)
    await assert.rejects(invoke(args, 'new'), /TARGET_EXISTS/)
    await assert.rejects(invoke({ ...args, outputPath: '../out.pdf' }, 'bad'), /INVALID_INPUT/)
    await assert.rejects(
      exportWordPdf(
        input,
        {
          workspaceRoot: root,
          sessionId: 's',
          requestId: 'x',
          outputPath: path.join(root, 'cancel.pdf'),
        },
        () => false,
      ),
      /CANCELED/,
    )
    assert(!fs.existsSync(path.join(root, 'cancel.pdf')))
    assert.deepEqual(fs.readFileSync(input), source)
    assert.deepEqual(fs.readFileSync(path.join(root, args.outputPath)), pdf)
    assert.equal(BrowserWindow.getAllWindows().length, 1)
    app.exit(0)
  })
  .catch((error) => {
    console.error(error)
    app.exit(1)
  })
