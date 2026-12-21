import { z } from "zod";
import type { PermissionMode } from "./types";
import type { RemoteModelSelection } from "./remoteProtocol";
import { uploadListSchema, type UploadedAttachment } from "./remoteUpload";

export const queueListSchema = z
  .object({
    sessionId: z
      .string()
      .max(200)
      .regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/),
    workspaceId: z
      .string()
      .max(200)
      .regex(/^[a-zA-Z0-9_-]+$/),
  })
  .strict();

export const QUEUE_LIMIT = 20;
const id = z.string().uuid();
const runId = z.string().min(1).max(200);
const prompt = z.string().trim().min(1).max(20000);
const mutation = queueListSchema.extend({
  operationId: id,
  revision: z.number().int().nonnegative().safe(),
});
export const queueUpdateSchema = z.discriminatedUnion("action", [
  mutation.extend({
    action: z.literal("enqueue"),
    expectedRunId: runId.optional(),
    prompt,
    uploads: uploadListSchema.optional(),
    model: z
      .object({
        providerId: z.string().min(1).max(200),
        modelId: z.string().min(1).max(200),
      })
      .strict()
      .optional(),
    permissionMode: z.enum(["plan", "ask", "guarded", "bypass"]).optional(),
  }),
  mutation.extend({ action: z.literal("edit"), id, prompt }),
  mutation.extend({ action: z.literal("remove"), id }),
  mutation.extend({
    action: z.literal("interrupt"),
    id,
    expectedRunId: runId,
    confirmed: z.literal(true),
  }),
  mutation.extend({
    action: z.literal("move"),
    id,
    index: z
      .number()
      .int()
      .min(0)
      .max(QUEUE_LIMIT - 1),
  }),
  mutation.extend({ action: z.literal("pause") }),
  mutation.extend({ action: z.literal("resume") }),
]);
export type QueueUpdate = z.infer<typeof queueUpdateSchema>;
type ActionFields<T> = T extends unknown
  ? Omit<T, "workspaceId" | "sessionId" | "operationId" | "revision">
  : never;
export type QueueAction = ActionFields<QueueUpdate>;
export interface RemoteTaskQueueItem {
  id: string;
  prompt: string;
  uploads?: UploadedAttachment[];
  model?: RemoteModelSelection;
  permissionMode?: PermissionMode;
}
export interface RemoteTaskQueueState {
  revision: number;
  paused: boolean;
  items: RemoteTaskQueueItem[];
  dispatching?: string;
  error?: string;
}
