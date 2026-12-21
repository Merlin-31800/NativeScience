// Application chrome and conversation text share a single typeface.
export const DEFAULT_FONT_CHOICE_ID = 'native-science'
export const FONT_CHOICES = [
  { id: DEFAULT_FONT_CHOICE_ID, label: 'Native Science (default)', stack: 'var(--font-native-science)' },
  { id: 'anthropic-pingfang', label: 'Anthropic Sans + PingFang SC', stack: 'var(--font-anthropic-sans)' },
  { id: 'anthropic-misans', label: 'Anthropic Sans + MiSans', stack: '"Anthropic Sans", "Preview MiSans Chinese", sans-serif' },
  { id: 'anthropic-serif-pingfang', label: 'Anthropic Serif + PingFang SC', stack: '"Anthropic Serif", "Preview PingFang SC", sans-serif' },
  { id: 'anthropic-serif', label: 'Anthropic Serif + Songti SC', stack: 'var(--font-anthropic-serif)' },
  { id: 'pingfang', label: 'PingFang SC', stack: '"Preview PingFang SC", "PingFang SC", sans-serif' },
  { id: 'misans', label: 'MiSans', stack: '"Preview MiSans", "Microsoft YaHei UI", sans-serif' },
  { id: 'geist', label: 'Geist Sans', stack: 'GeistSans, "PingFang SC", "Microsoft YaHei UI", sans-serif' },
  { id: 'yahei', label: 'Microsoft YaHei', stack: '"Microsoft YaHei UI", "Microsoft YaHei", sans-serif' },
  { id: 'system', label: 'System default', stack: 'system-ui, sans-serif' }
] as const

const STORAGE_KEY = 'nexus-font-choice'

function resolveChoice(id: string | null) {
  const value = id === 'anthropic' ? 'anthropic-pingfang' : id
  return FONT_CHOICES.find(choice => choice.id === value) ?? FONT_CHOICES[0]
}

export function getStoredFontChoiceId(): string {
  try {
    return resolveChoice(localStorage.getItem(STORAGE_KEY)).id
  } catch {
    return DEFAULT_FONT_CHOICE_ID
  }
}

function setAppFont(choice: typeof FONT_CHOICES[number]) {
  const root = document.documentElement
  root.style.setProperty('--font-sans', choice.stack)
  if (choice.id === DEFAULT_FONT_CHOICE_ID) root.style.setProperty('--ns-brand-font', '"Google Sans Flex Variable", var(--font-sans)')
  else root.style.removeProperty('--ns-brand-font')
  root.toggleAttribute('data-default-yahei', choice.id === DEFAULT_FONT_CHOICE_ID && navigator.userAgent.includes('Windows'))
}

export function applyFontChoice(id: string) {
  const choice = resolveChoice(id)
  setAppFont(choice)
  try {
    localStorage.setItem(STORAGE_KEY, choice.id)
  } catch {
    // A restricted storage context can still change fonts for this session.
  }
  return choice
}

export function initFontChoice(): void {
  setAppFont(resolveChoice(getStoredFontChoiceId()))
}
