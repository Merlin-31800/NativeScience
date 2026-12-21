import {
  diffLines,
  type DiffLine,
  type GitChange,
} from "../../../src/shared/remoteGit";
export function changedFiles(files: GitChange[], query: string) {
  const term = query.trim().toLocaleLowerCase();
  return term
    ? files.filter((c) =>
        [c.path, c.oldPath].some((p) => p?.toLocaleLowerCase().includes(term)),
      )
    : files;
}
export function reviewKey(
  scope: {
    workspace: string;
    workspaceId?: string;
    sessionId?: string;
    deviceId?: string;
    hostId?: string;
  },
  file: GitChange,
) {
  return JSON.stringify([
    scope.deviceId,
    scope.hostId,
    scope.workspaceId,
    scope.workspace,
    scope.sessionId,
    file.area,
    file.path,
    file.version,
  ]);
}
export async function reviewFingerprint(
  pathKey: string,
  version: string,
  patch: string,
  digest: (text: string) => Promise<string>,
) {
  const [file, revision] = await Promise.all([
    digest(pathKey),
    digest(version + "\n" + patch),
  ]);
  return { file, revision };
}
export function reviewRows(patch: string) {
  let hunks = 0;
  const lines = diffLines(patch).map((line, id) => {
    if (line.type === "hunk") hunks++;
    return { ...line, id, hunk: hunks - 1 };
  });
  return { lines, hunks };
}
type Row = ReturnType<typeof reviewRows>["lines"][number];
export function visibleRows(
  rows: ReturnType<typeof reviewRows>,
  info: boolean,
  target: number | null,
  folded: number[],
) {
  if (!rows.hunks) return rows.lines;
  return rows.lines.filter((row) => {
    if (row.hunk < 0) return info;
    if (target !== null && row.hunk !== target) return false;
    if (row.type === "hunk") return true;
    return (
      !folded.includes(row.hunk) &&
      (info || row.type !== "meta" || row.text.startsWith("\\ "))
    );
  });
}
export interface ReviewRange {
  start: number;
  end: number;
  hunk: number;
}
export interface ReviewDraft {
  range: ReviewRange;
  text: string;
}
export function pickRange(
  previous: ReviewRange | undefined,
  row: Row,
): ReviewRange | undefined {
  if (row.old === undefined && row.next === undefined) return previous;
  if (
    previous &&
    previous.hunk === row.hunk &&
    previous.start === previous.end
  ) {
    if (previous.start === row.id) return;
    return {
      start: Math.min(previous.start, row.id),
      end: Math.max(previous.start, row.id),
      hunk: row.hunk,
    };
  }
  return { start: row.id, end: row.id, hunk: row.hunk };
}
export function lineLabel(lines: DiffLine[]) {
  function span(key: "old" | "next", sign: string) {
    const numbers = lines.flatMap((line) =>
      line[key] === undefined ? [] : [line[key]],
    );
    return numbers.length
      ? sign + numbers[0] + (numbers.length > 1 ? "–" + numbers.at(-1) : "")
      : "";
  }
  return [span("old", "-"), span("next", "+")].filter(Boolean).join(" ");
}
export function validRange(lines: Row[], { start, end, hunk }: ReviewRange) {
  const validLine = (row: Row | undefined) =>
    row?.hunk === hunk && (row.old !== undefined || row.next !== undefined);
  return (
    Number.isSafeInteger(start) &&
    Number.isSafeInteger(end) &&
    Number.isSafeInteger(hunk) &&
    start >= 0 &&
    hunk >= 0 &&
    start <= end &&
    validLine(lines[start]) &&
    validLine(lines[end])
  );
}
export function feedbackText(
  file: GitChange,
  lines: Row[],
  { range, text }: ReviewDraft,
) {
  if (!text.trim() || !validRange(lines, range)) return "";
  const { start, end } = range;
  const selected = lines
    .slice(start, end + 1)
    .filter((row) => row.old !== undefined || row.next !== undefined);
  if (!selected.length) return "";
  const excerpt = selected
    .slice(0, 12)
    .map(
      (row) =>
        (row.type === "add" ? "+" : row.type === "delete" ? "-" : " ") +
        (row.text.length > 256 ? row.text.slice(0, 256) + "…" : row.text),
    );
  if (selected.length > 12) excerpt.push("…");
  return [
    file.path + " (" + file.area + ") " + lineLabel(selected),
    file.version,
    ...excerpt,
    "",
    text.trim(),
  ].join("\n");
}
