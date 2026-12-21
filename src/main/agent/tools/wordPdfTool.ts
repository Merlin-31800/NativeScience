import path from 'node:path'
import { projectLayout } from '../../../shared/wordPdfLayout'
import { z } from 'zod'
import { runDocsCommandForPath } from '../runtime/desktopCapabilities'
import type { AgentTool } from './ToolRegistry'
import { once } from './wordStorage'

const parameters = z
  .object({
    filePath: z
      .string()
      .min(1)
      .describe('Saved .docx path relative to the workspace, or absolute.'),
    outputPath: z
      .string()
      .min(1)
      .describe('New .pdf path in the same directory, also workspace-relative or absolute.'),
  })
  .strict()

export const wordPdfTool: AgentTool<z.infer<typeof parameters>> = {
  name: 'docx_export_pdf',
  description:
    'Export a saved workspace DOCX as a print PDF using Word page preview. The file must be closed unless it is the unchanged saved draft created in this turn. Unsaved editor changes are not exported. Never overwrites a PDF. Returns the verified path, number of pages, byte count and heuristic layout issues from reopening the DOCX in print preview (1-based physical pages through checkedPages). Possible blank body excludes running headers/footers. Paper overflow and missing image flags are approximate. Decode failure aborts export. This is not a full visual review.',
  parameters,
  isReadOnly: () => false,
  isConcurrencySafe: () => false,
  async execute({ filePath, outputPath }, ctx) {
    const { workspaceRoot, sessionId, toolCallId: requestId } = ctx
    const input = path.resolve(workspaceRoot, filePath)
    const output = path.resolve(workspaceRoot, outputPath)
    const rel = path.relative(workspaceRoot, input)
    if (
      !rel ||
      path.isAbsolute(rel) ||
      /^\.\.(?:[\\/]|$)/.test(rel) ||
      path.dirname(input) !== path.dirname(output) ||
      !/\.pdf$/i.test(output)
    )
      throw Error('INVALID_INPUT')
    return once(ctx, input, ['export_pdf', output], async () => {
      const result = (await runDocsCommandForPath(
        'storage.exportPdf',
        input,
        {
          workspaceRoot,
          sessionId,
          requestId,
          outputPath: output,
        },
        ctx,
      )) as {
        outputPath: string
        pages: number
        bytes: number
        layout?: unknown
      }
      if (
        result?.outputPath !== output ||
        !Number.isSafeInteger(result.pages) ||
        result.pages < 1 ||
        !Number.isSafeInteger(result.bytes) ||
        result.bytes < 1
      )
        throw Error('OUTCOME_UNKNOWN')
      return JSON.stringify({
        outputPath,
        pages: result.pages,
        bytes: result.bytes,
        layout: projectLayout(result.layout, result.pages),
      })
    })
  },
}
