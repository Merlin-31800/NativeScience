import { z } from "zod";
import { isSteerMessage } from "./chatReducer";
import type { ChatMessage, SessionRecord } from "./types";

export const TURN_HISTORY = { turns: true, pageSize: 40 } as const;
const cursor = z.string().min(1).max(512).optional();
export const turnPageRequestSchema = z
  .object({
    sessionId: z
      .string()
      .max(200)
      .regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/),
    workspaceId: z
      .string()
      .max(200)
      .regex(/^[a-zA-Z0-9_-]+$/)
      .optional(),
    hostEpoch: z.string().min(1).max(200),
    before: cursor,
    after: cursor,
  })
  .strict()
  .refine((p) => !(p.before && p.after));

export type TurnPageRequest = z.infer<typeof turnPageRequestSchema>;
export interface TurnPageInfo {
  firstId?: string;
  lastId?: string;
  hasOlder: boolean;
  hasNewer: boolean;
  reset?: boolean;
}
export interface TurnPage {
  sessionId: string;
  hostEpoch: string;
  messages: ChatMessage[];
  history: TurnPageInfo;
}

function startsTurn(message: ChatMessage) {
  return message.role === "user" && !isSteerMessage(message);
}

// The limit is a target. Keep a prompt, its instructions and its replies together.
export function turnWindowStart(
  messages: ChatMessage[],
  end = messages.length,
  count: number = TURN_HISTORY.pageSize,
) {
  let index = Math.max(0, Math.min(messages.length, end) - Math.max(1, count));
  while (index > 0 && !startsTurn(messages[index])) index--;
  return index;
}

/** Page only the active chain. Never use a source event sequence as a durable cursor. */
export function turnPage(
  { id, messages }: Pick<SessionRecord, "id" | "messages">,
  hostEpoch: string,
  request?: TurnPageRequest,
): TurnPage {
  if (request && request.sessionId !== id)
    throw new Error("Session does not match history request");

  const cursor = request?.before ?? request?.after;
  let reset = !!request && request.hostEpoch !== hostEpoch;
  let end = messages.length;
  let start = 0;
  if (cursor && !reset) {
    const index = messages.findIndex((message) => message.id === cursor);
    const boundary = request?.after ? index + 1 : index;
    // A changed branch can remove an anchor or turn an old tail into a partial turn.
    if (
      index < 0 ||
      (boundary > 0 && boundary < end && !startsTurn(messages[boundary]))
    ) {
      reset = true;
    } else if (request?.after) {
      start = boundary;
      end = Math.min(messages.length, start + TURN_HISTORY.pageSize);
      while (end < messages.length && !startsTurn(messages[end])) end++;
    } else {
      end = boundary;
    }
  }
  if (!request?.after || reset) start = turnWindowStart(messages, end);

  return {
    sessionId: id,
    hostEpoch,
    messages: messages.slice(start, end),
    history: {
      ...(start < end && {
        firstId: messages[start].id,
        lastId: messages[end - 1].id,
      }),
      hasOlder: start > 0,
      hasNewer: end < messages.length,
      ...(reset && { reset: true }),
    },
  };
}
