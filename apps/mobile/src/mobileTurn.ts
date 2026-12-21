import { chatReducer, type ChatState } from "../../../src/shared/chatReducer";
import type { AgentEvent, ChatMessage } from "../../../src/shared/types";

export type MobileReply = ChatMessage & { responseError?: string };
export function visibleRun(
  current: string | undefined,
  event: AgentEvent,
  envelopeId?: string,
) {
  if (event.type === "turn_started") return event.runId;
  if (
    event.type === "status_change" &&
    ["completed", "idle", "error"].includes(event.status)
  )
    return undefined;
  if (event.type === "status_change" && !current) return envelopeId;
  return current;
}
export function applyMobileEvent(
  state: ChatState,
  event: AgentEvent,
): ChatState {
  // A late error may follow the authoritative turn snapshot. Keep transport
  // failures out of the assistant's text and attach them to this reply only.
  if (
    event.type !== "error" &&
    !(
      event.type === "status_change" &&
      event.status === "error" &&
      event.message
    )
  )
    return chatReducer(state, event);
  const index = state.activeTurnId
    ? state.messages.findIndex((m) => m.id === state.activeTurnId)
    : state.messages.length - 1;
  const reply: MobileReply | undefined = state.messages[index];
  if (reply?.role !== "assistant" || !event.message) return state;
  if (!reply.isStreaming && reply.responseError === event.message) return state;
  const finished = chatReducer(state, {
    type: "status_change",
    status: "error",
  });
  const messages = finished.messages.slice();
  const failed: MobileReply = {
    ...messages[index],
    isStreaming: false,
    responseError: event.message,
  };
  messages[index] = failed;
  return { ...finished, messages };
}
