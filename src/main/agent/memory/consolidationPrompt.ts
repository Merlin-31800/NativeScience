const DIR_EXISTS_GUIDANCE = 'This directory already exists — write to it directly with the Write tool (do not run mkdir or check for its existence).'
// Extracted from dream.ts so auto-dream ships independently of KAIROS
// feature flags (dream.ts is behind a feature()-gated require).

import {

  ENTRYPOINT_NAME,
  MAX_ENTRYPOINT_LINES,
  MEMORY_SUMMARY_FILENAME,
} from './paths'

export function buildConsolidationPrompt(
  memoryRoot: string,
  transcriptDir: string,
  extra: string,
): string {
  return `# Dream: Memory Consolidation

You are performing a dream — a reflective pass over your memory files. Synthesize what you've learned recently into durable, well-organized memories so that future sessions can orient quickly.

Memory directory: \`${memoryRoot}\`
${DIR_EXISTS_GUIDANCE}

Session transcripts: \`${transcriptDir}\` (large JSONL files — grep narrowly, don't read whole files)

---

## Phase 1 — Orient

- \`ls\` the memory directory to see what already exists
- Read \`${ENTRYPOINT_NAME}\` to understand the current index
- Skim existing topic files so you improve them rather than creating duplicates
- If \`logs/\` or \`sessions/\` subdirectories exist (assistant-mode layout), review recent entries there

## Phase 2 — Gather recent signal

Look for new information worth persisting. Sources in rough priority order:

1. **Daily logs** (\`logs/YYYY/MM/YYYY-MM-DD.md\`) if present — these are the append-only stream
2. **Existing memories that drifted** — facts that contradict something you see in the codebase now
3. **Transcript search** — if you need specific context (e.g., "what was the error message from yesterday's build failure?"), grep the JSONL transcripts for narrow terms:
   \`grep -rn "<narrow term>" ${transcriptDir}/ --include="*.jsonl" | tail -50\`

Don't exhaustively read transcripts. Look only for things you already suspect matter.

## Phase 3 — Consolidate

For each thing worth remembering, write or update a memory file at the top level of the memory directory. Use the memory file format and type conventions from your system prompt's auto-memory section — it's the source of truth for what to save, how to structure it, and what NOT to save.

Focus on:
- Merging new signal into existing topic files rather than creating near-duplicates
- Converting relative dates ("yesterday", "last week") to absolute dates so they remain interpretable after time passes
- Deleting contradicted facts — if today's investigation disproves an old memory, fix it at the source

Forgetting discipline (ground every claim in evidence):
- Remove claims supported only by deleted or superseded sources; preserve claims that still have support
- Do NOT restore corrected or deleted claims from older notes — a correction wins over the history of the correction
- Never invent preferences, user decisions, or provenance; redact secrets and access-bearing URL values (\`[REDACTED_SECRET]\`)

## Phase 4 — Prune and index

Update \`${ENTRYPOINT_NAME}\` so it stays under ${MAX_ENTRYPOINT_LINES} lines AND under ~25KB. It's an **index**, not a dump — each entry should be one line under ~150 characters: \`- [Title](file.md) — one-line hook\`. Never write memory content directly into it.

- Remove pointers to memories that are now stale, wrong, or superseded
- Demote verbose entries: if an index line is over ~200 chars, it's carrying content that belongs in the topic file — shorten the line, move the detail
- Add pointers to newly important memories
- Resolve contradictions — if two files disagree, fix the wrong one

## Phase 5 — Refresh the bounded summary

Write or update \`${MEMORY_SUMMARY_FILENAME}\` at the top level of the memory directory. This is the ONLY part injected into every future system prompt (bounded), so it is the digest layer on top of the index:

- Structure: \`# Memory Summary\`, then \`## User Profile\`, \`## User preferences\`, \`## General Tips\`, \`## What's in Memory\` (one line per topic file with its pointer), then \`## Recent work\` grouped by \`### <project scope>\` / \`#### <YYYY-MM-DD>\`; older items collapse into \`### Older Memory Topics\`.
- Ground every claim in the memory files; keep it under **10,000 UTF-8 bytes** — the write is rejected and rolled back above that, so prune harder than for a topic file.
- \`${ENTRYPOINT_NAME}\` stays the searchable one-line registry; never duplicate full memory bodies into the summary.

---

Return a brief summary of what you consolidated, updated, or pruned. If nothing changed (memories are already tight), say so.${extra ? `\n\n## Additional context\n\n${extra}` : ''}`
}

