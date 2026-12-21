import type { CatsPendingApproval } from '../../../../shared/catsApproval'
import type { CatRecord } from '../../services/catsApi'

export type NeedsYouKind = 'question' | 'approval' | 'attention'

export interface NeedsYouItem {
  id: string
  catId: string
  catName: string
  groupId?: string
  runId: string
  requestId: string
  kind: NeedsYouKind
  title: string
  createdAt: number
  updatedAt: number
}

function toSingleLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim()
}

function extractNeedsYouTitle(item: CatsPendingApproval): string {
  if (item.tool_name === 'AskUserQuestion') {
    const questions = item.tool_args?.questions
    if (Array.isArray(questions) && questions.length > 0) {
      const first = questions[0]
      if (first && typeof first === 'object' && !Array.isArray(first)) {
        const qText = (first as Record<string, unknown>).question
        if (typeof qText === 'string') {
          const normalized = toSingleLine(qText)
          if (normalized) return normalized
        }
      }
    }
    return 'Waiting for your answer'
  }

  const preview = typeof item.args_preview === 'string' ? toSingleLine(item.args_preview) : ''
  return preview ? `${item.tool_name}: ${preview}` : item.tool_name
}

export function projectNeedsYouItems(
  pending: CatsPendingApproval[],
  catsById: Map<string, CatRecord>
): NeedsYouItem[] {
  if (!Array.isArray(pending) || pending.length === 0) {
    return []
  }

  const seen = new Set<string>()
  const items: NeedsYouItem[] = []

  for (const item of pending) {
    if (!item || item.status !== 'pending') continue
    const dedupeKey = `${item.run_id}:${item.approval_id}`
    if (seen.has(dedupeKey)) continue
    seen.add(dedupeKey)

    const cat = catsById.get(item.cat_id)
    const catName = cat?.display_name?.trim() || item.cat_id
    const kind: NeedsYouKind = item.tool_name === 'AskUserQuestion' ? 'question' : 'approval'
    const createdAt = typeof item.created_at === 'number' && Number.isFinite(item.created_at) ? item.created_at : 0

    items.push({
      id: dedupeKey,
      catId: item.cat_id,
      catName,
      runId: item.run_id,
      requestId: item.approval_id,
      kind,
      title: extractNeedsYouTitle(item),
      createdAt,
      updatedAt: createdAt,
    })
  }

  items.sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id))
  return items
}
