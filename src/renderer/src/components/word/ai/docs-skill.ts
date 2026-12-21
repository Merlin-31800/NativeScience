import type { Editor } from '@tiptap/core'
import type { AgentSkill } from '@genoffice/agent-core'
import {
  AGENT_SYSTEM_PROMPT,
  buildDocContext,
  getSelectionScope,
  type AiTrack,
  type NumIds,
} from './protocol'
import type { AiDocWriter } from './doc-writer'
import type { AiPageSetupAccess } from './page-setup'
import {
  AGENT_TOOLS,
  executeTool,
  markDocSeen,
  type AiCommentsAccess,
  type AiHeaderFooterAccess,
  type FrozenSelection,
  type AiDocExtras,
} from './tools'
import type { AiNotesAccess } from './note-ops'

const MEDIA_ANALYSIS_OFF_NOTE =
  '\n\nNote: analyze_media is currently unavailable. You cannot see what a picture inside the document shows. Tell the user that instead of guessing at its content.'

const IMAGE_GEN_OFF_NOTE =
  '\n\nNote: generate_image is currently unavailable (no image provider: signed out of Genspark or cloud tools off, and no media API key in Settings). Do not call or promise it; use image_search for imagery.'

/**
 * The docx capability as an AgentSkill: document skeleton context, the five
 * document tools, and the local executor. Future apps register their own
 * skills (Excel / PPT) against the same agent loop.
 */
export function createDocsSkill(
  getEditor: () => Editor,
  getNumIds: () => NumIds,
  getTrack?: () => AiTrack | undefined,
  getComments?: () => AiCommentsAccess | undefined,
  getHf?: () => AiHeaderFooterAccess | undefined,
  /** live predicate (gsk login && cloud-tools toggle, or a BYOK media key); false hides generate_image */
  imageGenAvailable?: () => boolean,
  /** streaming long-form writer behind write_document (panel-owned: progress chip, partial keep/discard) */
  getWriter?: () => AiDocWriter | undefined,
  getPageSetup?: () => AiPageSetupAccess | undefined,
  /** styles.xml catalog + page watermark stores (define_style / applyStyle / set_watermark) */
  getExtras?: () => AiDocExtras | undefined,
  getNotes?: () => AiNotesAccess | undefined,
  /** The live provider predicate can disable an existing host grant, never replace it. */
  mediaAnalysisAvailable?: () => boolean,
): AgentSkill {
  // Selection frozen per run: tools act on the range the prompt described,
  // not on wherever the user's live selection has wandered mid-run. The doc
  // snapshot bounds the freeze's validity (see FrozenSelection).
  let frozen: FrozenSelection | null = null
  const mediaAccess = () => {
    try {
      if (mediaAnalysisAvailable && mediaAnalysisAvailable() !== true) return undefined
      const access = getExtras?.()?.mediaAnalysis
      return typeof access?.analyzeAuthorized === 'function' &&
        (!access.isCurrent || access.isCurrent() === true) &&
        !getEditor().isDestroyed
        ? access
        : undefined
    } catch {
      // The settings store or document can disappear during a run.
      return undefined
    }
  }
  // Capture the exact capability, not just a login flag. On a document switch
  // or grant replacement the pending approval and its response are obsolete.
  const mediaExtras = (editor: Editor): AiDocExtras | undefined => {
    const access = mediaAccess()
    if (!access) return undefined
    return {
      mediaAnalysis: {
        isCurrent: () => getEditor() === editor && mediaAccess() === access,
        analyzeAuthorized: (request, signal, isCurrent) =>
          access.analyzeAuthorized(request, signal, isCurrent),
      },
    }
  }
  return {
    id: 'docx',
    // live: the predicate is re-read before every model request
    get systemPrompt() {
      return (
        AGENT_SYSTEM_PROMPT +
        (imageGenAvailable?.() === false ? IMAGE_GEN_OFF_NOTE : '') +
        (mediaAccess() ? '' : MEDIA_ANALYSIS_OFF_NOTE)
      )
    },
    get tools() {
      const generate = imageGenAvailable?.() !== false
      const analyze = !!mediaAccess()
      return AGENT_TOOLS.filter(
        (tool) =>
          (generate || tool.name !== 'generate_image') &&
          (analyze || tool.name !== 'analyze_media'),
      )
    },
    buildContext: () => {
      const editor = getEditor()
      markDocSeen(editor) // the context the model receives is the freshness baseline for index-addressed writes
      frozen = { scope: getSelectionScope(editor), doc: editor.state.doc }
      return buildDocContext(
        editor,
        frozen.scope,
        getComments?.()?.list(),
        getHf?.()?.read(),
        getPageSetup?.()?.list(),
      )
    },
    executeTool: (call, signal) => {
      const editor = getEditor()
      return executeTool(
        editor,
        call,
        getNumIds(),
        getTrack?.(),
        signal,
        frozen,
        getComments?.(),
        getHf?.(),
        getWriter?.(),
        getPageSetup?.(),
        call.name === 'analyze_media' ? mediaExtras(editor) : getExtras?.(),
        getNotes?.(),
      )
    },
  }
}
