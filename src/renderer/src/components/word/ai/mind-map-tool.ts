// Native Science DW-001. Apply the existing approved single-selection Ask policy.
// The model supplies only a tree. Never dispatch a command named in its response.
import type { Editor } from '@tiptap/core'
import type { MindMapTreeNode } from '@genoffice/agent-core'
import { executeTool } from './tools'

export function selectionMapInstruction(focus: string, zh: boolean): string {
  const format = zh
    ? '请仅根据获准选区生成思维导图，保留原文语言，使用简短标签。只返回以下结构的 JSON，至少给出一个分支，子节点可以继续嵌套。'
    : 'Map only the approved selection, with short labels in the original language. Return only JSON of this form, with at least one branch. Children can nest.'
  return [focus, format, '{"root":{"label":"…","children":[{"label":"…"}]}}']
    .filter(Boolean)
    .join('\n')
}

export async function selectionMindMap(
  editor: Editor,
  response: string,
  from: number | undefined,
): Promise<MindMapTreeNode | undefined> {
  if (from == null || editor.isDestroyed) return
  const json = response.trim()
  let input: unknown
  try {
    input = JSON.parse(/^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(json)?.[1] ?? json)
  } catch {
    return
  }
  if (!input || typeof input !== 'object' || !('root' in input)) return
  const block = editor.state.doc.resolve(from).index(0)
  const result = await executeTool(
    editor,
    { id: crypto.randomUUID(), name: 'generate_mindmap', input: { root: input.root } },
    { bullet: null, ordered: null },
  )
  if (result.isError || result.display?.kind !== 'mindmap' || !result.display.tree) return
  // The approved input contains only one selection. Link only its root back to
  // that range and discard any other document indexes guessed by the model.
  const noCitations = (node: MindMapTreeNode): MindMapTreeNode => ({
    label: node.label,
    ...(node.children && { children: node.children.map(noCitations) }),
  })
  return { ...noCitations(result.display.tree), block }
}
