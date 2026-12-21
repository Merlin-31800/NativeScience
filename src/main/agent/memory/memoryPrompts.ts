import { MEMORY_FRONTMATTER_EXAMPLE, TYPES_SECTION_INDIVIDUAL, WHAT_NOT_TO_SAVE_SECTION, WHEN_TO_ACCESS_SECTION, TRUSTING_RECALL_SECTION } from './memoryPromptSections'

// Behavioral text aligned with cc-haha 0676c194; transport and tool execution remain local adapters.
const SAVE_LINES = [
  '## How to save memories', '', 'Saving a memory is a two-step process:', '',
  '**Step 1** — write the memory to its own file (e.g., `user_role.md`, `feedback_testing.md`) using this frontmatter format:', '',
  ...MEMORY_FRONTMATTER_EXAMPLE, '',
  '**Step 2** — add a pointer to that file in `MEMORY.md`. `MEMORY.md` is an index, not a memory — each entry should be one line, under ~150 characters: `- [Title](file.md) — one-line hook`. It has no frontmatter. Never write memory content directly into `MEMORY.md`.', '',
  '- `MEMORY.md` is always loaded into your conversation context — lines after 200 will be truncated, so keep the index concise',
  '- Keep the name, description, and type fields in memory files up-to-date with the content',
  '- Organize memory semantically by topic, not chronologically',
  '- Update or remove memories that turn out to be wrong or outdated',
  '- Do not write duplicate memories. First check if there is an existing memory you can update before writing a new one.'
]
const EXPLICIT_SAVE = 'If the user explicitly asks you to remember something, save it immediately as whichever type fits best. If they ask you to forget something, find and remove the relevant entry.'

export function buildMemoryInstructions(memoryDir: string): string[] {
  return ['# Auto Memory', '', `You have a persistent, file-based memory system at \`${memoryDir}\`. Use ordinary Read, Edit and Write tools to maintain this directory.`, '',
    "You should build up this memory system over time so that future conversations can have a complete picture of who the user is, how they'd like to collaborate with you, what behaviors to avoid or repeat, and the context behind the work the user gives you.", '',
    EXPLICIT_SAVE, '', ...TYPES_SECTION_INDIVIDUAL, ...WHAT_NOT_TO_SAVE_SECTION, '', ...SAVE_LINES, '',
    ...WHEN_TO_ACCESS_SECTION, '', ...TRUSTING_RECALL_SECTION, '',
    'Only MEMORY.md is loaded automatically. Read linked topic files when their details are relevant. Keep the index under 200 lines and 25,000 characters.']
}


