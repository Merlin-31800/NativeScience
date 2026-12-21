// Use the same block grammar as the actual renderer, with inline parsing
// disabled. A blank line alone cannot close a list, code fence or table.
interface Token {
  type: string;
  level: number;
  map: [number, number] | null;
  markup: string;
}
interface BlockParser {
  parse(source: string, env: { references?: unknown }): Token[];
}

function previewTail(tail: string, parser: BlockParser) {
  const lineStart = tail.lastIndexOf("\n") + 1;
  const fragment = /^ {0,3}([`]+|~+)$/.exec(tail.slice(lineStart))?.[1];
  if (!lineStart || !fragment) return tail;
  const lastLine = tail.split("\n").length - 1;
  // A partial closer would otherwise insert a spurious extra code line, only
  // to remove it again when the remaining backticks arrive.
  const partial = parser
    .parse(tail, {})
    .some(
      ({ type, map, markup }) =>
        type === "fence" &&
        map &&
        map[0] < lastLine &&
        map[1] === lastLine + 1 &&
        markup[0] === fragment[0] &&
        markup.length > fragment.length,
    );
  return partial ? tail.slice(0, lineStart) : tail;
}

export function createMarkdownSplit(parser: BlockParser) {
  let lines = "";
  let boundary = 0;
  let head: string[] = [];
  let references = false;
  return (source: string) => {
    const nextLines = source.slice(0, source.lastIndexOf("\n") + 1);
    if (!nextLines.startsWith(lines)) {
      boundary = 0;
      head = [];
      references = false;
    }
    if (lines !== nextLines && !references) {
      const open = nextLines.slice(boundary);
      const env: { references?: unknown } = {};
      const tokens = parser.parse(open, env);
      if (env.references) {
        references = true;
        head = [];
        boundary = 0;
      } else {
        const starts = [0];
        for (let i = 0; i < open.length; i++) {
          if (open[i] === "\n" || (open[i] === "\r" && open[i + 1] !== "\n"))
            starts.push(i + 1);
        }
        // Only a new top-level block can seal a previous one. Never divide
        // a list at a nested item or a table at a row. Markdown-it has no
        // math grammar, so also guard multi-paragraph display math here.
        let mathEnd = "";
        let nextBoundary = 0;
        for (const block of tokens) {
          if (block.level !== 0 || !block.map) continue;
          const [start, end] = block.map;
          if (!mathEnd) nextBoundary = starts[start];
          if (block.type === "fence" || block.type === "code_block") continue;
          for (let line = start; line < end; line++) {
            const value = open.slice(starts[line], starts[line + 1]).trim();
            if (mathEnd) {
              if (value.endsWith(mathEnd)) mathEnd = "";
            } else if (
              value.startsWith("$$") &&
              !value.slice(2).includes("$$")
            ) {
              mathEnd = "$$";
            } else if (value.startsWith("\\[") && !value.includes("\\]")) {
              mathEnd = "\\]";
            }
          }
        }
        if (nextBoundary > 0) {
          head = [...head, open.slice(0, nextBoundary)];
          boundary += nextBoundary;
        }
      }
    }
    lines = nextLines;
    // A trailing definition can change links in an already-rendered head
    // even before its terminating newline arrives.
    if (references || /\]:[ \t]*\S/.test(source.slice(lines.length))) {
      return { head: [], tail: previewTail(source, parser) };
    }
    return { head, tail: previewTail(source.slice(boundary), parser) };
  };
}
