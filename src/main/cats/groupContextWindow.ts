/**
 * Batch REL-2: Orca-compatible room context window for Cats group relay.
 *
 * Mirrors Orca's `dgi` / `ugi` / `asI` / `McI` behavior while keeping the
 * Native Science relay safety gates untouched (MAX_RELAY_STEPS=8,
 * MAX_PER_CAT_VISITS=2, token_budget):
 * - only the latest 40 room messages are considered;
 * - per-Cat incremental slice starts after that Cat's last reply (first visit
 *   gets the whole window);
 * - a single message longer than 16,000 chars is truncated while keeping the
 *   @mention window (1,000 chars before / 3,000 chars after, halved on retry);
 * - the serialized JSON context is capped at 24,000 UTF-8 bytes by dropping
 *   the oldest entries first.
 */

export const GROUP_CONTEXT_MAX_MESSAGES = 40
export const GROUP_CONTEXT_MAX_MESSAGE_CHARS = 16_000
export const GROUP_CONTEXT_MAX_BYTES = 24_000
export const GROUP_CONTEXT_MENTION_BEFORE_CHARS = 1_000
export const GROUP_CONTEXT_MENTION_AFTER_CHARS = 3_000
export const GROUP_CONTEXT_TRUNCATED_MARKER = '...[truncated]'

const MENTION_RE = /@[A-Za-z0-9_\-\u4e00-\u9fff]+/

export interface GroupContextMessage {
  message_id?: string
  group_id?: string
  sender_cat_id?: string
  sender_role?: string
  client_message_id?: string | null
  body?: string
  mentions?: string[]
  parent_message_id?: string | null
  created_at?: string
  [key: string]: unknown
}

export interface GroupContextWindowOptions {
  messages: readonly GroupContextMessage[]
  /** Cat receiving the context; its own last reply is the incremental cursor. */
  catId?: string
  maxMessages?: number
  maxMessageChars?: number
  maxBytes?: number
}

export interface TruncateResult {
  body: string
  truncated: boolean
}

function isOwnReply(message: GroupContextMessage, catId: string): boolean {
  if (!message || typeof message !== 'object') return false
  if (message.sender_cat_id !== catId) return false
  if (message.sender_role === 'user') return false
  const clientId = typeof message.client_message_id === 'string' ? message.client_message_id : ''
  if (clientId.startsWith('group-user-')) return false
  return true
}

/**
 * Truncate one message body to `maxChars` while preserving the @mention
 * neighborhood (Orca `McI`: 1,000 before / 3,000 after, halving the radii when
 * the resulting window still does not fit).
 */
export function truncateMessageForContext(
  rawBody: unknown,
  maxChars: number = GROUP_CONTEXT_MAX_MESSAGE_CHARS
): TruncateResult {
  const body = typeof rawBody === 'string' ? rawBody : rawBody == null ? '' : String(rawBody)
  const limit =
    typeof maxChars === 'number' && Number.isFinite(maxChars) && maxChars > 0
      ? Math.floor(maxChars)
      : GROUP_CONTEXT_MAX_MESSAGE_CHARS
  if (body.length <= limit) return { body, truncated: false }

  const marker = GROUP_CONTEXT_TRUNCATED_MARKER
  const budget = Math.max(0, limit - marker.length)
  if (budget <= 0) {
    return { body: marker.slice(0, limit), truncated: true }
  }

  const mention = MENTION_RE.exec(body)
  if (mention && mention.index >= 0) {
    const mentionStart = mention.index
    const mentionEnd = mentionStart + mention[0].length
    let before = GROUP_CONTEXT_MENTION_BEFORE_CHARS
    let after = GROUP_CONTEXT_MENTION_AFTER_CHARS
    for (;;) {
      const windowStart = Math.max(0, mentionStart - before)
      const windowEnd = Math.min(body.length, mentionEnd + after)
      const windowText = body.slice(windowStart, windowEnd)
      if (windowText.length <= budget) {
        const prefix = windowStart > 0 ? marker : ''
        const suffix = windowEnd < body.length ? marker : ''
        // The marker itself has to fit inside the hard character cap.
        let out = `${prefix}${windowText}${suffix}`
        if (out.length > limit) out = out.slice(0, limit)
        return { body: out, truncated: true }
      }
      if (before === 0 && after === 0) {
        // The mention token alone is larger than the budget: keep its head.
        return { body: `${body.slice(mentionStart, mentionStart + budget)}${marker}`.slice(0, limit), truncated: true }
      }
      before = Math.floor(before / 2)
      after = Math.floor(after / 2)
    }
  }

  return { body: `${body.slice(0, budget)}${marker}`, truncated: true }
}

function serializeWindowBytes(messages: readonly GroupContextMessage[]): number {
  return Buffer.byteLength(JSON.stringify(messages), 'utf8')
}

/**
 * Build the incremental, byte-capped context window for one Cat.
 * The returned array is safe to `JSON.stringify` and feed into the relay prompt.
 */
export function buildGroupContextWindow(options: GroupContextWindowOptions): GroupContextMessage[] {
  const rawMessages = Array.isArray(options?.messages) ? options.messages : []
  const maxMessages =
    typeof options?.maxMessages === 'number' && Number.isFinite(options.maxMessages) && options.maxMessages > 0
      ? Math.floor(options.maxMessages)
      : GROUP_CONTEXT_MAX_MESSAGES
  const maxMessageChars =
    typeof options?.maxMessageChars === 'number' &&
    Number.isFinite(options.maxMessageChars) &&
    options.maxMessageChars > 0
      ? Math.floor(options.maxMessageChars)
      : GROUP_CONTEXT_MAX_MESSAGE_CHARS
  const maxBytes =
    typeof options?.maxBytes === 'number' && Number.isFinite(options.maxBytes) && options.maxBytes > 0
      ? Math.floor(options.maxBytes)
      : GROUP_CONTEXT_MAX_BYTES

  let window = rawMessages
    .filter((message): message is GroupContextMessage => Boolean(message) && typeof message === 'object')
    .slice(-maxMessages)

  const catId = typeof options?.catId === 'string' ? options.catId.trim() : ''
  if (catId) {
    let lastOwnIndex = -1
    for (let i = window.length - 1; i >= 0; i -= 1) {
      if (isOwnReply(window[i], catId)) {
        lastOwnIndex = i
        break
      }
    }
    if (lastOwnIndex >= 0) {
      // Skip the Cat's own last reply; start from the next room message.
      window = window.slice(lastOwnIndex + 1)
    }
  }

  const normalized: GroupContextMessage[] = window.map(message => {
    const { body, truncated } = truncateMessageForContext(message.body, maxMessageChars)
    return truncated ? { ...message, body, truncated: true } : { ...message, body }
  })

  // Hard UTF-8 JSON byte cap: drop the oldest entries until it fits.
  while (normalized.length > 0 && serializeWindowBytes(normalized) > maxBytes) {
    normalized.shift()
  }
  return normalized
}

/** Convenience helper for tests and relay prompt construction. */
export function serializeGroupContextWindow(messages: readonly GroupContextMessage[]): string {
  return JSON.stringify(messages)
}