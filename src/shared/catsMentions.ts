import type { ReplyMode } from './catsRelay'

export interface CatMentionTarget {
  catId: string
  displayName?: string | null
}

/** Strip one or more leading `[Replying to ...]` quote headers before scanning mentions. */
export function stripReplyQuotePrefix(messageText: string): string {
  let remaining = messageText
  let strippedAny = false
  while (/^\s*\[replying to\b/i.test(remaining)) {
    const closing = remaining.indexOf(']')
    if (closing < 0) break
    remaining = remaining.slice(closing + 1)
    strippedAny = true
  }
  return strippedAny ? remaining.replace(/^\s+/, '') : messageText
}

/**
 * CJK ideographs are valid boundaries: `@CatBeta请处理` resolves CatBeta.
 * ASCII punctuation/whitespace and full-width punctuation remain boundaries too.
 */
export function isMentionBoundaryChar(ch: string | undefined): boolean {
  if (!ch) return true
  return /[\s,.;:!?()[\]{}<>"'`~@#$%^&*+=|\\/\u3000-\u303f\uff00-\uffef\u3400-\u4dbf\u4e00-\u9fff]/.test(ch)
}

/**
 * True when the `@` at `atIndex` sits inside a real ASCII email address such as
 * `foo@bar.com` / `user@example.cn` (local part + dotted domain with an alphabetic
 * TLD of at least two characters). Mentions glued to a preceding word are allowed
 * (e.g. `respond@CatBeta`, `chain@CatAlpha`), but email addresses must never resolve
 * a Cat merely named like the domain label (`example`).
 */
export function isEmailAddressAt(text: string, atIndex: number): boolean {
  if (text[atIndex] !== '@') return false
  let localStart = atIndex
  while (localStart > 0 && !/[\s@,;:!?()[\]{}<>"'`~]/.test(text[localStart - 1])) localStart -= 1
  if (localStart === atIndex) return false
  const rest = text.slice(atIndex + 1)
  const domainMatch = rest.match(
    /^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)+/
  )
  if (!domainMatch) return false
  const domain = domainMatch[0]
  const tld = domain.slice(domain.lastIndexOf('.') + 1)
  if (!/^[A-Za-z]{2,}$/.test(tld)) return false
  return true
}

/**
 * Shared inline `@mention` resolver used by the main-process relay, the group
 * composer, and the groups panel so all three surfaces agree on:
 * - stripping `[Replying to ...]` quote headers;
 * - case-insensitive / whitespace-trimmed matching of cat_id, full display_name,
 *   and the first word of a display_name (e.g. `@Game` for `Game Coder`);
 * - ASCII/CJK boundaries (`@Coder请` matches, `@CoderX` does not);
 * - glued mentions before known Cat candidates (`respond@CatBeta`,
 *   `chain@CatAlpha`) while real email addresses (`user@example.com`) do not match;
 * - first-mention order with cat_id deduplication.
 */
export function resolveInlineMentionIds(
  messageText: string,
  targets: CatMentionTarget[],
  maxResults: number = Number.POSITIVE_INFINITY
): string[] {
  if (!messageText || targets.length === 0 || maxResults <= 0) return []
  const scanText = stripReplyQuotePrefix(messageText)
  if (!scanText) return []

  const candidates: Array<{ tokenLower: string; catId: string; order: number }> = []
  const seenCatIds = new Set<string>()
  let order = 0
  for (const target of targets) {
    const catId = typeof target.catId === 'string' ? target.catId.trim() : ''
    if (!catId || seenCatIds.has(catId)) continue
    seenCatIds.add(catId)
    const tokens = new Set<string>()
    tokens.add(catId.toLowerCase())
    const displayName = typeof target.displayName === 'string' ? target.displayName.trim() : ''
    if (displayName) {
      const nameLower = displayName.toLowerCase()
      tokens.add(nameLower)
      const firstWord = nameLower.split(/\s+/)[0]
      if (firstWord && firstWord !== nameLower) tokens.add(firstWord)
    }
    for (const tokenLower of tokens) {
      if (!tokenLower) continue
      candidates.push({ tokenLower, catId, order: order++ })
    }
  }
  // Prefer longest match first so `@Game Coder` wins over `@Game` and `@cat-10` over `@cat-1`.
  candidates.sort((a, b) => b.tokenLower.length - a.tokenLower.length || a.order - b.order)

  const lowerText = scanText.toLowerCase()
  const matched = new Set<string>()
  const resolved: string[] = []

  for (let i = 0; i < scanText.length; i += 1) {
    if (scanText[i] !== '@') continue
    // Real email addresses are not mentions. Word-character prefixes such as
    // `respond@CatBeta` / `chain@CatAlpha` are allowed so known candidates still resolve.
    if (isEmailAddressAt(scanText, i)) continue

    const restLower = lowerText.slice(i + 1)
    for (const candidate of candidates) {
      if (!restLower.startsWith(candidate.tokenLower)) continue
      const afterChar = scanText[i + 1 + candidate.tokenLower.length]
      if (!isMentionBoundaryChar(afterChar)) continue

      if (!matched.has(candidate.catId)) {
        matched.add(candidate.catId)
        resolved.push(candidate.catId)
        if (resolved.length >= maxResults) return resolved
      }
      break
    }
  }

  return resolved
}

/** Zero-width space used to defuse upstream `@cat_id` tokens without changing the visible text. */
const MENTION_DEFUSER_ZWSP = '\u200B'
/**
 * Upstream Cats `cats/groups.py::_MENTION_RE` is
 * `(?<![\w@])@([A-Za-z0-9][A-Za-z0-9._-]{0,127})` (Python `\w`, so Unicode word chars),
 * and `_normalise_mentions` strips trailing `.,;:!?` before an exact case-sensitive
 * membership check against active member cat_ids.
 *
 * The lookbehind is matched against one preceding Unicode code point with an approximation
 * of Python `\w` (Unicode letters/numbers plus `_`, and `@`): this mirrors upstream more
 * closely than an ASCII subset, so CJK-adjacent tokens/emails such as `用户@example.com` or
 * `请@cat_abc` (which Python `\w` already blocks) are left byte-for-byte untouched. Note `.`
 * and `-` are NOT blocked: upstream matches `x.@cat_abc` because its lookbehind only
 * excludes `\w` and `@`.
 */
const UPSTREAM_LOOKBEHIND_BLOCK_RE = /[\p{L}\p{N}_@]/u
const UPSTREAM_MENTION_FIRST_CHAR_RE = /[A-Za-z0-9]/

/**
 * Neutralize `@<handle>` tokens in a body that is about to be POSTed to the upstream Cats
 * group timeline. Upstream auto-creates a `group_mention` run (and calls a model) whenever
 * it sees a body token matching `_MENTION_RE` that resolves to an active member, which
 * would run a second engine beside the host relay. Inserting U+200B right after `@` makes
 * `_MENTION_RE` (which requires `@` to be immediately followed by `[A-Za-z0-9]`) stop
 * matching while the rendered text is unchanged.
 *
 * Batch F1: shape-based fallback. Every token with the upstream shape (`@` not preceded by
 * a Unicode word char or `@`, immediately followed by `[A-Za-z0-9]`) is defused regardless
 * of the member snapshot, so a member added after the UI snapshot loaded cannot slip
 * through un-neutralized. `memberCatIds` is optional and kept for call-site compatibility
 * only; it no longer gates which tokens are neutralized. `@猫猫` (non-ASCII first char),
 * emails such as `a@b.com` / `用户@example.com` (preceded by a word char) and bare `@` are
 * returned verbatim. The function is idempotent.
 */
export function neutralizeUpstreamMentions(
  text: string,
  _memberCatIds?: readonly string[]
): string {
  if (!text || !text.includes('@')) return text
  let output = ''
  let copiedUntil = 0
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) !== 0x40) continue
    if (i > 0) {
      let prevStart = i - 1
      const prevUnit = text.charCodeAt(prevStart)
      if (prevUnit >= 0xdc00 && prevUnit <= 0xdfff && prevStart > 0) {
        const highUnit = text.charCodeAt(prevStart - 1)
        if (highUnit >= 0xd800 && highUnit <= 0xdbff) prevStart -= 1
      }
      const prevCodePoint = text.codePointAt(prevStart)
      const prev = prevCodePoint === undefined ? '' : String.fromCodePoint(prevCodePoint)
      if (prev && UPSTREAM_LOOKBEHIND_BLOCK_RE.test(prev)) continue
    }
    const first = text[i + 1]
    if (!first || !UPSTREAM_MENTION_FIRST_CHAR_RE.test(first)) continue
    output += `${text.slice(copiedUntil, i + 1)}${MENTION_DEFUSER_ZWSP}`
    copiedUntil = i + 1
  }
  if (copiedUntil === 0) return text
  return output + text.slice(copiedUntil)
}

/** Upstream `_BODY_MAX`: group message bodies over 64KiB are rejected with HTTP 422. */
export const GROUP_MESSAGE_BODY_LIMIT_CHARS = 64 * 1024
const TRUNCATION_ELLIPSIS = '…'

/**
 * Clamp a group message body to the upstream 64KiB limit (measured in UTF-16 code units,
 * which is always >= the Python code-point length upstream counts, so the result is safe
 * for both). Over-long bodies are cut with a trailing `…` marker while keeping the total
 * length <= `limit`; a surrogate pair is never split. Bodies within the limit are returned
 * untouched.
 */
export function truncateGroupBody(text: string, limit: number = GROUP_MESSAGE_BODY_LIMIT_CHARS): string {
  if (typeof text !== 'string' || text.length === 0) return text
  if (typeof limit !== 'number' || Number.isNaN(limit)) return text
  const max = Math.max(0, Math.floor(limit))
  if (text.length <= max) return text
  if (max <= TRUNCATION_ELLIPSIS.length) return TRUNCATION_ELLIPSIS.slice(0, max)
  let cut = max - TRUNCATION_ELLIPSIS.length
  // Do not leave a lone high surrogate at the end of the kept prefix.
  const lastKeptCode = text.charCodeAt(cut - 1)
  if (lastKeptCode >= 0xd800 && lastKeptCode <= 0xdbff) cut -= 1
  return `${text.slice(0, cut)}${TRUNCATION_ELLIPSIS}`
}

// ---------------------------------------------------------------------------
// Phase 4 (P0C W2 / §2.6 / §4.8) mention zones, parsing and replier resolution
// ---------------------------------------------------------------------------

export interface MemberLite {
  cat_id: string
  display_name?: string | null
  state?: string | null
}

export type MentionMatchKind = 'everyone' | 'member' | 'ambiguous' | 'none'

export type MentionMatch = {
  start: number
  end: number
  raw: string
  match: MentionMatchKind
  ids: string[]
}

export type MentionErrorCode =
  | 'groupMentionAmbiguous'
  | 'groupMentionUnavailable'
  | 'groupReplierNotMember'

export class MentionError extends Error {
  readonly code: MentionErrorCode
  readonly ids?: readonly string[]

  constructor(code: MentionErrorCode, message?: string, ids?: readonly string[]) {
    super(message ?? code)
    this.name = 'MentionError'
    this.code = code
    if (ids && ids.length > 0) this.ids = ids
    Object.setPrototypeOf(this, new.target.prototype)
  }
}

export interface ResolveGroupRepliersInput {
  text: string
  explicitMentions?: string[]
  members: MemberLite[]
  senderCatId?: string | null
  isHumanTrigger?: boolean
  replyMode: ReplyMode
  maxSteps: number
  /** Default true; when false `@everyone` is ignored instead of expanding to all members. */
  allowEveryone?: boolean
}

export interface ResolveGroupRepliersResult {
  targets: string[]
  mentionedIds: string[]
}

const GROUP_MENTION_DEFAULT_MAX_STEPS = 4
const GROUP_MENTION_HARD_MAX_STEPS = 8
const MENTION_FRONT_BLOCK_RE = /[\p{L}\p{N}_.@]/u
const MENTION_ASCII_AFTER_BOUNDARY_RE = /[\s,:;!?)]/u
const MENTION_CJK_AFTER_BOUNDARY_RE = /[\p{sc=Han}\p{sc=Hiragana}\p{sc=Katakana}\p{sc=Hangul}，、。：；！？）]/u

const QUOTED_ROOM_HISTORY_OPEN = '<quoted_room_history>'
const QUOTED_ROOM_HISTORY_CLOSE = '</quoted_room_history>'

function replaceWithSpaces(chars: string[], start: number, end: number): void {
  const from = Math.max(0, start)
  const to = Math.min(chars.length, end)
  for (let i = from; i < to; i += 1) chars[i] = ' '
}

function isPathMentionStart(text: string, atIndex: number): boolean {
  const next = text[atIndex + 1]
  if (next === '/') return true
  if (next && /[A-Za-z]/.test(next) && text[atIndex + 2] === ':') {
    const sep = text[atIndex + 3]
    return sep === '\\' || sep === '/'
  }
  return false
}

/**
 * Replace every mention-inert zone with equal-length spaces (UTF-16 offsets are
 * preserved) covering Orca's six classes:
 * 1. fenced code blocks (3+ backticks/tildes, unclosed -> end of text) and inline code;
 * 2. quote lines `^[ \t]*>.*$`;
 * 3. `“…”` and `"…"` quoted spans (unclosed -> end of text);
 * 4. `<quoted_room_history>…</quoted_room_history>` (unclosed -> end of text);
 * 5. path-shaped tokens `@/…` and `@C:\…` / `@C:/…`.
 */
export function maskMentionZones(text: string): string {
  if (typeof text !== 'string' || text.length === 0) return text
  if (!/[@`~>"“<]/.test(text)) return text
  const chars = text.split('')
  const len = text.length
  let i = 0
  while (i < len) {
    const ch = text[i]
    const atLineStart = i === 0 || text[i - 1] === '\n'

    // Quote line: optional spaces/tabs then '>'.
    if (atLineStart && (ch === ' ' || ch === '\t' || ch === '>')) {
      let probe = i
      while (probe < len && (text[probe] === ' ' || text[probe] === '\t')) probe += 1
      if (probe < len && text[probe] === '>') {
        let lineEnd = text.indexOf('\n', probe)
        if (lineEnd < 0) lineEnd = len
        replaceWithSpaces(chars, i, lineEnd)
        i = lineEnd
        continue
      }
    }

    // Code fences (``` / ~~~) and inline code (`…`).
    if (ch === '`' || ch === '~') {
      let runEnd = i
      while (runEnd < len && text[runEnd] === ch) runEnd += 1
      const runLen = runEnd - i
      if (ch === '~' && runLen < 3) {
        i = runEnd
        continue
      }
      if (ch === '`' && runLen < 3) {
        const marker = '`'.repeat(runLen)
        const closeIdx = text.indexOf(marker, runEnd)
        const end = closeIdx < 0 ? len : closeIdx + runLen
        replaceWithSpaces(chars, i, end)
        i = end
        continue
      }
      let search = runEnd
      let end = len
      while (search < len) {
        const next = text.indexOf(ch, search)
        if (next < 0) break
        let nextRunEnd = next
        while (nextRunEnd < len && text[nextRunEnd] === ch) nextRunEnd += 1
        if (nextRunEnd - next >= runLen) {
          end = nextRunEnd
          break
        }
        search = nextRunEnd
      }
      replaceWithSpaces(chars, i, end)
      i = end
      continue
    }

    // Curly double quotes “…” (unclosed -> end of text).
    if (ch === '“') {
      const close = text.indexOf('”', i + 1)
      const end = close < 0 ? len : close + 1
      replaceWithSpaces(chars, i, end)
      i = end
      continue
    }

    // ASCII double quotes "…" (unclosed -> end of text).
    if (ch === '"') {
      const close = text.indexOf('"', i + 1)
      const end = close < 0 ? len : close + 1
      replaceWithSpaces(chars, i, end)
      i = end
      continue
    }

    // Fixed room-history tag pair (unclosed -> end of text).
    if (ch === '<' && text.startsWith(QUOTED_ROOM_HISTORY_OPEN, i)) {
      const close = text.indexOf(QUOTED_ROOM_HISTORY_CLOSE, i + QUOTED_ROOM_HISTORY_OPEN.length)
      const end = close < 0 ? len : close + QUOTED_ROOM_HISTORY_CLOSE.length
      replaceWithSpaces(chars, i, end)
      i = end
      continue
    }

    // Path-shaped @ token: @/… or @C:\… / @C:/…
    if (ch === '@' && isPathMentionStart(text, i)) {
      let j = i + 1
      while (j < len && !/\s/u.test(text[j]) && text[j] !== '@') j += 1
      replaceWithSpaces(chars, i, j)
      i = j
      continue
    }

    i += 1
  }
  return chars.join('')
}

function normalizeMentionKey(value: string): string {
  return value.normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim()
}

function isActiveMentionMember(member: MemberLite | null | undefined): member is MemberLite {
  if (!member || typeof member.cat_id !== 'string') return false
  if (!member.cat_id.trim()) return false
  return member.state === undefined || member.state === null || member.state === 'active'
}

function isMentionFrontBoundary(text: string, atIndex: number): boolean {
  if (atIndex <= 0) return true
  let prevIndex = atIndex - 1
  const unit = text.charCodeAt(prevIndex)
  if (unit >= 0xdc00 && unit <= 0xdfff && prevIndex > 0) {
    const high = text.charCodeAt(prevIndex - 1)
    if (high >= 0xd800 && high <= 0xdbff) prevIndex -= 1
  }
  const code = text.codePointAt(prevIndex)
  if (code === undefined) return true
  return !MENTION_FRONT_BLOCK_RE.test(String.fromCodePoint(code))
}

function isMentionAfterBoundary(text: string, afterIndex: number): boolean {
  if (afterIndex >= text.length) return true
  const code = text.codePointAt(afterIndex)
  if (code === undefined) return true
  const ch = String.fromCodePoint(code)
  if (MENTION_ASCII_AFTER_BOUNDARY_RE.test(ch)) return true
  if (ch === '.') {
    const nextIndex = afterIndex + 1
    if (nextIndex >= text.length) return true
    const nextCode = text.codePointAt(nextIndex)
    if (nextCode === undefined) return true
    return /\s/u.test(String.fromCodePoint(nextCode))
  }
  return MENTION_CJK_AFTER_BOUNDARY_RE.test(ch)
}

/**
 * Match a normalized member key at `start` under NFKC + lowercase + internal
 * whitespace collapse. Returns the number of UTF-16 code units consumed in the
 * original text, or null. Callers still verify the Orca after-boundary.
 */
function matchNormalizedKeyAt(text: string, start: number, key: string): number | null {
  let oi = start
  let ki = 0
  while (ki < key.length) {
    if (oi >= text.length) return null
    const code = text.codePointAt(oi)
    if (code === undefined) return null
    const ch = String.fromCodePoint(code)
    const nextOi = oi + ch.length
    if (/\s/u.test(ch)) {
      if (key[ki] !== ' ') return null
      oi = nextOi
      while (oi < text.length) {
        const nextCode = text.codePointAt(oi)
        if (nextCode === undefined) break
        const nextCh = String.fromCodePoint(nextCode)
        if (!/\s/u.test(nextCh)) break
        oi += nextCh.length
      }
      ki += 1
      continue
    }
    const normalized = ch.normalize('NFKC').toLowerCase()
    if (!normalized || !key.startsWith(normalized, ki)) return null
    ki += normalized.length
    oi = nextOi
  }
  return oi - start
}

/**
 * Parse `@` mentions outside masked zones (P0C §4.8). Ordering follows the text.
 * - front boundary: start of text or not `[\p{L}\p{N}_.@]`;
 * - after boundary: whitespace, `, : ; ! ? )`, `.`+whitespace/end, CJK chars/punct;
 * - member keys: normalized display_name / cat_id, longest match first;
 * - `@everyone` is a separate token matching all active members;
 * - same name mapping to >1 active member -> `ambiguous` with all candidate ids.
 */
export function parseRoomMentions(text: string, members: MemberLite[]): MentionMatch[] {
  if (typeof text !== 'string' || !text || !text.includes('@')) return []
  const activeMembers: MemberLite[] = []
  const activeIds: string[] = []
  const seenIds = new Set<string>()
  if (Array.isArray(members)) {
    for (const member of members) {
      if (!isActiveMentionMember(member)) continue
      const id = member.cat_id
      if (seenIds.has(id)) continue
      seenIds.add(id)
      activeMembers.push(member)
      activeIds.push(id)
    }
  }

  const candidateKeys: Array<{ key: string; catId: string; order: number }> = []
  let order = 0
  for (const member of activeMembers) {
    const seenKeys = new Set<string>()
    for (const rawName of [member.cat_id, member.display_name]) {
      if (typeof rawName !== 'string') continue
      const key = normalizeMentionKey(rawName)
      if (!key || seenKeys.has(key)) continue
      seenKeys.add(key)
      candidateKeys.push({ key, catId: member.cat_id, order: order++ })
    }
  }
  candidateKeys.sort((a, b) => b.key.length - a.key.length || a.order - b.order)

  const masked = maskMentionZones(text)
  const matches: MentionMatch[] = []
  for (let i = 0; i < masked.length; i += 1) {
    if (masked[i] !== '@') continue
    if (!isMentionFrontBoundary(masked, i)) continue

    const everyoneEnd = i + 1 + 'everyone'.length
    if (masked.startsWith('everyone', i + 1) && isMentionAfterBoundary(masked, everyoneEnd)) {
      matches.push({
        start: i,
        end: everyoneEnd,
        raw: text.slice(i, everyoneEnd),
        match: 'everyone',
        ids: activeIds.slice(),
      })
      i = everyoneEnd - 1
      continue
    }

    let bestConsumed = -1
    const bestIds = new Set<string>()
    for (const candidate of candidateKeys) {
      const consumed = matchNormalizedKeyAt(masked, i + 1, candidate.key)
      if (consumed === null || consumed <= 0) continue
      if (!isMentionAfterBoundary(masked, i + 1 + consumed)) continue
      if (consumed > bestConsumed) {
        bestConsumed = consumed
        bestIds.clear()
        bestIds.add(candidate.catId)
      } else if (consumed === bestConsumed) {
        bestIds.add(candidate.catId)
      }
    }

    if (bestConsumed > 0) {
      const end = i + 1 + bestConsumed
      const ids = activeIds.filter(id => bestIds.has(id))
      matches.push({
        start: i,
        end,
        raw: text.slice(i, end),
        match: ids.length > 1 ? 'ambiguous' : 'member',
        ids,
      })
      i = end - 1
      continue
    }

    // Unknown `@token`: consume until whitespace or next `@` for diagnostics.
    let j = i + 1
    while (j < masked.length && !/\s/u.test(masked[j]) && masked[j] !== '@') j += 1
    if (j > i + 1) {
      matches.push({
        start: i,
        end: j,
        raw: text.slice(i, j),
        match: 'none',
        ids: [],
      })
      i = j - 1
    }
  }
  return matches
}

/** True when the first non-whitespace character of `text` starts exactly at `m.start`. */
export function isLeadingMention(text: string, m: MentionMatch): boolean {
  if (typeof text !== 'string' || !m || typeof m.start !== 'number') return false
  if (m.start < 0 || m.start >= text.length) return false
  let i = 0
  while (i < text.length && /\s/u.test(text[i])) i += 1
  return i === m.start
}

/**
 * Resolve group turn repliers (P0C §4.8 / §2.6 differences 4-7):
 * explicit composer mentions -> inline text mentions (masked/ambiguous-aware) ->
 * replyMode fallback; `@everyone` expands to all active members; non-human
 * triggers drop the sender; final targets are capped at maxSteps (hard max 8),
 * `mentionedIds` keeps the full pre-truncation set for diagnostics.
 */
export function resolveGroupRepliers(input: ResolveGroupRepliersInput): ResolveGroupRepliersResult {
  const text = typeof input?.text === 'string' ? input.text : ''
  const rawMembers = Array.isArray(input?.members) ? input.members : []
  const activeMembers: MemberLite[] = []
  const activeIds: string[] = []
  const seenActive = new Set<string>()
  for (const member of rawMembers) {
    if (!isActiveMentionMember(member)) continue
    const id = member.cat_id
    if (seenActive.has(id)) continue
    seenActive.add(id)
    activeMembers.push(member)
    activeIds.push(id)
  }

  const idsByExact = new Set(activeIds)
  const idsByLower = new Map<string, string>()
  const idsByNormKey = new Map<string, string[]>()
  for (const member of activeMembers) {
    idsByLower.set(member.cat_id.toLowerCase(), member.cat_id)
    for (const rawName of [member.cat_id, member.display_name]) {
      if (typeof rawName !== 'string') continue
      const key = normalizeMentionKey(rawName)
      if (!key) continue
      const list = idsByNormKey.get(key) ?? []
      if (!list.includes(member.cat_id)) list.push(member.cat_id)
      idsByNormKey.set(key, list)
    }
  }

  const resolveExplicit = (raw: string): string | null => {
    const token = raw.trim().replace(/^@+/, '').trim()
    if (!token) return null
    if (idsByExact.has(token)) return token
    const lower = idsByLower.get(token.toLowerCase())
    if (lower) return lower
    const byKey = idsByNormKey.get(normalizeMentionKey(token))
    if (byKey && byKey.length === 1) return byKey[0]
    return null
  }

  const merged: string[] = []
  const mergedSet = new Set<string>()
  const pushId = (id: string): void => {
    if (!id || mergedSet.has(id)) return
    mergedSet.add(id)
    merged.push(id)
  }

  if (Array.isArray(input?.explicitMentions)) {
    for (const raw of input.explicitMentions) {
      if (typeof raw !== 'string') continue
      const id = resolveExplicit(raw)
      if (id) pushId(id)
    }
  }

  const allowEveryone = input?.allowEveryone !== false
  const matches = parseRoomMentions(text, activeMembers)

  for (const mention of matches) {
    if (mention.match === 'ambiguous') {
      throw new MentionError(
        'groupMentionAmbiguous',
        `groupMentionAmbiguous: ${mention.ids.join(', ')}`,
        mention.ids
      )
    }
  }
  const firstMatch = matches[0]
  if (firstMatch && firstMatch.match === 'none' && isLeadingMention(text, firstMatch)) {
    throw new MentionError('groupMentionUnavailable', `groupMentionUnavailable: ${firstMatch.raw}`)
  }

  for (const mention of matches) {
    if (mention.match === 'member') {
      if (mention.ids[0]) pushId(mention.ids[0])
    } else if (mention.match === 'everyone' && allowEveryone) {
      for (const id of activeIds) pushId(id)
    }
  }

  let resolved: string[]
  if (merged.length > 0) {
    resolved = merged
  } else {
    const replyMode = input?.replyMode
    if (replyMode && replyMode.kind === 'all') {
      resolved = activeIds.slice()
    } else if (replyMode && replyMode.kind === 'bot') {
      const botId = typeof replyMode.botId === 'string' ? replyMode.botId.trim() : ''
      let memberId: string | null = null
      if (botId) {
        if (idsByExact.has(botId)) memberId = botId
        else memberId = idsByLower.get(botId.toLowerCase()) ?? null
      }
      if (!memberId) {
        throw new MentionError(
          'groupReplierNotMember',
          `groupReplierNotMember: ${botId || '<missing botId>'}`
        )
      }
      resolved = [memberId]
    } else {
      resolved = []
    }
  }

  // Deviation-3: non-human triggers never wake themselves (human triggers keep sender).
  const sender = typeof input?.senderCatId === 'string' ? input.senderCatId.trim() : ''
  if (input?.isHumanTrigger !== true && sender) {
    const senderLower = sender.toLowerCase()
    resolved = resolved.filter(id => id.toLowerCase() !== senderLower)
  }

  const maxRaw =
    typeof input?.maxSteps === 'number' && Number.isFinite(input.maxSteps)
      ? Math.floor(input.maxSteps)
      : GROUP_MENTION_DEFAULT_MAX_STEPS
  const cap = Math.max(0, Math.min(GROUP_MENTION_HARD_MAX_STEPS, maxRaw))
  const mentionedIds = resolved.slice()
  const targets = cap === 0 ? [] : resolved.slice(0, cap)
  return { targets, mentionedIds }
}