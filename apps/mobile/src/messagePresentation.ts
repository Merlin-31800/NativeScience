import type { ChatMessage, MessageBlock } from "../../../src/shared/types";
import type { MobileReply } from "./mobileTurn";
import { t } from "./mobileText";

export type ToolBlock = Extract<MessageBlock, { type: "tool" }>;

/** Structured blocks are authoritative; content also contains their text. */
export function messageBlocks(message: ChatMessage): MessageBlock[] {
  if (message.blocks?.length) return message.blocks;
  // Only localize the reducer's empty completion, never user text or a streamed token.
  if (
    message.role === "assistant" &&
    !message.isStreaming &&
    !message.thinking &&
    !message.toolCalls?.length &&
    message.content === "(No response returned from model)"
  ) {
    return [
      {
        type: "text",
        id: "text",
        content: t("No response returned from model"),
      },
    ];
  }
  return [
    ...(message.thinking
      ? [
          {
            type: "thinking" as const,
            id: "thinking",
            content: message.thinking,
          },
        ]
      : []),
    ...(message.content
      ? [{ type: "text" as const, id: "text", content: message.content }]
      : []),
    ...(message.toolCalls ?? []).map((toolCall) => {
      const result = message.toolResults?.find(
        (r) => r.toolCallId === toolCall.id,
      );
      return {
        type: "tool" as const,
        id: toolCall.id,
        toolCall,
        result,
        status: result
          ? result.isError
            ? ("error" as const)
            : ("completed" as const)
          : ("running" as const),
      };
    }),
  ];
}

export function presentReply(message: MobileReply) {
  let error = message.responseError;
  let blocks = messageBlocks(message);
  // Legacy hosts appended an error only to the aggregate. Restore exactly
  // that suffix when the structured body accounts for the entire prefix.
  if (
    !message.isStreaming &&
    !error &&
    message.blocks?.length &&
    message.content.endsWith("]")
  ) {
    const body = blocks
      .map((block) => (block.type === "text" ? block.content : ""))
      .join("");
    const marker = body ? body + "\n\n[Error: " : "[Error: ";
    if (message.content.startsWith(marker))
      error = message.content.slice(marker.length, -1);
  }
  if (error) {
    // An older text-only snapshot may already include this error verbatim.
    const last = blocks[blocks.length - 1];
    const suffix = "[Error: " + error + "]";
    if (last?.type === "text" && last.content.endsWith(suffix)) {
      if (last.content === suffix) blocks = blocks.slice(0, -1);
      else if (last.content.endsWith("\n\n" + suffix)) {
        blocks = [
          ...blocks.slice(0, -1),
          { ...last, content: last.content.slice(0, -suffix.length - 2) },
        ];
      }
    }
  }
  // Keep the group ID stable across arrivals, errors and result replacements.
  // A text or progress block always starts a new run of tool calls.
  const groups: (
    | Exclude<MessageBlock, ToolBlock>
    | { type: "tools"; id: string; tools: ToolBlock[] }
  )[] = [];
  for (const block of blocks) {
    const last = groups[groups.length - 1];
    if (block.type !== "tool") groups.push(block);
    else if (last?.type === "tools") last.tools.push(block);
    else groups.push({ type: "tools", id: block.id, tools: [block] });
  }
  return { groups, error };
}

export function matchingResult(block: ToolBlock) {
  return block.result?.toolCallId === block.toolCall.id
    ? block.result
    : undefined;
}

export function toolState(block: ToolBlock, streaming: boolean) {
  const result = matchingResult(block);
  if (result?.isError || block.status === "error") return t("Failed");
  // Older reducers seal all running items as completed when the user stops.
  // Only a result attached to this call proves a successful operation.
  if (result) return t("Completed");
  return streaming && block.status === "running"
    ? t("Running")
    : t("Incomplete");
}

export function outputPreview(value: string, limit = 8000) {
  if (value.length <= limit) return value;
  const head = Math.min(1000, Math.floor(limit / 4));
  return (
    value.slice(0, head) +
    "\n…" +
    t("Omitted output") +
    "…\n" +
    value.slice(-(limit - head))
  );
}
