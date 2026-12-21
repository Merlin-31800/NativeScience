import { expect, it } from 'vitest'
import { z } from 'zod'
import { wordToolGuide, WORD_FORMAT_GUIDE } from '../../../../src/main/agent/core/wordPrompt'
import { ToolRegistry } from '../../../../src/main/agent/tools/ToolRegistry'
import { docxCreateTool } from '../../../../src/main/agent/tools/docxTools'
import { wordTools } from '../../../../src/main/agent/tools/wordTools'
import { createDocxWriteDocumentTool } from '../../../../src/main/agent/tools/wordCloudTools'
import { toolToJSONSchema } from '../../../../src/main/agent/utils/toolSchemas'
import { HTML_RULES } from '../../../../src/renderer/src/components/word/ai/protocol'
import { opCatalog } from '../../../../src/renderer/src/components/word/ai/ops'

const registry = new ToolRegistry()
const tools = [docxCreateTool, ...wordTools, createDocxWriteDocumentTool({ getProvider: () => null })]
tools.forEach((tool) => registry.registerTool(tool))
const guide = wordToolGuide(registry)
const properties = (name) => toolToJSONSchema(registry.getTool(name)).properties

it('uses registered main chat names, input keys and trackChanges scope', () => {
  const text = guide + '\n' + WORD_FORMAT_GUIDE
  for (const name of new Set(text.match(/\bdocx_\w+/g))) expect(registry.getTool(name), name).toBeDefined()
  for (const [name, keys] of Object.entries({
    docx_create: ['filePath', 'content', 'type', 'title'],
    docx_read_blocks: ['startBlockIndex', 'endBlockIndex'],
    docx_insert_content: ['html', 'afterBlockIndex'],
    docx_replace_blocks: ['html', 'startBlockIndex', 'endBlockIndex'],
    docx_replace_selection: ['html'],
    docx_write_document: ['plan'],
    docx_apply_ops: ['ops', 'dryRun'],
    docx_insert_picture: ['url', 'afterBlockIndex', 'width', 'float'],
    docx_insert_chart: ['kind', 'afterBlockIndex', 'categories', 'series'],
    docx_insert_section_break: ['type', 'afterBlockIndex'],
    docx_set_page_setup: ['section', 'margins', 'paper', 'titlePg', 'pageNumberStart', 'pageNumberFormat'],
    docx_set_header_footer: ['section', 'kind', 'view', 'text'],
  })) {
    expect(text).toContain(name)
    for (const key of keys) expect(properties(name), name).toHaveProperty(key)
  }
  const advertised = guide.split('trackChanges:true')[1].split('\n')[0].match(/docx_\w+/g)
  expect(advertised.sort()).toEqual(tools.filter(t => 'trackChanges' in properties(t.name)).map(t => t.name).sort())
})

it('loads every callable op signature and preserves live-only limits', () => {
  expect(WORD_FORMAT_GUIDE).toContain(HTML_RULES)
  for (const { signature } of opCatalog()) expect(WORD_FORMAT_GUIDE).toContain(signature)
  expect(WORD_FORMAT_GUIDE).toContain('only op in the paginated editor')
  expect(WORD_FORMAT_GUIDE).toContain('East Asian and Latin')
  expect(guide).toContain('Never infer text')
  expect(guide).toContain('live selected span')
  expect(guide).toContain('on denial')
})

it('only advertises optional draft and PDF interfaces exposed by the host', () => {
  const host = new ToolRegistry()
  expect(wordToolGuide(host)).not.toMatch(/draft:true|docx_export_pdf/)
  expect(guide.includes('draft:true')).toBe('draft' in properties('docx_create'))
  // Schema fixtures exercise negotiation only. No execution or model output is stubbed.
  host.registerTool({ ...docxCreateTool, parameters: docxCreateTool.parameters.extend({ draft: z.boolean().optional() }) })
  host.registerTool({ name: 'docx_export_pdf', parameters: z.object({ filePath: z.string(), outputPath: z.string() }) })
  const enabled = wordToolGuide(host)
  expect(enabled).toContain('draft:true')
  expect(enabled).toContain('same-session')
  expect(enabled).toContain('256')
  expect(enabled).toContain('outputPath')
  expect(enabled).toContain('same directory')
})
