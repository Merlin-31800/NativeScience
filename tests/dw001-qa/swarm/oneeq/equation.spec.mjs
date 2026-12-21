import { it, expect } from 'vitest'
import { randomUUID } from 'node:crypto'
import { readFileSync, writeFileSync, mkdirSync, mkdtempSync } from 'node:fs'
import { join, resolve } from 'node:path'
import JSZip from 'jszip'
import { onlyXeFields } from '../../../../src/packages/docx-engine/parse-props'
import { DOMParser } from '@xmldom/xmldom'
import { ToolRegistry } from '../../../../src/main/agent/tools/ToolRegistry'
import { wordTools, closeHeadlessSessions } from '../../../../src/main/agent/tools/wordTools'
import { docxCreateTool } from '../../../../src/main/agent/tools/docxTools'
import { DocxStorage } from '../../../../src/main/docx/storage'
import { setDesktopCapabilities } from '../../../../src/main/agent/runtime/desktopCapabilities'
import { openDocument, closeDocument } from '../../../../src/main/docx/headless/headlessDocument'

it('creates, inserts, references and renumbers native equations through registered file tools', async () => {
  const dir = resolve('.tmp/oneeq')
  mkdirSync(dir, { recursive: true })
  const root = mkdtempSync(join(dir, 'run-'))
  console.log('Evidence', root)
  const filePath = join(root, 'equations.docx')
  const registry = new ToolRegistry()
  for (const tool of [...wordTools, docxCreateTool]) registry.registerTool(tool)
  const storage = new DocxStorage({
    library: root,
    recovery: root,
    scope: () => ({ workspaceId: 'equations', root }),
    owns: () => false,
    pick: async () => null,
    saved: () => {},
  })
  const sessionId = randomUUID()
  setDesktopCapabilities({
    isDocsEditorReady: () => false,
    notifyFocusWordDoc: () => {},
    runDocsCommandForPath: (cmd, f, p, ctx) => {
      if (
        resolve(f) !== filePath ||
        ctx.sessionId !== sessionId ||
        p.sessionId !== sessionId ||
        ctx.toolCallId !== p.requestId
      )
        throw Error('GRANT_DENIED')
      return storage.tool(cmd, f, p)
    },
  })
  const run = async (name, args, reject = false) => {
    const result = await registry.executeTool(
      name,
      { filePath, ...args },
      {
        workspaceRoot: root,
        sessionId,
        toolCallId: randomUUID(),
      },
    )
    if (reject) expect(result.error).toBeTruthy()
    else expect(result.error, JSON.stringify(result)).toBeFalsy()
  }
  const all = (el, tag) => Array.from(el.getElementsByTagName(tag))
  const read = async (step) => {
    const bytes = readFileSync(filePath)
    writeFileSync(join(root, step + '.docx'), bytes)
    const zip = await JSZip.loadAsync(bytes, { checkCRC32: true })
    const xml = await zip.file('word/document.xml').async('string')
    writeFileSync(join(root, step + '.xml'), xml)
    const doc = await openDocument(bytes)
    try {
      const blocks = doc.editor.getJSON().content
      writeFileSync(join(root, step + '.json'), JSON.stringify(blocks, null, 2))
      return {
        paragraphs: all(new DOMParser().parseFromString(xml, 'application/xml'), 'w:p'),
        html: doc.mods.protocol.serializeRangeToHtml(doc.editor, 1, 1),
        blocks,
      }
    } finally {
      closeDocument(doc)
    }
  }
  const check = ({ paragraphs, blocks }, i, name, number, restart = false) => {
    const p = paragraphs[i]
    const tabs = all(p, 'w:tab')
    expect(tabs.map((t) => t.getAttribute('w:val') || '')).toEqual(['center', 'right', '', ''])
    expect(tabs.slice(0, 2).map((t) => t.getAttribute('w:pos'))).toEqual(['4252', '8504'])
    expect(all(p, 'm:oMath')).toHaveLength(1)
    expect(all(p, 'w:instrText').map((f) => f.textContent.trim())).toEqual([
      restart ? 'SEQ NSeqEq3 \\r 1' : 'SEQ NSeqEq3',
    ])
    const [start] = all(p, 'w:bookmarkStart')
    expect(start.getAttribute('w:name')).toBe(name)
    const [end] = all(p, 'w:bookmarkEnd')
    expect(start.getAttribute('w:id')).toBe(end.getAttribute('w:id'))
    const range = p
      .toString()
      .split(/<w:bookmarkStart[^>]+\/>/)[1]
      .split('<w:bookmarkEnd')[0]
    expect(range).not.toMatch(/<m:oMath|<w:tab/)
    expect(Array.from(range.matchAll(/<w:t(?:\s[^>]*)?>(.*?)<\/w:t>/g), (m) => m[1]).join('')).toBe(
      '(3-' + number + ')',
    )
    const block = blocks[i]
    expect(block.attrs.bookmarks).toEqual([name])
    expect(block.content.some((c) => c.type === 'docInlineMath')).toBe(true)
    expect(block.content.find((c) => c.marks?.some((m) => m.type === 'instrField'))?.text).toBe(
      String(number),
    )
  }
  const first =
    '<formula data-chapter="3" data-bookmark="Eq3a" data-restart="1" data-width-cm="15">E=mc^2</formula>'
  const second = '<formula data-chapter="3" data-bookmark="Eq3b">v=\\frac{s}{t}</formula>'
  const target = { blockIndexes: [0] }
  try {
    await run('docx_create', {
      content: '<p>见式。</p>' + first + '<formula>x^2</formula><p>行内<formula>a_1</formula></p>',
    })
    const created = await read('created')
    check(created, 1, 'Eq3a', 1, true)
    const raw = created.paragraphs[1].toString()
    expect(onlyXeFields(raw)).toBe(true)
    expect(onlyXeFields(raw.replace('NSeqEq3', 'Figure'))).toBe(false)
    expect(
      onlyXeFields(raw.replace('w:fldCharType="begin"', 'w:fldLock="true" w:fldCharType="begin"')),
    ).toBe(false)
    expect(onlyXeFields(raw.replace('<m:oMath', '<m:oMath/><m:oMath'))).toBe(false)
    expect(created.html).toContain(
      '<formula data-chapter="3" data-bookmark="Eq3a" data-restart="1"',
    )
    expect(all(created.paragraphs[2], 'm:oMathPara')).toHaveLength(1)
    expect(all(created.paragraphs[3], 'm:oMath')).toHaveLength(1)
    await run('docx_insert_content', { afterBlockIndex: 1, html: second })
    check(await read('inserted'), 2, 'Eq3b', 2)
    await run('docx_apply_ops', {
      ops: [
        { op: 'insertField', target, type: 'REF', args: 'Eq3b \\h', afterText: '见式' },
        { op: 'insertBookmark', target, name: 'NormalParagraph' },
      ],
    })
    const referenced = await read('referenced')
    expect(
      all(referenced.paragraphs[0], 'w:t')
        .map((t) => t.textContent)
        .join(''),
    ).toBe('见式(3-2)。')
    await run('docx_insert_content', { afterBlockIndex: 1, html: second.replace('Eq3b', 'Eq3c') })
    await run('docx_apply_ops', { ops: [{ op: 'updateFields', scope: 'all' }] })
    const final = await read('refreshed')
    check(final, 1, 'Eq3a', 1, true)
    check(final, 2, 'Eq3c', 2)
    check(final, 3, 'Eq3b', 3)
    expect(
      all(final.paragraphs[0], 'w:t')
        .map((t) => t.textContent)
        .join(''),
    ).toBe('见式(3-3)。')
    expect(final.paragraphs[0].toString()).toMatch(/w:name="NormalParagraph"\/><w:bookmarkEnd/)
    const before = readFileSync(filePath)
    await run(
      'docx_insert_content',
      {
        afterBlockIndex: 1,
        html: second.replace('Eq3b', 'Eq3tracked'),
        trackChanges: true,
      },
      true,
    )
    expect(readFileSync(filePath)).toEqual(before)
    for (const html of [first, second.replace('Eq3b', '1?'), '<p>' + first + '</p>']) {
      await run('docx_insert_content', { afterBlockIndex: 1, html }, true)
      expect(readFileSync(filePath)).toEqual(before)
    }
  } finally {
    setDesktopCapabilities()
    closeHeadlessSessions()
  }
})
