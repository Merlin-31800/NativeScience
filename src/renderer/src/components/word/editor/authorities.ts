// Adapted from GenOffice Docs 0688a850 reference-commands.ts and generate.ts.
// Copyright 2026 Mainfunc, Inc. Apache-2.0. Local storage uses docProtected nodes.
import type { Editor } from "@tiptap/core";
import type { Block } from "@genoffice/docx-engine";
import { escapeXmlText } from "@genoffice/docx-engine/xml-utils";
import {
  fieldInstructionOfXml,
  fieldSwitchArg,
  parseFieldInstruction,
} from "./toa-switches";

type Mark = { pos: number; long: string; short: string; category: number };
type Line = { text: string; page: string; level: number };
export type AuthorityRange = {
  from: number;
  to: number;
  locked: boolean;
  instr: string;
  leader: string;
};

function citations(editor: Editor): Mark[] {
  const marks: Mark[] = [];
  const definitions = new Map<string, Mark>();
  editor.state.doc.forEach((block, pos) => {
    block.descendants((node) => {
      if (node.type.name !== "docXeMark" || typeof node.attrs.ta !== "string")
        return;
      const field = parseFieldInstruction("TA " + node.attrs.ta);
      const long = fieldSwitchArg(field, "l") ?? "";
      const short = fieldSwitchArg(field, "s") ?? "";
      const category = Number(fieldSwitchArg(field, "c"));
      const mark = { pos, long, short, category: category > 0 ? category : 1 };
      marks.push(mark);
      if (short && long && !definitions.has(short))
        definitions.set(short, mark);
    });
  });
  return marks
    .map((mark) => {
      if (mark.long) return mark;
      const def = definitions.get(mark.short);
      return {
        ...mark,
        long: def?.long ?? mark.short,
        category: def?.category ?? mark.category,
      };
    })
    .filter((mark) => mark.long);
}

// Limit updates to a complete TOA field at block boundaries. Never consume
// neighbouring body, TOC, or INDEX blocks if a cached field is malformed.
export function authorityAt(
  editor: Editor,
  blocks: Block[],
): AuthorityRange | undefined {
  const cache = new Map(blocks.map((b) => [b.docxIndex, b.originalXml]));
  const ranges: AuthorityRange[] = [];
  let opening: AuthorityRange | undefined;
  let depth = 0;
  editor.state.doc.forEach((node, pos) => {
    const xml = String(
      node.attrs.genXml || cache.get(node.attrs.docxIndex) || "",
    );
    const instr = fieldInstructionOfXml(xml);
    if (!opening) {
      if (
        node.type.name !== "docProtected" ||
        !/^\s*TOA(?:\s|\\|$)/i.test(instr)
      )
        return;
      const start = /<w:fldChar\b[^>]*\bw:fldCharType="begin"[^>]*>/.exec(xml);
      if (!start || /<w:t\b/.test(xml.slice(0, start.index))) return;
      const leader = /<w:tab\b[^>]*w:leader="(\w+)"/.exec(xml)?.[1] ?? "dot";
      opening = {
        from: pos,
        to: pos,
        instr,
        leader,
        locked: /\bw:fldLock\s*=\s*["'](?:1|on|true)["']/.test(start[0]),
      };
      depth = 0;
    }
    if (
      node.type.name !== "docProtected" ||
      /<w:br\b[^>]*w:type="page"|<w:sectPr\b/.test(xml)
    ) {
      opening = undefined;
      return;
    }
    for (const m of xml.matchAll(
      /<w:fldChar\b[^>]*w:fldCharType="(begin|end)"[^>]*>/g,
    )) {
      depth += m[1] === "begin" ? 1 : -1;
      if (!depth) {
        const after = xml.slice(m.index! + m[0].length);
        if (!/<w:(?:t|fldChar|drawing|br|tab)\b/.test(after))
          ranges.push({ ...opening, to: pos + node.nodeSize });
        opening = undefined;
        break;
      }
    }
  });
  const at = editor.state.selection.from;
  return ranges.find((r) => r.from <= at && at < r.to) ?? ranges[0];
}

function authorityNodes(
  lines: Line[],
  instr: string,
  leader: string,
  label: string,
) {
  const begin =
    '<w:r><w:fldChar w:fldCharType="begin"/></w:r>' +
    '<w:r><w:instrText xml:space="preserve">' +
    escapeXmlText(instr) +
    "</w:instrText></w:r>" +
    '<w:r><w:fldChar w:fldCharType="separate"/></w:r>';
  const end = '<w:r><w:fldChar w:fldCharType="end"/></w:r>';
  const run = (xml: string) =>
    "<w:r><w:rPr><w:noProof/></w:rPr>" + xml + "</w:r>";
  return lines.map(({ text, page, level }, i) => {
    const styleId = level === 1 ? "TOAHeading" : "TableofAuthorities";
    const genXml =
      '<w:p><w:pPr><w:pStyle w:val="' +
      styleId +
      '"/>' +
      '<w:tabs><w:tab w:val="right" w:leader="' +
      leader +
      '" w:pos="9350"/></w:tabs>' +
      "<w:rPr><w:noProof/></w:rPr></w:pPr>" +
      (i ? "" : begin) +
      run('<w:t xml:space="preserve">' + escapeXmlText(text) + "</w:t>") +
      run("<w:tab/>") +
      (page ? run("<w:t>" + escapeXmlText(page) + "</w:t>") : "") +
      (i === lines.length - 1 ? end : "") +
      "</w:p>";
    return {
      type: "docProtected",
      attrs: {
        docxIndex: null,
        blockType: "passthrough",
        genXml,
        label,
        styleId,
        fieldDisplay: {
          kind: "tocLine",
          left: text,
          right: page,
          level,
          leader,
          noLink: true,
        },
      },
    };
  });
}

export function placeAuthorities(
  editor: Editor,
  pagesOf: ((positions?: number[]) => number[] | null) | undefined,
  headings: string[],
  label: string,
  instr: string,
  leader: string,
  replace?: AuthorityRange,
): boolean {
  if (!editor.isEditable || replace?.locked) return false;
  const spec = parseFieldInstruction(instr);
  const filter = Number(fieldSwitchArg(spec, "c"));
  const passim = fieldSwitchArg(spec, "p") !== undefined;
  const separator = fieldSwitchArg(spec, "l") || ", ";
  const marks = citations(editor).filter(
    (c) => !filter || c.category === filter,
  );
  if (!marks.length) return false;
  const pages = pagesOf?.(marks.map((c) => c.pos));
  if (!pages || pages.length !== marks.length) return false;
  const groups = new Map<number, Map<string, Set<number>>>();
  marks.forEach(({ category, long }, i) => {
    const group = groups.get(category) ?? new Map<string, Set<number>>();
    const list = group.get(long) ?? new Set<number>();
    list.add(pages[i]);
    group.set(long, list);
    groups.set(category, group);
  });
  const lines: Line[] = [];
  for (const [category, entries] of [...groups].sort(([a], [b]) => a - b)) {
    lines.push({
      text: headings[category - 1] ?? headings[2],
      page: "",
      level: 1,
    });
    for (const [text, numbers] of [...entries].sort(([a], [b]) =>
      a.localeCompare(b),
    )) {
      const page =
        passim && numbers.size >= 5
          ? "passim"
          : [...numbers].sort((a, b) => a - b).join(separator);
      lines.push({ text, page, level: 2 });
    }
  }
  const nodes = authorityNodes(lines, instr, leader, label);
  const chain = editor.chain().focus();
  return replace
    ? chain.insertContentAt({ from: replace.from, to: replace.to }, nodes).run()
    : chain.insertContent(nodes).run();
}
