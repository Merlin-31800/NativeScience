import type { LayoutChangeEvent, View } from "react-native";
import type { ChatMessage } from "../../../src/shared/types";

type Row = { y: number; height: number };
type TextPoint = { node: Node; offset: number };

// RN Web's layout callback is resize-only. A prepend moves an existing message
// without resizing it, so read its actual position instead of cached layout.y.
function lineAt(element: HTMLElement, y: number): TextPoint | undefined {
  const box = element.getBoundingClientRect();
  if (y < box.top || y >= box.bottom) return;
  const doc = element.ownerDocument;
  const x = box.left + box.width / 2;
  const caret = doc.caretPositionFromPoint?.(x, y);
  const range = caret ? null : doc.caretRangeFromPoint?.(x, y);
  const node = caret?.offsetNode ?? range?.startContainer;
  const offset = caret?.offset ?? range?.startOffset;
  if (node?.nodeType === 3 && offset !== undefined && element.contains(node))
    return { node, offset };
}

function lineTop(element: HTMLElement, point?: TextPoint) {
  if (!point || !element.contains(point.node)) return;
  const { node, offset } = point;
  if (offset > (node.nodeValue?.length ?? 0)) return;
  const range = element.ownerDocument.createRange();
  range.setStart(node, offset);
  range.collapse(true);
  return range.getClientRects?.()[0]?.top;
}

export function createReadingAnchor(web: boolean, schedule: () => void) {
  const layouts = new Map<string, Row>();
  const elements = new Map<string, HTMLElement>();
  let anchor:
    | { id: string; top: number; text?: TextPoint; line?: number }
    | undefined;

  function row(id: string, origin: number): Row | undefined {
    const element = elements.get(id);
    if (!element) return layouts.get(id);
    const box = element.getBoundingClientRect();
    return { y: box.top - origin, height: box.height };
  }

  return {
    register(id: string, ref: View | null) {
      if (web && ref) elements.set(id, ref as unknown as HTMLElement);
      if (!ref) {
        layouts.delete(id);
        elements.delete(id);
      }
    },
    measure(id: string, { nativeEvent: { layout } }: LayoutChangeEvent) {
      if (!web) layouts.set(id, { y: layout.y, height: layout.height });
      if (anchor?.id === id) schedule();
    },
    clear() {
      anchor = undefined;
    },
    capture(
      messages: ChatMessage[],
      start: number,
      offset: number,
      viewportTop: number,
      inset: number,
      pin?: string,
    ) {
      const origin = viewportTop - offset;
      const readingLine = offset + inset + 8;
      let id = pin;
      if (!id) {
        // The mounted history is ordered. Skip directly to the first row
        // crossing the reading line, even after many pages have been opened.
        let lo = start,
          hi = messages.length;
        while (lo < hi) {
          const mid = (lo + hi) >>> 1;
          const r = row(messages[mid].id, origin);
          if (r && r.y + r.height <= readingLine) lo = mid + 1;
          else hi = mid;
        }
        id = messages[lo]?.id;
      }
      if (!id) return;
      const r = row(id, origin);
      if (!r) return;
      const element = elements.get(id);
      const text =
        !pin && element ? lineAt(element, readingLine + origin) : undefined;
      anchor = {
        id,
        top: r.y + origin,
        text,
        line: element && lineTop(element, text),
      };
    },
    project(offset: number, viewportTop: number) {
      if (!anchor) return offset;
      const { id, top, text, line } = anchor;
      const element = elements.get(id);
      if (element && line !== undefined) {
        const now = lineTop(element, text);
        if (now !== undefined) return offset + now - line;
      }
      const r = row(id, viewportTop - offset);
      return r ? r.y + viewportTop - top : offset;
    },
  };
}
