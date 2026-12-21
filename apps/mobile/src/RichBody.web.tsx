import React, { type CSSProperties as CSS, type ReactNode } from "react";
import type { Palette } from "./Theme";
import type { Parser, Token } from "./RichBody";
import { t } from "./mobileText";

const sans =
  "system-ui, -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif";
const mono =
  "SFMono-Regular, Menlo, Monaco, Consolas, 'Liberation Mono', 'Courier New', monospace";
const headings = [
  [24, 31],
  [21, 27],
  [18, 23],
  [17, 21],
  [15, 20],
  [15, 20],
];
const allowed = new Set(
  "p h1 h2 h3 h4 h5 h6 strong em s ul ol li blockquote table thead tbody tr th td".split(
    " ",
  ),
);

// Use browser table layout and text selection on mobile web. Never insert raw
// HTML or forward token attributes. Links, attachments and other unsupported
// tokens stay with the app's existing policy-aware renderer.
export function richBody(text: string, parser: Parser, c: Palette) {
  const tokens = parser.parse(text, {});
  const surface = c.dark ? "#272A29" : "#f4f4f5",
    stripe = c.dark ? "#1E2120" : "#fafafa";
  const border =
    "1px solid " + (c.dark ? "rgba(250,250,250,.035)" : "rgba(26,26,30,.063)");
  const base: CSS = {
    fontFamily: sans,
    fontSize: 15,
    lineHeight: "21px",
    color: c.ink,
  };
  const stack: { token?: Token; items: ReactNode[] }[] = [{ items: [] }];
  let row = 0;
  for (const token of tokens.flatMap((tok) =>
    tok.type === "inline" ? (tok.children ?? []) : [tok],
  )) {
    if (token.hidden) continue;
    if (token.nesting === 1) {
      if (!allowed.has(token.tag)) return null;
      stack.push({ token, items: [] });
      continue;
    }
    const closed = token.nesting === -1 ? stack.pop() : undefined;
    const parent = stack[stack.length - 1];
    if (!parent) return null;
    const { items } = parent,
      key = items.length;
    const gap: CSS = {
      margin: 0,
      marginBottom:
        stack.length === 1 && token !== tokens[tokens.length - 1] ? 12 : 0,
    };
    if (!closed?.token) {
      switch (token.type) {
        case "text":
          items.push(token.content);
          break;
        case "hardbreak":
        case "softbreak":
          items.push(<br key={key} />);
          break;
        case "hr":
          items.push(
            <hr key={key} style={{ ...gap, border: 0, borderTop: border }} />,
          );
          break;
        case "code_inline":
          items.push(
            <code
              key={key}
              data-testid="markdown-inline-code"
              style={{
                fontFamily: mono,
                fontSize: "0.8em",
                backgroundColor: surface,
                color: c.ink,
                border: "1px solid transparent",
                padding: "1px 4px",
                borderRadius: 3,
                direction: "ltr",
                unicodeBidi: "embed",
              }}
            >
              {token.content}
            </code>,
          );
          break;
        case "fence":
        case "code_block":
          items.push(
            <pre
              key={key}
              aria-label={t("Scrollable code")}
              style={{
                ...base,
                ...gap,
                fontSize: 12,
                fontFamily: mono,
                backgroundColor: surface,
                border,
                borderRadius: 8,
                padding: 12,
                overflowX: "auto",
                direction: "ltr",
              }}
            >
              <code style={{ fontFamily: mono }}>{token.content}</code>
            </pre>,
          );
          break;
        default:
          return null;
      }
      continue;
    }
    const open = closed.token,
      tag = open.tag;
    const attrs: { key: number; style?: CSS; start?: number } = { key };
    if (tag === "table") {
      items.push(
        <div
          key={key}
          style={{
            ...gap,
            overflowX: "auto",
            overflowY: "hidden",
            borderRadius: 6,
          }}
        >
          <table
            style={{
              ...base,
              border,
              borderCollapse: "collapse",
              width: "100%",
            }}
          >
            {closed.items}
          </table>
        </div>,
      );
      continue;
    }
    if (tag === "tbody") row = 0;
    if (tag === "tr" && parent.token?.tag === "tbody")
      attrs.style = { backgroundColor: row++ % 2 ? stripe : c.canvas };
    if (tag === "td" || tag === "th") {
      const align = open.attrGet("style");
      attrs.style = {
        padding: "8px 12px",
        border,
        textAlign:
          align === "text-align:center"
            ? "center"
            : align === "text-align:right"
              ? "right"
              : "left",
        ...(tag === "th"
          ? { backgroundColor: surface, fontWeight: "bold" }
          : {}),
      };
    }
    if (tag === "p")
      attrs.style = { ...base, ...gap, overflowWrap: "anywhere" };
    if (/^h[1-6]$/.test(tag)) {
      const [fontSize, line] = headings[Number(tag[1]) - 1];
      attrs.style = {
        ...base,
        ...gap,
        fontSize,
        lineHeight: line + "px",
        fontWeight: "bold",
        overflowWrap: "anywhere",
        color: tag === "h6" ? (c.dark ? "#A1A5A4" : "#71717a") : c.ink,
      };
    }
    if (tag === "ul" || tag === "ol") {
      attrs.style = {
        ...base,
        ...gap,
        paddingInlineStart: 20,
        listStylePosition: "outside",
        overflowWrap: "anywhere",
      };
      if (tag === "ol" && open.attrGet("start"))
        attrs.start = Number(open.attrGet("start"));
    }
    if (tag === "li") attrs.style = { marginTop: key ? 4 : 0 };
    if (tag === "blockquote")
      attrs.style = {
        ...base,
        ...gap,
        padding: 12,
        paddingInlineStart: 20,
        borderInlineStart: "3px solid " + surface,
        color: c.ink + "cc",
        backgroundColor: stripe,
      };
    items.push(React.createElement(tag, attrs, closed.items));
  }
  return (
    <div
      style={{
        display: "flex",
        flexDirection: "column",
        userSelect: "text",
        minWidth: 0,
      }}
    >
      {stack[0].items}
    </div>
  );
}
