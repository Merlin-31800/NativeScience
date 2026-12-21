import type { HighlightToken } from "@getpaseo/highlight";
import type { DiffLine } from "../../../src/shared/remoteGit";

export type SyntaxRows = readonly string[] | readonly DiffLine[];

export function rowText(row: SyntaxRows[number]) {
  return typeof row === "string" ? row : row.text;
}

// Keep the result indexed like the original patch, even when hunks are folded.
// Parse the two sides separately so deleted comments can't swallow new code.
function* sourceGroups(rows: SyntaxRows) {
  if (typeof rows[0] === "string") {
    yield rows.map((_, index) => index);
    return;
  }
  let old: number[] = [];
  let next: number[] = [];
  let deleted = false;
  for (let index = 0; index <= rows.length; index++) {
    const row = rows[index];
    if (typeof row === "string") continue;
    if (!row || row.type === "hunk") {
      if (deleted) yield old;
      if (next.length) yield next;
      old = [];
      next = [];
      deleted = false;
    } else if (row.type !== "meta") {
      if (row.type !== "add") old.push(index);
      if (row.type !== "delete") next.push(index);
      else deleted = true;
    }
  }
}

const yieldToEventLoop = () =>
  new Promise<void>((resolve) => setTimeout(resolve, 0));

export async function syntaxForRows(
  path: string,
  rows: SyntaxRows,
  signal?: AbortSignal,
) {
  // Limit parsing and nested native Text nodes separately. Raw rows remain
  // available to the virtualized list throughout loading and on any fallback.
  if (signal?.aborted || rows.length === 0 || rows.length > 5000) return null;
  let size = rows.length - 1;
  for (const row of rows) {
    const length = rowText(row).length;
    size += length;
    if (length > 4096 || size > 128 * 1024) return null;
  }

  try {
    const {
      highlightCodeWithBudget,
      isLanguageSupported,
      darkHighlightColors,
      lightHighlightColors,
    } = await import("@getpaseo/highlight");
    if (signal?.aborted || !isLanguageSupported(path)) return null;
    const lines = new Array<HighlightToken[] | undefined>(rows.length);
    let remaining = 12000;
    let started = Date.now();
    for (const indices of sourceGroups(rows)) {
      // Many tiny hunks also need to yield, even if each parse is very fast.
      if (Date.now() - started >= 4) {
        await yieldToEventLoop();
        started = Date.now();
      }
      if (signal?.aborted) return null;
      const source = indices.map((index) => rowText(rows[index])).join("\n");
      const tokens = await highlightCodeWithBudget(source, path, {
        signal,
        yieldToEventLoop,
      });
      if (!tokens || signal?.aborted || tokens.length !== indices.length)
        return null;
      for (let index = 0; index < tokens.length; index++) {
        const line = tokens[index];
        const id = indices[index];
        if (
          line.length > 128 ||
          line.map((part) => part.text).join("") !== rowText(rows[id])
        )
          continue;
        remaining -= line.length - (lines[id]?.length ?? 0);
        if (remaining < 0) return null;
        lines[id] = line;
      }
    }
    return { lines, light: lightHighlightColors, dark: darkHighlightColors };
  } catch {
    // Highlighting is optional; keep the original selectable text on failure.
    return null;
  }
}
