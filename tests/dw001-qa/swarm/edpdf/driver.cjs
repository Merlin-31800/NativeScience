const { app, BrowserWindow } = require('electron')
const fs = require('node:fs')
const path = require('node:path')
const JSZip = require('jszip')
const assert = require('node:assert/strict')
const { buildBlankDocx } = require('../../../../src/packages/docx-engine')
const { DocxStorage } = require('../../../../src/main/docx/storage')
const { installDocsBridge } = require('../../../../src/main/docx/docsBridge')
const { exportWordPdf } = require('../../../../src/main/docx/wordPdfExport')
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
    const { ownerForPath } = require('../../../../src/main/docx/storage')
    // Register the actual editor lease on a hidden BrowserWindow. Only the
    // parent authorization predicate is supplied by this isolated test.
    const wc = host.webContents.id
    const opened = await store.open(wc, {
      requestId: 'open',
      mode: 'path',
      path: input,
      workspaceId: 'current',
      sessionId: 's',
    })
    assert.equal(opened.ok, true)
    const token = {
      grantId: opened.grantId,
      ref: opened.ref,
      requestId: 'activate',
      action: 'activate',
    }
    const activated = await store.activate(wc, token)
    assert.equal(activated.ok, true)
    const owner = ownerForPath(input)
    assert(owner && owner.ref.diskHash && owner.wc === wc)
    const snapshot = structuredClone(owner)
    const current = () => (ownerForPath(input) === owner ? opened.ref.diskHash : undefined)
    const output = (name) => path.join(root, name + '.pdf')
    const invoke = (name, authorized = current, sessionId = 's', active = () => true) =>
      exportWordPdf(
        input,
        {
          workspaceRoot: root,
          sessionId,
          requestId: name,
          outputPath: output(name),
        },
        active,
        authorized,
      )
    const denied = async (
      name,
      auth,
      regex = /LIVE_DOCUMENT/,
      sessionId = 's',
      active = () => true,
    ) => {
      await assert.rejects(invoke(name, auth, sessionId, active), regex)
      assert(!fs.existsSync(output(name)))
      assert.equal(ownerForPath(input), owner)
      console.log('denied', name)
    }
    await denied('unauthorized', null)
    await denied('mismatch', () => '0'.repeat(64))
    await denied('other-session', current, /LIVE_DOCUMENT/, 'different')
    await denied('canceled', current, /CANCELED/, 's', () => false)
    let revoked = false
    app.once('browser-window-created', () => {
      revoked = true
    })
    await denied('revoked', () => (revoked ? undefined : current()))
    const start = Date.now()
    // An unsaved editor change must never be rendered from the host.
    await host.loadURL('data:text/html,<body contenteditable>USER_UNSAVED</body>')
    const result = await invoke('print')
    console.log('saved', Date.now() - start, JSON.stringify(result))
    assert.equal(
      await host.webContents.executeJavaScript('document.body.innerText'),
      'USER_UNSAVED',
    )
    assert.equal(result.pages, 2)
    assert.equal(result.layout.checkedPages, 2)
    assert.equal(ownerForPath(input), owner)
    assert.deepEqual(owner, snapshot)
    const pdf = fs.readFileSync(output('print'))
    assert.equal(result.bytes, pdf.length)
    await assert.rejects(invoke('print'), /TARGET_EXISTS/)
    assert.deepEqual(fs.readFileSync(output('print')), pdf)
    assert.deepEqual(fs.readFileSync(input), source)
    assert.equal(BrowserWindow.getAllWindows().length, 1)
    app.once('browser-window-created', () => {
      fs.writeFileSync(input, 'external-test-change')
    })
    await denied('changed-during-print', current, /EXTERNAL_MODIFIED/)
    assert.equal(fs.readFileSync(input, 'utf8'), 'external-test-change')
    assert.deepEqual(owner, snapshot)
    assert.equal(BrowserWindow.getAllWindows().length, 1)
    app.exit(0)
  })
  .catch((e) => {
    console.error(e)
    app.exit(1)
  })
