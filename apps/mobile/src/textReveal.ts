// Only the visible prefix is paced. The caller always retains the complete turn.
const frameMs = 1000 / 60;
const catchUpMs = 150;

function graphemeSegmenter() {
  try {
    const segmenter = new Intl.Segmenter(undefined, {
      granularity: "grapheme",
    });
    return typeof segmenter.segment("").containing === "function"
      ? segmenter
      : null;
  } catch {
    // Some Hermes versions lack Intl.Segmenter or its random-access API.
    return null;
  }
}
const segmenter = graphemeSegmenter();

interface Reveal {
  target: string;
  offset: number;
  paced: boolean;
  segments?: Intl.Segments;
}

export function revealTarget(
  previous: Reveal | null,
  target: string,
  enabled: boolean,
): Reveal {
  const paced = enabled && segmenter !== null;
  if (previous?.target === target && previous.paced === paced) return previous;
  // A reconnect, revision or first sight is already a complete snapshot. Never
  // inherit a pending cut from a different prefix (even of the same length).
  const append = paced && previous?.paced && target.startsWith(previous.target);
  return {
    target,
    offset: append ? previous.offset : target.length,
    paced,
    segments: append ? segmenter.segment(target) : undefined,
  };
}

export function revealFrame(previous: number | null, now: number) {
  const elapsed = previous === null ? frameMs : now - previous;
  if (elapsed < frameMs) return null;
  return { elapsed, at: now - (elapsed % frameMs) };
}

export function advanceReveal(state: Reveal, elapsed: number): Reveal {
  const remaining = state.target.length - state.offset;
  if (!remaining || elapsed <= 0) return state;
  const step = Math.ceil(remaining * Math.min(1, elapsed / catchUpMs));
  return { ...state, offset: state.offset + step };
}

export function visiblePrefix(state: Reveal) {
  const { target, offset, segments } = state;
  // Advance in code units even when a multi-code-point glyph spans many
  // frames. Only the displayed boundary is pulled back to the cluster start.
  const end =
    offset < target.length
      ? (segments?.containing(offset)?.index ?? 0)
      : offset;
  let visible = target.slice(0, end);
  // A complete arrival may itself stop halfway through a surrogate or a flag.
  // In Unicode mode this range matches isolated halves, never an intact pair.
  visible = visible.replace(/[\uD800-\uDFFF]/gu, "").replace(/\u200D$/, "");
  let cursor = visible.length;
  while (cursor >= 2) {
    const cp = visible.codePointAt(cursor - 2)!;
    if (cp < 0x1f1e6 || cp > 0x1f1ff) break;
    cursor -= 2;
  }
  return (visible.length - cursor) % 4 === 2 ? visible.slice(0, -2) : visible;
}
